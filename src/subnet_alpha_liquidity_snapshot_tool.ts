/**
 * High-level read-only MCP tool `sn0_subnet_alpha_liquidity_snapshot`.
 *
 * Snapshots the alpha liquidity of every subnet in one deterministic report:
 * - per subnet, the TAO and alpha reserves of its constant-product TAO/alpha
 *   pool, the implied spot price in TAO per alpha, a liquidity tier and its
 *   share of the pooled TAO;
 * - network-wide totals, the deepest pool and how many subnets fall in each
 *   liquidity tier;
 * - a one-line human-readable summary.
 *
 * The per-subnet metrics come from injected `SubnetAlphaLiquidityRecord`s
 * (one record per subnet, in any order) and time from an injected clock, so
 * outputs are deterministic plain JSON values. All pool math uses `bigint`
 * rao amounts, so no reserve size can produce NaN, Infinity or rounding
 * drift; only bounded fractions in [0, 1] are returned as numbers. Calls pass
 * the `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 *
 * Usage:
 *
 *     const snapshot = buildSubnetAlphaLiquiditySnapshot(records);
 *     const { definition, handlers } = buildSubnetAlphaLiquiditySnapshotTool({
 *       records,
 *       guard: new CallGuard(policy),
 *       now: () => 0,
 *     });
 */

