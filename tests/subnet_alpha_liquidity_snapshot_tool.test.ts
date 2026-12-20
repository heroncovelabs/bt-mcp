import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetAlphaLiquiditySnapshot,
  buildSubnetAlphaLiquiditySnapshotTool,
  classifyLiquidityTier,
  LIQUIDITY_TIERS,
  SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME,
  SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_TOOL,
  SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_TOOL_NAME,
  subnetAlphaLiquiditySnapshotToolDefinition,
  type SubnetAlphaLiquidityEntry,
  type SubnetAlphaLiquidityRecord,
  type SubnetAlphaLiquiditySnapshot,
} from "../src/subnet_alpha_liquidity_snapshot_tool.js";

const TAO = 1_000_000_000n;

/** `amount` whole TAO / alpha in rao. */
const units = (amount: bigint): bigint => amount * TAO;

function record(netuid: number, taoAmount: bigint, alphaAmount: bigint): SubnetAlphaLiquidityRecord {
  return { netuid, taoReserveRao: taoAmount, alphaReserveRao: alphaAmount };
}

/**
 * One subnet per liquidity tier, deliberately out of netuid order:
 * SN1 deep (0.5 TAO/alpha), SN3 moderate (0.25), SN5 shallow (2),
 * SN7 thin (0.5) and SN9 empty.
 */
function sampleRecords(): SubnetAlphaLiquidityRecord[] {
  return [
    record(7, units(50n), units(100n)),
    record(3, units(1_000n), units(4_000n)),
    record(9, 0n, 0n),
    record(1, units(10_000n), units(20_000n)),
    record(5, units(100n), units(50n)),
  ];
}

/** The snapshot of `sampleRecords()` with subnets in ascending netuid order. */
const sampleSnapshot: SubnetAlphaLiquiditySnapshot = {
  subnetCount: 5,
  totalTaoReserve: "11150",
  totalAlphaReserve: "24150",
  deepestNetuid: 1,
  tierCounts: { empty: 1, thin: 1, shallow: 1, moderate: 1, deep: 1 },
  subnets: [
    {
      netuid: 1,
      taoReserve: "10000",
      alphaReserve: "20000",
      spotPriceTao: "0.5",
      liquidityTier: "deep",
      liquidityShare: 0.896861,
    },
    {
      netuid: 3,
      taoReserve: "1000",
      alphaReserve: "4000",
      spotPriceTao: "0.25",
      liquidityTier: "moderate",
      liquidityShare: 0.089686,
    },
    {
      netuid: 5,
      taoReserve: "100",
      alphaReserve: "50",
      spotPriceTao: "2",
      liquidityTier: "shallow",
      liquidityShare: 0.008969,
    },
    {
      netuid: 7,
      taoReserve: "50",
      alphaReserve: "100",
      spotPriceTao: "0.5",
      liquidityTier: "thin",
      liquidityShare: 0.004484,
    },
    {
      netuid: 9,
      taoReserve: "0",
      alphaReserve: "0",
      spotPriceTao: null,
      liquidityTier: "empty",
      liquidityShare: 0,
    },
  ],
  summary:
    "alpha liquidity snapshot: 5 subnets, 11150 TAO / 24150 alpha pooled, " +
    "deepest SN1 (deep, 10000 TAO), tiers 1 empty, 1 thin, 1 shallow, 1 moderate, 1 deep",
};

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(records: readonly SubnetAlphaLiquidityRecord[] = sampleRecords(), guard = new CallGuard(openPolicy)) {
  return buildSubnetAlphaLiquiditySnapshotTool({ records, guard, now: () => 0 });
}

function snapshotOf(
  records: readonly SubnetAlphaLiquidityRecord[],
  args: Record<string, unknown> = {},
): SubnetAlphaLiquiditySnapshot {
  return setup(records).handlers[SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME](args) as SubnetAlphaLiquiditySnapshot;
}

function entryOf(snapshot: SubnetAlphaLiquiditySnapshot, netuid: number): SubnetAlphaLiquidityEntry {
  const entry = snapshot.subnets.find((candidate) => candidate.netuid === netuid);
  if (entry === undefined) throw new Error(`test setup: no entry for subnet ${netuid}`);
  return entry;
}

