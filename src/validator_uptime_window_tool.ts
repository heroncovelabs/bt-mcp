/**
 * Read-only `sn0_validator_uptime_window` tool.
 *
 * Summarises validator uptime over a requested block window from injected
 * heartbeat records. Every output is a deterministic plain JSON value:
 * - coverage: the covered window is `[startBlock, endBlock]` (inclusive);
 *   omitted bounds default to the observed heartbeats (`startBlock` to the
 *   earliest, `endBlock` to the latest, block 0 when there is none). A
 *   heartbeat at block `B` covers `B` through `B + expectedInterval - 1`
 *   clipped to the covered window. `expectedInterval` is the explicit
 *   `expectedInterval` option, otherwise the smallest gap between consecutive
 *   heartbeats, otherwise `tempo + 1`;
 * - uptime: `uptimeRatio` is the share of blocks in the covered window that a
 *   heartbeat covers, rounded to 6 decimals;
 * - longest gap: the largest run of consecutive uncovered blocks, with its
 *   bounds and whether it reaches the end of the window;
 * - missed epochs: the epoch windows of a deterministic schedule that hold no
 *   heartbeat at all. `tempo` defaults to 1 (one epoch per block); `tempo > 1`
 *   uses the Finney epoch schedule of `netuid`.
 *
 * Heartbeats come from an injected `HeartbeatReader`, time from an injected
 * clock, and calls pass the `CallGuard` as non-mutating requests. Nothing is
 * written, signed, or submitted.
 */

import { computeFinneyEpoch } from "./epoch_math.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Largest block number representable on chain (u32). */
const MAX_BLOCK = 0xffff_ffff;
/** Largest valid Bittensor netuid and tempo (u16). */
const MAX_U16 = 65_535;
/** Above this many epoch windows, missed epochs are estimated instead of enumerated. */
const MAX_ENUMERATED_EPOCHS = 100_000;
/** Bittensor's target block time. */
const DEFAULT_BLOCK_TIME_MS = 12_000;
/** On-time threshold: a validator uncovered for more than 1% of its window is flagged. */
const DEFAULT_MIN_UPTIME_RATIO = 0.99;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "setWeights",
  "sign",
  "signature",
  "submit",
];

/** One heartbeat observed from a validator at a chain block. */
export interface ValidatorHeartbeat {
  block: number;
  /** Optional validator identity; records are summarised together regardless. */
  hotkey?: string;
}

/** Requested block window; both bounds are inclusive u32 block numbers. */
export interface UptimeWindow {
  startBlock: number;
  endBlock: number;
}

/** Validated window after defaults have been applied. */
export interface ResolvedUptimeWindow {
  startBlock: number;
  endBlock: number;
  windowBlocks: number;
}

export interface UptimeThresholds {
  /** Uptime ratio below which `low_uptime` is flagged. */
  minUptimeRatio: number;
  /** Block time used to convert durations. */
  blockTimeMs: number;
}

export interface ValidatorUptimeSummaryOptions {
  /** Expected blocks between heartbeats; inferred from consecutive records when omitted. */
  expectedInterval?: number;
  /** Epoch length in blocks; 1 (one epoch per block) when omitted. */
  tempo?: number;
  /** Subnet whose epoch phase is used when `tempo > 1`; 0 when omitted. */
  netuid?: number;
  /** Milliseconds per block; 12000 when omitted. */
  blockTimeMs?: number;
  /** Uptime ratio below which `low_uptime` is flagged; 0.99 when omitted. */
  minUptimeRatio?: number;
}

export type UptimeFlag = "no_heartbeats" | "low_uptime" | "missed_epochs" | "offs_interval";

/** A maximal run of consecutive blocks in the covered window without coverage. */
export interface UptimeGap {
  startBlock: number;
  endBlock: number;
  /** Number of blocks in the gap: `endBlock - startBlock + 1`. */
  lengthBlocks: number;
  /** Blocks from the end of the gap to the end of the covered window; 0 for a trailing gap. */
  blocksUntilWindowEnd: number;
  /** Whether the gap reaches the last block of the covered window. */
  open: boolean;
}

