import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import type { SnapshotSource } from "../src/subnet_hyperparameter_inspector_tool.js";
import {
  buildSubnetOwnerTakeInspectorTool,
  formatU16Percent,
  inspectSubnetOwnerTake,
  ownerTakeInspectorToolDefinition,
  OWNER_TAKE_INSPECTOR_TOOL,
  OWNER_TAKE_INSPECTOR_TOOL_NAME,
  type OwnerTakeSnapshotReader,
  type SubnetOwnerTakeRecord,
  type SubnetOwnerTakeSnapshot,
} from "../src/subnet_owner_take_inspector_tool.js";

const NETUID = 76;
const BLOCK = 4_200_000;
const BLOCK_HASH = "0x" + "ab".repeat(32);
/** Well-known public development accounts (Alice and Bob). */
const COLDKEY = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const HOTKEY = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
/** Default Bittensor `SubnetOwnerCut` (~18%). */
const DEFAULT_CUT = 11_796;

function source(overrides: Partial<SnapshotSource> = {}): SnapshotSource {
  return { network: "finney", block: BLOCK, blockHash: BLOCK_HASH, specVersion: 312, ...overrides };
}

function snapshot(overrides: Partial<SubnetOwnerTakeSnapshot> = {}): SubnetOwnerTakeSnapshot {
  return {
    netuid: NETUID,
    source: source(),
    ownerColdkey: COLDKEY,
    ownerHotkey: HOTKEY,
    ownerCut: DEFAULT_CUT,
    ...overrides,
  };
}

function makeReader(snapshots: Map<number, SubnetOwnerTakeSnapshot>): OwnerTakeSnapshotReader {
  return { ownerTakeSnapshot: (netuid) => snapshots.get(netuid) };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(subnets: SubnetOwnerTakeSnapshot[] = [snapshot()], guard = new CallGuard(openPolicy)) {
  const entries = subnets.map((s): [number, SubnetOwnerTakeSnapshot] => [s.netuid, s]);
  return buildSubnetOwnerTakeInspectorTool({ reader: makeReader(new Map(entries)), guard, now: () => 0 });
}

function call({ definition, handlers }: ReturnType<typeof setup>, netuid: number) {
  return handleMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: OWNER_TAKE_INSPECTOR_TOOL, arguments: { netuid } },
    },
    [definition],
    handlers,
  );
}

