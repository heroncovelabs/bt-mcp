import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  ALPHA_POOL_DEPTH_QUALIFIED_NAME,
  alphaPoolDepthToolDefinition,
  type AlphaPoolReader,
  type AlphaPoolReserves,
  buildAlphaPoolDepthReport,
  buildAlphaPoolDepthTool,
  classifyLiquidityTier,
  DEFAULT_TRADE_SIZES_TAO,
  simulatePoolSlippage,
} from "../src/sn0_alpha_pool_depth_tool.js";
import { RAO_PER_TAO } from "../src/tao_conversion_tool.js";

const tao = (amount: bigint): bigint => amount * RAO_PER_TAO;

/** 1000 TAO / 4000 alpha: spot price 0.25 TAO per alpha. */
const standard: AlphaPoolReserves = { taoReserveRao: tao(1_000n), alphaReserveRao: tao(4_000n) };

function makePools(): AlphaPoolReader {
  const pools = new Map<number, AlphaPoolReserves>([
    [1, standard],
    [2, { taoReserveRao: 0n, alphaReserveRao: 0n }],
    [3, { taoReserveRao: tao(50n), alphaReserveRao: tao(50n) }],
    [4, { taoReserveRao: -1n, alphaReserveRao: tao(1n) }],
  ]);
  return { alphaPool: (netuid) => pools.get(netuid) };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}) {
  const handlers = buildAlphaPoolDepthTool({
    pools: makePools(),
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return handlers[ALPHA_POOL_DEPTH_QUALIFIED_NAME];
}

describe("simulatePoolSlippage", () => {
  it("simulates the default 1, 10, 50 and 100 TAO buys exactly", () => {
    expect(DEFAULT_TRADE_SIZES_TAO).toEqual(["1", "10", "50", "100"]);
    expect(simulatePoolSlippage(standard.taoReserveRao, standard.alphaReserveRao)).toEqual([
      { tradeTao: "1", alphaOut: "3.996003996", effectivePriceTao: "0.25025", slippage: 0.000999 },
      { tradeTao: "10", alphaOut: "39.603960396", effectivePriceTao: "0.2525", slippage: 0.009901 },
      { tradeTao: "50", alphaOut: "190.476190476", effectivePriceTao: "0.2625", slippage: 0.047619 },
      { tradeTao: "100", alphaOut: "363.636363636", effectivePriceTao: "0.275", slippage: 0.090909 },
    ]);
  });

  it("simulates configurable trade sizes in the order given", () => {
    const trades = simulatePoolSlippage(tao(100n), tao(100n), [tao(100n), 500_000_000n]);
    expect(trades.map((t) => t.tradeTao)).toEqual(["100", "0.5"]);
    expect(trades[0]).toEqual({ tradeTao: "100", alphaOut: "50", effectivePriceTao: "2", slippage: 0.5 });
  });

  it("grows slippage monotonically with trade size", () => {
    const slippages = simulatePoolSlippage(standard.taoReserveRao, standard.alphaReserveRao).map((t) => t.slippage);
    expect([...slippages].sort((a, b) => a - b)).toEqual(slippages);
  });

  it("stays finite and exact for reserves far beyond the float range", () => {
    const huge = 10n ** 400n;
    const [trade] = simulatePoolSlippage(huge, huge, [tao(1n)]);
    expect(trade).toEqual({ tradeTao: "1", alphaOut: "0.999999999", effectivePriceTao: "1.000000001", slippage: 0 });

    const [whale] = simulatePoolSlippage(tao(1n), tao(1n), [huge]);
    expect(Number.isFinite(whale.slippage)).toBe(true);
    expect(whale.slippage).toBe(1);
    expect(whale.alphaOut).toBe("0.999999999");
  });

  it("reports full slippage and no price when a trade buys zero alpha", () => {
    const [trade] = simulatePoolSlippage(tao(1_000n), 1n, [tao(1n)]);
    expect(trade).toEqual({ tradeTao: "1", alphaOut: "0", effectivePriceTao: null, slippage: 1 });
  });

  it("rejects empty pools, negative reserves and non-positive trades", () => {
    expect(() => simulatePoolSlippage(0n, tao(1n))).toThrow("empty pool");
    expect(() => simulatePoolSlippage(tao(1n), 0n)).toThrow(RangeError);
    expect(() => simulatePoolSlippage(-1n, tao(1n))).toThrow("must not be negative");
    expect(() => simulatePoolSlippage(tao(1n), tao(1n), [0n])).toThrow("trade size must be positive");
    expect(() => simulatePoolSlippage(tao(1n), tao(1n), [-5n])).toThrow(RangeError);
  });

  it("rejects non-bigint inputs instead of producing NaN", () => {
    expect(() => simulatePoolSlippage(Number.NaN as unknown as bigint, tao(1n))).toThrow(TypeError);
    expect(() => simulatePoolSlippage(tao(1n), tao(1n), [1 as unknown as bigint])).toThrow(TypeError);
  });
});

describe("classifyLiquidityTier", () => {
  it("classifies by TAO reserve at inclusive thresholds", () => {
    expect(classifyLiquidityTier(0n, tao(1n))).toBe("empty");
    expect(classifyLiquidityTier(tao(1n), 0n)).toBe("empty");
    expect(classifyLiquidityTier(1n, 1n)).toBe("thin");
    expect(classifyLiquidityTier(tao(100n) - 1n, 1n)).toBe("thin");
    expect(classifyLiquidityTier(tao(100n), 1n)).toBe("shallow");
    expect(classifyLiquidityTier(tao(1_000n) - 1n, 1n)).toBe("shallow");
    expect(classifyLiquidityTier(tao(1_000n), 1n)).toBe("moderate");
    expect(classifyLiquidityTier(tao(10_000n) - 1n, 1n)).toBe("moderate");
    expect(classifyLiquidityTier(tao(10_000n), 1n)).toBe("deep");
    expect(classifyLiquidityTier(10n ** 400n, 1n)).toBe("deep");
  });

  it("rejects negative reserves", () => {
    expect(() => classifyLiquidityTier(tao(1n), -1n)).toThrow(RangeError);
  });
});

describe("buildAlphaPoolDepthReport", () => {
  it("reports spot price, tier, default trades and a summary", () => {
    const report = buildAlphaPoolDepthReport(makePools(), 1);
    expect(report).toMatchObject({
      netuid: 1,
      taoReserve: "1000",
      alphaReserve: "4000",
      spotPriceTao: "0.25",
      liquidityTier: "moderate",
    });
    expect(report.trades).toEqual(simulatePoolSlippage(standard.taoReserveRao, standard.alphaReserveRao));
    expect(report.summary).toBe(
      "SN1 moderate pool: 1000 TAO / 4000 alpha, spot 0.25 TAO per alpha, 9.0909% slippage buying 100 TAO",
    );
  });

  it("reports an empty pool without price or trades", () => {
    expect(buildAlphaPoolDepthReport(makePools(), 2)).toEqual({
      netuid: 2,
      taoReserve: "0",
      alphaReserve: "0",
      spotPriceTao: null,
      liquidityTier: "empty",
      trades: [],
      summary: "SN2 alpha pool is empty: no price or depth available",
    });
  });

  it("throws for subnets without a pool or with corrupt reserves", () => {
    expect(() => buildAlphaPoolDepthReport(makePools(), 42)).toThrow("subnet 42 has no alpha pool");
    expect(() => buildAlphaPoolDepthReport(makePools(), 4)).toThrow(RangeError);
  });

  it("is deterministic", () => {
    expect(buildAlphaPoolDepthReport(makePools(), 3)).toEqual(buildAlphaPoolDepthReport(makePools(), 3));
  });
});

describe("buildAlphaPoolDepthTool", () => {
  it("registers sn0_alpha_pool_depth with a closed schema", () => {
    const def = alphaPoolDepthToolDefinition();
    expect(ALPHA_POOL_DEPTH_QUALIFIED_NAME).toBe("sn0_alpha_pool_depth");
    expect(def.qualifiedName).toBe("sn0_alpha_pool_depth");
    expect(def.subnetUid).toBe(0);
    expect(def.inputSchema).toMatchObject({ type: "object", required: ["netuid"], additionalProperties: false });
  });

  it("exposes exactly one handler under the qualified name", () => {
    const handlers = buildAlphaPoolDepthTool({ pools: makePools(), guard: new CallGuard(openPolicy), now: () => 0 });
    expect(Object.keys(handlers)).toEqual(["sn0_alpha_pool_depth"]);
  });

  it("returns the default report for a valid netuid", () => {
    expect(setup()({ netuid: 1 })).toEqual(buildAlphaPoolDepthReport(makePools(), 1));
  });

  it("accepts configured trade sizes as numbers or decimal strings", () => {
    const report = setup()({ netuid: 3, tradeSizesTao: [1, "2.5", 0.1] }) as { trades: Array<{ tradeTao: string }> };
    expect(report.trades.map((t) => t.tradeTao)).toEqual(["1", "2.5", "0.1"]);
  });

  it.each([{}, { netuid: -1 }, { netuid: 1.5 }, { netuid: 65_536 }, { netuid: "1" }])(
    "rejects invalid netuid %j",
    (args) => {
      expect(() => setup()(args)).toThrow(RangeError);
    },
  );

  it.each([[[]], ["10"], [[1, 2, 3, 4, 5, 6, 7, 8, 9]], [[0]], [[-1]], [[Number.NaN]], [[Number.POSITIVE_INFINITY]]])(
    "rejects invalid tradeSizesTao %j",
    (tradeSizesTao) => {
      expect(() => setup()({ netuid: 1, tradeSizesTao })).toThrow(RangeError);
    },
  );

  it("rejects malformed trade size values", () => {
    expect(() => setup()({ netuid: 1, tradeSizesTao: [null] })).toThrow(TypeError);
    expect(() => setup()({ netuid: 1, tradeSizesTao: ["1e3"] })).toThrow(TypeError);
    expect(() => setup()({ netuid: 1, tradeSizesTao: ["0.0000000001"] })).toThrow(RangeError);
  });

  it("rejects unknown and extrinsic-style arguments", () => {
    expect(() => setup()({ netuid: 1, limit: 5 })).toThrow('unknown argument "limit"');
    expect(() => setup()({ netuid: 1, submit: true })).toThrow('unknown argument "submit"');
  });

  it("passes calls through the guard as non-mutating", () => {
    expect(() => setup({ allowedNetuids: [2] })({ netuid: 1 })).toThrow(
      "guard rejected call: netuid 1 is not in the allowed netuids",
    );
    const limited = setup({ maxCallsPerMinute: 1 });
    limited({ netuid: 1 });
    expect(() => limited({ netuid: 1 })).toThrow("rate limit");
  });

  it("plugs into handleMcpRequest as one JSON text response", () => {
    const tools = [alphaPoolDepthToolDefinition()];
    const handlers = buildAlphaPoolDepthTool({ pools: makePools(), guard: new CallGuard(openPolicy), now: () => 0 });
    const ok = handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sn0_alpha_pool_depth", arguments: { netuid: 1 } } },
      tools,
      handlers,
    );
    const result = ok.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(result.content[0].text)).toMatchObject({ netuid: 1, spotPriceTao: "0.25", liquidityTier: "moderate" });

    const missing = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sn0_alpha_pool_depth", arguments: { netuid: 42 } } },
      tools,
      handlers,
    );
    expect(missing.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_alpha_pool_depth failed: subnet 42 has no alpha pool",
    });
  });
});