/** Structural summary of the missed epochs of the schedule. */
export interface MissedEpochsSummary {
  tempo: number;
  /** Blocks per epoch: `tempo + 1`, Bittensor's epoch period even for `tempo` 1. */
  epochBlocks: number;
  /** Epoch windows that overlap the covered window. */
  epochWindows: number;
  /** Epoch windows overlapping the covered window that hold no heartbeat at all. */
  missedCount: number;
  /** Covered blocks per epoch window: `round6(coveredBlocks / epochWindows)`. */
  coveredBlocksPerEpoch: number;
  /** Longest run of consecutive missed epoch windows that lie fully inside the covered window. */
  longestMissedRun: number;
  /** `round6((coveredBlocks / epochBlocks) / epochWindows)`, or `null` without epoch windows. */
  expectedUptimeRatio: number | null;
  /** Whether the epoch statistics were estimated instead of enumerated. */
  estimated: boolean;
}

export interface ValidatorUptimeWindowSummary {
  status: "ok" | "warn";
  startBlock: number;
  endBlock: number;
  windowBlocks: number;
  heartbeatCount: number;
  /** Distinct heartbeat blocks inside the covered window, ascending. */
  heartbeatBlocks: number[];
  firstHeartbeatBlock: number | null;
  lastHeartbeatBlock: number | null;
  /** `endBlock - lastHeartbeatBlock`, or `null` without a heartbeat in the window. */
  blocksSinceLastHeartbeat: number | null;
  /** Gaps between successive distinct heartbeats anywhere in the list: smallest and largest observed. */
  interval: { min: number; max: number; mean: number };
  /** Blocks each heartbeat covers. */
  expectedInterval: number;
  /** `round6(coveredBlocks / windowBlocks)`. */
  uptimeRatio: number;
  coveredBlocks: number;
  uncoveredBlocks: number;
  /** `round6(uncoveredBlocks * blockTimeMs)`. */
  downtimeMs: number;
  /** Largest gap in the window, ties broken by the earliest one; `null` at full coverage. */
  longestGap: UptimeGap | null;
  /** Every gap in the window, oldest first. */
  gaps: UptimeGap[];
  missedEpochs: MissedEpochsSummary;
  thresholds: UptimeThresholds;
  flags: UptimeFlag[];
}

/** Read-only source of validator heartbeats; implementations never submit extrinsics. */
export interface HeartbeatReader {
  /** Heartbeat records in any order; duplicates and out-of-window records are ignored. */
  heartbeats(): readonly ValidatorHeartbeat[];
}

