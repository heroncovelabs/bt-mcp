/**
 * Read-only `sn0_block_time_latency_estimator` tool.
 *
 * Estimates block-time latency from injected block timestamps: the inter-block
 * interval sample of a window of blocks, its mean, median and p95 (plus p99,
 * min, max, standard deviation, median absolute deviation and trend), the
 * observed block cadence and the expected timestamp of the next block.
 *
 * Timestamp state comes from an injected `BlockTimeLatencyReader`, so outputs
 * are deterministic plain JSON values and nothing depends on the wall clock.
 * Calls pass the `CallGuard` as non-mutating requests and never sign or submit
 * extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

const MAX_NETUID = 65_535;
/** Largest block number representable on chain (u32). */
export const MAX_BLOCK = 0xffff_ffff;
/**
 * Largest timestamp (ms) accepted on its own. It also bounds the span between
 * the first and last timestamp, so rounding to 6 decimals stays exact.
 */
export const MAX_TIMESTAMP_MS = 1e15;
/** Default number of most recent block timestamps analysed by the handler. */
export const DEFAULT_WINDOW_SIZE = 100;
/** Largest window the handler accepts (it counts block timestamps). */
export const MAX_WINDOW_SIZE = 1_000;
/** Largest number of latency samples the statistics accept. */
export const MAX_LATENCY_SAMPLES = 10_000;
/** The percentile reported as `p95Ms`. */
export const TAIL_PERCENTILE = 95;
/** Target Finney block time in milliseconds. */
export const TARGET_BLOCK_TIME_MS = 12_000;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "sign",
  "signature",
  "signedExtrinsic",
  "signer",
  "submit",
];

/** One injected block timestamp. */
export interface BlockTimestampSample {
  /** Block number, when known; samples are ordered by it after their timestamp. */
  blockNumber?: number;
  /** Block timestamp in milliseconds (Unix epoch or any consistent base). */
  timestampMs: number;
}

/**
 * Block timestamp state of a subnet or of the hub chain. `samples` may be in
 * any order; each sample needs a non-negative finite `timestampMs` and may
 * carry a non-negative integer `blockNumber`.
 */
export interface BlockTimeSampleSet {
  /** Block timestamps, in any order. */
  samples: readonly BlockTimestampSample[];
  /** Unix time in milliseconds at which the state was captured, when known. */
  capturedAtMs?: number;
}

/** Read-only view of block timestamp state; implementations must not submit extrinsics. */
export interface BlockTimeLatencyReader {
  /**
   * Timestamp state of subnet `netuid`, or `undefined` when the subnet does
   * not exist. Invoked with `HUB_NETUID` when the call names no netuid.
   */
  blockTimestamps(netuid: number): BlockTimeSampleSet | undefined;
}

