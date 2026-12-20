/**
 * Read-only `sn0_validator_vtrust_history` tool.
 *
 * Reports validator vtrust history from injected snapshot records. Every output
 * is a deterministic plain JSON value:
 * - rows: one row per distinct `(hotkey, block)` snapshot inside the requested
 *   window, ordered by hotkey then block, each with the delta from the same
 *   hotkey's previous row in the window (`null` for its first row);
 * - validators: one aggregate per hotkey (first/last/min/max vtrust and the net
 *   delta across the window), ordered by hotkey.
 *
 * Snapshots come from an injected `VtrustSnapshotReader`, time from an injected
 * clock, and calls pass the `CallGuard` as non-mutating requests. Nothing is
 * written, signed, or submitted.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Largest block number representable on chain (u32). */
const MAX_BLOCK = 0xffff_ffff;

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

/** One observed vtrust value of a validator at a chain block. */
export interface VtrustSnapshot {
  hotkey: string;
  block: number;
  /** Validator trust in `[0, 1]`. */
  vtrust: number;
}

/** Optional filters; block bounds are inclusive u32 block numbers. */
export interface VtrustHistoryQuery {
  hotkey?: string;
  startBlock?: number;
  endBlock?: number;
}

export type VtrustDirection = "first" | "up" | "down" | "flat";

export interface VtrustHistoryRow {
  hotkey: string;
  block: number;
  vtrust: number;
  /** `round6(vtrust - previousVtrust)`, or `null` for the hotkey's first row. */
  delta: number | null;
  /** Blocks since the hotkey's previous row, or `null` for its first row. */
  blocksSincePrevious: number | null;
  direction: VtrustDirection;
}

export interface VtrustValidatorSummary {
  hotkey: string;
  snapshotCount: number;
  firstBlock: number;
  lastBlock: number;
  firstVtrust: number;
  lastVtrust: number;
  minVtrust: number;
  maxVtrust: number;
  /** `round6(lastVtrust - firstVtrust)`. */
  netDelta: number;
}

export interface ValidatorVtrustHistory {
  /** Requested bounds, or `null` when unbounded on that side. */
  startBlock: number | null;
  endBlock: number | null;
  hotkey: string | null;
  rowCount: number;
  hotkeyCount: number;
  rows: VtrustHistoryRow[];
  validators: VtrustValidatorSummary[];
}

/** Read-only source of vtrust snapshots; implementations never submit extrinsics. */
export interface VtrustSnapshotReader {
  /** Snapshot records in any order; identical duplicates are collapsed. */
  snapshots(): readonly VtrustSnapshot[];
}

export interface ValidatorVtrustHistoryToolDeps {
  reader: VtrustSnapshotReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "validator_vtrust_history",
  description:
    "Report validator vtrust history from snapshot records with per-snapshot deltas. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      hotkey: {
        type: "string",
        minLength: 1,
        description: "Only report this validator hotkey; defaults to every hotkey",
      },
      startBlock: {
        type: "integer",
        minimum: 0,
        maximum: MAX_BLOCK,
        description: "First block of the history (inclusive); defaults to unbounded",
      },
      endBlock: {
        type: "integer",
        minimum: 0,
        maximum: MAX_BLOCK,
        description: "Last block of the history (inclusive); defaults to unbounded",
      },
    },
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_validator_vtrust_history`. */
export const VALIDATOR_VTRUST_HISTORY_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

const QUERY_KEYS: readonly string[] = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);

/** Registry entry for the tool. */
export function listValidatorVtrustHistoryToolDefinitions(): RegisteredTool[] {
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

function readOptionalBlock(name: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_BLOCK) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_BLOCK}`);
  }
  return value;
}

function readOptionalHotkey(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError("hotkey must be a non-empty string");
  }
  return value;
}

/** Validated snapshots with identical duplicates collapsed, ordered by hotkey then block. */
function readSnapshots(snapshots: readonly VtrustSnapshot[]): VtrustSnapshot[] {
  if (!Array.isArray(snapshots)) {
    throw new TypeError("snapshots must be an array of snapshot records");
  }
  const byKey = new Map<string, VtrustSnapshot>();
  for (let index = 0; index < snapshots.length; index += 1) {
    const record: unknown = snapshots[index];
    if (!isPlainObject(record)) {
      throw new TypeError(`snapshot at index ${index} must be an object`);
    }
    const { hotkey, block, vtrust } = record;
    if (typeof hotkey !== "string" || hotkey.length === 0) {
      throw new TypeError(`snapshot at index ${index} must have a non-empty string hotkey`);
    }
    if (typeof block !== "number" || !Number.isInteger(block) || block < 0 || block > MAX_BLOCK) {
      throw new RangeError(`snapshot at index ${index} has invalid block ${String(block)}`);
    }
    if (typeof vtrust !== "number" || !(vtrust >= 0 && vtrust <= 1)) {
      throw new RangeError(`snapshot at index ${index} has invalid vtrust ${String(vtrust)}`);
    }
    const key = `${hotkey}\u0000${block}`;
    const existing = byKey.get(key);
    if (existing !== undefined && existing.vtrust !== vtrust) {
      throw new RangeError(`snapshot at index ${index} conflicts with an earlier vtrust for ${hotkey} at block ${block}`);
    }
    byKey.set(key, { hotkey, block, vtrust });
  }
  return [...byKey.values()].sort((a, b) =>
    a.hotkey === b.hotkey ? a.block - b.block : a.hotkey < b.hotkey ? -1 : 1,
  );
}

