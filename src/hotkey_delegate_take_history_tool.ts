/**
 * Read-only `sn0_hotkey_delegate_take_history` tool.
 *
 * Reports the delegate take history of a hotkey from injected snapshot
 * records. Every output is a deterministic plain JSON value:
 * - records are validated, identical duplicates of one `(hotkey, netuid,
 *   block)` snapshot are collapsed, and conflicting duplicates are rejected;
 * - the unified timeline is ordered by block, then netuid, then hotkey, and
 *   each row compares the hotkey's take against its previous row (on the same
 *   subnet when `perSubnet` is true, across every subnet otherwise);
 * - takes are rounded to 6 decimals and the change flags (`changed`,
 *   `direction`, `takeDelta`) follow the sign of the rounded difference;
 * - the summary holds the snapshot count, block bounds, distinct subnets and
 *   hotkeys, and the number of change rows.
 *
 * Snapshots come from an injected `DelegateTakeSnapshotReader`, time from an
 * injected clock, and calls pass the `CallGuard` as non-mutating requests.
 * Nothing is written, signed, or submitted.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Largest netuid representable on chain (u16). */
const MAX_NETUID = 65_535;
/** Largest block number representable on chain (u32). */
const MAX_BLOCK = 0xffff_ffff;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "setDelegateTake",
  "setWeights",
  "sign",
  "signature",
  "submit",
];

/** One observed delegate take of a hotkey on a subnet at a chain block. */
export interface DelegateTakeRecord {
  /** SS58 hotkey whose delegate take was observed. */
  hotkey: string;
  /** Subnet the delegate take applies to. */
  netuid: number;
  block: number;
  /** Delegate take as a fraction in `[0, 1]` (0.18 is 18%). */
  take: number;
}

/** Optional filters; block bounds are inclusive u32 block numbers. */
export interface DelegateTakeHistoryQuery {
  hotkey?: string;
  netuid?: number;
  startBlock?: number;
  endBlock?: number;
  /** Compare each row against the previous row of the same subnet only. */
  perSubnet?: boolean;
}

export type TakeDirection = "first" | "up" | "down" | "flat";

export interface DelegateTakeHistoryRow {
  hotkey: string;
  netuid: number;
  block: number;
  /** Take rounded to 6 decimals. */
  take: number;
  /** `round6(take - previousTake)`, or `null` for the hotkey's first row in scope. */
  takeDelta: number | null;
  /** Blocks since the hotkey's previous row in scope, or `null` for its first row. */
  blocksSincePrevious: number | null;
  direction: TakeDirection;
  /** Whether the rounded take differs from the previous row in scope. */
  changed: boolean;
}

export interface DelegateTakeHistorySummary {
  snapshotCount: number;
  firstBlock: number | null;
  lastBlock: number | null;
  subnetCount: number;
  hotkeyCount: number;
  changeCount: number;
}

export interface HotkeyDelegateTakeHistory {
  /** Requested filters; `null` when unfiltered or unbounded. */
  hotkey: string | null;
  netuid: number | null;
  startBlock: number | null;
  endBlock: number | null;
  perSubnet: boolean;
  rowCount: number;
  summary: DelegateTakeHistorySummary;
  rows: DelegateTakeHistoryRow[];
}

/** Read-only source of delegate take snapshots; implementations never submit extrinsics. */
export interface DelegateTakeSnapshotReader {
  /** Snapshot records in any order; identical duplicates are collapsed. */
  snapshots(): readonly DelegateTakeRecord[];
}