export interface BlockTimeLatencyEstimatorDeps {
  reader: BlockTimeLatencyReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** Deterministic latency statistics over a window of inter-block intervals. */
export interface BlockTimeLatencyStats {
  /** Number of latency samples (intervals between consecutive timestamps). */
  sampleCount: number;
  /** Arithmetic mean latency, rounded to 6 decimals. */
  meanMs: number;
  /** Median latency (50th percentile), rounded to 6 decimals. */
  medianMs: number;
  /** 95th percentile latency, rounded to 6 decimals. */
  p95Ms: number;
  /** 99th percentile latency, rounded to 6 decimals. */
  p99Ms: number;
  /** Shortest latency. */
  minMs: number;
  /** Longest latency. */
  maxMs: number;
  /** Population standard deviation, rounded to 6 decimals. */
  stdDevMs: number;
  /** Median absolute deviation from the median, rounded to 6 decimals. */
  madMs: number;
  /** (max − min) / median; 0 when the median is 0. */
  jitterRatio: number;
  /** Least-squares slope of latency per sample in time order, in ms per block. */
  trendMsPerBlock: number;
}

/** Observed block cadence of the window. */
export interface BlockCadence {
  /** Last block number in the window, or null when no block numbers are available. */
  latestBlock: number | null;
  /** Latest timestamp in the window, in milliseconds. */
  latestTimestampMs: number;
  /** Expected timestamp of the next block, or null without `capturedAtMs` or a known cadence. */
  nextBlockAtMs: number | null;
  /** Blocks per second across the window; 0 when no time elapsed or no cadence is known. */
  blocksPerSecond: number;
  /** Mean seconds per block across the window; null when no cadence is known. */
  secondsPerBlock: number | null;
  /** `secondsPerBlock` relative to the 12-second Finney target; null when no cadence is known. */
  ratioToTarget: number | null;
}

export interface BlockTimeLatencyReport extends BlockTimeLatencyStats {
  /** Netuid the timestamps were read for. */
  netuid: number;
  /** Number of most recent block timestamps analysed; 0 for an empty state. */
  windowSize: number;
  /** Mean latency as a rate: 1000 / meanMs blocks per second; 0 when unavailable. */
  blocksPerSecond: number;
  /** Mean latency in seconds; 0 when there are no latency samples. */
  meanSeconds: number;
  /** Unit of every `*Ms` field. */
  unit: "ms";
  /** Observed cadence and next-block projection of the window. */
  cadence: BlockCadence;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

export interface BlockTimeLatencyEstimatorTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "block_time_latency_estimator",
  description:
    "Estimate block-time latency from injected block timestamps: deterministic mean, median and p95 " +
    "inter-block latency (ms) over a window of the most recent blocks, plus spread, trend and cadence. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: {
        type: "integer",
        minimum: 0,
        maximum: MAX_NETUID,
        description: "Subnet netuid whose block timestamps to read; defaults to the hub (0)",
      },
      windowSize: {
        type: "integer",
        minimum: 2,
        maximum: MAX_WINDOW_SIZE,
        default: DEFAULT_WINDOW_SIZE,
        description: "Number of most recent block timestamps to analyse (at least 2)",
      },
    },
    required: [],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_block_time_latency_estimator`. */
export const BLOCK_TIME_LATENCY_ESTIMATOR_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

/** Round to 6 decimals; `+ 0` turns `-0` into `0` for stable JSON. */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6 + 0;
}

/** `numerator / denominator` rounded to 6 decimals, or `fallback` when the denominator is 0. */
function safeRatio(numerator: number, denominator: number, fallback: number): number {
  return round6(denominator === 0 ? fallback : numerator / denominator);
}

function compareNumbers(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Read a required non-negative finite timestamp in milliseconds. */
function readTimestampMs(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative number of milliseconds, got ${String(value)}`);
  }
  if (value > MAX_TIMESTAMP_MS) {
    throw new RangeError(`${label} must be at most ${MAX_TIMESTAMP_MS}, got ${value}`);
  }
  return value;
}

/** Read an optional block number: any integer from 0 to the u32 maximum. */
function readBlockNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_BLOCK) {
    throw new RangeError(`${label} must be an integer between 0 and ${MAX_BLOCK}`);
  }
  return value;
}

/**
 * Percentile of an ascending array using linear interpolation between closest
 * ranks (the R-7 / NumPy / Excel default): rank = p/100 · (n − 1). Empty
 * arrays yield 0.
 */
