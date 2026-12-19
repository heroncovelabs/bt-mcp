/**
 * Read-only MCP tool `sn0_subnet_burn_rate_summary`.
 *
 * Summarizes how fast each subnet burns TAO: the burned amount per block
 * (total, recent and trailing rolling-window averages) and how the burn rate
 * moved from one rolling window to the next (`delta`). Records are injected
 * from outside (`summarizeSubnetBurnRate(records)`), so the summary depends
 * only on its input and is fully deterministic plain JSON.
 *
 * Burn amounts are non-negative integer rao held as `bigint` and emitted as
 * decimal strings, so totals and averages stay exact beyond the float-safe
 * range. Averages, deltas and per-block rates are integer rao: a fraction of
 * a rao is rounded half-up, i.e. `floor((2 * numerator + denominator) /
 * (2 * denominator))`. No clock, no network and no state are read: the tool
 * only shapes the records it is given.
 */

import { formatRaoToTao } from "./formatters.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_burn_rate_summary`. */
export const SUBNET_BURN_RATE_SUMMARY_TOOL_NAME = "subnet_burn_rate_summary";
export const SUBNET_BURN_RATE_SUMMARY_QUALIFIED_NAME = qualifyToolName(
  HUB_NETUID,
  SUBNET_BURN_RATE_SUMMARY_TOOL_NAME,
);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;

/** Blocks per day at Finney's 12 second block time. */
export const BLOCKS_PER_DAY = 7_200;
/** Blocks in a rolling window: one day, the default `windowBlocks`. */
export const ROLLING_WINDOW_BLOCKS = BLOCKS_PER_DAY;
/** The short rolling window spans one hour. */
export const SHORT_ROLLING_WINDOW_BLOCKS = 300;

/** Rao per TAO and rao per milli-TAO, for rounding a per-day burn to TAO at 3 decimals. */
const TAO_PER_DAY_SCALE_RAO = 1_000_000_000n;
const MILLI_SCALE = 1_000n;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["records", "windowBlocks"]);

/** One injected burn observation: `burnRao` burned in subnet `netuid` at `block`. */
export interface BurnRecord {
  netuid: number;
  block: number;
  /** Non-negative integer rao burned at `block`. */
  burnRao: bigint;
}

/** Rolling-window length, in blocks, named on one summary. */
export interface BurnRateSummaryOptions {
  /** Blocks covered by the rolling average and its delta; defaults to {@link ROLLING_WINDOW_BLOCKS}. */
  windowBlocks?: number;
}

/**
 * Optional read-only source of burn records. Passed to
 * {@link buildSubnetBurnRateSummaryTool}, it replaces the `records` tool
 * argument, so a host can wire the tool straight to its own store.
 */
export interface BurnRecordSource {
  /** Burn records in any order; each is validated like an injected record. */
  burnRecords(): readonly BurnRecord[];
}

/** Dependencies of {@link buildSubnetBurnRateSummaryTool}. Omit it to take records from the tool call. */
export interface SubnetBurnRateSummaryToolDeps {
  records?: BurnRecordSource;
}

function readNetuid(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_NETUID) {
    throw new RangeError(`${field} must be an integer between 0 and ${MAX_NETUID}, got ${String(value)}`);
  }
  return value;
}

function readBlock(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new RangeError(`${field} must be a non-negative integer, got ${String(value)}`);
  }
  return value as number;
}

function readBurn(value: unknown, field: string): bigint {
  if (typeof value !== "bigint" || value < 0n) {
    throw new RangeError(`${field} must be a non-negative bigint rao amount, got ${String(value)}`);
  }
  return value;
}

/** Validated, normalized copy of one record: integers and rao only, never the caller's objects. */
interface BurnSample {
  netuid: number;
  block: number;
  burnRao: bigint;
}

function readSample(record: unknown, index: number): BurnSample {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError(`records[${index}] must be a burn record object`);
  }
  const { netuid, block, burnRao } = record as Record<string, unknown>;
  return {
    netuid: readNetuid(netuid, `records[${index}].netuid`),
    block: readBlock(block, `records[${index}].block`),
    burnRao: readBurn(burnRao, `records[${index}].burnRao`),
  };
}

function readWindowBlocks(windowBlocks: unknown): number {
  if (!Number.isSafeInteger(windowBlocks) || (windowBlocks as number) < 1) {
    throw new RangeError(
      `windowBlocks must be a positive integer, got ${String(windowBlocks)}`,
    );
  }
  return windowBlocks as number;
}

