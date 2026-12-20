/**
 * Read-only `sn0_metagraph_neuron_count_diff` tool.
 *
 * Compares two multi-subnet metagraph snapshots and reports, per subnet, how
 * many neurons it had before and after and which neurons were added or
 * removed. A neuron is identified by its `(uid, hotkey)` pair, so a uid reused
 * by a new hotkey counts as one removal and one addition.
 *
 * The diff is a pure function of its inputs: subnets are reported by ascending
 * netuid and neurons by ascending uid, so the same snapshots always produce the
 * same JSON. Calls pass the `CallGuard` as non-mutating requests and never sign
 * or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Netuids and uids are stored on chain as u16. */
const MAX_U16 = 65_535;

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
 * One neuron of a subnet metagraph. Only `uid` and `hotkey` are read;
 * additional metagraph fields may be present and are ignored.
 */
export interface MetagraphNeuronRef {
  uid: number;
  hotkey: string;
}

export interface SubnetNeurons {
  netuid: number;
  neurons: readonly MetagraphNeuronRef[];
}

/** Neurons of every tracked subnet at one point in time. */
export interface MetagraphNeuronSnapshot {
  subnets: readonly SubnetNeurons[];
}

/** Neuron count change of one subnet. */
export interface SubnetNeuronCountDiff {
  netuid: number;
  /** Neurons in the `before` snapshot; 0 when the subnet was absent. */
  beforeCount: number;
  /** Neurons in the `after` snapshot; 0 when the subnet is absent. */
  afterCount: number;
  /** `afterCount - beforeCount`. */
  delta: number;
  /** Neurons only present in `after`, ascending by uid. */
  added: MetagraphNeuronRef[];
  /** Neurons only present in `before`, ascending by uid. */
  removed: MetagraphNeuronRef[];
}

export interface MetagraphNeuronCountDiff {
  /** Every subnet present in either snapshot, ascending by netuid. */
  subnets: SubnetNeuronCountDiff[];
  totals: { beforeCount: number; afterCount: number; delta: number; added: number; removed: number };
  /** One-line human-readable summary for the agent. */
  summary: string;
}

export interface MetagraphNeuronCountDiffToolDeps {
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface MetagraphNeuronCountDiffTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

function snapshotSchema(description: string): Record<string, unknown> {
  return {
    type: "object",
    description,
    properties: {
      subnets: {
        type: "array",
        items: {
          type: "object",
          properties: {
            netuid: { type: "integer", minimum: 0, maximum: MAX_U16 },
            neurons: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  uid: { type: "integer", minimum: 0, maximum: MAX_U16 },
                  hotkey: { type: "string", minLength: 1 },
                },
                required: ["uid", "hotkey"],
              },
            },
          },
          required: ["netuid", "neurons"],
          additionalProperties: false,
        },
      },
    },
    required: ["subnets"],
    additionalProperties: false,
  };
}

const TOOL: SubnetTool = {
  name: "metagraph_neuron_count_diff",
  description:
    "Read-only diff of neuron counts between two metagraph snapshots, reporting per-subnet " +
    "neuron additions and removals ordered by netuid and uid.",
  inputSchema: {
    type: "object",
    properties: {
      before: snapshotSchema("Baseline metagraph snapshot"),
      after: snapshotSchema("Metagraph snapshot compared against the baseline"),
    },
    required: ["before", "after"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_metagraph_neuron_count_diff`. */
export const METAGRAPH_NEURON_COUNT_DIFF_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readU16(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_U16) {
    throw new RangeError(`${field} must be an integer between 0 and ${MAX_U16}`);
  }
  // Normalize -0 to 0 so outputs are stable JSON without negative zero.
  return value === 0 ? 0 : value;
}

function assertKnownKeys(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value).sort()) {
    if (!allowed.includes(key)) {
      throw new TypeError(`${field} has unknown field "${key}"`);
    }
  }
}

function parseNeurons(value: unknown, field: string): MetagraphNeuronRef[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${field} must be an array`);
  }
  const seen = new Set<number>();
  return value.map((raw: unknown, index: number) => {
    const at = `${field}[${index}]`;
    if (!isObject(raw)) {
      throw new TypeError(`${at} must be an object`);
    }
    const uid = readU16(raw.uid, `${at}.uid`);
    if (typeof raw.hotkey !== "string" || raw.hotkey.length === 0) {
      throw new TypeError(`${at}.hotkey must be a non-empty string`);
    }
    if (seen.has(uid)) {
      throw new RangeError(`${field} has duplicate uid ${uid}`);
    }
    seen.add(uid);
    return { uid, hotkey: raw.hotkey };
  });
}

/**
 * Validate an untrusted snapshot into a map of netuid to neurons keyed by uid,
 * rejecting unknown fields, malformed neurons, duplicate netuids and duplicate
 * uids within a subnet.
 */