export function percentileOf(ascending: readonly number[], percentile: number): number {
  if (ascending.length === 0) {
    return 0;
  }
  const rank = (percentile / 100) * (ascending.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const low = ascending[lower]!;
  const high = ascending[upper]!;
  return low + (high - low) * (rank - lower);
}

/**
 * Compute deterministic latency statistics for latency samples in milliseconds.
 * Pure; the input is not mutated.
 *
 * Percentiles use linear interpolation between closest ranks (R-7). Throws a
 * `RangeError` when the sample list is empty or exceeds `MAX_LATENCY_SAMPLES`,
 * or when any latency is negative, not finite or above `MAX_TIMESTAMP_MS`.
 */
export function computeBlockTimeLatencyStats(latenciesMs: readonly number[]): BlockTimeLatencyStats {
  if (!Array.isArray(latenciesMs)) {
    throw new TypeError("latenciesMs must be an array");
  }
  const values = Array.from(latenciesMs);
  if (values.length === 0) {
    throw new RangeError("block-time latency estimation needs at least one latency sample (2 block timestamps)");
  }
  if (values.length > MAX_LATENCY_SAMPLES) {
    throw new RangeError(`at most ${MAX_LATENCY_SAMPLES} latency samples can be analysed, got ${values.length}`);
  }
  values.forEach((value, i) => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new RangeError(
        `latenciesMs[${i}] must be a finite non-negative number of milliseconds, got ${String(value)}`,
      );
    }
    if (value > MAX_TIMESTAMP_MS) {
      throw new RangeError(`latenciesMs[${i}] must be at most ${MAX_TIMESTAMP_MS}, got ${value}`);
    }
  });

  // `values` keeps time order for the trend; `sorted` is only for ranks.
  const sorted = [...values].sort(compareNumbers);
  const n = sorted.length;
  const mean = sorted.reduce((sum, x) => sum + x, 0) / n;
  const variance = sorted.reduce((sum, x) => sum + (x - mean) ** 2, 0) / n;
  const median = percentileOf(sorted, 50);
  const deviations = values.map((x) => Math.abs(x - median)).sort(compareNumbers);

  // Least-squares slope of latency (y) on sample index (x = 0..n-1, time order).
  const meanIndex = (n - 1) / 2;
  let covariance = 0;
  let indexVariance = 0;
  values.forEach((x, i) => {
    const dx = i - meanIndex;
    covariance += dx * (x - mean);
    indexVariance += dx * dx;
  });

  return {
    sampleCount: n,
    meanMs: round6(mean),
    medianMs: round6(median),
    p95Ms: round6(percentileOf(sorted, TAIL_PERCENTILE)),
    p99Ms: round6(percentileOf(sorted, 99)),
    minMs: round6(sorted[0]!),
    maxMs: round6(sorted[n - 1]!),
    stdDevMs: round6(Math.sqrt(variance)),
    madMs: round6(percentileOf(deviations, 50)),
    jitterRatio: safeRatio(sorted[n - 1]! - sorted[0]!, median, 0),
    trendMsPerBlock: round6(indexVariance === 0 ? 0 : covariance / indexVariance),
  };
}

/** A validated sample with its original position, giving a total order. */
export interface OrderedBlockSample {
  timestampMs: number;
  blockNumber: number | undefined;
  index: number;
}

function compareSamples(a: OrderedBlockSample, b: OrderedBlockSample): number {
  return (
    a.timestampMs - b.timestampMs ||
    (a.blockNumber ?? 0) - (b.blockNumber ?? 0) ||
    a.index - b.index
  );
}

/** Result of ordering timestamps and cutting them down to a window. */
export interface OrderedBlockWindow {
  /** The most recent timestamps, in ascending time order. */
  window: OrderedBlockSample[];
  /** Samples dropped from the front because they fall before the window. */
  dropped: number;
}

/**
 * Validate samples, sort them by timestamp (then block number, then input
 * position) and keep the most recent `windowSize` timestamps.
 *
 * Throws a `TypeError` for non-object samples and a `RangeError` for invalid
 * timestamps or block numbers, a non-positive `windowSize`, or a first-to-last
 * span above `MAX_TIMESTAMP_MS`.
 */
export function orderBlockTimeSamples(
  samples: readonly BlockTimestampSample[],
  windowSize: number = DEFAULT_WINDOW_SIZE,
): OrderedBlockWindow {
  if (!Array.isArray(samples)) {
    throw new TypeError("samples must be an array");
  }
  if (!Number.isInteger(windowSize) || windowSize <= 0) {
    throw new RangeError(`block windowSize must be a positive integer, got ${String(windowSize)}`);
  }

  const ordered: OrderedBlockSample[] = samples.map((sample, index) => {
    if (!isRecord(sample)) {
      throw new TypeError(`samples[${index}] must be an object with a timestampMs field`);
    }
    return {
      timestampMs: readTimestampMs(sample.timestampMs, `samples[${index}].timestampMs`),
      blockNumber: readBlockNumber(sample.blockNumber, `samples[${index}].blockNumber`),
      index,
    };
  });
  ordered.sort(compareSamples);

  if (ordered.length > 0) {
    const span = ordered[ordered.length - 1]!.timestampMs - ordered[0]!.timestampMs;
    if (span > MAX_TIMESTAMP_MS) {
      throw new RangeError(
        `block timestamps span ${span}ms, above the ${MAX_TIMESTAMP_MS}ms limit for exact latency estimates`,
      );
    }
  }

  const start = Math.max(0, ordered.length - windowSize);
  return { window: ordered.slice(start), dropped: start };
}

