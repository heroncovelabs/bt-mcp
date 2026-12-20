/**
 * Read-only `sn3-checkpoint-eval-diff` tool.
 *
 * Compares two offline BPB/LCB evaluation JSON snapshots. The `before` and
 * `after` arguments each carry a checkpoint identifier and the checkpoint's
 * bits-per-byte (BPB) and paired-bootstrap lower confidence bound (LCB)
 * scores. Deltas are reported as `after - before` and rounded to 4 decimals,
 * so a negative delta means the `after` checkpoint scores lower. Lower is
 * better for both metrics: `improved` is set when `deltaBpb` is strictly
 * negative and `confidence` is set when `deltaLcb` is strictly negative.
 * Flags are derived from the reported (rounded) deltas, so a delta that
 * rounds away to zero never sets a flag.
 *
 * Pure and deterministic: no I/O, no clock, no randomness, no dependencies.
 */

import type { ToolHandler } from "./rpc.js";

const TOOL_NAME = "sn3-checkpoint-eval-diff";
const DELTA_DECIMALS = 4;
const INPUT_KEYS = ["before", "after"] as const;
const SNAPSHOT_KEYS = ["checkpoint", "bpb", "lcb"] as const;

/** One offline evaluation snapshot: a checkpoint with its BPB and LCB scores. */
export interface EvalSnapshot {
  /** Non-empty identifier of the evaluated checkpoint. */
  checkpoint: string;
  /** Bits per byte; lower is better. */
  bpb: number;
  /** Paired-bootstrap lower confidence bound; lower is better. */
  lcb: number;
}

/** Change of an `after` snapshot relative to a `before` snapshot. */
export interface SnapshotDiff {
  /** `after.bpb - before.bpb`, rounded to 4 decimals, with `-0` normalized to `0`. */
  deltaBpb: number;
  /** `after.lcb - before.lcb`, rounded to 4 decimals, with `-0` normalized to `0`. */
  deltaLcb: number;
  /** `true` when `deltaBpb` is strictly negative (lower BPB is better). */
  improved: boolean;
  /** `true` when `deltaLcb` is strictly negative (lower LCB is better). */
  confidence: boolean;
}

/** Read-only MCP descriptor for `sn3-checkpoint-eval-diff`. */
export interface Sn3CheckpointEvalDiffTool {
  name: string;
  description: string;
  readOnly: true;
  inputSchema: Record<string, unknown>;
  /** Validated handler; throws on malformed arguments. */
  handler: ToolHandler;
}

/** Round a delta to 4 decimals and normalize `-0` so it serializes as `0`. */
function roundDelta(value: number): number {
  const factor = 10 ** DELTA_DECIMALS;
  const rounded = Math.round(value * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${field} must be a finite number`);
  }
  return value === 0 ? 0 : value;
}

/**
 * Validate an untrusted snapshot, rejecting non-objects, unknown keys, a
 * missing or blank `checkpoint`, and non-finite `bpb`/`lcb` values.
 */
function readSnapshot(value: unknown, field: string): EvalSnapshot {
  if (!isObject(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  for (const key of Object.keys(value).sort()) {
    if (!(SNAPSHOT_KEYS as readonly string[]).includes(key)) {
      throw new TypeError(`${field} has unknown field "${key}"`);
    }
  }
  if (typeof value.checkpoint !== "string" || value.checkpoint.trim() === "") {
    throw new TypeError(`${field}.checkpoint must be a non-empty string`);
  }
  return {
    checkpoint: value.checkpoint,
    bpb: readFiniteNumber(value.bpb, `${field}.bpb`),
    lcb: readFiniteNumber(value.lcb, `${field}.lcb`),
  };
}

/**
 * Diff two evaluation snapshots as `after - before`.
 *
 * `deltaBpb` and `deltaLcb` are rounded to 4 decimals with negative zero
 * normalized to zero. `improved` is true when `deltaBpb < 0` and `confidence`
 * is true when `deltaLcb < 0`, evaluated on the rounded deltas. Inputs are
 * validated and never mutated.
 *
 * @throws TypeError when a snapshot is not an object, has unknown fields, has
 *   a missing or blank `checkpoint`, or has a non-finite `bpb` or `lcb`.
 */
export function diffSnapshots(before: EvalSnapshot, after: EvalSnapshot): SnapshotDiff {
  const a = readSnapshot(before, "before");
  const b = readSnapshot(after, "after");
  const deltaBpb = roundDelta(b.bpb - a.bpb);
  const deltaLcb = roundDelta(b.lcb - a.lcb);
  return {
    deltaBpb,
    deltaLcb,
    improved: deltaBpb < 0,
    confidence: deltaLcb < 0,
  };
}

function snapshotSchema(description: string): Record<string, unknown> {
  return {
    type: "object",
    description,
    properties: {
      checkpoint: { type: "string", minLength: 1, description: "Checkpoint identifier" },
      bpb: { type: "number", description: "Bits per byte; lower is better" },
      lcb: {
        type: "number",
        description: "Paired-bootstrap lower confidence bound; lower is better",
      },
    },
    required: ["checkpoint", "bpb", "lcb"],
    additionalProperties: false,
  };
}

function handler(args: Record<string, unknown>): SnapshotDiff {
  for (const key of Object.keys(args).sort()) {
    if (!(INPUT_KEYS as readonly string[]).includes(key)) {
      throw new TypeError(`unknown argument "${key}"; ${TOOL_NAME} takes only "before" and "after"`);
    }
  }
  const before = readSnapshot(args.before, "before");
  const after = readSnapshot(args.after, "after");
  return diffSnapshots(before, after);
}

/**
 * Build the read-only MCP descriptor for `sn3-checkpoint-eval-diff`.
 *
 * The handler validates `before` and `after` and returns the same
 * {@link SnapshotDiff} as {@link diffSnapshots}, throwing on malformed input.
 * Calling it never mutates state.
 */
export function buildSn3CheckpointEvalDiffTool(): Sn3CheckpointEvalDiffTool {
  return {
    name: TOOL_NAME,
    description:
      "Compare two offline BPB/LCB evaluation JSON snapshots. Reports 4-decimal deltaBpb and " +
      "deltaLcb (after minus before, negative zero normalized), an improved flag when deltaBpb " +
      "is strictly negative, and a confidence flag when deltaLcb is strictly negative. " +
      "Read-only.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        before: snapshotSchema("Baseline evaluation snapshot"),
        after: snapshotSchema("Evaluation snapshot compared against the baseline"),
      },
      required: ["before", "after"],
      additionalProperties: false,
    },
    handler,
  };
}
