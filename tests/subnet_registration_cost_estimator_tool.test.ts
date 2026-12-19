import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetRegistrationCostTool,
  estimateRegistrationCost,
  REGISTRATION_COST_ESTIMATOR_QUALIFIED_NAME,
  type RegistrationChainSnapshot,
  type RegistrationChainSnapshotReader,
} from "../src/subnet_registration_cost_estimator_tool.js";

function makeSnapshot(overrides: Partial<RegistrationChainSnapshot> = {}): RegistrationChainSnapshot {
  return {
    netuid: 1,
    blockNumber: 4_000_000,
    recyclePerSlotRao: 1_500_000_000n,
    difficulty: 10_000_000n,
    burnedCount: 3,
    ...overrides,
  };
}

/** Subnets 0 and 1 have snapshots, subnet 2 reports the wrong netuid, subnet 3 has no data. */
function makeSnapshots(): RegistrationChainSnapshotReader {
  const snapshots = new Map<number, RegistrationChainSnapshot>([
    [0, makeSnapshot({ netuid: 0, recyclePerSlotRao: 0n, difficulty: 1n, burnedCount: 0 })],
    [1, makeSnapshot()],
    [2, makeSnapshot({ netuid: 7 })],
  ]);
  return { registrationSnapshot: (netuid) => snapshots.get(netuid) };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}, snapshots = makeSnapshots()) {
  const tool = buildSubnetRegistrationCostTool({
    snapshots,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[REGISTRATION_COST_ESTIMATOR_QUALIFIED_NAME] };
}

function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
  return handleMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: REGISTRATION_COST_ESTIMATOR_QUALIFIED_NAME, arguments: args },
    },
    [tool.definition],
    tool.handlers,
  );
}

describe("estimateRegistrationCost", () => {
  it("breaks down the burned and proof-of-work registration cost", () => {
    expect(estimateRegistrationCost(makeSnapshot())).toEqual({
      netuid: 1,
      blockNumber: 4_000_000,
      burned: {
        recyclePerSlotRao: "1500000000",
        recyclePerSlotTao: "1.5",
        burnedCount: 3,
        recycledThisIntervalRao: "4500000000",
        recycledThisIntervalTao: "4.5",
      },
      pow: { difficulty: "10000000", expectedHashes: "10000000" },
      summary: "SN1 registration at block #4000000: burned 1.5 TAO per slot (3 burned this interval), POW difficulty 10000000",
    });
  });

  it("handles a free slot with no burned registrations and minimum difficulty", () => {
    const estimate = estimateRegistrationCost(
      makeSnapshot({ netuid: 0, blockNumber: 0, recyclePerSlotRao: 0n, difficulty: 1n, burnedCount: 0 }),
    );
    expect(estimate.burned).toEqual({
      recyclePerSlotRao: "0",
      recyclePerSlotTao: "0",
      burnedCount: 0,
      recycledThisIntervalRao: "0",
      recycledThisIntervalTao: "0",
    });
    expect(estimate.pow).toEqual({ difficulty: "1", expectedHashes: "1" });
  });

  it("keeps amounts and difficulties beyond Number precision exact", () => {
    const estimate = estimateRegistrationCost(
      makeSnapshot({ recyclePerSlotRao: 18_446_744_073_709_551_615n, difficulty: 2n ** 64n - 1n, burnedCount: 2 }),
    );
    expect(estimate.burned.recyclePerSlotTao).toBe("18446744073.709551615");
    expect(estimate.burned.recycledThisIntervalRao).toBe("36893488147419103230");
    expect(estimate.pow.difficulty).toBe("18446744073709551615");
  });

  it("formats sub-TAO recycle amounts without trailing zeros", () => {
    const estimate = estimateRegistrationCost(makeSnapshot({ recyclePerSlotRao: 1n, burnedCount: 1 }));
    expect(estimate.burned.recyclePerSlotTao).toBe("0.000000001");
    expect(estimate.burned.recycledThisIntervalTao).toBe("0.000000001");
  });

  it("is deterministic and does not mutate the snapshot", () => {
    const snapshot = Object.freeze(makeSnapshot());
    expect(JSON.stringify(estimateRegistrationCost(snapshot))).toBe(JSON.stringify(estimateRegistrationCost(snapshot)));
    expect(snapshot).toEqual(makeSnapshot());
  });

  it.each([
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: 1.5 }, /netuid must be an integer/],
    [{ blockNumber: -1 }, /blockNumber must be a non-negative integer/],
    [{ blockNumber: Number.NaN }, /blockNumber must be a non-negative integer/],
    [{ recyclePerSlotRao: -1n }, /recyclePerSlotRao must be a non-negative bigint/],
    [{ recyclePerSlotRao: 1 as unknown as bigint }, /recyclePerSlotRao must be a non-negative bigint/],
    [{ difficulty: 0n }, /difficulty must be a positive bigint/],
    [{ difficulty: 5 as unknown as bigint }, /difficulty must be a positive bigint/],
    [{ burnedCount: -1 }, /burnedCount must be a non-negative integer/],
    [{ burnedCount: 2.5 }, /burnedCount must be a non-negative integer/],
  ])("rejects invalid snapshot values %o", (overrides, error) => {
    expect(() => estimateRegistrationCost(makeSnapshot(overrides))).toThrow(error);
  });
});