/**
 * Observed block cadence of an ordered window: the mean latency and block rate
 * across the window, taken over every consecutive timestamp pair (steps that
 * repeat a block number or a timestamp contribute zero latency), and the
 * expected timestamp of the next block once the state's capture time is known.
 *
 * A window with no elapsed time reports no rate. A single timestamp projects
 * the next block with the 12-second Finney target. Throws a `RangeError` for
 * an empty window.
 */
export function computeBlockCadence(window: readonly OrderedBlockSample[], capturedAtMs?: number): BlockCadence {
  if (window.length === 0) {
    throw new RangeError("block cadence needs at least one block timestamp");
  }
  const first = window[0]!;
  const last = window[window.length - 1]!;
  const steps = window.length - 1;
  const elapsedMs = last.timestampMs - first.timestampMs;
  const latencyMs = steps > 0 && elapsedMs > 0 ? elapsedMs / steps : undefined;
  const projectionMs = window.length === 1 ? TARGET_BLOCK_TIME_MS : latencyMs;

  return {
    latestBlock: window.every((s) => s.blockNumber === undefined) ? null : (last.blockNumber ?? null),
    latestTimestampMs: last.timestampMs,
    nextBlockAtMs:
      projectionMs === undefined || capturedAtMs === undefined ? null : round6(last.timestampMs + projectionMs),
    blocksPerSecond: latencyMs === undefined ? 0 : round6(1000 / latencyMs),
    secondsPerBlock: latencyMs === undefined ? null : round6(latencyMs / 1000),
    ratioToTarget: latencyMs === undefined ? null : round6(latencyMs / TARGET_BLOCK_TIME_MS),
  };
}

const ZERO_CADENCE: BlockCadence = {
  latestBlock: null,
  latestTimestampMs: 0,
  nextBlockAtMs: null,
  blocksPerSecond: 0,
  secondsPerBlock: null,
  ratioToTarget: null,
};

const EMPTY_STATS: BlockTimeLatencyStats = {
  sampleCount: 0,
  meanMs: 0,
  medianMs: 0,
  p95Ms: 0,
  p99Ms: 0,
  minMs: 0,
  maxMs: 0,
  stdDevMs: 0,
  madMs: 0,
  jitterRatio: 0,
  trendMsPerBlock: 0,
};

function summarize(report: Omit<BlockTimeLatencyReport, "summary">): string {
  if (report.sampleCount === 0) {
    return (
      `SN${report.netuid} block-time latency: ${report.windowSize} timestamp(s), ` +
      "no inter-block intervals to estimate"
    );
  }
  return (
    `SN${report.netuid} block-time latency over ${report.sampleCount} interval(s) ` +
    `(last ${report.windowSize} blocks): mean ${report.meanMs}ms, median ${report.medianMs}ms, ` +
    `p95 ${report.p95Ms}ms, p99 ${report.p99Ms}ms, stdDev ${report.stdDevMs}ms; ` +
    `${report.blocksPerSecond} blocks/s`
  );
}