export interface HotkeyDelegateTakeHistoryToolDeps {
  reader: DelegateTakeSnapshotReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface HotkeyDelegateTakeHistoryTool {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "hotkey_delegate_take_history",
  description:
    "Report a hotkey's delegate take history from snapshot records with per-snapshot change flags. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      hotkey: {
        type: "string",
        minLength: 1,
        description: "Only report this hotkey's snapshots; defaults to every hotkey",
      },
      netuid: {
        type: "integer",
        minimum: 0,
        maximum: MAX_NETUID,
        description: "Only report snapshots of this subnet; defaults to every subnet",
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
      perSubnet: {
        type: "boolean",
        default: false,
        description: "Compare each snapshot with the previous snapshot of the same subnet only",
      },
    },
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_hotkey_delegate_take_history`. */
export const HOTKEY_DELEGATE_TAKE_HISTORY_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

const QUERY_KEYS: ReadonlySet<string> = new Set(Object.keys(TOOL.inputSchema.properties as Record<string, unknown>));

/** Registry entry for the tool. */
export function listHotkeyDelegateTakeHistoryToolDefinitions(): RegisteredTool[] {
  return buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
}

/** Round to 6 decimals; `+ 0` turns `-0` into `0` for stable JSON. */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6 + 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function readOptionalHotkey(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError("hotkey must be a non-empty string");
  }
  return value;
}

function readOptionalNetuid(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return value;
}

function readOptionalBlock(name: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_BLOCK) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_BLOCK}`);
  }
  return value;
}

function readOptionalBoolean(name: string, value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new TypeError(`${name} must be a boolean`);
  }
  return value;
}

function readQuery(raw: unknown): {
  hotkey?: string;
  netuid?: number;
  startBlock?: number;
  endBlock?: number;
  perSubnet: boolean;
} {
  if (!isPlainObject(raw)) {
    throw new TypeError("query must be an object");
  }
  for (const key of Object.keys(raw).sort()) {
    if (!QUERY_KEYS.has(key)) {
      throw new TypeError(`query has unknown field "${key}"`);
    }
  }
  const hotkey = readOptionalHotkey(raw.hotkey);
  const netuid = readOptionalNetuid(raw.netuid);
  const startBlock = readOptionalBlock("startBlock", raw.startBlock);
  const endBlock = readOptionalBlock("endBlock", raw.endBlock);
  const perSubnet = readOptionalBoolean("perSubnet", raw.perSubnet) ?? false;
  if (startBlock !== undefined && endBlock !== undefined && startBlock > endBlock) {
    throw new RangeError(`startBlock ${startBlock} must not be after endBlock ${endBlock}`);
  }
  return { hotkey, netuid, startBlock, endBlock, perSubnet };
}

/** Validated snapshots with identical duplicates collapsed, ordered by block, netuid, hotkey. */
function readRecords(records: readonly DelegateTakeRecord[]): DelegateTakeRecord[] {
  if (!Array.isArray(records)) {
    throw new TypeError("records must be an array of delegate take records");
  }
  const byKey = new Map<string, DelegateTakeRecord>();
  for (let index = 0; index < records.length; index += 1) {
    const record: unknown = records[index];
    if (!isPlainObject(record)) {
      throw new TypeError(`record at index ${index} must be an object`);
    }
    const { hotkey, netuid, block, take } = record;
    if (typeof hotkey !== "string" || hotkey.length === 0) {
      throw new TypeError(`record at index ${index} must have a non-empty string hotkey`);
    }
    if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
      throw new RangeError(`record at index ${index} has invalid netuid ${String(netuid)}`);
    }
    if (typeof block !== "number" || !Number.isInteger(block) || block < 0 || block > MAX_BLOCK) {
      throw new RangeError(`record at index ${index} has invalid block ${String(block)}`);
    }
    if (typeof take !== "number" || !(take >= 0 && take <= 1)) {
      throw new RangeError(`record at index ${index} has invalid take ${String(take)}`);
    }
    const key = JSON.stringify([hotkey, netuid, block]);
    const existing = byKey.get(key);
    if (existing !== undefined && existing.take !== take) {
      throw new RangeError(
        `record at index ${index} conflicts with an earlier take for ${hotkey} on netuid ${netuid} at block ${block}`,
      );
    }
    byKey.set(key, { hotkey, netuid, block, take });
  }
  return [...byKey.values()].sort(
    (a, b) => a.block - b.block || a.netuid - b.netuid || compareStrings(a.hotkey, b.hotkey),
  );
}

function directionOf(delta: number | null): TakeDirection {
  if (delta === null) return "first";
  if (delta > 0) return "up";
  if (delta < 0) return "down";
  return "flat";
}