function directionOf(delta: number | null): VtrustDirection {
  if (delta === null) return "first";
  if (delta > 0) return "up";
  if (delta < 0) return "down";
  return "flat";
}

/**
 * Summarise validator vtrust history from injected `snapshots`. Pure and
 * deterministic: equal snapshots and query always yield equal histories,
 * regardless of input order.
 *
 * Snapshots outside `[startBlock, endBlock]` or for another `hotkey` are dropped
 * before deltas are computed, so each hotkey's first row in the window has a
 * `null` delta. Deltas and vtrust values are rounded to 6 decimals; `direction`
 * follows the sign of the rounded delta.
 *
 * Throws `TypeError` for malformed snapshots or query and `RangeError` for
 * out-of-range values, conflicting duplicates or a `startBlock` after `endBlock`.
 */
export function summarizeValidatorVtrustHistory(
  snapshots: readonly VtrustSnapshot[],
  query: VtrustHistoryQuery = {},
): ValidatorVtrustHistory {
  if (!isPlainObject(query)) {
    throw new TypeError("query must be an object");
  }
  for (const key of Object.keys(query).sort()) {
    if (!QUERY_KEYS.includes(key)) {
      throw new TypeError(`query has unknown field "${key}"`);
    }
  }
  const hotkey = readOptionalHotkey(query.hotkey);
  const startBlock = readOptionalBlock("startBlock", query.startBlock);
  const endBlock = readOptionalBlock("endBlock", query.endBlock);
  if (startBlock !== undefined && endBlock !== undefined && startBlock > endBlock) {
    throw new RangeError(`startBlock ${startBlock} must not be after endBlock ${endBlock}`);
  }

  const selected = readSnapshots(snapshots).filter(
    (snapshot) =>
      (hotkey === undefined || snapshot.hotkey === hotkey) &&
      (startBlock === undefined || snapshot.block >= startBlock) &&
      (endBlock === undefined || snapshot.block <= endBlock),
  );

  const rows: VtrustHistoryRow[] = [];
  const validators: VtrustValidatorSummary[] = [];
  let previous: VtrustSnapshot | undefined;
  let current: VtrustValidatorSummary | undefined;
  for (const snapshot of selected) {
    const vtrust = round6(snapshot.vtrust);
    const prior = previous?.hotkey === snapshot.hotkey ? previous : undefined;
    const delta = prior === undefined ? null : round6(snapshot.vtrust - prior.vtrust);
    rows.push({
      hotkey: snapshot.hotkey,
      block: snapshot.block,
      vtrust,
      delta,
      blocksSincePrevious: prior === undefined ? null : snapshot.block - prior.block,
      direction: directionOf(delta),
    });

    if (current === undefined || prior === undefined) {
      current = {
        hotkey: snapshot.hotkey,
        snapshotCount: 0,
        firstBlock: snapshot.block,
        lastBlock: snapshot.block,
        firstVtrust: vtrust,
        lastVtrust: vtrust,
        minVtrust: vtrust,
        maxVtrust: vtrust,
        netDelta: 0,
      };
      validators.push(current);
    }
    current.snapshotCount += 1;
    current.lastBlock = snapshot.block;
    current.lastVtrust = vtrust;
    current.minVtrust = Math.min(current.minVtrust, vtrust);
    current.maxVtrust = Math.max(current.maxVtrust, vtrust);
    current.netDelta = round6(vtrust - current.firstVtrust);
    previous = snapshot;
  }

  return {
    startBlock: startBlock ?? null,
    endBlock: endBlock ?? null,
    hotkey: hotkey ?? null,
    rowCount: rows.length,
    hotkeyCount: validators.length,
    rows,
    validators,
  };
}

function assertReadOnlyArgs(args: Args): void {
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${VALIDATOR_VTRUST_HISTORY_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!QUERY_KEYS.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the tool's registry definition and its `tools/call` handler keyed by
 * the qualified name `sn0_validator_vtrust_history`.
 *
 * The handler rejects extrinsic-style and unknown arguments, asks the guard to
 * approve a non-mutating call, then reads the injected snapshots and
 * summarises the requested history. Failures are thrown so `handleMcpRequest`
 * reports them as tool errors.
 */
export function buildValidatorVtrustHistoryTool(deps: ValidatorVtrustHistoryToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = listValidatorVtrustHistoryToolDefinitions();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const query: VtrustHistoryQuery = {
      hotkey: readOptionalHotkey(args.hotkey),
      startBlock: readOptionalBlock("startBlock", args.startBlock),
      endBlock: readOptionalBlock("endBlock", args.endBlock),
    };

    const decision = guard.check({
      toolName: VALIDATOR_VTRUST_HISTORY_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    return summarizeValidatorVtrustHistory(reader.snapshots(), query);
  };

  return { definition, handlers: { [VALIDATOR_VTRUST_HISTORY_TOOL]: handler } };
}
