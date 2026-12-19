import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildRegistrationCost,
  buildRegistrationCostTool,
  type BurnSample,
  computeBurnTrend,
  MAX_HISTORY_LIMIT,
  REGISTRATION_COST_QUALIFIED_NAME,
  type RegistrationSnapshot,
  type RegistrationSnapshotReader,
} from "../src/sn0_registration_cost_tool.js";
import type { ChainReader } from "../src/tools.js";

function makeChain(blockNumber = 1000): ChainReader {
  const tempos = new Map([[1, 360], [3, 0], [4, 99]]);
  return {
    chainStatus: () => ({ network: "finney", blockNumber, blockHash: "0xabc", specVersion: 245 }),
    subnetTempo: (netuid) => tempos.get(netuid),
    metagraph: () => [],
    freeBalanceRao: () => 0n,
  };
}

function subnet1Snapshot(overrides: Partial<RegistrationSnapshot> = {}): RegistrationSnapshot {
  return {
    burnRao: 1_500_000_000n,
    minBurnRao: 500_000_000n,
    maxBurnRao: 100_000_000_000n,
    adjustmentInterval: 360,
    lastAdjustmentBlock: 900,
    registrationsThisInterval: 2,
    targetRegistrationsPerInterval: 1,
    // Deliberately unordered: the tool sorts samples by block.
    burnHistory: [
      { block: 900, burnRao: 1_000_000_000n },
      { block: 600, burnRao: 1_200_000_000n },
      { block: 300, burnRao: 800_000_000n },
      { block: 1000, burnRao: 1_500_000_000n },
    ],
    ...overrides,
  };
}

/** Subnet 1 has full data, subnet 3 disables epochs and adjustment, subnet 4 has no snapshot. */
function makeRegistrations(subnet1: RegistrationSnapshot = subnet1Snapshot()): RegistrationSnapshotReader {
  const snapshots = new Map<number, RegistrationSnapshot>([
    [1, subnet1],
    [
      3,
      {
        burnRao: 0n,
        minBurnRao: 0n,
        maxBurnRao: 0n,
        adjustmentInterval: 0,
        lastAdjustmentBlock: 0,
        registrationsThisInterval: 0,
        targetRegistrationsPerInterval: 0,
        burnHistory: [],
      },
    ],
  ]);
  return { registrationSnapshot: (netuid) => snapshots.get(netuid) };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}, registrations = makeRegistrations()) {
  const tool = buildRegistrationCostTool({
    chain: makeChain(),
    registrations,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[REGISTRATION_COST_QUALIFIED_NAME] };
}

function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
  return handleMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: REGISTRATION_COST_QUALIFIED_NAME, arguments: args } },
    [tool.definition],
    tool.handlers,
  );
}

