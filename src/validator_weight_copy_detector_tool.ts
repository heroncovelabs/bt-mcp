/**
 * Read-only `sn0_validator_weight_copy_detector` tool.
 *
 * Detects validators whose weight vectors are copies of each other: hotkeys
 * that assign the same weight to the same target uids, regardless of weight
 * scaling or the order the weights were written in.
 *
 * Normalisation rules used to decide whether two records are copies:
 * - weights on non-positive values or non-finite numbers are ignored, so a
 *   zero weight and an omitted uid are equivalent;
 * - each vector is scaled so its largest weight is 1, so a proportional copy
 *   (for example `[20, 10]` and `[2, 1]`) counts as the same vector;
 * - the order of the entries is irrelevant.
 *
 * Copies are grouped by their canonical normalised vector, identified by a
 * stable hash. Two vectors whose normalised weights differ by more than the
 * relative tolerance (1e-9 by default, which absorbs integer rounding of u16
 * weights) are not treated as copies. The result always lists every hotkey,
 * in a deterministic order, so the same records always produce the same JSON.
 *
 * Weight records come from an injected `ValidatorWeightRecord` list, so the
 * detector reads nothing from the chain. The tool handler accepts no
 * arguments and asks the `CallGuard` to approve a non-mutating hub call; it
 * never signs or submits extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_validator_weight_copy_detector`. */
export const WEIGHT_COPY_DETECTOR_TOOL_NAME = "validator_weight_copy_detector";
/** Qualified MCP name of the tool: `sn0_validator_weight_copy_detector`. */
export const WEIGHT_COPY_DETECTOR_TOOL = qualifyToolName(HUB_NETUID, WEIGHT_COPY_DETECTOR_TOOL_NAME);

/** Maximum number of decimals kept in normalised weights and reported similarity. */
const NORMALISED_DECIMALS = 12;
/** Maximum number of decimals kept in reported `maxRelativeDifference`. */
const SIMILARITY_DECIMALS = 6;
/** Default relative tolerance used when comparing normalised weights. */
export const DEFAULT_WEIGHT_TOLERANCE = 1e-9;
/** Largest accepted `tolerance` option (0.1%). */
export const MAX_WEIGHT_TOLERANCE = 1e-3;

/** Raw u16 bounds of on-chain weights; weights are handled as plain numbers. */
const MAX_WEIGHT = 65_535;

const RECORD_KEYS = ["hotkey", "netuid", "weights", "weightsByUid"] as const;
const ENTRY_KEYS = ["uid", "weight"] as const;
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "commit",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "reveal",
  "seed",
  "setWeights",
  "sign",
  "signature",
  "submit",
];

/** One weight target: `weight` assigned to neuron `uid`. */
export interface WeightEntry {
  uid: number;
  weight: number;
}

/**
 * Weights of one validator hotkey, as the detector consumes them.
 *
 * Either `weights` holds the entries directly or `weightsByUid` maps each
 * target uid to its weight (an object whose keys are canonical non-negative
 * integer strings, or a `Map`; either way the uid must be an integer in the
 * u16 range). Entries may appear in any order. Each hotkey may appear in only
 * one record.
 */
export interface ValidatorWeightRecord {
  hotkey: string;
  /** Subnet the weights were set on. Defaults to the hub netuid (0) when omitted. */
  netuid?: number;
  weights?: readonly WeightEntry[];
  weightsByUid?: Record<string, number> | ReadonlyMap<number, number>;
}

export interface WeightCopyGroup {
  /** Deterministic identifier of the normalised weight vector shared by the group. */
  vectorId: string;
  /** Member hotkeys, sorted ascending by UTF-16 code units. */
  hotkeys: string[];
  /** Number of hotkeys in the group; at least `minGroupSize` (2 by default). */
  memberCount: number;
  /** Number of positive-weight targets in the shared vector. */
  targetCount: number;
  /** Targets of the shared vector by ascending uid, normalised so the largest weight is 1. */
  weights: WeightEntry[];
  /**
   * Largest relative difference between the normalised weights of any two
   * members of the group, rounded to 6 decimals (0 means identical).
   */
  maxRelativeDifference: number;
}

