/**
 * High-level read-only MCP tool `sn0_subnet_burn_history`.
 *
 * Summarizes the historical UID registration recycle/burn cost of a subnet:
 * min, max, median and latest burn, the 7-day moving average ending at the
 * latest sample, and whether the latest burn is a spike relative to that
 * average. Chain data comes from an injected `ChainReader`, the burn series
 * from an injected block-series reader and time from an injected clock. Rao
 * amounts are handled as `bigint` and emitted as decimal strings, so outputs
 * are exact, deterministic plain JSON values.
 */

import { formatRaoToTao } from "./formatters.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID, type ReadOnlyToolDeps } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_burn_history`. */
export const BURN_HISTORY_TOOL_NAME = "subnet_burn_history";
export const BURN_HISTORY_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, BURN_HISTORY_TOOL_NAME);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Blocks per day at Finney's 12 second block time. */
export const BLOCKS_PER_DAY = 7_200;
/** The moving average covers samples within this many blocks of the latest sample. */
export const MOVING_AVERAGE_WINDOW_BLOCKS = 7 * BLOCKS_PER_DAY;
/** Latest-to-average ratios, in basis points, at which the latest burn is classified. */
export const SPIKE_RATIO_BPS = 20_000n;
export const ELEVATED_RATIO_BPS = 12_500n;
export const DIP_RATIO_BPS = 8_000n;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid"]);

/** Subnet recycle/burn cost observed at one block. */
export interface BurnPoint {
  block: number;
  burnRao: bigint;
}

/** Read-only view of historical subnet burn series. */
export interface BurnSeriesReader {
  /** Burn samples of subnet `netuid` in any order, or `undefined` when no data is available. */
  burnSeries(netuid: number): readonly BurnPoint[] | undefined;
}

export interface BurnHistoryToolDeps extends ReadOnlyToolDeps {
  burns: BurnSeriesReader;
}

/**
 * Latest burn relative to the 7-day moving average: `spike` at or above 200%,
 * `elevated` at or above 125%, `dip` at or below 80%, otherwise `normal`;
 * `unknown` when there are no samples.
 */
export type SpikeClass = "spike" | "elevated" | "normal" | "dip" | "unknown";

export interface BurnHistoryAnalysis {
  samples: number;
  firstBlock: number | null;
  latestBlock: number | null;
  /** Rao amounts as decimal strings; `null` when there are no samples. */
  minBurnRao: string | null;
  maxBurnRao: string | null;
  /** Median burn; the floor of the mean of the two middle samples for even counts. */
  medianBurnRao: string | null;
  latestBurnRao: string | null;
  /** Floor of the mean burn over samples within the 7-day window ending at the latest block. */
  movingAverage7dRao: string | null;
  movingAverage7dSamples: number;
  /** Latest burn as a percentage of the moving average, truncated to 2 decimals; `null` when undefined. */
  latestVsAveragePercent: number | null;
  spike: SpikeClass;
}

