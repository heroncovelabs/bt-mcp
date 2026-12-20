/**
 * Read-only `sn0_alpha_pool_depth_inspect` tool.
 *
 * Aggregates injected alpha pool liquidity records per subnet into TAO and
 * alpha reserves, a spot price and a liquidity tier, plus an overall summary.
 * All amounts are `bigint` rao and are reported as exact TAO decimal strings,
 * so no reserve size can produce NaN, Infinity or rounding drift.
 *
 * Records come from an injected `AlphaLiquidityRecordReader` and time from an
 * injected clock, so outputs are deterministic plain JSON values. Calls pass
 * the `CallGuard` as non-mutating requests that never sign or submit
 * extrinsics.
 */

import { formatRaoToTao } from "./formatters.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { classifyLiquidityTier, type LiquidityTier } from "./sn0_alpha_pool_depth_tool.js";
import { RAO_PER_TAO } from "./tao_conversion_tool.js";
import { HUB_NETUID } from "./tools.js";

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;

/** Tiers in ascending depth order, the key order of `AlphaPoolDepthInspectSummary.tiers`. */
const TIERS: readonly LiquidityTier[] = ["empty", "thin", "shallow", "moderate", "deep"];

/** One externally gathered liquidity contribution to a subnet's alpha pool, in rao. */
export interface AlphaLiquidityRecord {
  netuid: number;
  taoRao: bigint;
  alphaRao: bigint;
}

/** Read-only source of liquidity records; implementations must not submit extrinsics. */
export interface AlphaLiquidityRecordReader {
  alphaLiquidityRecords(): readonly AlphaLiquidityRecord[];
}

export interface AlphaPoolDepthInspectToolDeps {
  reader: AlphaLiquidityRecordReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface SubnetAlphaPoolDepth {
  netuid: number;
  /** Number of records aggregated into this subnet's pool. */
  records: number;
  /** Summed TAO reserve, as an exact decimal string. */
  taoReserve: string;
  /** Summed alpha reserve, as an exact decimal string. */
  alphaReserve: string;
  /** TAO per alpha rounded down to 9 decimals; `null` for an empty pool. */
  spotPriceTao: string | null;
  liquidityTier: LiquidityTier;
}

export interface AlphaPoolDepthInspectSummary {
  subnets: number;
  records: number;
  /** TAO reserve summed over all subnets, as an exact decimal string. */
  totalTaoReserve: string;
  /** Subnet counts by liquidity tier, from `empty` to `deep`. */
  tiers: Record<LiquidityTier, number>;
  /** Subnet with the largest TAO reserve (lowest netuid on ties), or `null` when every pool is empty. */
  deepestNetuid: number | null;
}

export interface AlphaPoolDepthInspectReport {
  /** Subnets by ascending netuid. */
  subnets: SubnetAlphaPoolDepth[];
  summary: AlphaPoolDepthInspectSummary;
}

const TOOL: SubnetTool = {
  name: "alpha_pool_depth_inspect",
  description:
    "Read-only per-subnet alpha pool depth from liquidity records: TAO and alpha reserves, spot price and " +
    "liquidity tier, with a summary. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_alpha_pool_depth_inspect`. */
export const ALPHA_POOL_DEPTH_INSPECT_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readRecord(raw: unknown, index: number): AlphaLiquidityRecord {
  if (!isObject(raw)) {
    throw new TypeError(`record ${index} must be an object`);
  }
  const { netuid, taoRao, alphaRao } = raw;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`record ${index} netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  if (typeof taoRao !== "bigint" || typeof alphaRao !== "bigint") {
    throw new TypeError(`record ${index} taoRao and alphaRao must be bigint rao amounts`);
  }
  if (taoRao < 0n || alphaRao < 0n) {
    throw new RangeError(`record ${index} taoRao and alphaRao must not be negative`);
  }
  return { netuid, taoRao, alphaRao };
}

/** Summed reserves of one subnet's records. */
interface Pool {
  netuid: number;
  records: number;
  taoRao: bigint;
  alphaRao: bigint;
  liquidityTier: LiquidityTier;
}

function describe(pool: Pool): SubnetAlphaPoolDepth {
  const { netuid, records, taoRao, alphaRao, liquidityTier } = pool;
  return {
    netuid,
    records,
    taoReserve: formatRaoToTao(taoRao),
    alphaReserve: formatRaoToTao(alphaRao),
    spotPriceTao: liquidityTier === "empty" ? null : formatRaoToTao((taoRao * RAO_PER_TAO) / alphaRao),
    liquidityTier,
  };
}

/** Summarize pools given by ascending netuid. */
function summarize(pools: readonly Pool[]): AlphaPoolDepthInspectSummary {
  const tiers = Object.fromEntries(TIERS.map((tier) => [tier, 0])) as Record<LiquidityTier, number>;
  let totalTaoRao = 0n;
  let deepest: Pool | undefined;
  for (const pool of pools) {
    tiers[pool.liquidityTier] += 1;
    totalTaoRao += pool.taoRao;
    if (pool.liquidityTier !== "empty" && (deepest === undefined || pool.taoRao > deepest.taoRao)) {
      deepest = pool;
    }
  }
  return {
    subnets: pools.length,
    records: pools.reduce((sum, pool) => sum + pool.records, 0),
    totalTaoReserve: formatRaoToTao(totalTaoRao),
    tiers,
    deepestNetuid: deepest?.netuid ?? null,
  };
}

/**
 * Aggregate liquidity records into per-subnet alpha pool depth. Pure and
 * deterministic: the result does not depend on record order and the records
 * are not mutated.
 *
 * @throws TypeError or RangeError on a non-array input or malformed records.
 */
export function inspectSubnetAlphaPoolDepth(records: readonly AlphaLiquidityRecord[]): AlphaPoolDepthInspectReport {
  const raw: unknown = records;
  if (!Array.isArray(raw)) {
    throw new TypeError("records must be an array");
  }
  const totals = new Map<number, { records: number; taoRao: bigint; alphaRao: bigint }>();
  for (const { netuid, taoRao, alphaRao } of raw.map(readRecord)) {
    const total = totals.get(netuid) ?? { records: 0, taoRao: 0n, alphaRao: 0n };
    totals.set(netuid, {
      records: total.records + 1,
      taoRao: total.taoRao + taoRao,
      alphaRao: total.alphaRao + alphaRao,
    });
  }
  const pools = [...totals]
    .sort(([a], [b]) => a - b)
    .map(([netuid, total]): Pool => ({
      netuid,
      ...total,
      liquidityTier: classifyLiquidityTier(total.taoRao, total.alphaRao),
    }));
  return { subnets: pools.map(describe), summary: summarize(pools) };
}

/**
 * Build the `sn0_alpha_pool_depth_inspect` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler accepts no arguments, asks the guard to approve a non-mutating
 * hub call, then inspects the reader's records. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetAlphaPoolDepthInspectTool(deps: AlphaPoolDepthInspectToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);

  const handler: ToolHandler = (args) => {
    const [unknown] = Object.keys(args).sort();
    if (unknown !== undefined) {
      throw new TypeError(`unknown argument "${unknown}"; ${ALPHA_POOL_DEPTH_INSPECT_TOOL} is read-only`);
    }
    const decision = guard.check({
      toolName: ALPHA_POOL_DEPTH_INSPECT_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return inspectSubnetAlphaPoolDepth(reader.alphaLiquidityRecords());
  };

  return { definition, handlers: { [ALPHA_POOL_DEPTH_INSPECT_TOOL]: handler } };
}
