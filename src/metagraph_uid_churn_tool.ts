/**
 * Read-only `sn0_metagraph_uid_churn` tool.
 *
 * Reports per-uid hotkey churn between two metagraph snapshots: every uid
 * whose hotkey changed, appeared or disappeared. A uid's hotkey churned when
 * it is present in only one snapshot (`added` / `removed`), when its hotkey
 * changed (`replaced`), or when its hotkey was dropped and the same hotkey
 * moved to another uid (`moved`). A hotkey that moves between uids therefore
 * flags both the uid that lost it and the uid that gained it.
 *
 * The churn record is a pure function of the two snapshots: uids are reported
 * in ascending order, ties between churned uids are broken by uid, and
 * nothing is read from the chain, so the same snapshots always produce the
 * same JSON. Calls pass the `CallGuard` as non-mutating requests and never
 * sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Uids are stored on chain as u16. */
const MAX_UID = 65_535;

/** Number of churned uids returned when the caller configures no `limit`. */
export const DEFAULT_CHURN_LIMIT = 256;

/** Upper bound accepted for `limit`. */
export const MAX_CHURN_LIMIT = 4_096;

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

/**
 * One neuron of a metagraph snapshot, as relevant to hotkey churn. Only `uid`
 * and `hotkey` are read; additional metagraph fields may be present and are
 * ignored.
 */
export interface MetagraphUidNeuron {
  uid: number;
  hotkey: string;
}

/** Neurons of one subnet metagraph at a given block. */
export interface MetagraphUidSnapshot {
  block: number;
  neurons: readonly MetagraphUidNeuron[];
}

/** How the hotkey of a uid differs between the `before` and `after` snapshots. */
export type UidChurnKind = "added" | "removed" | "replaced" | "moved";

/** One uid whose hotkey churn is reported. */
export interface UidChurnEntry {
  uid: number;
  /** Hotkey in the `before` snapshot, or `null` when the uid is absent there. */
  beforeHotkey: string | null;
  /** Hotkey in the `after` snapshot, or `null` when the uid is absent there. */
  afterHotkey: string | null;
  /**
   * - `added`: uid present only in `after`;
   * - `removed`: uid present only in `before`;
   * - `replaced`: uid present in both with different hotkeys, each appearing
   *   only at that uid;
   * - `moved`: uid present in both with different hotkeys, where the `before`
   *   hotkey is registered at another uid in `after`, the `after` hotkey was
   *   registered at another uid in `before`, or both.
   */
  kind: UidChurnKind;
}

/** Per-uid hotkey churn between two metagraph snapshots. */
export interface MetagraphUidChurn {
  /** Uids in the `before` snapshot. */
  beforeCount: number;
  /** Uids in the `after` snapshot. */
  afterCount: number;
  /** `afterCount - beforeCount`. */
  delta: number;
  /** Uids only present in the `after` snapshot, ascending. */
  addedUids: number[];
  /** Uids only present in the `before` snapshot, ascending. */
  removedUids: number[];
  /** Uids present in both snapshots whose hotkey changed, ascending. */
  changedUids: number[];
  /** Every churned uid, ascending. */
  churnedUids: number[];
  /** Number of churned uids, capped by `limit` at most. */
  churnCount: number;
  /** Share of the `after` snapshot's uids that churned, rounded to 6 decimals; 0 when `after` is empty. */
  churnRate: number;
  /** Effective number of churned uids reported at most. */
  limit: number;
  /** Churned uids with both hotkeys, ascending, at most `limit` entries. */
  uidChanges: UidChurnEntry[];
  /** One-line human-readable summary for the agent. */
  summary: string;
}

export interface UidChurnOptions {
  /** Maximum churned uids reported in `uidChanges`; defaults to {@link DEFAULT_CHURN_LIMIT}. */
  limit?: number;
}

/** Churn record of the two injected snapshots, stamped with their blocks. */
export interface MetagraphUidChurnReport extends MetagraphUidChurn {
  beforeBlock: number;
  afterBlock: number;
}

