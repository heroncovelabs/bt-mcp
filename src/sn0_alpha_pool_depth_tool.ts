/**
 * High-level read-only MCP tool `sn0_alpha_pool_depth`.
 *
 * Reports the depth of a subnet's constant-product TAO/alpha pool: spot price,
 * the slippage a TAO -> alpha buy of each configured size would suffer, and a
 * liquidity tier. All pool math uses `bigint` rao amounts, so no reserve size
 * can produce NaN, Infinity or rounding drift; only bounded fractions in
 * [0, 1] are returned as numbers. Pool reserves come from an injected
 * `AlphaPoolReader` and time from an injected clock, so outputs are
 * deterministic plain JSON values.
 */

import { formatRaoToTao } from "./formatters.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { RAO_PER_TAO, taoToRao } from "./tao_conversion_tool.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_alpha_pool_depth`. */
export const ALPHA_POOL_DEPTH_TOOL_NAME = "alpha_pool_depth";
export const ALPHA_POOL_DEPTH_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, ALPHA_POOL_DEPTH_TOOL_NAME);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Most trade sizes simulated in one call, keeping responses concise. */
export const MAX_TRADE_SIZES = 8;
/** Trade sizes simulated when the caller configures none: 1, 10, 50 and 100 TAO. */
export const DEFAULT_TRADE_SIZES_TAO: readonly string[] = ["1", "10", "50", "100"];

/** Fractions are reported in millionths, i.e. rounded to 6 decimals. */
const PPM = 1_000_000n;

/** Liquidity tier of a pool, from its TAO reserve; `empty` when either reserve is zero. */
export type LiquidityTier = "empty" | "thin" | "shallow" | "moderate" | "deep";

/** Smallest TAO reserve (in rao) of each non-empty tier, deepest first. */
const TIER_THRESHOLDS_RAO: ReadonlyArray<[LiquidityTier, bigint]> = [
  ["deep", 10_000n * RAO_PER_TAO],
  ["moderate", 1_000n * RAO_PER_TAO],
  ["shallow", 100n * RAO_PER_TAO],
  ["thin", 0n],
];

/** Reserves of a subnet's TAO/alpha pool in rao (1 alpha = 10^9 alpha rao). */
export interface AlphaPoolReserves {
  taoReserveRao: bigint;
  alphaReserveRao: bigint;
}

/** Read-only view of subnet alpha pools; implementations must not submit extrinsics. */
export interface AlphaPoolReader {
  /** Pool reserves of subnet `netuid`, or `undefined` when the subnet has no pool. */
  alphaPool(netuid: number): AlphaPoolReserves | undefined;
}

export interface AlphaPoolDepthDeps {
  pools: AlphaPoolReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** Outcome of buying alpha with one TAO trade size. */
export interface PoolSlippage {
  /** TAO paid in, as an exact decimal string. */
  tradeTao: string;
  /** Alpha received (rounded down to whole alpha rao), as an exact decimal string. */
  alphaOut: string;
  /** TAO paid per alpha received, rounded down to 9 decimals; `null` when no alpha is received. */
  effectivePriceTao: string | null;
  /** Shortfall of `alphaOut` versus buying at spot price, between 0 and 1, rounded to 6 decimals. */
  slippage: number;
}

export interface AlphaPoolDepthReport {
  netuid: number;
  taoReserve: string;
  alphaReserve: string;
  /** TAO per alpha (`taoReserve / alphaReserve`) rounded down to 9 decimals; `null` for an empty pool. */
  spotPriceTao: string | null;
  liquidityTier: LiquidityTier;
  /** One entry per trade size in the order requested; empty for an empty pool. */
  trades: PoolSlippage[];
  /** One-line human-readable summary for the agent. */
  summary: string;
}

type Args = Record<string, unknown>;

/** `numerator / denominator` in millionths, rounded half up, as a number in [0, 1]. */
function toFraction(numerator: bigint, denominator: bigint): number {
  return Number((numerator * PPM * 2n + denominator) / (denominator * 2n)) / Number(PPM);
}

function assertReserves(taoReserveRao: bigint, alphaReserveRao: bigint): void {
  if (typeof taoReserveRao !== "bigint" || typeof alphaReserveRao !== "bigint") {
    throw new TypeError("pool reserves must be bigint rao amounts");
  }
  if (taoReserveRao < 0n || alphaReserveRao < 0n) {
    throw new RangeError("pool reserves must not be negative");
  }
}

/** Classify a pool by its TAO reserve; `empty` when either reserve is zero. */
export function classifyLiquidityTier(taoReserveRao: bigint, alphaReserveRao: bigint): LiquidityTier {
  assertReserves(taoReserveRao, alphaReserveRao);
  if (taoReserveRao === 0n || alphaReserveRao === 0n) return "empty";
  return TIER_THRESHOLDS_RAO.find(([, minRao]) => taoReserveRao >= minRao)?.[0] ?? "thin";
}

/**
 * Simulate buying alpha with each of `tradeSizesRao` against a constant-product
 * pool (`tao * alpha = k`, no fee), each trade starting from the given reserves.
 *
 * A trade of `t` rao yields `floor(alphaReserve * t / (taoReserve + t))` alpha
 * rao; slippage is `1 - alphaOut / (t * alphaReserve / taoReserve)`.
 *
 * @throws TypeError if a reserve or trade size is not a bigint.
 * @throws RangeError for a negative reserve, an empty pool (either reserve
 *   zero) or a trade size that is not positive.
 */
export function simulatePoolSlippage(
  taoReserveRao: bigint,
  alphaReserveRao: bigint,
  tradeSizesRao: readonly bigint[] = DEFAULT_TRADE_SIZES_TAO.map(taoToRao),
): PoolSlippage[] {
  assertReserves(taoReserveRao, alphaReserveRao);
  if (taoReserveRao === 0n || alphaReserveRao === 0n) {
    throw new RangeError("cannot simulate trades against an empty pool");
  }
  return tradeSizesRao.map((tradeRao) => {
    if (typeof tradeRao !== "bigint") {
      throw new TypeError("trade sizes must be bigint rao amounts");
    }
    if (tradeRao <= 0n) {
      throw new RangeError(`trade size must be positive, got ${formatRaoToTao(tradeRao)} TAO`);
    }
    const alphaOutRao = (alphaReserveRao * tradeRao) / (taoReserveRao + tradeRao);
    const idealScaled = tradeRao * alphaReserveRao;
    return {
      tradeTao: formatRaoToTao(tradeRao),
      alphaOut: formatRaoToTao(alphaOutRao),
      effectivePriceTao: alphaOutRao === 0n ? null : formatRaoToTao((tradeRao * RAO_PER_TAO) / alphaOutRao),
      slippage: toFraction(idealScaled - alphaOutRao * taoReserveRao, idealScaled),
    };
  });
}

/**
 * Build the depth report of the alpha pool of subnet `netuid`.
 *
 * @throws Error when the subnet has no alpha pool, plus anything
 *   {@link simulatePoolSlippage} throws.
 */
export function buildAlphaPoolDepthReport(
  pools: AlphaPoolReader,
  netuid: number,
  tradeSizesRao: readonly bigint[] = DEFAULT_TRADE_SIZES_TAO.map(taoToRao),
): AlphaPoolDepthReport {
  const pool = pools.alphaPool(netuid);
  if (pool === undefined) {
    throw new Error(`subnet ${netuid} has no alpha pool`);
  }
  const { taoReserveRao, alphaReserveRao } = pool;
  const liquidityTier = classifyLiquidityTier(taoReserveRao, alphaReserveRao);
  const empty = liquidityTier === "empty";
  const report = {
    netuid,
    taoReserve: formatRaoToTao(taoReserveRao),
    alphaReserve: formatRaoToTao(alphaReserveRao),
    spotPriceTao: empty ? null : formatRaoToTao((taoReserveRao * RAO_PER_TAO) / alphaReserveRao),
    liquidityTier,
    trades: empty ? [] : simulatePoolSlippage(taoReserveRao, alphaReserveRao, tradeSizesRao),
  };
  return { ...report, summary: summarize(report) };
}

function summarize(report: Omit<AlphaPoolDepthReport, "summary">): string {
  if (report.spotPriceTao === null) {
    return `SN${report.netuid} alpha pool is empty: no price or depth available`;
  }
  const largest = report.trades.at(-1);
  const impact =
    largest === undefined ? "" : `, ${(largest.slippage * 100).toFixed(4)}% slippage buying ${largest.tradeTao} TAO`;
  return (
    `SN${report.netuid} ${report.liquidityTier} pool: ${report.taoReserve} TAO / ${report.alphaReserve} alpha, ` +
    `spot ${report.spotPriceTao} TAO per alpha${impact}`
  );
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function readTradeSizes(args: Args): bigint[] {
  const { tradeSizesTao } = args;
  if (tradeSizesTao === undefined) return DEFAULT_TRADE_SIZES_TAO.map(taoToRao);
  if (!Array.isArray(tradeSizesTao) || tradeSizesTao.length === 0 || tradeSizesTao.length > MAX_TRADE_SIZES) {
    throw new RangeError(`tradeSizesTao must be an array of 1 to ${MAX_TRADE_SIZES} TAO amounts`);
  }
  return tradeSizesTao.map((size: unknown) => {
    if (typeof size === "number" && !Number.isFinite(size)) {
      throw new RangeError(`trade size must be a finite TAO amount, got ${size}`);
    }
    if (typeof size !== "number" && typeof size !== "string") {
      throw new TypeError("trade sizes must be TAO amounts given as numbers or decimal strings");
    }
    const rao = taoToRao(String(size));
    if (rao <= 0n) {
      throw new RangeError(`trade size must be positive, got ${String(size)}`);
    }
    return rao;
  });
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function alphaPoolDepthToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: ALPHA_POOL_DEPTH_TOOL_NAME,
          description:
            "Read-only alpha pool depth: constant-product TAO/alpha spot price, simulated " +
            "slippage for TAO buys (default 1, 10, 50 and 100 TAO) and a liquidity tier.",
          inputSchema: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
              tradeSizesTao: {
                type: "array",
                items: { type: ["number", "string"] },
                minItems: 1,
                maxItems: MAX_TRADE_SIZES,
                description: "Positive TAO trade sizes to simulate; defaults to 1, 10, 50 and 100",
              },
            },
            required: ["netuid"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `tools/call` handler for `sn0_alpha_pool_depth`.
 *
 * The handler rejects any argument other than `netuid` and `tradeSizesTao`,
 * asks the guard to approve a non-mutating call, then reads pool reserves.
 * Failures are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildAlphaPoolDepthTool(deps: AlphaPoolDepthDeps): Record<string, ToolHandler> {
  const { pools, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (key !== "netuid" && key !== "tradeSizesTao") {
        throw new TypeError(`unknown argument "${key}"; ${ALPHA_POOL_DEPTH_QUALIFIED_NAME} is read-only`);
      }
    }
    const netuid = readNetuid(args);
    const tradeSizesRao = readTradeSizes(args);
    const decision = guard.check({
      toolName: ALPHA_POOL_DEPTH_QUALIFIED_NAME,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return buildAlphaPoolDepthReport(pools, netuid, tradeSizesRao);
  };

  return { [ALPHA_POOL_DEPTH_QUALIFIED_NAME]: handler };
}