function parseSnapshot(value: unknown, field: string): Map<number, Map<number, string>> {
  if (!isObject(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  assertKnownKeys(value, ["subnets"], field);
  if (!Array.isArray(value.subnets)) {
    throw new TypeError(`${field}.subnets must be an array`);
  }
  const subnets = new Map<number, Map<number, string>>();
  value.subnets.forEach((raw: unknown, index: number) => {
    const at = `${field}.subnets[${index}]`;
    if (!isObject(raw)) {
      throw new TypeError(`${at} must be an object`);
    }
    assertKnownKeys(raw, ["netuid", "neurons"], at);
    const netuid = readU16(raw.netuid, `${at}.netuid`);
    if (subnets.has(netuid)) {
      throw new RangeError(`${field}.subnets has duplicate netuid ${netuid}`);
    }
    const neurons = parseNeurons(raw.neurons, `${at}.neurons`);
    subnets.set(netuid, new Map(neurons.map((neuron) => [neuron.uid, neuron.hotkey])));
  });
  return subnets;
}

/** Neurons of `from` whose `(uid, hotkey)` pair is missing in `other`, ascending by uid. */
function missingFrom(from: Map<number, string>, other: Map<number, string>): MetagraphNeuronRef[] {
  return [...from.entries()]
    .filter(([uid, hotkey]) => other.get(uid) !== hotkey)
    .sort(([a], [b]) => a - b)
    .map(([uid, hotkey]) => ({ uid, hotkey }));
}

function summarize(subnets: readonly SubnetNeuronCountDiff[], added: number, removed: number): string {
  const changed = subnets.filter((subnet) => subnet.added.length + subnet.removed.length > 0).length;
  if (changed === 0) {
    return "No neuron count changes";
  }
  return `${added} added, ${removed} removed across ${changed} of ${subnets.length} subnet${subnets.length === 1 ? "" : "s"}`;
}

/**
 * Diff the per-subnet neuron counts of two metagraph snapshots.
 *
 * Every subnet present in either snapshot is reported, ascending by netuid; a
 * subnet absent from one side counts as having no neurons there. Inputs are
 * validated and never mutated.
 *
 * @throws TypeError when a snapshot, subnet or neuron is malformed or has
 *   unknown fields.
 * @throws RangeError when a netuid or uid is not an integer between 0 and
 *   65535, or a netuid or uid within a subnet is duplicated.
 */
export function diffMetagraphNeuronCounts(
  before: MetagraphNeuronSnapshot,
  after: MetagraphNeuronSnapshot,
): MetagraphNeuronCountDiff {
  const a = parseSnapshot(before, "before");
  const b = parseSnapshot(after, "after");
  const empty = new Map<number, string>();
  const netuids = [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => x - y);

  const subnets = netuids.map((netuid): SubnetNeuronCountDiff => {
    const prev = a.get(netuid) ?? empty;
    const next = b.get(netuid) ?? empty;
    return {
      netuid,
      beforeCount: prev.size,
      afterCount: next.size,
      delta: next.size - prev.size,
      added: missingFrom(next, prev),
      removed: missingFrom(prev, next),
    };
  });

  const sum = (pick: (subnet: SubnetNeuronCountDiff) => number) =>
    subnets.reduce((total, subnet) => total + pick(subnet), 0);
  const beforeCount = sum((subnet) => subnet.beforeCount);
  const afterCount = sum((subnet) => subnet.afterCount);
  const added = sum((subnet) => subnet.added.length);
  const removed = sum((subnet) => subnet.removed.length);
  return {
    subnets,
    totals: { beforeCount, afterCount, delta: afterCount - beforeCount, added, removed },
    summary: summarize(subnets, added, removed),
  };
}

function assertReadOnlyArgs(args: Record<string, unknown>): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${METAGRAPH_NEURON_COUNT_DIFF_TOOL}" is read-only (argument "${key}")`,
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
 * approve a non-mutating hub call, then diffs the `before` and `after`
 * snapshots. Failures are thrown so `handleMcpRequest` reports them as tool
 * errors.
 */
export function buildMetagraphNeuronCountDiffTool(
  deps: MetagraphNeuronCountDiffToolDeps,
): MetagraphNeuronCountDiffTool {
  const { guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): MetagraphNeuronCountDiff => {
    assertReadOnlyArgs(args);
    const decision = guard.check({
      toolName: METAGRAPH_NEURON_COUNT_DIFF_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return diffMetagraphNeuronCounts(
      args.before as MetagraphNeuronSnapshot,
      args.after as MetagraphNeuronSnapshot,
    );
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [METAGRAPH_NEURON_COUNT_DIFF_TOOL]: handler } };
}
