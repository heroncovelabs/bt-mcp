/**
 * Read-only `sn0_hotkey_stake_delta` tool.
 *
 * Compares the per-hotkey stake of a subnet between two snapshots supplied by
 * an injected `HotkeyStakeSnapshotReader` and reports one delta record per
 * hotkey present in either snapshot.
 *
 * Rounding and sign rules are fixed so the same snapshots always produce the
 * same JSON:
 * - stakes are rounded to 6 decimals, half away from zero, before diffing;
 * - `delta` is `afterStake - beforeStake` of the rounded stakes, rounded again
 *   to 6 decimals to drop floating-point noise, and never `-0`;
 * - `direction` follows the sign of the rounded `delta`, so a change smaller
 *   than half a micro-unit is reported as `"unchanged"`;
 * - records are ordered by descending absolute delta, then ascending hotkey.
 *
 * Calls pass the `CallGuard` as non-mutating requests and never sign or submit
 * extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

const MAX_NETUID = 65_535;

/** Decimal places kept for stakes and deltas. */
const STAKE_DECIMALS = 6;
const STAKE_SCALE = 10 ** STAKE_DECIMALS;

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

/** Stake of one hotkey; additional fields may be present and are ignored. */
export interface HotkeyStake {
  hotkey: string;
  /** Non-negative stake amount (TAO, or any consistent unit). */
  stake: number;
}

/** Stake of every hotkey of a subnet at a given block. */
export interface HotkeyStakeSnapshot {
  block: number;
  stakes: readonly HotkeyStake[];
}

/** Read-only view of stake snapshots; implementations must not submit extrinsics. */
export interface HotkeyStakeSnapshotReader {
  /** Baseline and comparison snapshots of a subnet, or `undefined` when unavailable. */
  snapshots(netuid: number): { before: HotkeyStakeSnapshot; after: HotkeyStakeSnapshot } | undefined;
}