function callTool(
  tool: ReturnType<typeof setup>,
  args: Record<string, unknown>,
  id: number | string = 1,
) {
  return handleMcpRequest(
    {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME, arguments: args },
    },
    [tool.definition],
    tool.handlers,
  );
}

describe("subnet alpha liquidity snapshot tool definition", () => {
  it("registers sn0_subnet_alpha_liquidity_snapshot under the hub netuid", () => {
    const { definition, handlers } = setup();
    expect(SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_TOOL_NAME).toBe("subnet_alpha_liquidity_snapshot");
    expect(SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME).toBe("sn0_subnet_alpha_liquidity_snapshot");
    expect(SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_TOOL).toBe("sn0_subnet_alpha_liquidity_snapshot");
    expect(definition).toMatchObject({
      qualifiedName: "sn0_subnet_alpha_liquidity_snapshot",
      name: "subnet_alpha_liquidity_snapshot",
      subnetUid: 0,
    });
    expect(definition.inputSchema).toEqual({
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    });
    expect(definition.description).toContain("Read-only");
    expect(definition.description).toContain("Never signs or submits extrinsics");
    expect(Object.keys(handlers)).toEqual(["sn0_subnet_alpha_liquidity_snapshot"]);
  });

  it("exposes the registry definition through subnetAlphaLiquiditySnapshotToolDefinition", () => {
    expect(subnetAlphaLiquiditySnapshotToolDefinition()).toEqual(setup().definition);
  });
});

describe("classifyLiquidityTier", () => {
  it("classifies by TAO reserve at inclusive thresholds", () => {
    expect(classifyLiquidityTier(0n, units(1n))).toBe("empty");
    expect(classifyLiquidityTier(units(1n), 0n)).toBe("empty");
    expect(classifyLiquidityTier(1n, 1n)).toBe("thin");
    expect(classifyLiquidityTier(units(100n) - 1n, 1n)).toBe("thin");
    expect(classifyLiquidityTier(units(100n), 1n)).toBe("shallow");
    expect(classifyLiquidityTier(units(1_000n) - 1n, 1n)).toBe("shallow");
    expect(classifyLiquidityTier(units(1_000n), 1n)).toBe("moderate");
    expect(classifyLiquidityTier(units(10_000n) - 1n, 1n)).toBe("moderate");
    expect(classifyLiquidityTier(units(10_000n), 1n)).toBe("deep");
    expect(classifyLiquidityTier(10n ** 400n, 1n)).toBe("deep");
  });

  it("treats a pool with either reserve at zero as empty regardless of the other", () => {
    expect(classifyLiquidityTier(units(1_000_000n), 0n)).toBe("empty");
    expect(classifyLiquidityTier(0n, units(1_000_000n))).toBe("empty");
  });

  it("rejects negative and non-bigint reserves", () => {
    expect(() => classifyLiquidityTier(-1n, 1n)).toThrow(RangeError);
    expect(() => classifyLiquidityTier(1n, -1n)).toThrow("must not be negative");
    expect(() => classifyLiquidityTier(1 as unknown as bigint, 1n)).toThrow(TypeError);
    expect(() => classifyLiquidityTier("1" as unknown as bigint, 1n)).toThrow("must be a bigint rao amount");
  });
});

