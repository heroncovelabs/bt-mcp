/**
 * Read-only `sn0_hotkey_performance_window` tool.
 *
 * Summarises hotkey performance over a requested block window from injected
 * performance records. Every output is a deterministic plain JSON value:
 * - the window is `[startBlock, endBlock]` (inclusive); records outside it are
 *   ignored;
 * - each hotkey with at least one record in the window gets one entry, sorted
 *   by hotkey, holding its sample count, incentive statistics (min, max, mean,
 *   first, latest, delta, trend) and emission statistics (total, mean, share
 *   of the window's total emission);
 * - numeric statistics are rounded to 6 decimals.
 *
 * Records come from an injected `PerformanceRecordReader`, time from an
 * injected clock, and calls pass the `CallGuard` as non-mutating requests.
 * Nothing is written, signed, or submitted.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Largest block number representable on chain (u32). */
const MAX_BLOCK = 0xffff_ffff;
/** Incentive changes no larger than this (in absolute terms) count as flat. */
const TREND_TOLERANCE = 1e-6;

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

/** Performance of one hotkey observed at one chain block. */
export interface HotkeyPerformanceRecord {
  hotkey: string;
  block: number;
  /** Normalised incentive in [0, 1]. */
  incentive: number;
  /** Non-negative emission earned at the block. */
  emission: number;
}

/** Requested block window; both bounds are inclusive u32 block numbers. */
export interface PerformanceWindow {
  startBlock: number;
  endBlock: number;
}

export type IncentiveTrend = "rising" | "falling" | "flat" | "insufficient_data";

export interface HotkeyPerformanceStats {
  hotkey: string;
  /** Records of the hotkey inside the window. */
  sampleCount: number;
  firstBlock: number;
  lastBlock: number;
  incentive: {
    min: number;
    max: number;
    mean: number;
    first: number;
    latest: number;
    /** `latest - first`. */
    delta: number;
    trend: IncentiveTrend;
  };
  emission: {
    total: number;
    mean: number;
    /** Share of the window's total emission, or 0 when the window earned none. */
    share: number;
  };
}

export interface HotkeyPerformanceWindowSummary {
  startBlock: number;
  endBlock: number;
  windowBlocks: number;
  /** Records inside the window across every hotkey. */
  recordCount: number;
  hotkeyCount: number;
  totalEmission: number;
  /** Per-hotkey statistics, sorted by hotkey. */
  hotkeys: HotkeyPerformanceStats[];
}

/** Read-only source of performance records; implementations never submit extrinsics. */
export interface PerformanceRecordReader {
  /** Records in any order; out-of-window records are ignored. */
  records(): readonly HotkeyPerformanceRecord[];
}

export interface HotkeyPerformanceWindowToolDeps {
  reader: PerformanceRecordReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "hotkey_performance_window",
  description:
    "Summarise per-hotkey incentive and emission statistics over a block window from performance records. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      startBlock: {
        type: "integer",
        minimum: 0,
        maximum: MAX_BLOCK,
        description: "First block of the window (inclusive)",
      },
      endBlock: {
        type: "integer",
        minimum: 0,
        maximum: MAX_BLOCK,
        description: "Last block of the window (inclusive)",
      },
    },
    required: ["startBlock", "endBlock"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_hotkey_performance_window`. */
export const HOTKEY_PERFORMANCE_WINDOW_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

const ALLOWED_ARGS: ReadonlySet<string> = new Set(Object.keys(TOOL.inputSchema.properties as Record<string, unknown>));

/** Registry entry for the tool. */
export function listHotkeyPerformanceWindowToolDefinitions(): RegisteredTool[] {
  return buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
}

/** Round to 6 decimals; `+ 0` turns `-0` into `0` for stable JSON. */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6 + 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readBlock(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_BLOCK) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_BLOCK}`);
  }
  return value;
}

function readWindow(window: unknown): PerformanceWindow {
  if (!isPlainObject(window)) {
    throw new TypeError("window must be an object");
  }
  const startBlock = readBlock("startBlock", window.startBlock);
  const endBlock = readBlock("endBlock", window.endBlock);
  if (startBlock > endBlock) {
    throw new RangeError(`startBlock ${startBlock} must not be after endBlock ${endBlock}`);
  }
  return { startBlock, endBlock };
}