import { formatRaoToTao } from "./formatters.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { RAO_PER_TAO } from "./tao_conversion_tool.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_alpha_liquidity_snapshot`. */
export const SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_TOOL_NAME = "subnet_alpha_liquidity_snapshot";
export const SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME = qualifyToolName(
  HUB_NETUID,
  SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_TOOL_NAME,
);
/** Qualified MCP name of the tool: `sn0_subnet_alpha_liquidity_snapshot`. */
export const SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_TOOL = SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME;

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;

/** Fractions are reported in millionths, i.e. rounded to 6 decimals. */
const PPM = 1_000_000n;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "sign",
  "signature",
  "submit",
];

/** Liquidity tier of a pool, from its TAO reserve; `empty` when either reserve is zero. */
export type LiquidityTier = "empty" | "thin" | "shallow" | "moderate" | "deep";

/** Every liquidity tier in ascending depth order. */
export const LIQUIDITY_TIERS: readonly LiquidityTier[] = ["empty", "thin", "shallow", "moderate", "deep"];

/** Smallest TAO reserve (in rao) of each non-empty tier. */
const DEEP_MIN_RAO = 10_000n * RAO_PER_TAO;
const MODERATE_MIN_RAO = 1_000n * RAO_PER_TAO;
const SHALLOW_MIN_RAO = 100n * RAO_PER_TAO;

/**
 * Alpha liquidity metrics of one subnet, as injected by the caller.
 *
 * `taoReserveRao` and `alphaReserveRao` are the reserves of the subnet's
 * TAO/alpha pool, in rao (1 TAO = 10^9 rao, 1 alpha = 10^9 alpha rao).
 */
export interface SubnetAlphaLiquidityRecord {
  /** Subnet netuid, an integer in `0..65535`. */
  netuid: number;
  /** TAO reserve of the subnet's alpha pool, in rao. */
  taoReserveRao: bigint;
  /** Alpha reserve of the subnet's alpha pool, in alpha rao. */
  alphaReserveRao: bigint;
}

/** Deterministic liquidity summary of one subnet. */
export interface SubnetAlphaLiquidityEntry {
  netuid: number;
  /** TAO reserve of the pool as an exact TAO decimal string. */
  taoReserve: string;
  /** Alpha reserve of the pool as an exact alpha decimal string. */
  alphaReserve: string;
  /** TAO per alpha (`taoReserve / alphaReserve`), rounded down to 9 decimals; `null` for an empty pool. */
  spotPriceTao: string | null;
  /** Depth tier of the pool; `empty` when either reserve is zero. */
  liquidityTier: LiquidityTier;
  /**
   * Share of the snapshot's total pooled TAO held by this subnet, between 0
   * and 1, rounded half up to 6 decimals; 0 when the snapshot holds no TAO.
   */
  liquidityShare: number;
}

/** Deterministic snapshot of per-subnet alpha liquidity. */
export interface SubnetAlphaLiquiditySnapshot {
  /** Number of subnets in the snapshot. */
  subnetCount: number;
  /** Sum of every pool's TAO reserve, as an exact TAO decimal string. */
  totalTaoReserve: string;
  /** Sum of every pool's alpha reserve, as an exact alpha decimal string. */
  totalAlphaReserve: string;
  /**
   * Netuid of the non-empty pool with the largest TAO reserve (ties broken by
   * lowest netuid), or `null` when no pool is non-empty.
   */
  deepestNetuid: number | null;
  /** Number of subnets per liquidity tier; every tier is present. */
  tierCounts: Record<LiquidityTier, number>;
  /** Per-subnet liquidity summaries ordered by netuid ascending. */
  subnets: SubnetAlphaLiquidityEntry[];
  /** One-line human-readable summary for the agent. */
  summary: string;
}

export interface SubnetAlphaLiquiditySnapshotToolDeps {
  /** Injected per-subnet alpha liquidity records, in any order. */
  records: readonly SubnetAlphaLiquidityRecord[];
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_TOOL_NAME,
  description:
    "Read-only snapshot of per-subnet alpha liquidity from injected records: TAO and alpha pool " +
    "reserves, TAO per alpha spot price, liquidity tier, network-wide totals and per-subnet shares. " +
    "Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertReserveRao(name: string, value: unknown): asserts value is bigint {
  if (typeof value !== "bigint") {
    throw new TypeError(`${name} must be a bigint rao amount`);
  }
  if (value < 0n) {
    throw new RangeError(`${name} must not be negative`);
  }
}

/**
 * Classify a pool by its TAO reserve; `empty` when either reserve is zero.
 * Non-empty tiers, deepest first: `deep` at or above 10,000 TAO, `moderate`
 * at or above 1,000 TAO, `shallow` at or above 100 TAO, otherwise `thin`.
 *
 * @throws TypeError if a reserve is not a bigint.
 * @throws RangeError if a reserve is negative.
 */
export function classifyLiquidityTier(taoReserveRao: bigint, alphaReserveRao: bigint): LiquidityTier {
  assertReserveRao("taoReserveRao", taoReserveRao);
  assertReserveRao("alphaReserveRao", alphaReserveRao);
  if (taoReserveRao === 0n || alphaReserveRao === 0n) return "empty";
  if (taoReserveRao >= DEEP_MIN_RAO) return "deep";
  if (taoReserveRao >= MODERATE_MIN_RAO) return "moderate";
  if (taoReserveRao >= SHALLOW_MIN_RAO) return "shallow";
  return "thin";
}

/** `numerator / denominator` in millionths, rounded half up, as a number in [0, 1]. */
function toFraction(numerator: bigint, denominator: bigint): number {
  return Number((numerator * PPM * 2n + denominator) / (denominator * 2n)) / Number(PPM);
}

function summarize(snapshot: Omit<SubnetAlphaLiquiditySnapshot, "summary">): string {
  const tiers = LIQUIDITY_TIERS.map((tier) => `${snapshot.tierCounts[tier]} ${tier}`).join(", ");
  const deepestEntry =
    snapshot.deepestNetuid === null
      ? undefined
      : snapshot.subnets.find((entry) => entry.netuid === snapshot.deepestNetuid);
  const deepest =
    deepestEntry === undefined
      ? "no non-empty pools"
      : `deepest SN${deepestEntry.netuid} (${deepestEntry.liquidityTier}, ${deepestEntry.taoReserve} TAO)`;
  return (
    `alpha liquidity snapshot: ${snapshot.subnetCount} subnets, ` +
    `${snapshot.totalTaoReserve} TAO / ${snapshot.totalAlphaReserve} alpha pooled, ` +
    `${deepest}, tiers ${tiers}`
  );
}

/**
 * Snapshot the alpha liquidity of every subnet in `records`.
 *
 * Records may be given in any order and are never mutated; the result lists
 * subnets by ascending netuid. Each record must hold a valid u16 `netuid`
 * and non-negative bigint rao `taoReserveRao` / `alphaReserveRao`; duplicate
 * netuids are rejected so the snapshot always has one entry per subnet.
 *
 * @throws TypeError if `records` is not an array, a record is not an object,
 *   or a reserve is not a bigint.
 * @throws RangeError for an out-of-range netuid, a negative reserve, or two
 *   records for the same netuid.
 */
export function buildSubnetAlphaLiquiditySnapshot(
  records: readonly SubnetAlphaLiquidityRecord[],
): SubnetAlphaLiquiditySnapshot {
  if (!Array.isArray(records)) {
    throw new TypeError("records must be an array of subnet alpha liquidity records");
  }

  const seen = new Set<number>();
  const validated: SubnetAlphaLiquidityRecord[] = [];
  // Indexed loop (not `forEach`) so sparse arrays are rejected as non-objects.
  for (let index = 0; index < records.length; index += 1) {
    const raw: unknown = records[index];
    if (!isObject(raw)) {
      throw new TypeError(`records[${index}] must be an object`);
    }
    const { netuid, taoReserveRao, alphaReserveRao } = raw;
    if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
      throw new RangeError(`records[${index}].netuid must be an integer between 0 and ${MAX_NETUID}`);
    }
    assertReserveRao(`records[${index}].taoReserveRao`, taoReserveRao);
    assertReserveRao(`records[${index}].alphaReserveRao`, alphaReserveRao);
    if (seen.has(netuid)) {
      throw new RangeError(`duplicate liquidity record for subnet ${netuid}`);
    }
    seen.add(netuid);
    validated.push({ netuid, taoReserveRao, alphaReserveRao });
  }

  const ordered = [...validated].sort((a, b) => a.netuid - b.netuid);
  const totalTaoReserveRao = ordered.reduce((sum, record) => sum + record.taoReserveRao, 0n);
  const totalAlphaReserveRao = ordered.reduce((sum, record) => sum + record.alphaReserveRao, 0n);

  const tierCounts: Record<LiquidityTier, number> = { empty: 0, thin: 0, shallow: 0, moderate: 0, deep: 0 };
  let deepestNetuid: number | null = null;
  let deepestTaoReserveRao = -1n;

  const subnets = ordered.map((record): SubnetAlphaLiquidityEntry => {
    const { netuid, taoReserveRao, alphaReserveRao } = record;
    const liquidityTier = classifyLiquidityTier(taoReserveRao, alphaReserveRao);
    tierCounts[liquidityTier] += 1;
    // `ordered` is ascending by netuid and only a strictly larger reserve
    // replaces the leader, so ties keep the lowest netuid.
    if (liquidityTier !== "empty" && taoReserveRao > deepestTaoReserveRao) {
      deepestTaoReserveRao = taoReserveRao;
      deepestNetuid = netuid;
    }
    return {
      netuid,
      taoReserve: formatRaoToTao(taoReserveRao),
      alphaReserve: formatRaoToTao(alphaReserveRao),
      spotPriceTao:
        liquidityTier === "empty"
          ? null
          : formatRaoToTao((taoReserveRao * RAO_PER_TAO) / alphaReserveRao),
      liquidityTier,
      liquidityShare:
        totalTaoReserveRao === 0n ? 0 : toFraction(taoReserveRao, totalTaoReserveRao),
    };
  });

  const snapshot = {
    subnetCount: subnets.length,
    totalTaoReserve: formatRaoToTao(totalTaoReserveRao),
    totalAlphaReserve: formatRaoToTao(totalAlphaReserveRao),
    deepestNetuid,
    tierCounts,
    subnets,
  };
  return { ...snapshot, summary: summarize(snapshot) };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetAlphaLiquiditySnapshotToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return definition;
}

function assertReadOnlyArgs(args: Args): void {
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME}" is read-only (argument "${key}")`,
      );
    }
    throw new TypeError(`unknown argument "${key}"; ${SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME} is read-only`);
  }
}

/**
 * Build the `sn0_subnet_alpha_liquidity_snapshot` tool: its registry
 * definition and `tools/call` handler.
 *
 * The tool takes no arguments; the handler rejects any argument as read-only,
 * asks the guard to approve a non-mutating hub-level call, then snapshots the
 * injected records. Records are validated on every call. Failures are thrown
 * so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetAlphaLiquiditySnapshotTool(deps: SubnetAlphaLiquiditySnapshotToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { records, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const decision = guard.check({
      toolName: SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return buildSubnetAlphaLiquiditySnapshot(records);
  };

  return {
    definition: subnetAlphaLiquiditySnapshotToolDefinition(),
    handlers: { [SUBNET_ALPHA_LIQUIDITY_SNAPSHOT_QUALIFIED_NAME]: handler },
  };
}