describe("buildSubnetAlphaLiquiditySnapshot", () => {
  it("summarises every tier with exact reserves, spot prices, shares and totals", () => {
    expect(buildSubnetAlphaLiquiditySnapshot(sampleRecords())).toEqual(sampleSnapshot);
  });

  it("lists subnets in ascending netuid order regardless of input order", () => {
    const shuffled = [...sampleRecords()].reverse();
    const snapshot = buildSubnetAlphaLiquiditySnapshot(shuffled);
    expect(snapshot.subnets.map((entry) => entry.netuid)).toEqual([1, 3, 5, 7, 9]);
    expect(snapshot).toEqual(sampleSnapshot);
  });

  it("is deterministic, JSON-serialisable and leaves its input untouched", () => {
    const records = sampleRecords();
    const before = records.map((r) => ({ ...r }));
    const first = buildSubnetAlphaLiquiditySnapshot(records);
    const second = buildSubnetAlphaLiquiditySnapshot(records);
    expect(second).toEqual(first);
    expect(records).toEqual(before);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });

  it("returns an empty snapshot for no records", () => {
    expect(buildSubnetAlphaLiquiditySnapshot([])).toEqual({
      subnetCount: 0,
      totalTaoReserve: "0",
      totalAlphaReserve: "0",
      deepestNetuid: null,
      tierCounts: { empty: 0, thin: 0, shallow: 0, moderate: 0, deep: 0 },
      subnets: [],
      summary:
        "alpha liquidity snapshot: 0 subnets, 0 TAO / 0 alpha pooled, no non-empty pools, " +
        "tiers 0 empty, 0 thin, 0 shallow, 0 moderate, 0 deep",
    });
  });

  it("reports the single record as the whole snapshot", () => {
    const snapshot = buildSubnetAlphaLiquiditySnapshot([record(2, units(2n), units(8n))]);
    expect(snapshot).toMatchObject({
      subnetCount: 1,
      totalTaoReserve: "2",
      totalAlphaReserve: "8",
      deepestNetuid: 2,
      tierCounts: { empty: 0, thin: 1, shallow: 0, moderate: 0, deep: 0 },
    });
    expect(snapshot.subnets).toEqual([
      {
        netuid: 2,
        taoReserve: "2",
        alphaReserve: "8",
        spotPriceTao: "0.25",
        liquidityTier: "thin",
        liquidityShare: 1,
      },
    ]);
    expect(snapshot.summary).toBe(
      "alpha liquidity snapshot: 1 subnets, 2 TAO / 8 alpha pooled, " +
        "deepest SN2 (thin, 2 TAO), tiers 0 empty, 1 thin, 0 shallow, 0 moderate, 0 deep",
    );
  });

  it("marks one-sided pools empty with no spot price while keeping their reserves in totals", () => {
    const snapshot = buildSubnetAlphaLiquiditySnapshot([
      record(1, units(500n), 0n),
      record(2, 0n, units(1n)),
    ]);
    expect(snapshot.subnets).toEqual([
      {
        netuid: 1,
        taoReserve: "500",
        alphaReserve: "0",
        spotPriceTao: null,
        liquidityTier: "empty",
        liquidityShare: 1,
      },
      {
        netuid: 2,
        taoReserve: "0",
        alphaReserve: "1",
        spotPriceTao: null,
        liquidityTier: "empty",
        liquidityShare: 0,
      },
    ]);
    expect(snapshot).toMatchObject({
      subnetCount: 2,
      totalTaoReserve: "500",
      totalAlphaReserve: "1",
      deepestNetuid: null,
      tierCounts: { empty: 2, thin: 0, shallow: 0, moderate: 0, deep: 0 },
    });
    expect(snapshot.summary).toContain("no non-empty pools");
  });

  it("returns a null deepest netuid when every pool is empty and no TAO is pooled", () => {
    const snapshot = buildSubnetAlphaLiquiditySnapshot([record(4, 0n, 0n)]);
    expect(snapshot.deepestNetuid).toBeNull();
    expect(snapshot.totalTaoReserve).toBe("0");
    expect(entryOf(snapshot, 4).liquidityShare).toBe(0);
  });

  it("breaks deepest-pool ties by lowest netuid and ignores empty pools with large TAO reserves", () => {
    const snapshot = buildSubnetAlphaLiquiditySnapshot([
      record(8, units(1_000n), units(1_000n)),
      record(2, units(5_000n), 0n), // empty: large TAO but no alpha
      record(4, units(1_000n), units(500n)),
    ]);
    expect(snapshot.deepestNetuid).toBe(4);
    expect(entryOf(snapshot, 4).liquidityTier).toBe("moderate");
    expect(entryOf(snapshot, 2).liquidityTier).toBe("empty");
  });

  it("rounds liquidity shares half up to 6 decimals", () => {
    const twoThirds = buildSubnetAlphaLiquiditySnapshot([
      record(1, units(1n), units(1n)),
      record(2, units(2n), units(1n)),
    ]);
    expect(twoThirds.subnets.map((entry) => entry.liquidityShare)).toEqual([0.333333, 0.666667]);

    // 1 rao out of 2,000,000 rao is exactly half of one millionth, and
    // 1,999,999 rao is 0.9999995: both round half up, so the rounded shares
    // may overshoot 1 by one millionth.
    const halfPpm = buildSubnetAlphaLiquiditySnapshot([record(1, 1n, 1n), record(2, 1_999_999n, 1n)]);
    expect(halfPpm.subnets.map((entry) => entry.liquidityShare)).toEqual([0.000001, 1]);
  });

  it("keeps every share within [0, 1] and summing to about 1 across many subnets", () => {
    const records = Array.from({ length: 7 }, (_, i) => record(i + 1, units(BigInt(i + 1)), units(BigInt(i + 1))));
    const snapshot = buildSubnetAlphaLiquiditySnapshot(records);
    const total = snapshot.subnets.reduce((sum, entry) => sum + entry.liquidityShare, 0);
    for (const entry of snapshot.subnets) {
      expect(entry.liquidityShare).toBeGreaterThanOrEqual(0);
      expect(entry.liquidityShare).toBeLessThanOrEqual(1);
    }
    expect(Math.abs(total - 1)).toBeLessThan(1e-5);
  });

  it("handles sub-rao and tiny reserves exactly without floating-point drift", () => {
    const snapshot = buildSubnetAlphaLiquiditySnapshot([
      record(1, 1n, 1n),
      record(2, 1n, 3n),
    ]);
    expect(entryOf(snapshot, 1)).toMatchObject({
      taoReserve: "0.000000001",
      alphaReserve: "0.000000001",
      spotPriceTao: "1",
      liquidityTier: "thin",
    });
    // 1 rao TAO over 3 rao alpha is 1/3 TAO per alpha, floored to 9 decimals.
    expect(entryOf(snapshot, 2).spotPriceTao).toBe("0.333333333");
    expect(snapshot.totalTaoReserve).toBe("0.000000002");
    expect(snapshot.totalAlphaReserve).toBe("0.000000004");
  });

  it("floors the spot price to 9 decimals instead of rounding it", () => {
    const snapshot = buildSubnetAlphaLiquiditySnapshot([record(1, units(1n), units(3n))]);
    expect(entryOf(snapshot, 1).spotPriceTao).toBe("0.333333333");
    expect(entryOf(snapshot, 1).alphaReserve).toBe("3");
  });

  it("includes the root subnet (netuid 0) like any other", () => {
    const snapshot = buildSubnetAlphaLiquiditySnapshot([
      record(0, units(1_000n), units(1_000n)),
      record(1, units(1n), units(2n)),
    ]);
    expect(snapshot.subnets.map((entry) => entry.netuid)).toEqual([0, 1]);
    expect(snapshot.deepestNetuid).toBe(0);
    expect(entryOf(snapshot, 0).liquidityTier).toBe("moderate");
    expect(snapshot.subnetCount).toBe(2);
  });

  it("stays finite and exact for reserves far beyond the float range", () => {
    const huge = 10n ** 400n;
    const snapshot = buildSubnetAlphaLiquiditySnapshot([record(1, huge, huge)]);
    const [entry] = snapshot.subnets;
    expect(entry.liquidityTier).toBe("deep");
    expect(entry.spotPriceTao).toBe("1");
    expect(entry.liquidityShare).toBe(1);
    expect(Number.isFinite(entry.liquidityShare)).toBe(true);
    expect(snapshot.deepestNetuid).toBe(1);
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
  });

  it("covers every liquidity tier in tierCounts with all tiers present", () => {
    expect(Object.keys(buildSubnetAlphaLiquiditySnapshot([]).tierCounts)).toEqual([...LIQUIDITY_TIERS]);
    expect(buildSubnetAlphaLiquiditySnapshot(sampleRecords()).tierCounts).toEqual({
      empty: 1,
      thin: 1,
      shallow: 1,
      moderate: 1,
      deep: 1,
    });
  });

  it("rejects records that are not an array", () => {
    expect(() => buildSubnetAlphaLiquiditySnapshot(undefined as unknown as [])).toThrow(TypeError);
    expect(() => buildSubnetAlphaLiquiditySnapshot({} as unknown as [])).toThrow("must be an array");
    expect(() => buildSubnetAlphaLiquiditySnapshot("records" as unknown as [])).toThrow(TypeError);
  });

  it("rejects records that are not objects", () => {
    expect(() => buildSubnetAlphaLiquiditySnapshot([null] as unknown as SubnetAlphaLiquidityRecord[])).toThrow(
      "records[0] must be an object",
    );
    expect(() =>
      buildSubnetAlphaLiquiditySnapshot([[record(1, 1n, 1n)]] as unknown as SubnetAlphaLiquidityRecord[]),
    ).toThrow("records[0] must be an object");
    expect(() => buildSubnetAlphaLiquiditySnapshot([42] as unknown as SubnetAlphaLiquidityRecord[])).toThrow(
      TypeError,
    );
    const sparse = new Array<SubnetAlphaLiquidityRecord>(2);
    expect(() => buildSubnetAlphaLiquiditySnapshot(sparse)).toThrow("records[0] must be an object");
  });

  it.each([-1, 65_536, 1.5, Number.NaN, "1", null, undefined])("rejects invalid netuid %j", (netuid) => {
    expect(() =>
      buildSubnetAlphaLiquiditySnapshot([{ netuid, taoReserveRao: 1n, alphaReserveRao: 1n }] as unknown as [
        SubnetAlphaLiquidityRecord,
      ]),
    ).toThrow("records[0].netuid must be an integer between 0 and 65535");
  });

  it("accepts the boundary netuids 0 and 65535", () => {
    const snapshot = buildSubnetAlphaLiquiditySnapshot([record(65_535, 1n, 1n), record(0, 1n, 1n)]);
    expect(snapshot.subnets.map((entry) => entry.netuid)).toEqual([0, 65_535]);
  });

  it("rejects negative, non-bigint or missing reserves", () => {
    expect(() => buildSubnetAlphaLiquiditySnapshot([record(1, -1n, 1n)])).toThrow(
      "records[0].taoReserveRao must not be negative",
    );
    expect(() => buildSubnetAlphaLiquiditySnapshot([record(1, 1n, -1n)])).toThrow(RangeError);
    expect(() =>
      buildSubnetAlphaLiquiditySnapshot([{ netuid: 1, taoReserveRao: 1, alphaReserveRao: 1n }] as unknown as [
        SubnetAlphaLiquidityRecord,
      ]),
    ).toThrow("records[0].taoReserveRao must be a bigint rao amount");
    expect(() =>
      buildSubnetAlphaLiquiditySnapshot([{ netuid: 1, taoReserveRao: 1n, alphaReserveRao: "1" }] as unknown as [
        SubnetAlphaLiquidityRecord,
      ]),
    ).toThrow(TypeError);
    expect(() =>
      buildSubnetAlphaLiquiditySnapshot([{ netuid: 1 }] as unknown as [SubnetAlphaLiquidityRecord]),
    ).toThrow("records[0].taoReserveRao must be a bigint rao amount");
  });

  it("rejects duplicate records for the same subnet", () => {
    expect(() =>
      buildSubnetAlphaLiquiditySnapshot([record(3, 1n, 1n), record(3, 2n, 2n)]),
    ).toThrow("duplicate liquidity record for subnet 3");
  });
});