export interface MetagraphUidChurnToolDeps {
  /** Baseline metagraph snapshot, e.g. taken before an epoch or tempo. */
  before: MetagraphUidSnapshot;
  /** Newer metagraph snapshot compared against `before`. */
  after: MetagraphUidSnapshot;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface MetagraphUidChurnTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "metagraph_uid_churn",
  description:
    "Report per-uid hotkey churn between an injected before/after metagraph snapshot pair: added, removed and " +
    "hotkey-changed uids with counts and churn rate, ascending by uid and capped at `limit`. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      limit: {
        type: "integer",
        minimum: 0,
        maximum: MAX_CHURN_LIMIT,
        default: DEFAULT_CHURN_LIMIT,
        description: `Maximum number of churned uids returned in uidChanges (default ${DEFAULT_CHURN_LIMIT})`,
      },
    },
    required: [],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_metagraph_uid_churn`. */
export const METAGRAPH_UID_CHURN_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readUid(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_UID) {
    throw new RangeError(`${field} must be an integer between 0 and ${MAX_UID}`);
  }
  // Normalize -0 to 0 so outputs are stable JSON without negative zero.
  return value === 0 ? 0 : value;
}

function readBlock(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw new RangeError(`${field} must be a non-negative integer block number`);
  }
  // Normalize -0 to 0 so outputs are stable JSON without negative zero.
  return value === 0 ? 0 : value;
}

function readHotkey(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

/** Validate a standalone `limit` value; `0` is allowed and reports no details. */
function readLimitValue(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_CHURN_LIMIT) {
    throw new RangeError(`limit must be an integer between 0 and ${MAX_CHURN_LIMIT}`);
  }
  return value;
}

/** Validate the optional `limit` argument, applying the default when absent. */
export function parseUidChurnLimit(value: unknown): number {
  return value === undefined ? DEFAULT_CHURN_LIMIT : readLimitValue(value);
}

/** Validate a snapshot into a uid -> hotkey map, rejecting malformed and duplicate neurons. */
function indexSnapshot(value: unknown, field: string): Map<number, string> {
  if (!isObject(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  if (!Array.isArray(value.neurons)) {
    throw new TypeError(`${field}.neurons must be an array`);
  }
  const byUid = new Map<number, string>();
  value.neurons.forEach((raw: unknown, index: number) => {
    const at = `${field}.neurons[${index}]`;
    if (!isObject(raw)) {
      throw new TypeError(`${at} must be an object`);
    }
    const uid = readUid(raw.uid, `${at}.uid`);
    const hotkey = readHotkey(raw.hotkey, `${at}.hotkey`);
    if (byUid.has(uid)) {
      throw new RangeError(`${field}.neurons has duplicate uid ${uid}`);
    }
    byUid.set(uid, hotkey);
  });
  return byUid;
}

function readSnapshotBlock(snapshot: unknown, field: string): number {
  if (!isObject(snapshot)) {
    throw new TypeError(`${field} must be an object`);
  }
  return readBlock(snapshot.block, `${field}.block`);
}

/** First uid of `byUid` holding `hotkey`, or `undefined`. */
function uidHolding(byUid: Map<number, string>, hotkey: string): number | undefined {
  for (const [uid, candidate] of byUid) {
    if (candidate === hotkey) return uid;
  }
  return undefined;
}

/** Round to 6 decimals; `+ 0` turns `-0` into `0` for stable JSON. */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6 + 0;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function summarize(
  counts: { added: number; removed: number; replaced: number; moved: number },
  churnCount: number,
  churnRate: number,
  total: number,
): string {
  const detail = [
    `${counts.added} added`,
    `${counts.removed} removed`,
    plural(counts.replaced, "replaced hotkey"),
    plural(counts.moved, "moved hotkey"),
  ].join(", ");
  if (churnCount === 0) {
    return `No uid hotkey churn (${detail})`;
  }
  return `${plural(churnCount, "churned uid")} of ${total} (${round6(churnRate * 100)}%): ${detail}`;
}

/**
 * Compute the per-uid hotkey churn between two metagraph snapshots. Pure and
 * deterministic; the inputs are validated and never mutated, and the result
 * does not depend on neuron order.
 *
 * `churnCount`, the `added`/`removed`/`replaced`/`moved` summary counts and
 * `churnRate` cover every churned uid, before the `limit` cut applied to
 * `uidChanges`.
 *
 * @throws TypeError when a snapshot, neuron or hotkey is malformed.
 * @throws RangeError when a uid is not an integer between 0 and 65535, a uid
 *   is duplicated within a snapshot, or `limit` is outside 0..`MAX_CHURN_LIMIT`.
 */
export function computeUidChurn(
  before: MetagraphUidSnapshot,
  after: MetagraphUidSnapshot,
  options: UidChurnOptions = {},
): MetagraphUidChurn {
  const limit = parseUidChurnLimit(options.limit);
  const byUidBefore = indexSnapshot(before, "before");
  const byUidAfter = indexSnapshot(after, "after");

  const added: UidChurnEntry[] = [];
  const removed: UidChurnEntry[] = [];
  const replaced: UidChurnEntry[] = [];
  const moved: UidChurnEntry[] = [];

  for (const uid of [...byUidBefore.keys()].sort((a, b) => a - b)) {
    const beforeHotkey = byUidBefore.get(uid)!;
    const afterHotkey = byUidAfter.get(uid);
    if (afterHotkey === undefined) {
      removed.push({ uid, beforeHotkey, afterHotkey: null, kind: "removed" });
    } else if (afterHotkey !== beforeHotkey) {
      const relocated =
        uidHolding(byUidAfter, beforeHotkey) !== undefined || uidHolding(byUidBefore, afterHotkey) !== undefined;
      const entry: UidChurnEntry = { uid, beforeHotkey, afterHotkey, kind: relocated ? "moved" : "replaced" };
      (relocated ? moved : replaced).push(entry);
    }
  }
  for (const uid of [...byUidAfter.keys()].sort((a, b) => a - b)) {
    if (!byUidBefore.has(uid)) {
      added.push({ uid, beforeHotkey: null, afterHotkey: byUidAfter.get(uid)!, kind: "added" });
    }
  }

  const ordered = [...added, ...removed, ...replaced, ...moved].sort((a, b) => a.uid - b.uid);
  const churnCount = ordered.length;
  const afterCount = byUidAfter.size;
  const churnRate = afterCount === 0 ? 0 : round6(churnCount / afterCount);

  return {
    beforeCount: byUidBefore.size,
    afterCount,
    delta: afterCount - byUidBefore.size,
    addedUids: added.map((entry) => entry.uid),
    removedUids: removed.map((entry) => entry.uid),
    changedUids: [...replaced, ...moved].sort((a, b) => a.uid - b.uid).map((entry) => entry.uid),
    churnedUids: ordered.map((entry) => entry.uid),
    churnCount,
    churnRate,
    limit,
    uidChanges: ordered.slice(0, limit),
    summary: summarize(
      { added: added.length, removed: removed.length, replaced: replaced.length, moved: moved.length },
      churnCount,
      churnRate,
      afterCount,
    ),
  };
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${METAGRAPH_UID_CHURN_TOOL}" is read-only (argument "${key}")`,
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
 * approve a non-mutating hub call, then reports the hotkey churn between the
 * injected snapshots. Failures are thrown so `handleMcpRequest` reports them
 * as tool errors.
 */
export function buildMetagraphUidChurnTool(deps: MetagraphUidChurnToolDeps): MetagraphUidChurnTool {
  const { before, after, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): MetagraphUidChurnReport => {
    assertReadOnlyArgs(args);
    const limit = parseUidChurnLimit(args.limit);
    const decision = guard.check({
      toolName: METAGRAPH_UID_CHURN_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    const churn = computeUidChurn(before, after, { limit });
    return { beforeBlock: readSnapshotBlock(before, "before"), afterBlock: readSnapshotBlock(after, "after"), ...churn };
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [METAGRAPH_UID_CHURN_TOOL]: handler } };
}