export interface HotkeyStakeDeltaToolDeps {
  reader: HotkeyStakeSnapshotReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export type StakeDeltaDirection = "increase" | "decrease" | "unchanged";

/** Whether the hotkey appears in both snapshots or only one of them. */
export type HotkeyPresence = "both" | "added" | "removed";

/** Stake change of one hotkey. */
export interface HotkeyStakeDelta {
  hotkey: string;
  presence: HotkeyPresence;
  /** Rounded stake in the `before` snapshot; 0 when absent. */
  beforeStake: number;
  /** Rounded stake in the `after` snapshot; 0 when absent. */
  afterStake: number;
  /** Rounded `afterStake - beforeStake`. */
  delta: number;
  direction: StakeDeltaDirection;
}

export interface HotkeyStakeDiff {
  beforeBlock: number;
  afterBlock: number;
  /** One record per hotkey, by descending `|delta|` then ascending hotkey. */
  deltas: HotkeyStakeDelta[];
  totals: { beforeStake: number; afterStake: number; delta: number; direction: StakeDeltaDirection };
  /** Number of records per direction. */
  counts: Record<StakeDeltaDirection, number>;
}

export interface HotkeyStakeDeltaReport extends HotkeyStakeDiff {
  netuid: number;
}

export interface HotkeyStakeDeltaTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "hotkey_stake_delta",
  description:
    "Read-only per-hotkey stake deltas of a subnet between two snapshots, rounded to 6 decimals " +
    "and ordered by largest absolute change.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_hotkey_stake_delta`. */
export const HOTKEY_STAKE_DELTA_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

/** Round to {@link STAKE_DECIMALS} decimals, half away from zero; `+ 0` turns `-0` into `0`. */
function roundStake(value: number): number {
  return (Math.sign(value) * Math.round(Math.abs(value) * STAKE_SCALE)) / STAKE_SCALE + 0;
}

function directionOf(delta: number): StakeDeltaDirection {
  if (delta > 0) {
    return "increase";
  }
  return delta < 0 ? "decrease" : "unchanged";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate an untrusted snapshot into its block and a map of hotkey to rounded
 * stake, rejecting malformed entries and duplicate hotkeys.
 */
function parseSnapshot(value: unknown, field: string): { block: number; stakes: Map<string, number> } {
  if (!isObject(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  const { block } = value;
  if (typeof block !== "number" || !Number.isSafeInteger(block) || block < 0) {
    throw new RangeError(`${field}.block must be a non-negative integer`);
  }
  if (!Array.isArray(value.stakes)) {
    throw new TypeError(`${field}.stakes must be an array`);
  }
  const stakes = new Map<string, number>();
  value.stakes.forEach((raw: unknown, index: number) => {
    const at = `${field}.stakes[${index}]`;
    if (!isObject(raw)) {
      throw new TypeError(`${at} must be an object`);
    }
    if (typeof raw.hotkey !== "string" || raw.hotkey.length === 0) {
      throw new TypeError(`${at}.hotkey must be a non-empty string`);
    }
    if (typeof raw.stake !== "number" || !Number.isFinite(raw.stake) || raw.stake < 0) {
      throw new RangeError(`${at}.stake must be a finite non-negative number`);
    }
    if (stakes.has(raw.hotkey)) {
      throw new RangeError(`${field}.stakes has duplicate hotkey "${raw.hotkey}"`);
    }
    stakes.set(raw.hotkey, roundStake(raw.stake));
  });
  return { block: block + 0, stakes };
}

/** Code-unit order, independent of locale. */
function compareHotkeys(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/**
 * Diff the per-hotkey stake of two snapshots.
 *
 * Every hotkey present in either snapshot gets one record; a hotkey absent from
 * one side counts as having zero stake there. See the module documentation for
 * the rounding, sign and ordering rules. Inputs are validated and never
 * mutated.
 *
 * @throws TypeError when a snapshot or stake entry is malformed.
 * @throws RangeError when a block is not a non-negative integer, `after.block`
 *   precedes `before.block`, a stake is negative or not finite, or a hotkey is
 *   duplicated within a snapshot.
 */
export function diffHotkeyStakes(before: HotkeyStakeSnapshot, after: HotkeyStakeSnapshot): HotkeyStakeDiff {
  const a = parseSnapshot(before, "before");
  const b = parseSnapshot(after, "after");
  if (b.block < a.block) {
    throw new RangeError(`after.block ${b.block} precedes before.block ${a.block}`);
  }

  const hotkeys = [...new Set([...a.stakes.keys(), ...b.stakes.keys()])];
  const deltas = hotkeys
    .map((hotkey): HotkeyStakeDelta => {
      const beforeStake = a.stakes.get(hotkey);
      const afterStake = b.stakes.get(hotkey);
      const presence: HotkeyPresence =
        beforeStake === undefined ? "added" : afterStake === undefined ? "removed" : "both";
      const delta = roundStake((afterStake ?? 0) - (beforeStake ?? 0));
      return {
        hotkey,
        presence,
        beforeStake: beforeStake ?? 0,
        afterStake: afterStake ?? 0,
        delta,
        direction: directionOf(delta),
      };
    })
    .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta) || compareHotkeys(x.hotkey, y.hotkey));

  const sum = (pick: (record: HotkeyStakeDelta) => number) =>
    roundStake(deltas.reduce((total, record) => total + pick(record), 0));
  const beforeStake = sum((record) => record.beforeStake);
  const afterStake = sum((record) => record.afterStake);
  const delta = roundStake(afterStake - beforeStake);

  const counts: Record<StakeDeltaDirection, number> = { increase: 0, decrease: 0, unchanged: 0 };
  for (const record of deltas) {
    counts[record.direction] += 1;
  }

  return {
    beforeBlock: a.block,
    afterBlock: b.block,
    deltas,
    totals: { beforeStake, afterStake, delta, direction: directionOf(delta) },
    counts,
  };
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid + 0;
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(`refusing mutating/extrinsic call: "${HOTKEY_STAKE_DELTA_TOOL}" is read-only (argument "${key}")`);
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
 * approve a non-mutating call for the subnet, then reads the subnet's snapshot
 * pair and diffs it. Failures are thrown so `handleMcpRequest` reports them as
 * tool errors.
 */
export function buildHotkeyStakeDeltaTool(deps: HotkeyStakeDeltaToolDeps): HotkeyStakeDeltaTool {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): HotkeyStakeDeltaReport => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const decision = guard.check({
      toolName: HOTKEY_STAKE_DELTA_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const pair = reader.snapshots(netuid);
    if (pair === undefined) {
      throw new Error(`no stake snapshots for subnet ${netuid}`);
    }
    return { netuid, ...diffHotkeyStakes(pair.before, pair.after) };
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [HOTKEY_STAKE_DELTA_TOOL]: handler } };
}
