import { describe, expect, it } from "vitest";
import {
  ALPHA_POOL_DEPTH_INSPECT_TOOL,
  buildSubnetAlphaPoolDepthInspectTool,
  inspectSubnetAlphaPoolDepth,
  type AlphaLiquidityRecord,
} from "../src/alpha_pool_depth_inspect_tool.js";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";

const TAO = 1_000_000_000n;

function record(overrides: Partial<AlphaLiquidityRecord> = {}): AlphaLiquidityRecord {
  return { netuid: 1, taoRao: 500n * TAO, alphaRao: 1_000n * TAO, ...overrides };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(records: AlphaLiquidityRecord[] = [record()], guard = new CallGuard(openPolicy)) {
  return buildSubnetAlphaPoolDepthInspectTool({
    reader: { alphaLiquidityRecords: () => records },
    guard,
    now: () => 0,
  });
}

const noTiers = { empty: 0, thin: 0, shallow: 0, moderate: 0, deep: 0 };

describe("alpha pool depth inspect tool definition", () => {
  it("registers sn0_alpha_pool_depth_inspect under the hub netuid with no arguments", () => {
    const { definition, handlers } = setup();
    expect(ALPHA_POOL_DEPTH_INSPECT_TOOL).toBe("sn0_alpha_pool_depth_inspect");
    expect(definition.qualifiedName).toBe("sn0_alpha_pool_depth_inspect");
    expect(definition.name).toBe("alpha_pool_depth_inspect");
    expect(definition.subnetUid).toBe(0);
    expect(definition.inputSchema).toEqual({ type: "object", properties: {}, additionalProperties: false });
    expect(definition.description).toContain("Read-only");
    expect(Object.keys(handlers)).toEqual(["sn0_alpha_pool_depth_inspect"]);
  });
});

describe("inspectSubnetAlphaPoolDepth", () => {
  it("aggregates records per subnet, sorted by netuid, and summarizes them", () => {
    const report = inspectSubnetAlphaPoolDepth([
      record({ netuid: 18, taoRao: 12_000n * TAO, alphaRao: 3_000n * TAO }),
      record({ netuid: 3, taoRao: 40n * TAO, alphaRao: 80n * TAO }),
      record({ netuid: 18, taoRao: 500_000_000n, alphaRao: 0n }),
      record({ netuid: 7, taoRao: 0n, alphaRao: 5n * TAO }),
      record({ netuid: 3, taoRao: 60n * TAO, alphaRao: 220n * TAO }),
    ]);
    expect(report).toEqual({
      subnets: [
        {
          netuid: 3,
          records: 2,
          taoReserve: "100",
          alphaReserve: "300",
          spotPriceTao: "0.333333333",
          liquidityTier: "shallow",
        },
        { netuid: 7, records: 1, taoReserve: "0", alphaReserve: "5", spotPriceTao: null, liquidityTier: "empty" },
        {
          netuid: 18,
          records: 2,
          taoReserve: "12000.5",
          alphaReserve: "3000",
          spotPriceTao: "4.000166666",
          liquidityTier: "deep",
        },
      ],
      summary: {
        subnets: 3,
        records: 5,
        totalTaoReserve: "12100.5",
        tiers: { ...noTiers, empty: 1, shallow: 1, deep: 1 },
        deepestNetuid: 18,
      },
    });
  });

  it("classifies each tier at its lower TAO threshold", () => {
    const tiers = inspectSubnetAlphaPoolDepth([
      record({ netuid: 1, taoRao: 1n }),
      record({ netuid: 2, taoRao: 100n * TAO - 1n }),
      record({ netuid: 3, taoRao: 100n * TAO }),
      record({ netuid: 4, taoRao: 1_000n * TAO }),
      record({ netuid: 5, taoRao: 10_000n * TAO }),
      record({ netuid: 6, taoRao: 0n }),
    ]).subnets.map((s) => s.liquidityTier);
    expect(tiers).toEqual(["thin", "thin", "shallow", "moderate", "deep", "empty"]);
  });

  it("reports an empty pool without a spot price when the alpha reserve is zero", () => {
    const [subnet] = inspectSubnetAlphaPoolDepth([record({ taoRao: 50n * TAO, alphaRao: 0n })]).subnets;
    expect(subnet).toMatchObject({ taoReserve: "50", alphaReserve: "0", spotPriceTao: null, liquidityTier: "empty" });
  });

  it("breaks deepest-subnet ties by the lowest netuid and ignores empty pools", () => {
    const { summary } = inspectSubnetAlphaPoolDepth([
      record({ netuid: 9, taoRao: 900n * TAO }),
      record({ netuid: 4, taoRao: 900n * TAO }),
      record({ netuid: 2, taoRao: 5_000n * TAO, alphaRao: 0n }),
    ]);
    expect(summary).toMatchObject({ deepestNetuid: 4, totalTaoReserve: "6800" });
  });

  it("reports no deepest subnet when every pool is empty", () => {
    const { summary } = inspectSubnetAlphaPoolDepth([record({ taoRao: 0n, alphaRao: 0n })]);
    expect(summary).toEqual({
      subnets: 1,
      records: 1,
      totalTaoReserve: "0",
      tiers: { ...noTiers, empty: 1 },
      deepestNetuid: null,
    });
  });

  it("reports an empty summary without records", () => {
    expect(inspectSubnetAlphaPoolDepth([])).toEqual({
      subnets: [],
      summary: { subnets: 0, records: 0, totalTaoReserve: "0", tiers: noTiers, deepestNetuid: null },
    });
  });

  it("keeps reserves beyond the safe integer range exact", () => {
    const huge = 2n ** 80n;
    const [subnet] = inspectSubnetAlphaPoolDepth([
      record({ netuid: 65_535, taoRao: huge, alphaRao: huge }),
      record({ netuid: 65_535, taoRao: huge, alphaRao: huge }),
    ]).subnets;
    expect(subnet).toMatchObject({
      netuid: 65_535,
      taoReserve: "2417851639229258.349412352",
      spotPriceTao: "1",
      liquidityTier: "deep",
    });
  });

  it("rejects non-array input and malformed records", () => {
    for (const value of [undefined, null, {}, "a"]) {
      expect(() => inspectSubnetAlphaPoolDepth(value as unknown as AlphaLiquidityRecord[])).toThrow(
        "records must be an array",
      );
    }
    expect(() => inspectSubnetAlphaPoolDepth([null as unknown as AlphaLiquidityRecord])).toThrow(
      "record 0 must be an object",
    );
    for (const netuid of [-1, 1.5, 65_536, Number.NaN, "1", undefined]) {
      expect(() =>
        inspectSubnetAlphaPoolDepth([record(), record({ netuid } as unknown as AlphaLiquidityRecord)]),
      ).toThrow("record 1 netuid must be an integer between 0 and 65535");
    }
    for (const bad of [{ taoRao: 5 }, { alphaRao: "5" }, { taoRao: undefined }]) {
      expect(() => inspectSubnetAlphaPoolDepth([record(bad as unknown as AlphaLiquidityRecord)])).toThrow(
        "record 0 taoRao and alphaRao must be bigint rao amounts",
      );
    }
    for (const bad of [{ taoRao: -1n }, { alphaRao: -1n }]) {
      expect(() => inspectSubnetAlphaPoolDepth([record(bad)])).toThrow(
        "record 0 taoRao and alphaRao must not be negative",
      );
    }
  });

  it("is deterministic, order-independent and does not mutate its input", () => {
    const input = [
      record({ netuid: 5, taoRao: 2_000n * TAO }),
      record({ netuid: 2 }),
      record({ netuid: 5, alphaRao: 7n }),
    ];
    const before = structuredClone(input);
    const first = inspectSubnetAlphaPoolDepth(input);
    expect(inspectSubnetAlphaPoolDepth([...input].reverse())).toEqual(first);
    expect(inspectSubnetAlphaPoolDepth(input)).toEqual(first);
    expect(input).toEqual(before);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });
});

describe("sn0_alpha_pool_depth_inspect handler", () => {
  it("returns the same report as inspectSubnetAlphaPoolDepth", () => {
    const records = [record(), record({ netuid: 4, taoRao: 0n })];
    expect(setup(records).handlers[ALPHA_POOL_DEPTH_INSPECT_TOOL]({})).toEqual(inspectSubnetAlphaPoolDepth(records));
  });

  it("serves the tool through handleMcpRequest", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sn0_alpha_pool_depth_inspect", arguments: {} } },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(content[0].text)).toMatchObject({
      subnets: [{ netuid: 1, taoReserve: "500", alphaReserve: "1000", spotPriceTao: "0.5" }],
      summary: { subnets: 1, deepestNetuid: 1 },
    });
  });

  it("asks the guard to approve a non-mutating hub call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    setup([record()], guard).handlers[ALPHA_POOL_DEPTH_INSPECT_TOOL]({});
    expect(seen).toEqual([
      { toolName: "sn0_alpha_pool_depth_inspect", netuid: 0, mutatesState: false, payloadBytes: 2, timestampMs: 0 },
    ]);
  });

  it("rejects any argument as read-only before consulting the guard", () => {
    const handler = setup([record()], new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 })).handlers[
      ALPHA_POOL_DEPTH_INSPECT_TOOL
    ];
    for (const key of ["submit", "sign", "extrinsic", "netuid"]) {
      expect(() => handler({ [key]: true })).toThrow(
        `unknown argument "${key}"; sn0_alpha_pool_depth_inspect is read-only`,
      );
    }
  });

  it("throws when the guard rejects the call", () => {
    const handler = setup([record()], new CallGuard({ ...openPolicy, allowedNetuids: [1] })).handlers[
      ALPHA_POOL_DEPTH_INSPECT_TOOL
    ];
    expect(() => handler({})).toThrow("guard rejected call");
  });

  it("surfaces malformed records as tool errors", () => {
    const { definition, handlers } = setup([record({ taoRao: -5n })]);
    const response = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sn0_alpha_pool_depth_inspect", arguments: {} } },
      [definition],
      handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_alpha_pool_depth_inspect failed: record 0 taoRao and alphaRao must not be negative",
    });
  });
});