describe("computeBurnTrend", () => {
  it("orders samples by block and reports a rising trend with exact rao amounts", () => {
    expect(computeBurnTrend(subnet1Snapshot().burnHistory)).toEqual({
      samples: 4,
      firstBlock: 300,
      lastBlock: 1000,
      startBurnRao: "800000000",
      endBurnRao: "1500000000",
      lowestBurnRao: "800000000",
      highestBurnRao: "1500000000",
      changeRao: "700000000",
      changePercent: 87.5,
      direction: "rising",
    });
  });

  it("truncates the percentage toward zero for falling trends", () => {
    const trend = computeBurnTrend([
      { block: 10, burnRao: 3n },
      { block: 20, burnRao: 2n },
    ]);
    expect(trend).toMatchObject({ changeRao: "-1", changePercent: -33.33, direction: "falling" });
    expect(computeBurnTrend([{ block: 1, burnRao: 3n }, { block: 2, burnRao: 4n }]).changePercent).toBe(33.33);
  });

  it("reports flat when the end burn equals the start burn despite movement in between", () => {
    const trend = computeBurnTrend([
      { block: 1, burnRao: 5n },
      { block: 2, burnRao: 9n },
      { block: 3, burnRao: 5n },
    ]);
    expect(trend).toMatchObject({ changeRao: "0", changePercent: 0, direction: "flat", highestBurnRao: "9" });
  });

  it("leaves the percentage null when the start burn is zero", () => {
    const trend = computeBurnTrend([
      { block: 1, burnRao: 0n },
      { block: 2, burnRao: 7n },
    ]);
    expect(trend).toMatchObject({ changeRao: "7", changePercent: null, direction: "rising" });
  });

  it("reports unknown direction for empty and single-sample histories", () => {
    expect(computeBurnTrend([])).toEqual({
      samples: 0,
      firstBlock: null,
      lastBlock: null,
      startBurnRao: null,
      endBurnRao: null,
      lowestBurnRao: null,
      highestBurnRao: null,
      changeRao: null,
      changePercent: null,
      direction: "unknown",
    });
    expect(computeBurnTrend([{ block: 5, burnRao: 42n }])).toEqual({
      samples: 1,
      firstBlock: 5,
      lastBlock: 5,
      startBurnRao: "42",
      endBurnRao: "42",
      lowestBurnRao: "42",
      highestBurnRao: "42",
      changeRao: null,
      changePercent: null,
      direction: "unknown",
    });
  });

  it("stays exact for burns beyond the float-safe range", () => {
    const big = 2n ** 64n;
    const trend = computeBurnTrend([
      { block: 1, burnRao: big },
      { block: 2, burnRao: big + 1n },
    ]);
    expect(trend.endBurnRao).toBe("18446744073709551617");
    expect(trend.changeRao).toBe("1");
    expect(trend.changePercent).toBe(0);
  });

  it("does not mutate its input", () => {
    const history: BurnSample[] = [
      { block: 2, burnRao: 1n },
      { block: 1, burnRao: 2n },
    ];
    computeBurnTrend(history);
    expect(history.map((s) => s.block)).toEqual([2, 1]);
  });

  it("rejects duplicate blocks, invalid blocks and negative burns", () => {
    expect(() => computeBurnTrend([{ block: 1, burnRao: 1n }, { block: 1, burnRao: 2n }])).toThrow(
      /more than one sample at block 1/,
    );
    expect(() => computeBurnTrend([{ block: -1, burnRao: 1n }])).toThrow(RangeError);
    expect(() => computeBurnTrend([{ block: 1.5, burnRao: 1n }])).toThrow(RangeError);
    expect(() => computeBurnTrend([{ block: 1, burnRao: -1n }])).toThrow(/burnRao/);
  });
});

describe("buildRegistrationCost", () => {
  it("summarizes burn, adjustment, tempo and trend for a subnet", () => {
    expect(buildRegistrationCost({ chain: makeChain(), registrations: makeRegistrations() }, 1)).toEqual({
      network: "finney",
      headBlock: 1000,
      netuid: 1,
      burnRao: "1500000000",
      burnTao: "1.5",
      minBurnRao: "500000000",
      maxBurnRao: "100000000000",
      adjustmentInterval: 360,
      lastAdjustmentBlock: 900,
      nextAdjustmentBlock: 1260,
      blocksUntilAdjustment: 260,
      registrationsThisInterval: 2,
      targetRegistrationsPerInterval: 1,
      tempo: 360,
      tempoBlocksRemaining: 80,
      nextEpochBlock: 1080,
      trend: computeBurnTrend(subnet1Snapshot().burnHistory),
      summary:
        "SN1 registration burn 1.5 TAO at finney block #1000: adjusts in 260 blocks, " +
        "2/1 registrations this interval, 80 blocks left in tempo; trend rising over 4 samples (+87.5%)",
    });
  });

  it("limits the trend to the most recent samples", () => {
    const cost = buildRegistrationCost({ chain: makeChain(), registrations: makeRegistrations() }, 1, 2);
    expect(cost.trend).toMatchObject({ samples: 2, firstBlock: 900, lastBlock: 1000, changePercent: 50 });
  });

  it("clamps an overdue adjustment to zero blocks", () => {
    const registrations = makeRegistrations(subnet1Snapshot({ adjustmentInterval: 50, lastAdjustmentBlock: 900 }));
    const cost = buildRegistrationCost({ chain: makeChain(), registrations }, 1);
    expect(cost.nextAdjustmentBlock).toBe(950);
    expect(cost.blocksUntilAdjustment).toBe(0);
  });

  it("reports nulls when tempo 0, adjustment 0 and empty history disable each part", () => {
    const cost = buildRegistrationCost({ chain: makeChain(), registrations: makeRegistrations() }, 3);
    expect(cost).toMatchObject({
      burnTao: "0",
      nextAdjustmentBlock: null,
      blocksUntilAdjustment: null,
      tempo: 0,
      tempoBlocksRemaining: null,
      nextEpochBlock: null,
      trend: { samples: 0, direction: "unknown" },
    });
    expect(cost.summary).toBe(
      "SN3 registration burn 0 TAO at finney block #1000: " +
        "burn adjustment disabled, 0/0 registrations this interval, epochs disabled; trend unknown",
    );
  });

  it("throws for missing subnets and missing snapshots", () => {
    const deps = { chain: makeChain(), registrations: makeRegistrations() };
    expect(() => buildRegistrationCost(deps, 2)).toThrow("subnet 2 does not exist");
    expect(() => buildRegistrationCost(deps, 4)).toThrow("no registration snapshot for subnet 4");
  });

  it.each([
    ["negative burn", { burnRao: -1n }, /burnRao/],
    ["min above max", { minBurnRao: 10n, maxBurnRao: 5n }, /exceeds its maxBurnRao/],
    ["fractional interval", { adjustmentInterval: 1.5 }, /adjustmentInterval/],
    ["negative registrations", { registrationsThisInterval: -1 }, /registrationsThisInterval/],
    ["adjustment in the future", { lastAdjustmentBlock: 1001 }, /after head block 1000/],
    ["sample in the future", { burnHistory: [{ block: 1001, burnRao: 1n }] }, /sample after head block/],
  ])("rejects a snapshot with %s", (_label, overrides, error) => {
    const registrations = makeRegistrations(subnet1Snapshot(overrides as Partial<RegistrationSnapshot>));
    expect(() => buildRegistrationCost({ chain: makeChain(), registrations }, 1)).toThrow(error);
  });
});