describe("buildSubnetRegistrationCostTool", () => {
  it("registers sn0_subnet_registration_cost_estimator with a closed schema", () => {
    const { tool } = setup();
    expect(REGISTRATION_COST_ESTIMATOR_QUALIFIED_NAME).toBe("sn0_subnet_registration_cost_estimator");
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_registration_cost_estimator");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.inputSchema).toEqual({
      type: "object",
      properties: { netuid: { type: "integer", minimum: 0, maximum: 65_535, description: "Subnet netuid" } },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_registration_cost_estimator"]);
  });

  it("returns the estimate of the requested subnet's snapshot", () => {
    const { handler } = setup();
    expect(handler({ netuid: 1 })).toEqual(estimateRegistrationCost(makeSnapshot()));
    expect(handler({ netuid: 0 })).toMatchObject({ netuid: 0, burned: { recyclePerSlotRao: "0" } });
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 1 });
    const second = call(tool, { netuid: 1 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({ netuid: 1, burned: { recycledThisIntervalRao: "4500000000" } });
  });

  it.each([
    [{}, /netuid must be an integer/],
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: "1" }, /netuid must be an integer/],
    [{ netuid: 1, sign: true }, /unknown argument "sign"; sn0_subnet_registration_cost_estimator is read-only/],
    [{ netuid: 1, extrinsic: "0x00" }, /unknown argument "extrinsic"/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(error);
  });

  it("reports a missing snapshot as a tool error", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 3 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_registration_cost_estimator failed: no registration snapshot for subnet 3",
    });
  });

  it("rejects a snapshot that belongs to another subnet", () => {
    const { handler } = setup();
    expect(() => handler({ netuid: 2 })).toThrow("registration snapshot for subnet 2 reports netuid 7");
  });

  it("checks the guard as a non-mutating call before reading the snapshot", () => {
    let reads = 0;
    const snapshots: RegistrationChainSnapshotReader = {
      registrationSnapshot: (netuid) => {
        reads += 1;
        return makeSnapshots().registrationSnapshot(netuid);
      },
    };
    const { handler } = setup({ allowedNetuids: [0] }, snapshots);
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call: netuid 1 is not in the allowed netuids/);
    expect(reads).toBe(0);
    expect(handler({ netuid: 0 })).toMatchObject({ netuid: 0 });
    expect(reads).toBe(1);
  });

  it("enforces the guard rate limit", () => {
    const { handler } = setup({ maxCallsPerMinute: 1 });
    handler({ netuid: 1 });
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call/);
  });
});