/**
 * Summarise delegate take history for a hotkey from injected `records`. Pure
 * and deterministic: equal records (in any order) and query always yield
 * equal histories.
 *
 * Records outside the requested filters are dropped before deltas are
 * computed, so each hotkey's first row in scope has a `null` delta and
 * `direction: "first"`. With `perSubnet: true`, rows are compared only with
 * the hotkey's previous row on the same subnet.
 *
 * Throws `TypeError` for malformed records or query and `RangeError` for
 * out-of-range values, conflicting duplicates or a `startBlock` after
 * `endBlock`.
 */
export function summarizeTakeHistory(
  records: readonly DelegateTakeRecord[],
  query: DelegateTakeHistoryQuery = {},
): HotkeyDelegateTakeHistory {
  const { hotkey, netuid, startBlock, endBlock, perSubnet } = readQuery(query);
  const selected = readRecords(records).filter(
    (record) =>
      (hotkey === undefined || record.hotkey === hotkey) &&
      (netuid === undefined || record.netuid === netuid) &&
      (startBlock === undefined || record.block >= startBlock) &&
      (endBlock === undefined || record.block <= endBlock),
  );

  const rows: DelegateTakeHistoryRow[] = [];
  const previousByHotkey = new Map<string, DelegateTakeRecord>();
  const previousByHotkeySubnet = new Map<string, DelegateTakeRecord>();
  const subnets = new Set<number>();
  const hotkeys = new Set<string>();
  let changeCount = 0;
  let firstBlock: number | null = null;
  let lastBlock: number | null = null;

  for (const record of selected) {
    const scopeKey = perSubnet ? JSON.stringify([record.hotkey, record.netuid]) : record.hotkey;
    const store = perSubnet ? previousByHotkeySubnet : previousByHotkey;
    const prior = store.get(scopeKey);
    const take = round6(record.take);
    const takeDelta = prior === undefined ? null : round6(record.take - prior.take);
    const direction = directionOf(takeDelta);
    const changed = direction === "up" || direction === "down";

    rows.push({
      hotkey: record.hotkey,
      netuid: record.netuid,
      block: record.block,
      take,
      takeDelta,
      blocksSincePrevious: prior === undefined ? null : record.block - prior.block,
      direction,
      changed,
    });

    store.set(scopeKey, record);
    subnets.add(record.netuid);
    hotkeys.add(record.hotkey);
    if (changed) changeCount += 1;
    if (firstBlock === null) firstBlock = record.block;
    lastBlock = record.block;
  }

  return {
    hotkey: hotkey ?? null,
    netuid: netuid ?? null,
    startBlock: startBlock ?? null,
    endBlock: endBlock ?? null,
    perSubnet,
    rowCount: rows.length,
    summary: {
      snapshotCount: rows.length,
      firstBlock,
      lastBlock,
      subnetCount: subnets.size,
      hotkeyCount: hotkeys.size,
      changeCount,
    },
    rows,
  };
}

function assertReadOnlyArgs(args: Args): void {
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${HOTKEY_DELEGATE_TAKE_HISTORY_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!QUERY_KEYS.has(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the tool's registry definition and its `tools/call` handler keyed by
 * the qualified name `sn0_hotkey_delegate_take_history`.
 *
 * The handler rejects extrinsic-style and unknown arguments, validates the
 * query, asks the guard to approve a non-mutating call, then reads the
 * injected snapshots and summarises the requested history. Failures are
 * thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildHotkeyDelegateTakeHistoryTool(
  deps: HotkeyDelegateTakeHistoryToolDeps,
): HotkeyDelegateTakeHistoryTool {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = listHotkeyDelegateTakeHistoryToolDefinitions();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const query = readQuery(args);
    const decision = guard.check({
      toolName: HOTKEY_DELEGATE_TAKE_HISTORY_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    return summarizeTakeHistory(reader.snapshots(), query);
  };

  return { definition, handlers: { [HOTKEY_DELEGATE_TAKE_HISTORY_TOOL]: handler } };
}
