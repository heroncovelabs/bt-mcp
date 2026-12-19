/**
 * High-level read-only MCP tool `sn0_metagraph_diff`.
 *
 * Compares two snapshots of a subnet metagraph (for example taken one tempo
 * apart) and reports newly registered uids, deregistered uids, hotkey
 * replacements on reused uids, and the neurons whose stake and incentive moved
 * the most. The diff is a pure function of its inputs: uids are visited in
 * ascending order, ties between movers are broken by uid, and nothing is read
 * from the chain, so the same snapshots always produce the same JSON.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_metagraph_diff`. */
export const METAGRAPH_DIFF_TOOL_NAME = "metagraph_diff";
export const METAGRAPH_DIFF_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, METAGRAPH_DIFF_TOOL_NAME);

/** Uids are stored on chain as u16. */
const MAX_UID = 65_535;
/** Number of top movers reported per metric when `top` is omitted. */
export const DEFAULT_TOP_MOVERS = 5;
/** Upper bound for `top`, matching the uid space. */
export const MAX_TOP_MOVERS = MAX_UID + 1;

const NEURON_KEYS = ["hotkey", "incentive", "stake", "uid"] as const;
const ARGUMENT_KEYS = ["after", "before", "top"] as const;

/** One neuron in a metagraph snapshot. */
export interface MetagraphNeuron {
  uid: number;
  hotkey: string;
  /** Total stake in TAO. */
  stake: number;
  /** Normalised incentive share in `[0, 1]`. */
  incentive: number;
}

export interface MetagraphSnapshot {
  neurons: MetagraphNeuron[];
}

export interface UidHotkey {
  uid: number;
  hotkey: string;
}

export interface HotkeyReplacement {
  uid: number;
  beforeHotkey: string;
  afterHotkey: string;
}

export interface MetagraphMover {
  uid: number;
  hotkey: string;
  before: number;
  after: number;
  /** `after - before`. */
  delta: number;
}

export interface MetagraphDiff {
  /** Uids only present in the `after` snapshot, ascending. */
  registered: UidHotkey[];
  /** Uids only present in the `before` snapshot, ascending. */
  deregistered: UidHotkey[];
  /** Uids present on both sides whose hotkey changed, ascending. */
  hotkeyReplacements: HotkeyReplacement[];
  /** Largest absolute stake changes among neurons that kept their uid and hotkey. */
  topStakeMovers: MetagraphMover[];
  /** Largest absolute incentive changes among neurons that kept their uid and hotkey. */
  topIncentiveMovers: MetagraphMover[];
  /** One-line human-readable summary for the agent. */
  summary: string;
}

export interface MetagraphDiffOptions {
  /** Maximum movers reported per metric; defaults to {@link DEFAULT_TOP_MOVERS}. */
  top?: number;
}