/** Build the report for an already-ordered window. */
function reportForWindow(
  netuid: number,
  window: readonly OrderedBlockSample[],
  capturedAtMs: number | undefined,
): BlockTimeLatencyReport {
  const latenciesMs: number[] = [];
  for (let i = 1; i < window.length; i += 1) {
    latenciesMs.push(window[i]!.timestampMs - window[i - 1]!.timestampMs);
  }
  const stats = latenciesMs.length === 0 ? EMPTY_STATS : computeBlockTimeLatencyStats(latenciesMs);
  const body: Omit<BlockTimeLatencyReport, "summary"> = {
    netuid,
    windowSize: window.length,
    ...stats,
    blocksPerSecond: stats.sampleCount === 0 ? 0 : safeRatio(1000, stats.meanMs, 0),
    meanSeconds: round6(stats.meanMs / 1000),
    unit: "ms",
    cadence: window.length === 0 ? ZERO_CADENCE : computeBlockCadence(window, capturedAtMs),
  };
  // Round-trip through JSON so field order follows the declaration of the
  // report type and repeated calls serialise byte-identically.
  return JSON.parse(JSON.stringify({ ...body, summary: summarize(body) })) as BlockTimeLatencyReport;
}

/** Validate timestamp state and return its ordered samples and capture time. */
function readState(
  state: BlockTimeSampleSet | undefined | null,
  windowSize: number,
  label: string,
): { window: OrderedBlockSample[]; capturedAtMs: number | undefined } {
  if (!isRecord(state) || !Array.isArray(state.samples)) {
    throw new TypeError(`${label} must have a samples array`);
  }
  const capturedAtMs =
    state.capturedAtMs === undefined
      ? undefined
      : readTimestampMs(state.capturedAtMs, `${label}.capturedAtMs`);
  const { window } = orderBlockTimeSamples(state.samples as readonly BlockTimestampSample[], windowSize);
  return { window, capturedAtMs };
}

/**
 * Estimate block-time latency statistics from injected timestamp state. Pure
 * and deterministic; the state and its samples are not mutated.
 *
 * Every supplied sample is used: latency samples are the timestamp gaps
 * between consecutive samples in time order. A state with fewer than two
 * timestamps yields zeroed statistics with `sampleCount` 0.
 *
 * Throws a `TypeError` for a missing or malformed state and a `RangeError` for
 * invalid timestamps, block numbers or capture times.
 */
export function estimateBlockTimeLatency(state: BlockTimeSampleSet | undefined | null): BlockTimeLatencyReport {
  const { window, capturedAtMs } = readState(state, Number.MAX_SAFE_INTEGER, "block-time latency state");
  return reportForWindow(HUB_NETUID, window, capturedAtMs);
}

function readNetuidArg(args: Args): number {
  const { netuid } = args;
  if (netuid === undefined) {
    return HUB_NETUID;
  }
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function readWindowSizeArg(args: Args): number {
  const { windowSize = DEFAULT_WINDOW_SIZE } = args;
  if (
    typeof windowSize !== "number" ||
    !Number.isInteger(windowSize) ||
    windowSize < 2 ||
    windowSize > MAX_WINDOW_SIZE
  ) {
    throw new RangeError(`windowSize must be an integer between 2 and ${MAX_WINDOW_SIZE}`);
  }
  return windowSize;
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${BLOCK_TIME_LATENCY_ESTIMATOR_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}"; ${BLOCK_TIME_LATENCY_ESTIMATOR_TOOL} is read-only`);
    }
  }
}

/**
 * Build the tool definition and its `tools/call` handler.
 *
 * The handler rejects extrinsic-style and unknown arguments, validates `netuid`
 * and `windowSize`, asks the guard to approve a non-mutating call, then reads
 * the timestamp state and estimates latency over the most recent `windowSize`
 * timestamps. Failures are thrown so `handleMcpRequest` reports them as tool
 * errors.
 */
export function buildBlockTimeLatencyEstimatorTool(
  deps: BlockTimeLatencyEstimatorDeps,
): BlockTimeLatencyEstimatorTool {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): BlockTimeLatencyReport => {
    assertReadOnlyArgs(args);
    const netuid = readNetuidArg(args);
    const windowSize = readWindowSizeArg(args);
    const decision = guard.check({
      toolName: BLOCK_TIME_LATENCY_ESTIMATOR_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const state = reader.blockTimestamps(netuid);
    if (state === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    const { window, capturedAtMs } = readState(state, windowSize, `block timestamp state of subnet ${netuid}`);
    return reportForWindow(netuid, window, capturedAtMs);
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [BLOCK_TIME_LATENCY_ESTIMATOR_TOOL]: handler } };
}