describe("buildRegistrationCostTool", () => {
  it("registers sn0_subnet_registration_cost with a closed schema", () => {
    const { tool } = setup();
    expect(REGISTRATION_COST_QUALIFIED_NAME).toBe("sn0_subnet_registration_cost");
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_registration_cost");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.inputSchema).toMatchObject({
      type: "object",
      properties: {
        netuid: { type: "integer", minimum: 0, maximum: 65_535 },
        historyLimit: { type: "integer", minimum: 1, maximum: MAX_HISTORY_LIMIT },
      },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_registration_cost"]);
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 1, historyLimit: 3 });
    const second = call(tool, { historyLimit: 3, netuid: 1 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({ netuid: 1, burnRao: "1500000000", trend: { samples: 3 } });
  });

  it.each([
    [{}, /netuid must be an integer/],
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: "1" }, /netuid must be an integer/],
    [{ netuid: 1.5 }, /netuid must be an integer/],
    [{ netuid: 1, historyLimit: 0 }, /historyLimit must be an integer/],
    [{ netuid: 1, historyLimit: MAX_HISTORY_LIMIT + 1 }, /historyLimit must be an integer/],
    [{ netuid: 1, historyLimit: "5" }, /historyLimit must be an integer/],
    [{ netuid: 1, submit: true }, /unknown argument "submit"; sn0_subnet_registration_cost is read-only/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(error);
  });

  it("reports handler failures as tool errors", () => {
    const { tool } = setup();
    const response = call(tool, { netuid: 4 });
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_registration_cost failed: no registration snapshot for subnet 4",
    });
  });

  it("checks the guard as a non-mutating call before reading state", () => {
    let reads = 0;
    const registrations: RegistrationSnapshotReader = {
      registrationSnapshot: (netuid) => {
        reads += 1;
        return makeRegistrations().registrationSnapshot(netuid);
      },
    };
    const { handler } = setup({ allowedNetuids: [3] }, registrations);
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call: netuid 1 is not in the allowed netuids/);
    expect(reads).toBe(0);
    expect(handler({ netuid: 3 })).toMatchObject({ netuid: 3 });
    expect(reads).toBe(1);
  });

  it("enforces the guard rate limit", () => {
    const { handler } = setup({ maxCallsPerMinute: 1 });
    handler({ netuid: 1 });
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call/);
  });
});