export interface MetagraphDiffToolDeps {
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface MetagraphDiffTool {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseNeuron(value: unknown, field: string): MetagraphNeuron {
  if (!isObject(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  for (const key of Object.keys(value).sort()) {
    if (!(NEURON_KEYS as readonly string[]).includes(key)) {
      throw new TypeError(`${field} has unknown field "${key}"`);
    }
  }
  const { uid, hotkey, stake, incentive } = value;
  if (typeof uid !== "number" || !Number.isInteger(uid) || uid < 0 || uid > MAX_UID) {
    throw new RangeError(`${field}.uid must be an integer between 0 and ${MAX_UID}`);
  }
  if (typeof hotkey !== "string" || hotkey.length === 0) {
    throw new TypeError(`${field}.hotkey must be a non-empty string`);
  }
  if (!isNonNegativeFinite(stake)) {
    throw new RangeError(`${field}.stake must be a finite number >= 0`);
  }
  if (!isNonNegativeFinite(incentive) || incentive > 1) {
    throw new RangeError(`${field}.incentive must be a number between 0 and 1`);
  }
  return { uid, hotkey, stake, incentive };
}

/**
 * Validate an untrusted metagraph snapshot, rejecting unknown fields,
 * malformed neurons and duplicate uids.
 */
export function parseMetagraphSnapshot(value: unknown, field: string): MetagraphSnapshot {
  if (!isObject(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  for (const key of Object.keys(value).sort()) {
    if (key !== "neurons") {
      throw new TypeError(`${field} has unknown field "${key}"`);
    }
  }
  if (!Array.isArray(value.neurons)) {
    throw new TypeError(`${field}.neurons must be an array`);
  }
  const seen = new Set<number>();
  const neurons = value.neurons.map((raw: unknown, index: number) => {
    const neuron = parseNeuron(raw, `${field}.neurons[${index}]`);
    if (seen.has(neuron.uid)) {
      throw new TypeError(`${field}.neurons has duplicate uid ${neuron.uid}`);
    }
    seen.add(neuron.uid);
    return neuron;
  });
  return { neurons };
}

/** Validate the optional `top` argument, applying the default when absent. */
export function parseTopMovers(value: unknown): number {
  if (value === undefined) return DEFAULT_TOP_MOVERS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_TOP_MOVERS) {
    throw new RangeError(`top must be an integer between 0 and ${MAX_TOP_MOVERS}`);
  }
  return value;
}

function byUid(snapshot: MetagraphSnapshot): Map<number, MetagraphNeuron> {
  return new Map(snapshot.neurons.map((neuron) => [neuron.uid, neuron]));
}

function sortedUids(neurons: Map<number, MetagraphNeuron>): number[] {
  return [...neurons.keys()].sort((a, b) => a - b);
}

/** Non-zero movers ordered by absolute delta descending, then uid ascending. */
function topMovers(
  pairs: ReadonlyArray<[MetagraphNeuron, MetagraphNeuron]>,
  metric: "stake" | "incentive",
  top: number,
): MetagraphMover[] {
  return pairs
    .map(([a, b]) => ({ uid: b.uid, hotkey: b.hotkey, before: a[metric], after: b[metric], delta: b[metric] - a[metric] }))
    .filter((mover) => mover.delta !== 0)
    .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta) || x.uid - y.uid)
    .slice(0, top);
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function summarize(diff: Omit<MetagraphDiff, "summary">): string {
  const { registered, deregistered, hotkeyReplacements, topStakeMovers, topIncentiveMovers } = diff;
  if (
    registered.length + deregistered.length + hotkeyReplacements.length + topStakeMovers.length + topIncentiveMovers.length ===
    0
  ) {
    return "No metagraph changes";
  }
  return [
    `${registered.length} registered`,
    `${deregistered.length} deregistered`,
    plural(hotkeyReplacements.length, "hotkey replacement"),
    plural(topStakeMovers.length, "top stake mover"),
    plural(topIncentiveMovers.length, "top incentive mover"),
  ].join(", ");
}

/**
 * Diff two metagraph snapshots.
 *
 * A uid whose hotkey changed is reported as a replacement and excluded from
 * the movers, since its stake and incentive belong to a different neuron.
 * Movers with a zero delta are omitted. Inputs are not mutated.
 */
export function diffMetagraphs(
  before: MetagraphSnapshot,
  after: MetagraphSnapshot,
  options: MetagraphDiffOptions = {},
): MetagraphDiff {
  const top = options.top ?? DEFAULT_TOP_MOVERS;
  const a = byUid(before);
  const b = byUid(after);

  const registered: UidHotkey[] = [];
  const hotkeyReplacements: HotkeyReplacement[] = [];
  const kept: Array<[MetagraphNeuron, MetagraphNeuron]> = [];
  for (const uid of sortedUids(b)) {
    const next = b.get(uid)!;
    const prev = a.get(uid);
    if (prev === undefined) {
      registered.push({ uid, hotkey: next.hotkey });
    } else if (prev.hotkey !== next.hotkey) {
      hotkeyReplacements.push({ uid, beforeHotkey: prev.hotkey, afterHotkey: next.hotkey });
    } else {
      kept.push([prev, next]);
    }
  }
  const deregistered = sortedUids(a)
    .filter((uid) => !b.has(uid))
    .map((uid) => ({ uid, hotkey: a.get(uid)!.hotkey }));

  const diff = {
    registered,
    deregistered,
    hotkeyReplacements,
    topStakeMovers: topMovers(kept, "stake", top),
    topIncentiveMovers: topMovers(kept, "incentive", top),
  };
  return { ...diff, summary: summarize(diff) };
}

function snapshotSchema(description: string): Record<string, unknown> {
  return {
    type: "object",
    description,
    properties: {
      neurons: {
        type: "array",
        items: {
          type: "object",
          properties: {
            uid: { type: "integer", minimum: 0, maximum: MAX_UID },
            hotkey: { type: "string", minLength: 1 },
            stake: { type: "number", minimum: 0 },
            incentive: { type: "number", minimum: 0, maximum: 1 },
          },
          required: ["uid", "hotkey", "stake", "incentive"],
          additionalProperties: false,
        },
      },
    },
    required: ["neurons"],
    additionalProperties: false,
  };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function metagraphDiffToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: METAGRAPH_DIFF_TOOL_NAME,
          description:
            "Read-only diff of two subnet metagraph snapshots: newly registered uids, deregistered uids, " +
            "hotkey replacements, and top stake/incentive movers.",
          inputSchema: {
            type: "object",
            properties: {
              before: snapshotSchema("Baseline metagraph snapshot"),
              after: snapshotSchema("Metagraph snapshot compared against the baseline"),
              top: {
                type: "integer",
                minimum: 0,
                maximum: MAX_TOP_MOVERS,
                description: `Maximum movers reported per metric (default ${DEFAULT_TOP_MOVERS})`,
              },
            },
            required: ["before", "after"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the definition and `tools/call` handler for `sn0_metagraph_diff`.
 *
 * The handler rejects any argument other than `before`, `after` and `top`,
 * validates the input, asks the guard to approve a non-mutating hub call, then
 * diffs the snapshots. Failures are thrown so `handleMcpRequest` reports them
 * as tool errors.
 */
export function buildMetagraphDiffTool(deps: MetagraphDiffToolDeps): MetagraphDiffTool {
  const { guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!(ARGUMENT_KEYS as readonly string[]).includes(key)) {
        throw new TypeError(`unknown argument "${key}"; ${METAGRAPH_DIFF_QUALIFIED_NAME} is read-only`);
      }
    }
    const before = parseMetagraphSnapshot(args.before, "before");
    const after = parseMetagraphSnapshot(args.after, "after");
    const top = parseTopMovers(args.top);
    const decision = guard.check({
      toolName: METAGRAPH_DIFF_QUALIFIED_NAME,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return diffMetagraphs(before, after, { top });
  };

  return {
    definition: metagraphDiffToolDefinition(),
    handlers: { [METAGRAPH_DIFF_QUALIFIED_NAME]: handler },
  };
}