/** Validate every record, so malformed input fails regardless of the window. */
function readRecords(records: readonly HotkeyPerformanceRecord[]): HotkeyPerformanceRecord[] {
  if (!Array.isArray(records)) {
    throw new TypeError("records must be an array of performance records");
  }
  const seen = new Set<string>();
  return records.map((record: unknown, index) => {
    if (!isPlainObject(record)) {
      throw new TypeError(`record at index ${index} must be an object`);
    }
    const { hotkey, block, incentive, emission } = record;
    if (typeof hotkey !== "string" || hotkey.length === 0) {
      throw new TypeError(`record at index ${index} must have a non-empty string hotkey`);
    }
    if (typeof block !== "number" || !Number.isInteger(block) || block < 0 || block > MAX_BLOCK) {
      throw new RangeError(`record at index ${index} has invalid block ${String(block)}`);
    }
    if (typeof incentive !== "number" || !(incentive >= 0 && incentive <= 1)) {
      throw new RangeError(`record at index ${index} has invalid incentive ${String(incentive)}`);
    }
    if (typeof emission !== "number" || !Number.isFinite(emission) || emission < 0) {
      throw new RangeError(`record at index ${index} has invalid emission ${String(emission)}`);
    }
    // Two records for one hotkey at one block would make the result depend on input order.
    const key = JSON.stringify([hotkey, block]);
    if (seen.has(key)) {
      throw new RangeError(`record at index ${index} duplicates hotkey "${hotkey}" at block ${block}`);
    }
    seen.add(key);
    return { hotkey, block, incentive, emission };
  });
}

function classifyTrend(delta: number): IncentiveTrend {
  if (delta > TREND_TOLERANCE) return "rising";
  if (delta < -TREND_TOLERANCE) return "falling";
  return "flat";
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/** Statistics of one hotkey's in-window records, which are non-empty and ascending by block. */
function summarizeHotkey(
  hotkey: string,
  samples: readonly HotkeyPerformanceRecord[],
  totalEmission: number,
): HotkeyPerformanceStats {
  const first = samples[0];
  const last = samples[samples.length - 1];
  let min = first.incentive;
  let max = first.incentive;
  let incentiveSum = 0;
  let emissionSum = 0;
  for (const sample of samples) {
    if (sample.incentive < min) min = sample.incentive;
    if (sample.incentive > max) max = sample.incentive;
    incentiveSum += sample.incentive;
    emissionSum += sample.emission;
  }
  const delta = round6(last.incentive - first.incentive);

  return {
    hotkey,
    sampleCount: samples.length,
    firstBlock: first.block,
    lastBlock: last.block,
    incentive: {
      min: round6(min),
      max: round6(max),
      mean: round6(incentiveSum / samples.length),
      first: round6(first.incentive),
      latest: round6(last.incentive),
      delta,
      trend: samples.length < 2 ? "insufficient_data" : classifyTrend(delta),
    },
    emission: {
      total: round6(emissionSum),
      mean: round6(emissionSum / samples.length),
      share: totalEmission === 0 ? 0 : round6(emissionSum / totalEmission),
    },
  };
}

/**
 * Summarise hotkey performance over `window` from injected `records`. Pure and
 * deterministic: equal records (in any order) and window always yield equal
 * summaries.
 *
 * Throws `TypeError` for malformed records or window and `RangeError` for
 * out-of-range values, duplicate `(hotkey, block)` records, or a `startBlock`
 * after `endBlock`.
 */
export function summarizeHotkeyPerformanceWindow(
  records: readonly HotkeyPerformanceRecord[],
  window: PerformanceWindow,
): HotkeyPerformanceWindowSummary {
  const { startBlock, endBlock } = readWindow(window);
  const inside = readRecords(records)
    .filter((record) => record.block >= startBlock && record.block <= endBlock)
    .sort((a, b) => compareStrings(a.hotkey, b.hotkey) || a.block - b.block);

  const byHotkey = new Map<string, HotkeyPerformanceRecord[]>();
  let totalEmission = 0;
  for (const record of inside) {
    const samples = byHotkey.get(record.hotkey);
    if (samples === undefined) byHotkey.set(record.hotkey, [record]);
    else samples.push(record);
    totalEmission += record.emission;
  }
  const hotkeys = [...byHotkey].map(([hotkey, samples]) => summarizeHotkey(hotkey, samples, totalEmission));

  return {
    startBlock,
    endBlock,
    windowBlocks: endBlock - startBlock + 1,
    recordCount: inside.length,
    hotkeyCount: hotkeys.length,
    totalEmission: round6(totalEmission),
    hotkeys,
  };
}

function assertReadOnlyArgs(args: Args): void {
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${HOTKEY_PERFORMANCE_WINDOW_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!ALLOWED_ARGS.has(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the tool's registry definition and its `tools/call` handler keyed by
 * the qualified name `sn0_hotkey_performance_window`.
 *
 * The handler rejects extrinsic-style and unknown arguments, validates the
 * window, asks the guard to approve a non-mutating hub call, then reads the
 * injected records and summarises the window. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildHotkeyPerformanceWindowTool(deps: HotkeyPerformanceWindowToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = listHotkeyPerformanceWindowToolDefinitions();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const window = readWindow(args);
    const decision = guard.check({
      toolName: HOTKEY_PERFORMANCE_WINDOW_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    return summarizeHotkeyPerformanceWindow(reader.records(), window);
  };

  return { definition, handlers: { [HOTKEY_PERFORMANCE_WINDOW_TOOL]: handler } };
}