export interface ValidatorUptimeWindowToolDeps {
  reader: HeartbeatReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "validator_uptime_window",
  description:
    "Summarise validator uptime over a block window from heartbeat records: uptime ratio, longest gap, missed epochs. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      startBlock: {
        type: "integer",
        minimum: 0,
        maximum: MAX_BLOCK,
        description: "First block of the window (inclusive); defaults to the earliest heartbeat",
      },
      endBlock: {
        type: "integer",
        minimum: 0,
        maximum: MAX_BLOCK,
        description: "Last block of the window (inclusive); defaults to the latest heartbeat",
      },
      expectedInterval: {
        type: "integer",
        minimum: 1,
        maximum: MAX_BLOCK,
        description: "Expected blocks between heartbeats; defaults to the smallest observed gap",
      },
      tempo: {
        type: "integer",
        minimum: 1,
        maximum: MAX_U16,
        description: "Epoch length in blocks; defaults to 1 (one epoch per block)",
      },
      netuid: {
        type: "integer",
        minimum: 0,
        maximum: MAX_U16,
        description: "Subnet whose epoch phase is used when tempo is above 1; defaults to 0",
      },
      blockTimeMs: {
        type: "integer",
        minimum: 1,
        maximum: MAX_BLOCK,
        description: "Milliseconds per block used for duration fields; defaults to 12000",
      },
      minUptimeRatio: {
        type: "number",
        minimum: 0,
        maximum: 1,
        description: "Uptime ratio below which the summary is flagged; defaults to 0.99",
      },
    },
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_validator_uptime_window`. */
export const VALIDATOR_UPTIME_WINDOW_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

const ALLOWED_ARGS: ReadonlySet<string> = new Set(Object.keys(TOOL.inputSchema.properties as Record<string, unknown>));
const WINDOW_KEYS: readonly string[] = ["endBlock", "startBlock"];
const OPTION_KEYS: readonly string[] = ["blockTimeMs", "expectedInterval", "minUptimeRatio", "netuid", "tempo"];

/** Registry entry for the tool. */
export function listValidatorUptimeWindowToolDefinitions(): RegisteredTool[] {
  return buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
}

/** Round to 6 decimals; `-0` is normalised to `0`. */
function round6(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readInteger(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function readOptionalInteger(name: string, value: unknown, min: number, max: number): number | undefined {
  return value === undefined ? undefined : readInteger(name, value, min, max);
}

function readRatio(name: string, value: unknown, fallback: number): number {
  const ratio = value ?? fallback;
  if (typeof ratio !== "number" || !(ratio >= 0 && ratio <= 1)) {
    throw new RangeError(`${name} must be a number between 0 and 1`);
  }
  return ratio;
}

function assertNoUnknownKeys(object: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(object).sort()) {
    if (!allowed.includes(key)) {
      throw new TypeError(`${what} has unknown field "${key}"`);
    }
  }
}

/** Validated, deduplicated and ascending blocks of `heartbeats`. */
function readHeartbeatBlocks(heartbeats: readonly ValidatorHeartbeat[]): number[] {
  if (!Array.isArray(heartbeats)) {
    throw new TypeError("heartbeats must be an array of heartbeat records");
  }
  const blocks = new Set<number>();
  for (let index = 0; index < heartbeats.length; index += 1) {
    const record: unknown = heartbeats[index];
    if (!isPlainObject(record)) {
      throw new TypeError(`heartbeat at index ${index} must be an object`);
    }
    if (record.hotkey !== undefined && typeof record.hotkey !== "string") {
      throw new TypeError(`heartbeat at index ${index} has a non-string hotkey`);
    }
    const { block } = record;
    if (typeof block !== "number" || !Number.isInteger(block) || block < 0 || block > MAX_BLOCK) {
      throw new RangeError(`heartbeat at index ${index} has invalid block ${String(block)}`);
    }
    blocks.add(block);
  }
  return [...blocks].sort((a, b) => a - b);
}

/**
 * Validate `window` for {@link summarizeValidatorUptime} and apply defaults:
 * `startBlock` becomes the earliest heartbeat and `endBlock` the latest
 * heartbeat when they are omitted (block 0 when `heartbeats` is empty).
 */
export function resolveUptimeWindow(
  heartbeats: readonly ValidatorHeartbeat[],
  window: Partial<UptimeWindow>,
): ResolvedUptimeWindow {
  if (!isPlainObject(window)) {
    throw new TypeError("window must be an object");
  }
  assertNoUnknownKeys(window, WINDOW_KEYS, "window");
  const requestStart = readOptionalInteger("startBlock", window.startBlock, 0, MAX_BLOCK);
  const requestEnd = readOptionalInteger("endBlock", window.endBlock, 0, MAX_BLOCK);
  const blocks = readHeartbeatBlocks(heartbeats);
  const startBlock = requestStart ?? (blocks.length > 0 ? blocks[0] : 0);
  const endBlock = requestEnd ?? (blocks.length > 0 ? blocks[blocks.length - 1] : 0);
  if (startBlock > endBlock) {
    throw new RangeError(`startBlock ${startBlock} must not be after endBlock ${endBlock}`);
  }
  return { startBlock, endBlock, windowBlocks: endBlock - startBlock + 1 };
}

/**
 * Summarise validator uptime over `window` from injected `heartbeats`. Pure and
 * deterministic: equal heartbeats, window and options always yield equal
 * summaries.
 *
 * A heartbeat at block `B` covers `B` through `B + expectedInterval - 1`,
 * clipped to the covered window. `expectedInterval` is `options.expectedInterval`
 * when given, otherwise the smallest gap between consecutive heartbeats,
 * otherwise `tempo + 1`. The epoch schedule has one epoch per block at the
 * default `tempo` 1; `tempo > 1` uses Bittensor's Finney schedule for
 * `netuid`, where the epoch ending at epoch block `E` covers
 * `max(0, E - tempo)` through `E`, and every epoch window overlapping the
 * covered window is counted.
 *
 * `flags` holds `no_heartbeats` when the window has no heartbeat, `low_uptime`
 * when `coveredBlocks / windowBlocks < minUptimeRatio`, `missed_epochs` when
 * the schedule has at least one epoch window holding no heartbeat, and
 * `offs_interval` when `expectedInterval` is explicit and no gap between
 * consecutive in-window heartbeats equals it. `status` is `"warn"` when
 * anything is flagged and `"ok"` otherwise.
 *
 * Throws `TypeError` for malformed heartbeats, window or options and
 * `RangeError` for out-of-range values or a `startBlock` after `endBlock`.
 */
export function summarizeValidatorUptime(
  heartbeats: readonly ValidatorHeartbeat[],
  window: Partial<UptimeWindow>,
  options: ValidatorUptimeSummaryOptions = {},
): ValidatorUptimeWindowSummary {
  if (!isPlainObject(options)) {
    throw new TypeError("options must be an object");
  }
  assertNoUnknownKeys(options, OPTION_KEYS, "options");
  const resolved = resolveUptimeWindow(heartbeats, window);
  const explicitInterval = readOptionalInteger("expectedInterval", options.expectedInterval, 1, MAX_BLOCK);
  const tempo = readOptionalInteger("tempo", options.tempo, 1, MAX_U16) ?? 1;
  const netuid = readOptionalInteger("netuid", options.netuid, 0, MAX_U16) ?? 0;
  const blockTimeMs = readOptionalInteger("blockTimeMs", options.blockTimeMs, 1, MAX_BLOCK) ?? DEFAULT_BLOCK_TIME_MS;
  const minUptimeRatio = readRatio("minUptimeRatio", options.minUptimeRatio, DEFAULT_MIN_UPTIME_RATIO);

  const { startBlock, endBlock, windowBlocks } = resolved;
  const epochBlocks = tempo + 1;
  const all = readHeartbeatBlocks(heartbeats);
  const inside = all.filter((block) => block >= startBlock && block <= endBlock);

  // Gaps between consecutive distinct heartbeats; the smallest one is the inferred interval.
  let observedMin: number | null = null;
  let observedMax: number | null = null;
  for (let i = 1; i < all.length; i += 1) {
    const gap = all[i] - all[i - 1];
    if (observedMin === null || gap < observedMin) observedMin = gap;
    if (observedMax === null || gap > observedMax) observedMax = gap;
  }
  const expectedInterval = explicitInterval ?? observedMin ?? epochBlocks;
  let intervalMatched = false;
  for (let i = 1; i < inside.length; i += 1) {
    if (inside[i] - inside[i - 1] === expectedInterval) intervalMatched = true;
  }

  // Coverage segments: each heartbeat covers up to `expectedInterval` blocks; merged and ascending.
  const segments: Array<{ start: number; end: number }> = [];
  for (const block of inside) {
    const segmentEnd = Math.min(endBlock, block + expectedInterval - 1);
    const last = segments[segments.length - 1];
    if (last !== undefined && block <= last.end + 1) {
      if (segmentEnd > last.end) last.end = segmentEnd;
    } else {
      segments.push({ start: block, end: segmentEnd });
    }
  }
  let coveredBlocks = 0;
  for (const segment of segments) coveredBlocks += segment.end - segment.start + 1;
  const uncoveredBlocks = windowBlocks - coveredBlocks;

  // Gaps: uncovered runs inside the covered window.
  const gaps: UptimeGap[] = [];
  let cursor = startBlock;
  for (const segment of segments) {
    if (segment.start > cursor) {
      const gapEnd = segment.start - 1;
      gaps.push({
        startBlock: cursor,
        endBlock: gapEnd,
        lengthBlocks: gapEnd - cursor + 1,
        blocksUntilWindowEnd: endBlock - gapEnd,
        open: false,
      });
    }
    cursor = segment.end + 1;
  }
  if (cursor <= endBlock) {
    gaps.push({
      startBlock: cursor,
      endBlock,
      lengthBlocks: endBlock - cursor + 1,
      blocksUntilWindowEnd: 0,
      open: true,
    });
  }
  let longestGap: UptimeGap | null = null;
  for (const gap of gaps) {
    if (longestGap === null || gap.lengthBlocks > longestGap.lengthBlocks) longestGap = gap;
  }

  // Missed epochs: schedule windows holding no heartbeat at all.
  let epochWindows = 0;
  let missedCount = 0;
  let longestMissedRun = 0;
  if (tempo === 1) {
    // One epoch per block: an epoch window is the block itself and is missed exactly when uncovered.
    epochWindows = windowBlocks;
    missedCount = uncoveredBlocks;
    longestMissedRun = longestGap?.lengthBlocks ?? 0;
  } else if (windowBlocks > MAX_ENUMERATED_EPOCHS * epochBlocks) {
    // Very long windows: estimate from block counts rather than walking the schedule.
    epochWindows = Math.ceil((windowBlocks + tempo) / epochBlocks);
    missedCount = Math.floor(uncoveredBlocks / epochBlocks);
    longestMissedRun = longestGap === null ? 0 : Math.floor(longestGap.lengthBlocks / epochBlocks);
  } else {
    const { nextEpochBlock } = computeFinneyEpoch(startBlock, netuid, tempo);
    let currentRun = 0;
    let heartbeatIndex = 0;
    for (let epochEnd = nextEpochBlock; epochEnd <= MAX_BLOCK; epochEnd += epochBlocks) {
      const epochStart = Math.max(0, epochEnd - tempo);
      if (epochStart > endBlock) break;
      epochWindows += 1;
      while (heartbeatIndex < inside.length && inside[heartbeatIndex] < epochStart) heartbeatIndex += 1;
      const next = inside[heartbeatIndex];
      if (next !== undefined && next <= epochEnd) {
        currentRun = 0;
      } else {
        missedCount += 1;
        // Only epoch windows fully inside the covered window extend the run.
        if (epochStart >= startBlock && epochEnd <= endBlock) {
          currentRun += 1;
          if (currentRun > longestMissedRun) longestMissedRun = currentRun;
        }
      }
    }
  }
  const estimated = tempo > 1 && windowBlocks > MAX_ENUMERATED_EPOCHS * epochBlocks;
  const coveredEpochs = epochWindows === 0 ? 0 : Math.min(epochWindows, coveredBlocks / epochBlocks);

  // Flags and outcome.
  const flags: UptimeFlag[] = [];
  if (inside.length === 0) flags.push("no_heartbeats");
  if (coveredBlocks / windowBlocks < minUptimeRatio) flags.push("low_uptime");
  if (missedCount > 0) flags.push("missed_epochs");
  if (explicitInterval !== undefined && !intervalMatched) flags.push("offs_interval");

  const firstHeartbeatBlock = inside.length > 0 ? inside[0] : null;
  const lastHeartbeatBlock = inside.length > 0 ? inside[inside.length - 1] : null;

  return {
    status: flags.length > 0 ? "warn" : "ok",
    startBlock,
    endBlock,
    windowBlocks,
    heartbeatCount: inside.length,
    heartbeatBlocks: inside,
    firstHeartbeatBlock,
    lastHeartbeatBlock,
    blocksSinceLastHeartbeat: lastHeartbeatBlock === null ? null : endBlock - lastHeartbeatBlock,
    interval: {
      min: observedMin ?? 0,
      max: observedMax ?? 0,
      mean: inside.length < 2 ? 0 : round6(coveredBlocks / inside.length),
    },
    expectedInterval,
    uptimeRatio: round6(coveredBlocks / windowBlocks),
    coveredBlocks,
    uncoveredBlocks,
    downtimeMs: round6(uncoveredBlocks * blockTimeMs),
    longestGap,
    gaps,
    missedEpochs: {
      tempo,
      epochBlocks,
      epochWindows,
      missedCount,
      coveredBlocksPerEpoch: epochWindows === 0 ? 0 : round6(coveredBlocks / epochWindows),
      longestMissedRun,
      expectedUptimeRatio: epochWindows === 0 ? null : round6(coveredEpochs / epochWindows),
      estimated,
    },
    thresholds: { minUptimeRatio, blockTimeMs },
    flags,
  };
}

function assertReadOnlyArgs(args: Args): void {
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${VALIDATOR_UPTIME_WINDOW_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!ALLOWED_ARGS.has(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the tool's registry definition and its `tools/call` handler keyed by
 * the qualified name `sn0_validator_uptime_window`.
 *
 * The handler rejects extrinsic-style and unknown arguments, asks the guard to
 * approve a non-mutating call, then reads the injected heartbeats and
 * summarises the requested window. Failures are thrown so `handleMcpRequest`
 * reports them as tool errors.
 */
export function buildValidatorUptimeWindowTool(deps: ValidatorUptimeWindowToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = listValidatorUptimeWindowToolDefinitions();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const window: Partial<UptimeWindow> = {
      startBlock: readOptionalInteger("startBlock", args.startBlock, 0, MAX_BLOCK),
      endBlock: readOptionalInteger("endBlock", args.endBlock, 0, MAX_BLOCK),
    };
    const options: ValidatorUptimeSummaryOptions = {
      expectedInterval: readOptionalInteger("expectedInterval", args.expectedInterval, 1, MAX_BLOCK),
      tempo: readOptionalInteger("tempo", args.tempo, 1, MAX_U16),
      netuid: readOptionalInteger("netuid", args.netuid, 0, MAX_U16),
      blockTimeMs: readOptionalInteger("blockTimeMs", args.blockTimeMs, 1, MAX_BLOCK),
      minUptimeRatio: readRatio("minUptimeRatio", args.minUptimeRatio, DEFAULT_MIN_UPTIME_RATIO),
    };

    const decision = guard.check({
      toolName: VALIDATOR_UPTIME_WINDOW_TOOL,
      netuid: options.netuid ?? HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    return summarizeValidatorUptime(reader.heartbeats(), window, options);
  };

  return { definition, handlers: { [VALIDATOR_UPTIME_WINDOW_TOOL]: handler } };
}