describe("buildSubnetAlphaLiquiditySnapshotTool handler", () => {
  it("returns the snapshot of the injected records for a call with no arguments", () => {
    expect(snapshotOf(sampleRecords())).toEqual(sampleSnapshot);
  });

  it("ignores extra fields on injected records", () => {
    const [first] = sampleRecords();
    const snapshot = buildSubnetAlphaLiquiditySnapshot([
      { ...first, block: 100, label: "ignored" } as SubnetAlphaLiquidityRecord,
    ]);
    expect(snapshot.subnets[0].netuid).toBe(first.netuid);
  });

  it("rejects any argument as unknown and read-only", () => {
    const handler = setup().handlers[SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME];
    expect(() => handler({ netuid: 1 })).toThrow('unknown argument "netuid"');
    expect(() => handler({ limit: 5 })).toThrow("sn0_subnet_alpha_liquidity_snapshot is read-only");
  });

  it("refuses extrinsic-style arguments before consulting the guard", () => {
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 });
    const handler = setup(sampleRecords(), guard).handlers[SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME];
    for (const key of ["submit", "sign", "extrinsic", "call", "mnemonic"]) {
      expect(() => handler({ [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_subnet_alpha_liquidity_snapshot" is read-only (argument "${key}")`,
      );
    }
  });

  it("asks the guard to approve a non-mutating hub-level call with the injected clock", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    const tool = buildSubnetAlphaLiquiditySnapshotTool({ records: sampleRecords(), guard, now: () => 1_234 });
    tool.handlers[SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME]({});
    expect(seen).toEqual([
      {
        toolName: "sn0_subnet_alpha_liquidity_snapshot",
        netuid: 0,
        mutatesState: false,
        payloadBytes: JSON.stringify({}).length,
        timestampMs: 1_234,
      },
    ]);
  });

  it("throws when the guard rejects the call", () => {
    const notAllowed = setup(sampleRecords(), new CallGuard({ ...openPolicy, allowedNetuids: [1] }));
    expect(() => notAllowed.handlers[SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME]({})).toThrow(
      "guard rejected call: netuid 0 is not in the allowed netuids",
    );

    const limited = setup(sampleRecords(), new CallGuard({ ...openPolicy, maxCallsPerMinute: 1 }));
    const handler = limited.handlers[SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME];
    expect(handler({})).toEqual(sampleSnapshot);
    expect(() => handler({})).toThrow("rate limit of 1 calls per minute exceeded");
  });

  it("validates the injected records on every call", () => {
    const bad = setup([record(1, -1n, 1n)]);
    expect(() => bad.handlers[SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME]({})).toThrow(RangeError);

    const records = [record(1, units(1n), units(1n))];
    const tool = buildSubnetAlphaLiquiditySnapshotTool({ records, guard: new CallGuard(openPolicy), now: () => 0 });
    const handler = tool.handlers[SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME];
    expect((handler({}) as SubnetAlphaLiquiditySnapshot).subnetCount).toBe(1);
    records.push(record(2, units(2n), units(2n)));
    expect((handler({}) as SubnetAlphaLiquiditySnapshot).subnetCount).toBe(2);
  });

  it("does not mutate the injected records, even when they are frozen", () => {
    const records = sampleRecords();
    const before = records.map((r) => ({ ...r }));
    snapshotOf(records);
    expect(records).toEqual(before);

    const frozen = Object.freeze(sampleRecords().map((r) => Object.freeze({ ...r })));
    expect(snapshotOf(frozen)).toEqual(sampleSnapshot);
  });

  it("serves the same deterministic snapshot through handleMcpRequest", () => {
    const tool = setup();
    const first = callTool(tool, {});
    const second = callTool(tool, {}, 2);
    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    expect(second.result).toEqual(first.result);
    const result = first.result as { content: Array<{ type: string; text: string }> };
    expect(result.content[0].type).toBe("text");
    expect(JSON.parse(result.content[0].text)).toEqual(sampleSnapshot);
  });

  it("lists the tool with its closed empty schema through handleMcpRequest", () => {
    const tool = setup();
    const response = handleMcpRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      [tool.definition],
      tool.handlers,
    );
    expect(response.result).toEqual({
      tools: [
        {
          name: "sn0_subnet_alpha_liquidity_snapshot",
          description: tool.definition.description,
          inputSchema: tool.definition.inputSchema,
        },
      ],
    });
  });

  it("reports malformed injected records as a tool error", () => {
    const tool = setup([
      record(1, 1n, 1n),
      record(1, 2n, 2n),
    ]);
    const response = callTool(tool, {}, 4);
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_alpha_liquidity_snapshot failed: duplicate liquidity record for subnet 1",
    });
  });

  it("reports rejected arguments as a tool error", () => {
    const tool = setup();
    const response = callTool(tool, { submit: true }, 5);
    expect(response.error?.code).toBe(INTERNAL_ERROR);
    expect(response.error?.message).toContain(
      'refusing mutating/extrinsic call: "sn0_subnet_alpha_liquidity_snapshot"',
    );
  });
});