export interface SubnetBurnHistory extends BurnHistoryAnalysis {
  network: string;
  headBlock: number;
  netuid: number;
  latestBurnTao: string | null;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

type Args = Record<string, unknown>;

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function classifySpike(ratioBps: bigint): SpikeClass {
  if (ratioBps >= SPIKE_RATIO_BPS) return "spike";
  if (ratioBps >= ELEVATED_RATIO_BPS) return "elevated";
  if (ratioBps <= DIP_RATIO_BPS) return "dip";
  return "normal";
}

/**
 * Analyze a burn block series given in any order.
 *
 * All statistics use integer arithmetic on rao. A zero moving average (only
 * possible when every windowed burn is 0) yields a `null` percentage and a
 * `normal` classification.
 *
 * @throws RangeError for negative or non-integer blocks, negative burns, or
 *   two samples at the same block.
 */
export function analyzeBurnHistory(series: readonly BurnPoint[]): BurnHistoryAnalysis {
  series.forEach((point, i) => {
    if (!Number.isSafeInteger(point.block) || point.block < 0) {
      throw new RangeError(`series[${i}].block must be a non-negative integer, got ${point.block}`);
    }
    if (typeof point.burnRao !== "bigint" || point.burnRao < 0n) {
      throw new RangeError(`series[${i}].burnRao must be a non-negative bigint rao amount`);
    }
  });
  const sorted = [...series].sort((a, b) => a.block - b.block);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].block === sorted[i - 1].block) {
      throw new RangeError(`series has more than one sample at block ${sorted[i].block}`);
    }
  }

  const first = sorted.at(0);
  const latest = sorted.at(-1);
  if (first === undefined || latest === undefined) {
    return {
      samples: 0,
      firstBlock: null,
      latestBlock: null,
      minBurnRao: null,
      maxBurnRao: null,
      medianBurnRao: null,
      latestBurnRao: null,
      movingAverage7dRao: null,
      movingAverage7dSamples: 0,
      latestVsAveragePercent: null,
      spike: "unknown",
    };
  }

  const burns = sorted.map((point) => point.burnRao).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = burns.length >> 1;
  const median = burns.length % 2 === 1 ? burns[mid] : (burns[mid - 1] + burns[mid]) / 2n;

  const windowStart = latest.block - MOVING_AVERAGE_WINDOW_BLOCKS;
  const windowed = sorted.filter((point) => point.block > windowStart);
  const average = windowed.reduce((sum, point) => sum + point.burnRao, 0n) / BigInt(windowed.length);
  const ratioBps = average === 0n ? null : (latest.burnRao * 10_000n) / average;

  return {
    samples: sorted.length,
    firstBlock: first.block,
    latestBlock: latest.block,
    minBurnRao: burns[0].toString(),
    maxBurnRao: burns[burns.length - 1].toString(),
    medianBurnRao: median.toString(),
    latestBurnRao: latest.burnRao.toString(),
    movingAverage7dRao: average.toString(),
    movingAverage7dSamples: windowed.length,
    latestVsAveragePercent: ratioBps === null ? null : Number(ratioBps) / 100,
    spike: ratioBps === null ? "normal" : classifySpike(ratioBps),
  };
}

function summarize(history: Omit<SubnetBurnHistory, "summary">): string {
  const prefix = `SN${history.netuid} burn history at ${history.network} block #${history.headBlock}: `;
  if (history.latestBurnTao === null) {
    return `${prefix}no samples`;
  }
  const ratio = history.latestVsAveragePercent === null ? "" : ` (${history.latestVsAveragePercent}% of 7d average)`;
  return (
    `${prefix}latest ${history.latestBurnTao} TAO at block #${history.latestBlock}${ratio}, ` +
    `classified ${history.spike} over ${history.samples} samples`
  );
}

/**
 * Summarize the burn history of subnet `netuid` at the current head block.
 *
 * Throws when the subnet does not exist, has no burn series, or the series
 * holds invalid values or samples after the head block.
 */
export function buildSubnetBurnHistory(
  deps: Pick<BurnHistoryToolDeps, "chain" | "burns">,
  netuid: number,
): SubnetBurnHistory {
  const { chain, burns } = deps;
  const { network, blockNumber: headBlock } = chain.chainStatus();
  if (chain.subnetTempo(netuid) === undefined) {
    throw new Error(`subnet ${netuid} does not exist`);
  }
  const series = burns.burnSeries(netuid);
  if (series === undefined) {
    throw new Error(`no burn series for subnet ${netuid}`);
  }
  const analysis = analyzeBurnHistory(series);
  if (analysis.latestBlock !== null && analysis.latestBlock > headBlock) {
    throw new RangeError(`burn series of subnet ${netuid} has a sample after head block ${headBlock}`);
  }

  const history = {
    network,
    headBlock,
    netuid,
    ...analysis,
    latestBurnTao: analysis.latestBurnRao === null ? null : formatRaoToTao(BigInt(analysis.latestBurnRao)),
  };
  return { ...history, summary: summarize(history) };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function burnHistoryToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: BURN_HISTORY_TOOL_NAME,
          description:
            "Read-only subnet registration recycle/burn history: min, max, median and latest burn, " +
            "7-day moving average and spike classification of the latest burn.",
          inputSchema: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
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
 * Build the `sn0_subnet_burn_history` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler rejects unknown arguments, validates `netuid`, then asks the
 * guard to approve a non-mutating call before reading state. Failures are
 * thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetBurnHistoryTool(deps: BurnHistoryToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${BURN_HISTORY_QUALIFIED_NAME} is read-only`);
      }
    }
    const netuid = readNetuid(args);
    const decision = guard.check({
      toolName: BURN_HISTORY_QUALIFIED_NAME,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return buildSubnetBurnHistory(deps, netuid);
  };

  return {
    definition: burnHistoryToolDefinition(),
    handlers: { [BURN_HISTORY_QUALIFIED_NAME]: handler },
  };
}
