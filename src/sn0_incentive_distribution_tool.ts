/**
 * Read-only `sn0_miner_incentive_distribution` tool.
 *
 * Summarises how a subnet's miner incentive is distributed in a metagraph
 * snapshot: Gini coefficient, share captured by the top 5 / top 10 miners,
 * number of miners earning zero incentive, and incentive percentile bands.
 *
 * Chain data comes from an injected `IncentiveReader` and time from an injected
 * clock, so outputs are deterministic plain JSON values. Calls pass the
 * `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

const MAX_NETUID = 65_535;

/** Percentiles reported in `IncentiveStats.percentiles`. */
export const PERCENTILE_BANDS: readonly number[] = [10, 25, 50, 75, 90, 99];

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

/** Incentive of one miner uid in a metagraph snapshot. */
export interface MinerIncentive {
  uid: number;
  hotkey: string;
  /** Non-negative incentive value (normalised float or raw u16). */
  incentive: number;
}

/** Miner incentives of a subnet at a given block. */
export interface MetagraphSnapshot {
  block: number;
  miners: readonly MinerIncentive[];
}

/** Read-only view of metagraph state; implementations must not submit extrinsics. */
export interface IncentiveReader {
  /** Metagraph snapshot of a subnet, or `undefined` when the subnet does not exist. */
  metagraph(netuid: number): MetagraphSnapshot | undefined;
}

export interface IncentiveDistributionToolDeps {
  reader: IncentiveReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface PercentileBand {
  percentile: number;
  /** Linearly interpolated incentive at `percentile`, rounded to 6 decimals. */
  incentive: number;
}

export interface IncentiveStats {
  minerCount: number;
  totalIncentive: number;
  /** Gini coefficient in [0, 1); 0 when there are no miners or no incentive. */
  gini: number;
  /** Share of total incentive held by the 5 highest-incentive miners. */
  top5Share: number;
  /** Share of total incentive held by the 10 highest-incentive miners. */
  top10Share: number;
  zeroIncentiveCount: number;
  /** Incentive at each of `PERCENTILE_BANDS`; empty when there are no miners. */
  percentiles: PercentileBand[];
}

export interface IncentiveDistributionReport extends IncentiveStats {
  netuid: number;
  block: number;
}

export interface IncentiveDistributionTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "miner_incentive_distribution",
  description:
    "Summarise a subnet's miner incentive distribution: Gini coefficient, top-5/top-10 share, zero-incentive miners, and percentile bands. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_miner_incentive_distribution`. */
export const MINER_INCENTIVE_DISTRIBUTION_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** Linear interpolation between closest ranks of an ascending array. */
function percentileOf(ascending: readonly number[], percentile: number): number {
  const rank = (percentile / 100) * (ascending.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  return ascending[lower] + (ascending[upper] - ascending[lower]) * (rank - lower);
}

/** Share of `total` held by the `n` largest values of a descending array. */
function topShare(descending: readonly number[], n: number, total: number): number {
  if (total === 0) {
    return 0;
  }
  return descending.slice(0, n).reduce((sum, x) => sum + x, 0) / total;
}

/**
 * Compute distribution statistics for miner incentives. Pure and deterministic.
 *
 * Throws a `RangeError` when any incentive is negative or not finite.
 */
export function computeIncentiveStats(incentives: readonly number[]): IncentiveStats {
  for (const value of incentives) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new RangeError(`incentive must be a finite non-negative number, got ${String(value)}`);
    }
  }

  const ascending = [...incentives].sort((a, b) => a - b);
  const descending = [...ascending].reverse();
  const n = ascending.length;
  const total = ascending.reduce((sum, x) => sum + x, 0);

  // G = (2 * Σ i·x_i) / (n · Σ x) − (n + 1) / n, with x ascending and i from 1.
  let gini = 0;
  if (n > 0 && total > 0) {
    const weighted = ascending.reduce((sum, x, i) => sum + (i + 1) * x, 0);
    gini = (2 * weighted) / (n * total) - (n + 1) / n;
  }

  return {
    minerCount: n,
    totalIncentive: round6(total),
    gini: round6(Math.max(0, gini)),
    top5Share: round6(topShare(descending, 5, total)),
    top10Share: round6(topShare(descending, 10, total)),
    zeroIncentiveCount: ascending.filter((x) => x === 0).length,
    percentiles:
      n === 0
        ? []
        : PERCENTILE_BANDS.map((percentile) => ({
            percentile,
            incentive: round6(percentileOf(ascending, percentile)),
          })),
  };
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${MINER_INCENTIVE_DISTRIBUTION_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the tool definition and its `tools/call` handler.
 *
 * The handler rejects extrinsic-style and unknown arguments, asks the guard to
 * approve a non-mutating call, then reads the subnet's metagraph snapshot and
 * computes its incentive statistics. Failures are thrown so `handleMcpRequest`
 * reports them as tool errors.
 */
export function buildIncentiveDistributionTool(deps: IncentiveDistributionToolDeps): IncentiveDistributionTool {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): IncentiveDistributionReport => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const decision = guard.check({
      toolName: MINER_INCENTIVE_DISTRIBUTION_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const snapshot = reader.metagraph(netuid);
    if (snapshot === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    const stats = computeIncentiveStats(snapshot.miners.map((m) => m.incentive));
    return { netuid, block: snapshot.block, ...stats };
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [MINER_INCENTIVE_DISTRIBUTION_TOOL]: handler } };
}