/** Canonical form of one hotkey's weights, used for grouping. */
export interface NormalisedWeightVector {
  /** Hash of `(shape, uid/weight pairs)`; identical normalised vectors share it. */
  vectorId: string;
  /** Targets by ascending uid, normalised so the largest weight is 1. */
  weights: WeightEntry[];
  /** Largest weight before normalisation. */
  totalMaxWeight: number;
  /** True when every target received the same positive weight. */
  uniform: boolean;
}

export interface DetectedWeightCopies {
  /** Distinct hotkeys examined. */
  hotkeyCount: number;
  /** Total number of weight entries supplied across all records. */
  entryCount: number;
  /** Hotkeys whose normalised weight vector is shared with at least one other hotkey. */
  copiedHotkeyCount: number;
  /** Largest size of any copy group, or 0 when there is no copy. */
  largestGroupSize: number;
  /**
   * Hotkeys that share a normalised vector with at least one other hotkey,
   * ascending. This includes members of groups below `minGroupSize`.
   */
  copiedHotkeys: string[];
  /** Copy groups of at least `minGroupSize` members, ordered by size descending, then by first hotkey. */
  groups: WeightCopyGroup[];
}

export interface DetectorOptions {
  /** Copy groups smaller than this are omitted from `groups`; defaults to 2. */
  minGroupSize?: number;
  /**
   * Relative tolerance when comparing normalised weights, between 0 and
   * {@link MAX_WEIGHT_TOLERANCE}; defaults to {@link DEFAULT_WEIGHT_TOLERANCE}.
   */
  tolerance?: number;
}

export interface WeightCopyDetectorToolDeps {
  /** Weight records inspected on every call; read, never modified. */
  records?: readonly ValidatorWeightRecord[];
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface WeightCopyDetectorTool {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL = {
  name: WEIGHT_COPY_DETECTOR_TOOL_NAME,
  description:
    "Detect validator hotkeys with identical normalised weight vectors from injected weight records " +
    "and list them as deterministic copy groups. Strictly read-only; takes no arguments and never sets weights.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
};

/** Registry entry for the tool, qualified under the hub netuid. */
export function weightCopyDetectorToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return definition;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIntegerKey(value: string): boolean {
  return /^(0|[1-9][0-9]*)$/.test(value);
}

function readUid(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_WEIGHT) {
    throw new RangeError(`${field} must be an integer between 0 and ${MAX_WEIGHT}`);
  }
  return value;
}

function readWeight(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_WEIGHT) {
    throw new RangeError(`${field} must be a finite number between 0 and ${MAX_WEIGHT}`);
  }
  return value;
}

function readRecordHotkey(record: Record<string, unknown>, index: number): string {
  const { hotkey } = record;
  if (typeof hotkey !== "string" || hotkey.trim().length === 0) {
    throw new TypeError(`records[${index}].hotkey must be a non-empty string`);
  }
  return hotkey;
}

function readRecordNetuid(record: Record<string, unknown>, index: number): number {
  const { netuid = HUB_NETUID } = record;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_WEIGHT) {
    throw new RangeError(`records[${index}].netuid must be an integer between 0 and ${MAX_WEIGHT}`);
  }
  return netuid;
}