/** Burn rate of one subnet, as decimal strings (rao) and TAO per day. */
export interface SubnetBurnRateSummary {
  netuid: number;
  /** Burn records of the subnet. */
  sampleCount: number;
  firstBlock: number;
  latestBlock: number;
  /** Blocks between the first and latest record, or `0` for a single record. */
  blockSpan: number;
  /** Sum of every burn in the subnet. */
  totalBurnedRao: string;
  /**
   * Burned per block across the whole series: `totalBurnedRao / blockSpan`,
   * rounded half-up. A series with a single record at one block divides by 1,
   * so its burn is its own per-block rate.
   */
  burnedPerBlockRao: string;
  /** Burned per block over the `windowBlocks` ending at `latestBlock`. */
  rollingAverageRao: string;
  /** Records inside the rolling window. */
  rollingWindowSamples: number;
  /** Burned per block over the `shortWindowBlocks` ending at `latestBlock`. */
  shortRollingAverageRao: string;
  /** Records inside the short rolling window. */
  shortWindowSamples: number;
  /**
   * `rollingAverageRao - previousRollingAverageRao`: change of the rolling
   * average from the window ending one window earlier to the latest window,
   * a negative amount when the burn rate slows. `null` when the previous
   * window holds no records.
   */
  rollingAverageDeltaRao: string | null;
  /** Rolling average as a percentage of the previous one, truncated to 2 decimals; `null` when undefined. */
  rollingAverageChangePercent: number | null;
  /** Latest window average burn in TAO per day (7,200 blocks), rounded half-up to 3 decimals. */
  rollingAverageTaoPerDay: number;
}

export interface SubnetBurnRateSummaryReport {
  /** Rolling-window length in blocks used for `rollingAverageRao` and `rollingAverageDeltaRao`. */
  windowBlocks: number;
  shortWindowBlocks: number;
  /** Subnets in ascending netuid order. */
  subnets: SubnetBurnRateSummary[];
  /** Sum of the burns inside the latest `windowBlocks` over all subnets. */
  totalRollingBurnRao: string;
  /** Subnets whose latest rolling window burns more than the previous one (delta > 0). */
  accelerating: number;
  /** Subnets whose latest rolling window burns less than the previous one (delta < 0). */
  decelerating: number;
  /** Subnets without a previous window to compare against (`rollingAverageDeltaRao === null`). */
  unknownDelta: number;
  /** Netuid with the largest rolling average delta (ties by ascending netuid), or `null` when none is non-zero. */
  fastestAccelerating: number | null;
  networkTotalBurnedRao: string;
  /**
   * Network burn per block over the span from the earliest to the latest block
   * of any subnet, rounded half-up; `null` only when there are no records.
   */
  networkBurnedPerBlockRao: string | null;
  /**
   * Netuid whose latest `windowBlocks` average burn is highest (ties by
   * ascending netuid), or `null` when there are no records.
   */
  highestBurnRate: number | null;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

type Args = Record<string, unknown>;

/** Sum of the burns of `samples`, which are already in ascending block order. */
function sumBurns(samples: readonly BurnSample[]): bigint {
  return samples.reduce((sum, sample) => sum + sample.burnRao, 0n);
}

/** Round `numerator / denominator` to the nearest integer, halves up; `denominator` is positive. */
function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator);
}

/** `numerator / denominator` truncated to 2 decimals, as a number. */
function percentTruncated(numerator: bigint, denominator: bigint): number {
  return Number((numerator * 10_000n) / denominator) / 100;
}

/** Summary of one subnet plus the sum of the burns inside its latest rolling window. */
interface SubnetSummaryWithWindow {
  summary: SubnetBurnRateSummary;
  windowBurnRao: bigint;
}

/**
 * Summarize the burn rate of one subnet.
 *
 * `samples` holds the subnet's valid records sorted by ascending block and is
 * never empty: every subnet in the report comes from at least one record.
 */