describe("subnet owner take inspector tool definition", () => {
  it("registers sn0_subnet_owner_take_inspector under the hub netuid", () => {
    const { definition, handlers } = setup();
    expect(OWNER_TAKE_INSPECTOR_TOOL_NAME).toBe("subnet_owner_take_inspector");
    expect(OWNER_TAKE_INSPECTOR_TOOL).toBe("sn0_subnet_owner_take_inspector");
    expect(definition.qualifiedName).toBe("sn0_subnet_owner_take_inspector");
    expect(definition.name).toBe("subnet_owner_take_inspector");
    expect(definition.subnetUid).toBe(0);
    expect(definition.inputSchema).toEqual({
      type: "object",
      properties: {
        netuid: { type: "integer", minimum: 0, maximum: 65_535, description: "Subnet netuid" },
      },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(definition.description).toContain("Read-only");
    expect(definition.description).toContain("Never signs or submits extrinsics");
    expect(Object.keys(handlers)).toEqual(["sn0_subnet_owner_take_inspector"]);
  });

  it("exposes the registry definition through ownerTakeInspectorToolDefinition", () => {
    expect(ownerTakeInspectorToolDefinition()).toEqual(setup().definition);
  });
});

describe("inspectSubnetOwnerTake", () => {
  it("reports the owner keys and take with the source block metadata", () => {
    const record: SubnetOwnerTakeRecord = inspectSubnetOwnerTake(snapshot());
    expect(record).toEqual({
      netuid: NETUID,
      source: { network: "finney", block: BLOCK, blockHash: BLOCK_HASH, specVersion: 312 },
      ownerColdkey: COLDKEY,
      ownerHotkey: HOTKEY,
      ownerTake: { raw: DEFAULT_CUT, percent: "17.9995" },
      summary:
        `SN76 at finney block #4200000: owner coldkey ${COLDKEY}, owner hotkey ${HOTKEY}, ` +
        "owner take 17.9995% (11796/65535)",
    });
  });

  it("reports a missing owner hotkey as null", () => {
    for (const ownerHotkey of [null, undefined]) {
      const record = inspectSubnetOwnerTake(
        snapshot({ ownerHotkey } as unknown as Partial<SubnetOwnerTakeSnapshot>),
      );
      expect(record.ownerHotkey).toBeNull();
      expect(record.summary).toContain("owner hotkey none");
    }
  });

  it("handles boundary netuids, blocks and owner cuts", () => {
    const zero = inspectSubnetOwnerTake(
      snapshot({ netuid: 0, source: source({ block: 0, blockHash: null, specVersion: null }), ownerCut: 0 }),
    );
    expect(zero).toMatchObject({
      netuid: 0,
      source: { network: "finney", block: 0, blockHash: null, specVersion: null },
      ownerTake: { raw: 0, percent: "0.0000" },
    });
    expect(zero.summary).toContain("block #0");

    const max = inspectSubnetOwnerTake(
      snapshot({ netuid: 65_535, source: source({ block: 0xffff_ffff }), ownerCut: 65_535 }),
    );
    expect(max).toMatchObject({
      netuid: 65_535,
      source: { block: 0xffff_ffff },
      ownerTake: { raw: 65_535, percent: "100.0000" },
    });
    expect(max.summary).toContain("owner take 100.0000% (65535/65535)");
  });

  it("accepts a bare block number as the source and defaults missing metadata", () => {
    expect(inspectSubnetOwnerTake(snapshot({ source: 123_456 as unknown as SnapshotSource })).source).toEqual({
      network: "unknown",
      block: 123_456,
      blockHash: null,
      specVersion: null,
    });
    expect(inspectSubnetOwnerTake(snapshot({ source: { block: 42 } as unknown as SnapshotSource })).source).toEqual({
      network: "unknown",
      block: 42,
      blockHash: null,
      specVersion: null,
    });
  });

  it("rejects invalid netuids and owner cuts", () => {
    for (const value of [-1, 65_536, 1.5, Number.NaN, "76", null, undefined, true]) {
      expect(() =>
        inspectSubnetOwnerTake(snapshot({ netuid: value } as unknown as Partial<SubnetOwnerTakeSnapshot>)),
      ).toThrow("netuid must be an integer between 0 and 65535");
      expect(() =>
        inspectSubnetOwnerTake(snapshot({ ownerCut: value } as unknown as Partial<SubnetOwnerTakeSnapshot>)),
      ).toThrow("ownerCut must be an integer between 0 and 65535");
    }
  });

  it("rejects owner keys that are not SS58 addresses", () => {
    for (const ownerColdkey of [null, undefined, 5, {}]) {
      expect(() =>
        inspectSubnetOwnerTake(snapshot({ ownerColdkey } as unknown as Partial<SubnetOwnerTakeSnapshot>)),
      ).toThrow("ownerColdkey must be an SS58 address string");
    }
    expect(() => inspectSubnetOwnerTake(snapshot({ ownerColdkey: "" }))).toThrow(
      "ownerColdkey is not a valid SS58 address: address is empty",
    );
    expect(() => inspectSubnetOwnerTake(snapshot({ ownerColdkey: "0x" + "00".repeat(32) }))).toThrow(
      "ownerColdkey is not a valid SS58 address: address contains non-base58 characters",
    );
    expect(() => inspectSubnetOwnerTake(snapshot({ ownerHotkey: COLDKEY.slice(0, 20) }))).toThrow(
      "ownerHotkey is not a valid SS58 address",
    );
    expect(() =>
      inspectSubnetOwnerTake(snapshot({ ownerHotkey: 7 } as unknown as Partial<SubnetOwnerTakeSnapshot>)),
    ).toThrow("ownerHotkey must be an SS58 address string");
  });

  it("rejects invalid source metadata", () => {
    for (const block of [-1, 0x1_0000_0000, 1.5, "4200000", null]) {
      expect(() => inspectSubnetOwnerTake(snapshot({ source: source({ block: block as unknown as number }) }))).toThrow(
        `source.block of subnet ${NETUID} must be an integer between 0 and 4294967295`,
      );
    }
    expect(() => inspectSubnetOwnerTake(snapshot({ source: undefined as unknown as SnapshotSource }))).toThrow(
      `source of subnet ${NETUID} must be an object with a block number`,
    );
  });

  it("rejects non-object snapshots", () => {
    for (const value of [undefined, null, 5, "snapshot", []]) {
      expect(() => inspectSubnetOwnerTake(value as unknown as SubnetOwnerTakeSnapshot)).toThrow(
        "snapshot must be an object",
      );
    }
  });

  it("is deterministic and does not mutate its input", () => {
    const input = snapshot();
    const before = structuredClone(input);
    const first = inspectSubnetOwnerTake(input);
    const second = inspectSubnetOwnerTake(input);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(input).toEqual(before);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
    expect(first.source).not.toBe(input.source);
  });
});

describe("formatU16Percent", () => {
  it("formats u16 proportions as four-decimal percentages, rounding half up", () => {
    expect(formatU16Percent(0)).toBe("0.0000");
    expect(formatU16Percent(1)).toBe("0.0015");
    expect(formatU16Percent(DEFAULT_CUT)).toBe("17.9995");
    expect(formatU16Percent(32_768)).toBe("50.0008");
    expect(formatU16Percent(65_534)).toBe("99.9985");
    expect(formatU16Percent(65_535)).toBe("100.0000");
  });

  it("rejects values outside the u16 range", () => {
    for (const value of [-1, 65_536, 0.5, Number.NaN, "1", null]) {
      expect(() => formatU16Percent(value)).toThrow("proportion must be an integer between 0 and 65535");
    }
  });
});

describe("sn0_subnet_owner_take_inspector handler", () => {
  it("returns the same record as inspectSubnetOwnerTake", () => {
    const { handlers } = setup();
    expect(handlers[OWNER_TAKE_INSPECTOR_TOOL]({ netuid: NETUID })).toEqual(inspectSubnetOwnerTake(snapshot()));
  });

  it("serves the tool through handleMcpRequest", () => {
    const response = call(setup(), NETUID);
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: Array<{ type: string; text: string }> };
    expect(content[0].type).toBe("text");
    expect(JSON.parse(content[0].text)).toMatchObject({
      netuid: NETUID,
      source: { network: "finney", block: BLOCK },
      ownerColdkey: COLDKEY,
      ownerHotkey: HOTKEY,
      ownerTake: { raw: DEFAULT_CUT, percent: "17.9995" },
    });
  });

  it("asks the guard to approve a non-mutating call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    setup([snapshot()], guard).handlers[OWNER_TAKE_INSPECTOR_TOOL]({ netuid: NETUID });
    expect(seen).toEqual([
      {
        toolName: "sn0_subnet_owner_take_inspector",
        netuid: NETUID,
        mutatesState: false,
        payloadBytes: JSON.stringify({ netuid: NETUID }).length,
        timestampMs: 0,
      },
    ]);
  });

  it("rejects invalid netuid arguments", () => {
    const handler = setup().handlers[OWNER_TAKE_INSPECTOR_TOOL];
    for (const args of [{}, { netuid: -1 }, { netuid: 65_536 }, { netuid: 1.5 }, { netuid: "76" }, { netuid: null }]) {
      expect(() => handler(args)).toThrow("netuid must be an integer between 0 and 65535");
    }
  });

  it("rejects every argument other than netuid as read-only, before consulting the guard", () => {
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 });
    const handler = setup([snapshot()], guard).handlers[OWNER_TAKE_INSPECTOR_TOOL];
    for (const key of ["submit", "sign", "ownerCut", "mnemonic", "seed", "privateKey"]) {
      expect(() => handler({ netuid: NETUID, [key]: true })).toThrow(
        `unknown argument "${key}"; sn0_subnet_owner_take_inspector is read-only`,
      );
    }
  });

  it("throws when the guard rejects the call", () => {
    const handler = setup([snapshot()], new CallGuard({ ...openPolicy, allowedNetuids: [1] })).handlers[
      OWNER_TAKE_INSPECTOR_TOOL
    ];
    expect(() => handler({ netuid: NETUID })).toThrow(
      `guard rejected call: netuid ${NETUID} is not in the allowed netuids`,
    );
    const limited = setup([snapshot()], new CallGuard({ ...openPolicy, maxCallsPerMinute: 1 })).handlers[
      OWNER_TAKE_INSPECTOR_TOOL
    ];
    limited({ netuid: NETUID });
    expect(() => limited({ netuid: NETUID })).toThrow("rate limit");
  });

  it("reports a missing subnet as a tool error", () => {
    expect(call(setup(), 999).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_owner_take_inspector failed: subnet 999 does not exist",
    });
  });

  it("surfaces malformed snapshots from the reader as tool errors", () => {
    expect(call(setup([snapshot({ ownerCut: 70_000 })]), NETUID).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_owner_take_inspector failed: ownerCut must be an integer between 0 and 65535",
    });
  });
});