function readWeightList(value: unknown, field: string): WeightEntry[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${field} must be an array of { uid, weight } entries`);
  }
  return value.map((raw: unknown, position: number) => {
    const entryField = `${field}[${position}]`;
    if (!isObject(raw)) {
      throw new TypeError(`${entryField} must be an object`);
    }
    for (const key of Object.keys(raw).sort()) {
      if (!(ENTRY_KEYS as readonly string[]).includes(key)) {
        throw new TypeError(`${entryField} has unknown field "${key}"`);
      }
    }
    return {
      uid: readUid(raw.uid, `${entryField}.uid`),
      weight: readWeight(raw.weight, `${entryField}.weight`),
    };
  });
}

function readWeightMap(value: unknown, field: string): WeightEntry[] {
  const entries: WeightEntry[] = [];
  const push = (uid: number, weight: unknown): void => {
    entries.push({ uid, weight: readWeight(weight, `${field}[${uid}]`) });
  };
  if (value instanceof Map) {
    for (const [key, weight] of value) {
      push(readUid(key, `${field} key`), weight);
    }
    return entries;
  }
  if (!isObject(value)) {
    throw new TypeError(`${field} must be an object mapping target uids to weights`);
  }
  for (const key of Object.keys(value).sort()) {
    if (!isIntegerKey(key)) {
      throw new TypeError(`${field} has non-uid key "${key}"`);
    }
    push(readUid(Number(key), `${field} key`), value[key]);
  }
  return entries;
}

/**
 * Validate one untrusted weight record and return its hotkey, subnet, and raw
 * weight entries (duplicates preserved).
 */
export function parseWeightRecord(value: unknown, index = 0): {
  hotkey: string;
  netuid: number;
  weights: WeightEntry[];
} {
  const field = `records[${index}]`;
  if (!isObject(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  for (const key of Object.keys(value).sort()) {
    if (!(RECORD_KEYS as readonly string[]).includes(key)) {
      throw new TypeError(`${field} has unknown field "${key}"`);
    }
  }
  const hotkey = readRecordHotkey(value, index);
  const netuid = readRecordNetuid(value, index);
  const { weights, weightsByUid } = value;
  if (weights !== undefined && weightsByUid !== undefined) {
    throw new TypeError(`${field} must not provide both weights and weightsByUid`);
  }
  if (weights === undefined && weightsByUid === undefined) {
    throw new TypeError(`${field} must provide weights or weightsByUid`);
  }
  return {
    hotkey,
    netuid,
    weights: weights !== undefined ? readWeightList(weights, `${field}.weights`) : readWeightMap(weightsByUid, `${field}.weightsByUid`),
  };
}

/**
 * Validate a list of untrusted weight records, rejecting malformed records and
 * hotkeys that appear in more than one record (same or different subnet).
 */
export function parseWeightRecords(
  records: unknown,
): Array<{ hotkey: string; netuid: number; weights: WeightEntry[] }> {
  if (!Array.isArray(records)) {
    throw new TypeError("records must be an array");
  }
  const seen = new Set<string>();
  return records.map((raw: unknown, index: number) => {
    const record = parseWeightRecord(raw, index);
    if (seen.has(record.hotkey)) {
      throw new TypeError(`records has duplicate hotkey "${record.hotkey}"`);
    }
    seen.add(record.hotkey);
    return record;
  });
}

function roundTo(value: number, decimals: number): number {
  const rounded = Number(value.toFixed(decimals));
  return rounded === 0 ? 0 : rounded;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hashString(text: string): string {
  // cyrb53: a fast, well-mixed 53-bit string hash, rendered as 14 hex digits.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hash = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return hash.toString(16).padStart(14, "0");
}

/**
 * Normalise a weight vector to a deterministic form.
 *
 * Non-positive and non-finite weights are dropped, repeated uids are summed,
 * and the remaining weights are divided by the largest one and rounded to 12
 * decimals. Targets are ordered by ascending uid.
 */
export function normaliseWeightVector(weights: readonly WeightEntry[]): NormalisedWeightVector {
  if (!Array.isArray(weights)) {
    throw new TypeError("weights must be an array of { uid, weight } entries");
  }
  const positive = new Map<number, number>();
  for (let position = 0; position < weights.length; position++) {
    const raw: unknown = weights[position];
    if (!isObject(raw)) {
      throw new TypeError(`weights[${position}] must be an object`);
    }
    for (const key of Object.keys(raw).sort()) {
      if (!(ENTRY_KEYS as readonly string[]).includes(key)) {
        throw new TypeError(`weights[${position}] has unknown field "${key}"`);
      }
    }
    const uid = readUid(raw.uid, `weights[${position}].uid`);
    const weight = readWeight(raw.weight, `weights[${position}].weight`);
    if (weight > 0) {
      positive.set(uid, (positive.get(uid) ?? 0) + weight);
    }
  }

  const active = [...positive.entries()]
    .filter(([, weight]) => weight > 0)
    .sort((a, b) => a[0] - b[0]);
  if (active.length === 0) {
    return { vectorId: "v1-uniform-0-00000000000000", weights: [], totalMaxWeight: 0, uniform: true };
  }

  let totalMaxWeight = 0;
  for (const [, weight] of active) {
    if (weight > totalMaxWeight) totalMaxWeight = weight;
  }
  let minRaw = Infinity;
  let maxRaw = 0;
  let minNormalised = Infinity;
  let maxNormalised = 0;
  const normalised: WeightEntry[] = active.map(([uid, weight]) => {
    if (weight < minRaw) minRaw = weight;
    if (weight > maxRaw) maxRaw = weight;
    const scale = weight / totalMaxWeight;
    if (scale < minNormalised) minNormalised = scale;
    if (scale > maxNormalised) maxNormalised = scale;
    return { uid, weight: roundTo(scale, NORMALISED_DECIMALS) };
  });
  // Uniformity is judged on the raw weights and on the rounded ones, so a
  // uniform vector whose entries are all 100 shares one id with one whose
  // entries are all 99.999999999999.
  const uniform = maxRaw - minRaw <= 1e-14 * maxRaw && maxNormalised - minNormalised <= DEFAULT_WEIGHT_TOLERANCE;

  const payloadParts = ["v1", uniform ? "uniform" : "weighted", String(normalised.length)];
  for (const entry of normalised) payloadParts.push(`${entry.uid}:${entry.weight}`);
  if (uniform) {
    // Uniform vectors also record their own weight ratio so two vectors of
    // different shapes or ratios never share an id.
    payloadParts.push(`${roundTo(minRaw / totalMaxWeight, NORMALISED_DECIMALS).toFixed(NORMALISED_DECIMALS)}`);
  }
  return {
    vectorId: `v1-${uniform ? "uniform" : "weighted"}-${normalised.length}-${hashString(payloadParts.join("|"))}`,
    weights: normalised,
    totalMaxWeight,
    uniform,
  };
}

interface PreparedRecord {
  hotkey: string;
  netuid: number;
  entryCount: number;
  vector: NormalisedWeightVector;
}

interface WorkingGroup {
  vectorId: string;
  members: PreparedRecord[];
  representative: NormalisedWeightVector;
}

/** Relative difference of two values: `|a - b|` divided by the larger magnitude. */
function relativeDifference(a: number, b: number): number {
  const largest = Math.max(Math.abs(a), Math.abs(b));
  if (largest === 0) return 0;
  return Math.abs(a - b) / largest;
}

function sameShape(a: NormalisedWeightVector, b: NormalisedWeightVector): boolean {
  if (a.weights.length !== b.weights.length) return false;
  for (let i = 0; i < a.weights.length; i++) {
    if (a.weights[i].uid !== b.weights[i].uid) return false;
  }
  return true;
}

/**
 * Largest relative difference between two normalised vectors, or `null` when
 * they target different uids.
 *
 * Normalised weights are ratios to each vector's own largest weight, rounded
 * to 12 decimals. They are compared untouched: rounding noise is at most
 * 5e-13 relative, far inside the tolerance, and no rescaling can reintroduce
 * the noise that rounding moved around.
 */
function vectorDifference(a: NormalisedWeightVector, b: NormalisedWeightVector): number | null {
  if (!sameShape(a, b)) return null;
  if (a.weights.length === 0) return 0;
  if (a.totalMaxWeight === 0 || b.totalMaxWeight === 0) return null;
  let worst = 0;
  for (let i = 0; i < a.weights.length; i++) {
    const diff = relativeDifference(a.weights[i].weight, b.weights[i].weight);
    if (diff > worst) worst = diff;
  }
  return worst;
}

/** Two vectors match when they target the same uids and differ by at most `tolerance` relatively. */
function vectorsMatch(a: NormalisedWeightVector, b: NormalisedWeightVector, tolerance: number): boolean {
  if (a.vectorId === b.vectorId) return true;
  const diff = vectorDifference(a, b);
  return diff !== null && diff <= tolerance;
}

function readMinGroupSize(value: unknown): number {
  if (value === undefined) return 2;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 2) {
    throw new RangeError("minGroupSize must be an integer of at least 2");
  }
  return value;
}

function readTolerance(value: unknown): number {
  if (value === undefined) return DEFAULT_WEIGHT_TOLERANCE;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_WEIGHT_TOLERANCE) {
    throw new RangeError(`tolerance must be a finite number between 0 and ${MAX_WEIGHT_TOLERANCE}`);
  }
  return value;
}

/**
 * Detect hotkeys with identical weight vectors.
 *
 * Records are validated first (malformed input throws `TypeError` or
 * `RangeError`), hotkeys that share an exact normalised vector are grouped
 * together, and a second pass with `tolerance` merges groups whose vectors are
 * within the tolerance of the group representative. Inputs are not mutated.
 */
export function detectValidatorWeightCopies(
  records: readonly ValidatorWeightRecord[],
  options: DetectorOptions = {},
): DetectedWeightCopies {
  const minGroupSize = readMinGroupSize(options.minGroupSize);
  const tolerance = readTolerance(options.tolerance);
  const parsed = parseWeightRecords(records);

  // parseWeightRecords already rejected duplicate hotkeys, so records are unique here.
  const sorted = [...parsed].sort((a, b) => compareStrings(a.hotkey, b.hotkey));
  const prepared: PreparedRecord[] = sorted.map((record) => ({
    hotkey: record.hotkey,
    netuid: record.netuid,
    entryCount: record.weights.length,
    vector: normaliseWeightVector(record.weights),
  }));

  // Pass 1: bucket hotkeys that share an exact normalised vector id.
  const buckets = new Map<string, WorkingGroup>();
  for (const record of prepared) {
    const existing = buckets.get(record.vector.vectorId);
    if (existing === undefined) {
      buckets.set(record.vector.vectorId, {
        vectorId: record.vector.vectorId,
        members: [record],
        representative: record.vector,
      });
    } else {
      existing.members.push(record);
    }
  }

  // Pass 2: merge buckets whose representatives are within `tolerance`. The
  // traversal order (vector id ascending) and the first candidate taken keep
  // the merged groups deterministic.
  const ordered = [...buckets.values()].sort((a, b) => compareStrings(a.vectorId, b.vectorId));
  const merged: WorkingGroup[] = [];
  for (const group of ordered) {
    const target = merged.find((candidate) =>
      vectorsMatch(candidate.representative, group.representative, tolerance),
    );
    if (target === undefined) {
      merged.push(group);
    } else {
      target.members.push(...group.members);
    }
  }

  const groups: WeightCopyGroup[] = [];
  const copiedHotkeys: string[] = [];
  for (const group of merged) {
    if (group.members.length < 2) continue;
    for (const member of group.members) copiedHotkeys.push(member.hotkey);
    if (group.members.length < minGroupSize) continue;

    const hotkeys = group.members.map((member) => member.hotkey).sort(compareStrings);
    let worst = 0;
    for (let i = 0; i < group.members.length; i++) {
      for (let j = i + 1; j < group.members.length; j++) {
        const diff = vectorDifference(group.members[i].vector, group.members[j].vector);
        if (diff !== null && diff > worst) worst = diff;
      }
    }
    groups.push({
      vectorId: group.representative.vectorId,
      hotkeys,
      memberCount: hotkeys.length,
      targetCount: group.representative.weights.length,
      weights: group.representative.weights.map((w) => ({ uid: w.uid, weight: w.weight })),
      maxRelativeDifference: roundTo(worst, SIMILARITY_DECIMALS),
    });
  }

  groups.sort(
    (a, b) =>
      b.memberCount - a.memberCount ||
      compareStrings(a.hotkeys[0], b.hotkeys[0]) ||
      compareStrings(a.vectorId, b.vectorId),
  );
  copiedHotkeys.sort(compareStrings);

  return {
    hotkeyCount: prepared.length,
    entryCount: prepared.reduce((sum, record) => sum + record.entryCount, 0),
    copiedHotkeyCount: copiedHotkeys.length,
    largestGroupSize: groups.reduce((largest, group) => Math.max(largest, group.memberCount), 0),
    copiedHotkeys,
    groups,
  };
}

/**
 * Build the definition and `tools/call` handler for
 * `sn0_validator_weight_copy_detector`.
 *
 * The handler accepts no arguments, rejects any argument (in particular
 * extrinsic-style ones), asks the guard to approve a non-mutating hub call,
 * then runs the detector over the injected records. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildValidatorWeightCopyDetectorTool(
  deps: WeightCopyDetectorToolDeps,
): WeightCopyDetectorTool {
  const { guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (MUTATING_ARG_KEYS.includes(key)) {
        throw new Error(
          `refusing mutating/extrinsic call: "${WEIGHT_COPY_DETECTOR_TOOL}" is read-only (argument "${key}")`,
        );
      }
      throw new TypeError(`unknown argument "${key}"; ${WEIGHT_COPY_DETECTOR_TOOL} takes no arguments`);
    }
    const decision = guard.check({
      toolName: WEIGHT_COPY_DETECTOR_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return detectValidatorWeightCopies(deps.records ?? []);
  };

  return {
    definition: weightCopyDetectorToolDefinition(),
    handlers: { [WEIGHT_COPY_DETECTOR_TOOL]: handler },
  };
}