function summarizeSubnet(netuid: number, samples: readonly BurnSample[], windowBlocks: number): SubnetSummaryWithWindow {
  const first = samples[0];
  const latest = samples[samples.length - 1];
  if (first === undefined || latest === undefined) {
    throw new RangeError(`no burn records for subnet ${netuid}`);
  }

  const total = sumBurns(samples);
  const span = latest.block - first.block;
  // The per-block rate divides by the block span; a single record spans 0 blocks and divides by 1.
  const burnedPerBlock = roundHalfUp(total, BigInt(span) || 1n);

  // A window ending at `end` covers blocks `(end - windowBlocks, end]`, so the
  // previous window covers `(end - 2 * windowBlocks, end - windowBlocks]` and
  // the short window `(end - shortWindowBlocks, end]`. All three are suffixes
  // of the block-ordered list and are located by binary search.
  const currentStart = latest.block - windowBlocks;
  const previousStart = currentStart - windowBlocks;
  const shortStart = latest.block - SHORT_ROLLING_WINDOW_BLOCKS;
  const blocks = samples.map((sample) => sample.block);
  const firstAfter = (start: number): number => {
    let low = 0;
    let high = samples.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (blocks[mid] > start) high = mid;
      else low = mid + 1;
    }
    return low;
  };

  const currentIndex = firstAfter(currentStart);
  const current = samples.slice(currentIndex);
  const currentSum = sumBurns(current);
  const rollingAverage = roundHalfUp(currentSum, BigInt(current.length));

  const previousIndex = firstAfter(previousStart);
  const previous = samples.slice(previousIndex, currentIndex);
  const previousAverage = previous.length === 0 ? null : roundHalfUp(sumBurns(previous), BigInt(previous.length));

  const short = samples.slice(firstAfter(shortStart));

  return {
    summary: {
      netuid,
      sampleCount: samples.length,
      firstBlock: first.block,
      latestBlock: latest.block,
      blockSpan: span,
      totalBurnedRao: total.toString(),
      burnedPerBlockRao: burnedPerBlock.toString(),
      rollingAverageRao: rollingAverage.toString(),
      rollingWindowSamples: current.length,
      shortRollingAverageRao: roundHalfUp(sumBurns(short), BigInt(short.length)).toString(),
      shortWindowSamples: short.length,
      rollingAverageDeltaRao: previousAverage === null ? null : (rollingAverage - previousAverage).toString(),
      rollingAverageChangePercent:
        previousAverage === null || previousAverage === 0n ? null : percentTruncated(rollingAverage, previousAverage),
      rollingAverageTaoPerDay: rollingAverageToTaoPerDay(rollingAverage),
    },
    windowBurnRao: currentSum,
  };
}

/** Convert a per-block burn to TAO per day, rounded half-up to 3 decimals; `+ 0` normalizes `-0`. */
function rollingAverageToTaoPerDay(burnRao: bigint): number {
  // burnRao/block * 7,200 blocks/day = taoRao/day; in milli-TAO/day that is taoRao/day * 1,000 / 10^9.
  const milliTaoPerDay = roundHalfUp(burnRao * BigInt(BLOCKS_PER_DAY) * MILLI_SCALE, TAO_PER_DAY_SCALE_RAO);
  return Number(milliTaoPerDay) / Number(MILLI_SCALE) + 0;
}

/** Average burn over blocks `(end - windowBlocks, end]`, or `null` when no record falls inside. */
function averageOverTrailingWindow(samples: readonly BurnSample[], end: number, windowBlocks: number): bigint | null {
  const start = end - windowBlocks;
  let sum = 0n;
  let count = 0;
  for (let i = samples.length - 1; i >= 0 && samples[i].block > start; i--) {
    sum += samples[i].burnRao;
    count += 1;
  }
  return count === 0 ? null : roundHalfUp(sum, BigInt(count));
}

function findFastestAccelerating(subnets: readonly SubnetBurnRateSummary[]): number | null {
  let best: SubnetBurnRateSummary | null = null;
  for (const subnet of subnets) {
    const delta = BigInt(subnet.rollingAverageDeltaRao ?? "0");
    if (delta === 0n) continue;
    const bestDelta = BigInt(best?.rollingAverageDeltaRao ?? "0");
    // Subnets are in ascending netuid order, so a tie keeps the earlier netuid.
    if (best === null || delta > bestDelta) {
      best = subnet;
    }
  }
  return best?.netuid ?? null;
}

/** Signed decimal string of a rao delta: `+` for a rise or flat, `-` for a fall (never `+-`). */
function formatDeltaRao(delta: bigint): string {
  const magnitude = delta < 0n ? -delta : delta;
  return `${delta < 0n ? "-" : "+"}${magnitude}`;
}

function summarize(report: Omit<SubnetBurnRateSummaryReport, "summary">): string {
  const prefix =
    `Burn rate summary of ${report.subnets.length} subnets over ${report.windowBlocks}-block windows: ` +
    `total burned ${formatRaoToTao(report.networkTotalBurnedRao)} TAO, ` +
    `${report.accelerating} accelerating, ${report.decelerating} decelerating, ${report.unknownDelta} unknown`;
  const mover =
    report.fastestAccelerating === null
      ? null
      : report.subnets.find((subnet) => subnet.netuid === report.fastestAccelerating) ?? null;
  if (mover === null) {
    return `${prefix}; no subnet accelerated`;
  }
  return (
    `${prefix}; fastest accelerating SN${mover.netuid} ` +
    `(${formatDeltaRao(BigInt(mover.rollingAverageDeltaRao ?? "0"))} rao/block)`
  );
}

/**
 * Summarize the burn rate of every subnet in `records`: burned per block
 * (total and rolling-window averages) and the rolling-average delta against
 * the window one window earlier. Pure and deterministic: `records` is read
 * once and never mutated, and subnets are reported in ascending netuid order.
 *
 * The rolling average and its delta cover the `windowBlocks` ending at each
 * subnet's latest record (`(latestBlock - windowBlocks, latestBlock]`), so the
 * latest block counts in the latest window and the previous window ends right
 * before it. Averages and deltas are integer rao rounded half-up.
 *
 * @throws RangeError for invalid netuids, blocks, burn amounts or window size,
 *   two records of one subnet at the same block, and TypeError for records that
 *   are not objects.
 */
export function summarizeSubnetBurnRate(
  records: readonly BurnRecord[],
  options: BurnRateSummaryOptions = {},
): SubnetBurnRateSummaryReport {
  if (!Array.isArray(records)) {
    throw new TypeError("summarizeSubnetBurnRate: records must be an array");
  }
  const windowBlocks = readWindowBlocks(options.windowBlocks ?? ROLLING_WINDOW_BLOCKS);

  const byNetuid = new Map<number, BurnSample[]>();
  records.forEach((record, index) => {
    const sample = readSample(record, index);
    const samples = byNetuid.get(sample.netuid);
    if (samples === undefined) {
      byNetuid.set(sample.netuid, [sample]);
    } else {
      samples.push(sample);
    }
  });

  const sorted = [...byNetuid.entries()].sort(([a], [b]) => a - b);
  for (const [netuid, samples] of sorted) {
    samples.sort((a, b) => a.block - b.block);
    for (let i = 1; i < samples.length; i++) {
      if (samples[i].block === samples[i - 1].block) {
        throw new RangeError(
          `subnet ${netuid} has more than one burn record at block ${samples[i].block}`,
        );
      }
    }
  }

  const summarized = sorted.map(([netuid, samples]) => summarizeSubnet(netuid, samples, windowBlocks));
  const subnets = summarized.map(({ summary }) => summary);

  let totalRollingBurnRao = 0n;
  let networkTotalBurnedRao = 0n;
  for (const { summary, windowBurnRao } of summarized) {
    totalRollingBurnRao += windowBurnRao;
    networkTotalBurnedRao += BigInt(summary.totalBurnedRao);
  }

  let accelerating = 0;
  let decelerating = 0;
  let unknownDelta = 0;
  for (const subnet of subnets) {
    const delta = subnet.rollingAverageDeltaRao;
    if (delta === null) unknownDelta += 1;
    else if (BigInt(delta) > 0n) accelerating += 1;
    else if (BigInt(delta) < 0n) decelerating += 1;
  }

  let highestRate: { netuid: number; rate: bigint } | null = null;
  for (const [netuid, samples] of sorted) {
    const rate = averageOverTrailingWindow(samples, samples[samples.length - 1].block, windowBlocks);
    if (rate === null) continue;
    if (highestRate === null || rate > highestRate.rate) {
      highestRate = { netuid, rate };
    }
  }

  // The network span runs from the earliest block to the latest block across every subnet.
  let networkFirstBlock: number | undefined;
  let networkLatestBlock: number | undefined;
  for (const [, samples] of sorted) {
    const first = samples[0]?.block;
    const latest = samples[samples.length - 1]?.block;
    if (first !== undefined && (networkFirstBlock === undefined || first < networkFirstBlock)) {
      networkFirstBlock = first;
    }
    if (latest !== undefined && (networkLatestBlock === undefined || latest > networkLatestBlock)) {
      networkLatestBlock = latest;
    }
  }
  // An empty report has no span to divide by; a span of 0 blocks divides by 1, like a single record.
  const networkPerBlock =
    networkFirstBlock === undefined || networkLatestBlock === undefined
      ? null
      : roundHalfUp(networkTotalBurnedRao, BigInt(networkLatestBlock - networkFirstBlock) || 1n);

  const report = {
    windowBlocks,
    shortWindowBlocks: SHORT_ROLLING_WINDOW_BLOCKS,
    subnets,
    totalRollingBurnRao: totalRollingBurnRao.toString(),
    accelerating,
    decelerating,
    unknownDelta,
    fastestAccelerating: findFastestAccelerating(subnets),
    networkTotalBurnedRao: networkTotalBurnedRao.toString(),
    networkBurnedPerBlockRao: networkPerBlock === null ? null : networkPerBlock.toString(),
    highestBurnRate: highestRate === null ? null : highestRate.netuid,
  };
  return { ...report, summary: summarize(report) };
}

function readRecordsArg(args: Args): readonly BurnRecord[] {
  const { records } = args;
  if (!Array.isArray(records)) {
    throw new TypeError("records must be an array of burn records");
  }
  return records as readonly BurnRecord[];
}

function readWindowBlocksArg(args: Args): number {
  const { windowBlocks } = args;
  // An omitted or undefined `windowBlocks` takes the one-day default; any other non-number is rejected.
  if (windowBlocks === undefined) {
    return ROLLING_WINDOW_BLOCKS;
  }
  if (typeof windowBlocks !== "number") {
    throw new RangeError(`windowBlocks must be a positive integer, got ${typeof windowBlocks}`);
  }
  return readWindowBlocks(windowBlocks);
}

/**
 * Registry entry for the tool, qualified under the hub netuid.
 *
 * `recordsFromSource` (set by {@link buildSubnetBurnRateSummaryTool} when a
 * {@link BurnRecordSource} is injected) drops the `records` argument from the
 * schema, so the published schema matches what the handler accepts.
 */
export function subnetBurnRateSummaryToolDefinition(recordsFromSource = false): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: SUBNET_BURN_RATE_SUMMARY_TOOL_NAME,
          description:
            "Read-only subnet burn rate summary from injected burn records: burned per block, " +
            "7,200-block rolling average and its delta, short rolling average, and the highest " +
            "burning subnet. Accepts `{ records: [{ netuid, block, burnRao }], windowBlocks? }` " +
            "as arguments; a host may supply the records from an injected source instead.",
          inputSchema: {
            type: "object",
            properties: {
              ...(recordsFromSource
                ? {}
                : {
                    records: {
                      type: "array",
                      description:
                        "Burn records as { netuid, block, burnRao } objects, where burnRao is a non-negative " +
                        "bigint rao amount and (netuid, block) pairs are unique",
                      items: {
                        type: "object",
                        properties: {
                          netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
                          block: { type: "integer", minimum: 0, description: "Block the burn was observed at" },
                          burnRao: { type: "integer", minimum: 0, description: "Rao burned at the block" },
                        },
                        required: ["netuid", "block", "burnRao"],
                        additionalProperties: false,
                      },
                    },
                  }),
              windowBlocks: {
                type: "integer",
                minimum: 1,
                description: `Rolling window length in blocks; defaults to ${ROLLING_WINDOW_BLOCKS} (one day)`,
              },
            },
            required: recordsFromSource ? [] : ["records"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `sn0_subnet_burn_rate_summary` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler is strictly read-only and returns its summary synchronously:
 * - without `deps.records`, it accepts only `records` and `windowBlocks`,
 *   passes them to {@link summarizeSubnetBurnRate}, and rejects every other
 *   argument, including `submit`, before doing any work;
 * - with `deps.records`, the burn records come from the injected source and
 *   the call accepts only `windowBlocks` (still rejecting every other key).
 *
 * It reads no clock, chain or state and mutates nothing. Failures are thrown
 * so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetBurnRateSummaryTool(deps: SubnetBurnRateSummaryToolDeps = {}): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const source = deps.records;
  const allowedArgs: ReadonlySet<string> =
    source === undefined ? ALLOWED_ARGS : new Set(["windowBlocks"]);

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!allowedArgs.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${SUBNET_BURN_RATE_SUMMARY_QUALIFIED_NAME} is read-only`);
      }
    }
    const records = source === undefined ? readRecordsArg(args) : source.burnRecords();
    const windowBlocks = readWindowBlocksArg(args);
    return summarizeSubnetBurnRate(records, { windowBlocks });
  };

  return {
    definition: subnetBurnRateSummaryToolDefinition(source !== undefined),
    handlers: { [SUBNET_BURN_RATE_SUMMARY_QUALIFIED_NAME]: handler },
  };
}
