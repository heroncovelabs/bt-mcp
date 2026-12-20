/**
 * Read-only `sn0_validator_consensus_health` tool.
 *
 * Summarises how aligned a subnet's validators are on Yuma consensus from two
 * injected snapshots: a metagraph (who is a validator, their stake, and which
 * uid is the burn target) plus the weights every validator has set. Every
 * output is a deterministic plain JSON value:
 *
 * - alignment: each validator's positive weights form a vector over target
 *   uids; it is compared with the stake-weighted consensus vector (the
 *   stake-weighted mean of the vectors of validators that set any positive
 *   weight) by cosine similarity in `[0, 1]` — `1` when the vectors point the
 *   same way at any scale, `0` when they share no positive target. A validator
 *   is `aligned` when its similarity is at least `minSimilarity` (0.9 by
 *   default). Validators that set no positive weight are never aligned;
 * - burn-only validators: validators whose positive weight is entirely on burn
 *   uids (`isBurn` / `burn` on the neuron, defaulting to `burnUid`, itself
 *   defaulting to the subnet netuid). They are reported as `burn_only`, are
 *   never aligned, and their stake counts as unaligned. Validators that set no
 *   positive weight are reported as `no_weights` (not burn-only);
 * - majority boundary: Yuma consensus holds a majority when aligned stake is
 *   at least 50% of validator stake (`>= 0.5`, inclusive). The comparison is
 *   exact, so float noise in the input stake can never move the boundary;
 * - edge cases: an empty metagraph, or one without any validator stake,
 *   reports a `0` alignment percentage and no majority.
 *
 * Metagraph and weight data come from injected read-only snapshots, so the
 * computation depends only on its input and reads no clock, network or state.
 * The tool handler accepts only `netuid` and `minSimilarity`, rejects any
 * argument that could sign or submit (and every unknown argument before
 * consulting the guard), asks the `CallGuard` to approve a non-mutating hub
 * call, and returns the report together with an explicit non-advisory
 * disclaimer. It never signs or submits extrinsics, and nothing it returns is
 * financial, tax, or investment advice.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_validator_consensus_health`. */
export const VALIDATOR_CONSENSUS_HEALTH_TOOL_NAME = "validator_consensus_health";
/** Qualified MCP name of the tool: `sn0_validator_consensus_health`. */
export const VALIDATOR_CONSENSUS_HEALTH_TOOL = qualifyToolName(
  HUB_NETUID,
  VALIDATOR_CONSENSUS_HEALTH_TOOL_NAME,
);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Largest valid neuron uid / target uid (u16). */
const MAX_UID = 65_535;
/** Largest raw on-chain (u16) weight. */
const MAX_WEIGHT = 65_535;
/** Fixed-point scale used for reported shares (1e6 = 6 decimals). */
const SHARE_SCALE = 1_000_000n;
/** Decimal places kept in reported similarity values. */
const ALIGNMENT_DECIMALS = 6;
/** Default similarity at or above which a validator counts as aligned. */
export const DEFAULT_CONSENSUS_SIMILARITY_THRESHOLD = 0.9;
/** Upper bound accepted for `minSimilarity`. */
export const MAX_CONSENSUS_SIMILARITY_THRESHOLD = 1;

/**
 * Share of validated stake that must be aligned for a Yuma majority. The
 * comparison is inclusive (`>=`): exactly half the stake is a majority.
 */
export const YUMA_MAJORITY_SHARE = 0.5;

/** Explicit non-advisory disclaimer carried by every report. */
export const CONSENSUS_HEALTH_DISCLAIMER =
  "Strictly read-only informational analytics computed from injected snapshots. " +
  "This report is non-advisory and is not financial, tax, or investment advice.";

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "commit",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "setWeights",
  "sign",
  "signature",
  "submit",
];

/** One neuron of a subnet metagraph, as relevant to consensus health. */
export interface ConsensusNeuron {
  uid: number;
  hotkey: string;
  /** Non-negative stake amount (TAO, or any consistent unit). */
  stake: number;
  /** True when the neuron is not a validator; non-validators are ignored. */
  isValidator: boolean;
  /**
   * True when uid `uid` is a burn target. Defaults to the snapshot's `burnUid`
   * when omitted; `burn` is accepted as an alias.
   */
  isBurn?: boolean;
  /** Alternative spelling of `isBurn`. */
  burn?: boolean;
}

/** One weight target: `weight` assigned to neuron `uid`. */
export interface ConsensusWeightEntry {
  uid: number;
  weight: number;
}

/** Weights of one validator hotkey, as the consensus report consumes them. */
export interface ConsensusValidatorWeights {
  /** Validator hotkey; must match one validator hotkey of the metagraph. */
  hotkey: string;
  /** Either `weights` (entries) or `weightsByUid` (uid-to-weight map), not both. */
  weights?: readonly ConsensusWeightEntry[];
  weightsByUid?: Record<string, number> | ReadonlyMap<number, number>;
}

/** Metagraph snapshot of one subnet at a given block. */
export interface ConsensusMetagraphSnapshot {
  netuid: number;
  block: number;
  /** Neuron uid that receives burn weight; defaults to `netuid`. */
  burnUid?: number;
  neurons: readonly ConsensusNeuron[];
}

/** Validator weight snapshot of the same subnet at the same block. */
export interface ConsensusWeightsSnapshot {
  netuid: number;
  block: number;
  validators: readonly ConsensusValidatorWeights[];
}

/** Input of {@link computeValidatorConsensusHealth}. */
export interface ValidatorConsensusHealthInput {
  metagraph: ConsensusMetagraphSnapshot;
  weights: ConsensusWeightsSnapshot;
  /** Similarity at or above which a validator counts as aligned; 0.9 by default. */
  minSimilarity?: number;
}

export interface ConsensusHealthToolDeps {
  /** Injected metagraph snapshot read on every call; never fetched over the network. */
  metagraph: ConsensusMetagraphSnapshot;
  /** Injected validator weight snapshot read on every call; never fetched over the network. */
  weights: ConsensusWeightsSnapshot;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface ConsensusHealthTool {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
}

/**
 * How a validator relates to consensus:
 * - `aligned`: not burn-only, and similarity to the consensus vector is at least the threshold;
 * - `partial`: shares some positive weight with consensus but is below the threshold;
 * - `diverged`: shares no positive weight with consensus;
 * - `burn_only`: positive weight is entirely on burn uids (never aligned);
 * - `no_weights`: set no positive weight at all.
 */
export type ConsensusAlignmentStatus =
  | "aligned"
  | "partial"
  | "diverged"
  | "burn_only"
  | "no_weights";

/** One validator of the report, ordered by ascending uid. */
export interface ValidatorConsensusHealthRow {
  uid: number;
  hotkey: string;
  /** Validator stake, as read from the metagraph. */
  stake: number;
  /** Share of the subnet's validator stake, in [0, 1], rounded to 6 decimals. */
  stakeShare: number;
  /** Cosine similarity to the consensus vector, in [0, 1], rounded to 6 decimals. */
  alignment: number;
  status: ConsensusAlignmentStatus;
  /** Share of this validator's positive weight placed on burn uids, in [0, 1]. */
  burnWeightShare: number;
  /** True when positive weight is entirely on burn uids (never true without weights). */
  burnOnly: boolean;
  /** True when the validator set at least one positive weight. */
  hasWeights: boolean;
  /** True when the validator is not burn-only and its similarity reaches the threshold. */
  aligned: boolean;
}

/** Overview of the subnet's consensus state. */
export interface ValidatorConsensusHealthSummary {
  netuid: number;
  block: number;
  burnUid: number;
  validatorCount: number;
  /** Validators that set at least one positive weight. */
  weightedValidatorCount: number;
  /** Validators that are aligned (never burn-only or without weights). */
  alignedCount: number;
  /** Validators that are `burnOnly`, ascending by uid. */
  burnOnlyCount: number;
  burnOnlyUids: number[];
  /** Validator stakes and the aligned / burn-only / unaligned breakdown. */
  totalStake: number;
  alignedStake: number;
  burnOnlyStake: number;
  /** Stake not counted as aligned (includes burn-only and no-weight stake). */
  unalignedStake: number;
  /** `alignedStake / totalStake` in [0, 1], rounded to 6 decimals; 0 without stake. */
  alignedStakeShare: number;
  /** Share of validator stake at which Yuma consensus holds a majority (0.5). */
  majorityThreshold: number;
  /** True when at least half of the validator stake is aligned (`>= 0.5`). */
  yumaMajority: boolean;
  /** `round6(alignedStakeShare * 100)`: stake-weighted alignment percentage. */
  alignmentPercent: number;
  similarityThreshold: number;
  /** Always true: the report is informational analytics, never advice. */
  readOnly: true;
  /** Explicit non-advisory statement. */
  disclaimer: string;
}

export interface ValidatorConsensusHealthReport extends ValidatorConsensusHealthSummary {
  /** One row per validator, ascending by uid. */
  validators: ValidatorConsensusHealthRow[];
  /** One-line human-readable summary. */
  summary: string;
}

type Args = Record<string, unknown>;

const TOOL = {
  name: VALIDATOR_CONSENSUS_HEALTH_TOOL_NAME,
  description:
    "Strictly read-only informational analytics of validator consensus health: stake-weighted alignment " +
    "percentage, diverged burn-only validators, and Yuma majority status (>= 50% aligned stake) " +
    "from injected snapshots. Non-advisory: no financial, tax, or investment advice. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: {
        type: "integer",
        minimum: 0,
        maximum: MAX_NETUID,
        description: "Subnet netuid whose injected snapshots are summarised",
      },
      minSimilarity: {
        type: "number",
        minimum: 0,
        maximum: MAX_CONSENSUS_SIMILARITY_THRESHOLD,
        default: DEFAULT_CONSENSUS_SIMILARITY_THRESHOLD,
        description: "Cosine similarity at or above which a validator counts as aligned",
      },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Registry entry for the tool, qualified under the hub netuid. */
export function validatorConsensusHealthToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return definition;
}

/** Round to 6 decimals; `-0` is normalised to `0`. */
function round6(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIntegerKey(value: string): boolean {
  return /^(0|[1-9][0-9]*)$/.test(value);
}

function readNetuid(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_NETUID) {
    throw new RangeError(`${field} must be an integer between 0 and ${MAX_NETUID}`);
  }
  return value === 0 ? 0 : value;
}

function readUid(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_UID) {
    throw new RangeError(`${field} must be an integer between 0 and ${MAX_UID}`);
  }
  return value === 0 ? 0 : value;
}

function readBlock(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative integer`);
  }
  return value === 0 ? 0 : value;
}

function readStake(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${field} must be a finite non-negative number, got ${String(value)}`);
  }
  return value === 0 ? 0 : value;
}

function readWeight(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_WEIGHT) {
    throw new RangeError(`${field} must be a finite number between 0 and ${MAX_WEIGHT}`);
  }
  return value === 0 ? 0 : value;
}

function readHotkey(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function readBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new TypeError(`${field} must be a boolean`);
  }
  return value;
}

/** Validate the optional `minSimilarity`; `undefined` maps to the default. */
function readMinSimilarity(value: unknown): number {
  if (value === undefined) return DEFAULT_CONSENSUS_SIMILARITY_THRESHOLD;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_CONSENSUS_SIMILARITY_THRESHOLD) {
    throw new RangeError(
      `minSimilarity must be a finite number between 0 and ${MAX_CONSENSUS_SIMILARITY_THRESHOLD}`,
    );
  }
  return value;
}

/** Positive weight entries for one hotkey, with duplicate target uids summed. */
function readWeightEntries(record: Record<string, unknown>, field: string): Map<number, number> {
  const { weights, weightsByUid } = record;
  if (weights !== undefined && weightsByUid !== undefined) {
    throw new TypeError(`${field} must not provide both weights and weightsByUid`);
  }
  if (weights === undefined && weightsByUid === undefined) {
    throw new TypeError(`${field} must provide weights or weightsByUid`);
  }
  const totals = new Map<number, number>();
  const add = (uid: number, weight: number): void => {
    totals.set(uid, (totals.get(uid) ?? 0) + weight);
  };
  if (weights !== undefined) {
    if (!Array.isArray(weights)) {
      throw new TypeError(`${field}.weights must be an array of { uid, weight } entries`);
    }
    weights.forEach((raw: unknown, position: number) => {
      const entryField = `${field}.weights[${position}]`;
      if (!isObject(raw)) {
        throw new TypeError(`${entryField} must be an object`);
      }
      add(readUid(raw.uid, `${entryField}.uid`), readWeight(raw.weight, `${entryField}.weight`));
    });
  } else if (weightsByUid instanceof Map) {
    for (const [key, weight] of weightsByUid) {
      add(readUid(key, `${field}.weightsByUid key`), readWeight(weight, `${field}.weightsByUid[${String(key)}]`));
    }
  } else if (isObject(weightsByUid)) {
    for (const key of Object.keys(weightsByUid).sort()) {
      if (!isIntegerKey(key)) {
        throw new TypeError(`${field}.weightsByUid has non-uid key "${key}"`);
      }
      add(readUid(Number(key), `${field}.weightsByUid key`), readWeight(weightsByUid[key], `${field}.weightsByUid[${key}]`));
    }
  } else {
    throw new TypeError(`${field}.weightsByUid must be an object mapping target uids to weights`);
  }
  const positive = new Map<number, number>();
  for (const [uid, weight] of totals) {
    if (weight > 0) positive.set(uid, weight);
  }
  return positive;
}

interface ParsedNeuron {
  uid: number;
  hotkey: string;
  stake: number;
  isValidator: boolean;
  isBurnUid: boolean;
}

interface ParsedSnapshot {
  netuid: number;
  block: number;
  burnUid: number;
  byUid: Map<number, ParsedNeuron>;
  byHotkey: Map<string, ParsedNeuron>;
}

/** Validate the metagraph snapshot and index its neurons by uid and hotkey. */
function parseMetagraphSnapshot(value: unknown): ParsedSnapshot {
  if (!isObject(value)) {
    throw new TypeError("metagraph must be an object");
  }
  const netuid = readNetuid(value.netuid, "metagraph.netuid");
  const block = readBlock(value.block, "metagraph.block");
  const burnUid = value.burnUid === undefined ? netuid : readUid(value.burnUid, "metagraph.burnUid");
  const { neurons } = value;
  if (!Array.isArray(neurons)) {
    throw new TypeError("metagraph.neurons must be an array");
  }

  const byUid = new Map<number, ParsedNeuron>();
  const byHotkey = new Map<string, ParsedNeuron>();
  neurons.forEach((raw, index) => {
    const field = `metagraph.neurons[${index}]`;
    if (!isObject(raw)) {
      throw new TypeError(`${field} must be an object`);
    }
    const uid = readUid(raw.uid, `${field}.uid`);
    if (byUid.has(uid)) {
      throw new RangeError(`duplicate neuron uid ${uid}`);
    }
    const hotkey = readHotkey(raw.hotkey, `${field}.hotkey`);
    if (byHotkey.has(hotkey)) {
      throw new RangeError(`duplicate neuron hotkey ${hotkey}`);
    }
    const stake = readStake(raw.stake, `${field}.stake`);
    const isValidator = readBoolean(raw.isValidator, `${field}.isValidator`) ?? false;
    const burnFlag = readBoolean(raw.isBurn, `${field}.isBurn`) ?? readBoolean(raw.burn, `${field}.burn`);
    const isBurnUid = burnFlag ?? uid === burnUid;
    const neuron: ParsedNeuron = { uid, hotkey, stake, isValidator, isBurnUid };
    byUid.set(uid, neuron);
    byHotkey.set(hotkey, neuron);
  });
  return { netuid, block, burnUid, byUid, byHotkey };
}

interface ParsedWeightRecord {
  hotkey: string;
  weights: Map<number, number>;
}

function parseWeightsSnapshot(
  value: unknown,
  expected: { netuid: number; block: number },
): ParsedWeightRecord[] {
  if (!isObject(value)) {
    throw new TypeError("weights must be an object");
  }
  const netuid = readNetuid(value.netuid, "weights.netuid");
  const block = readBlock(value.block, "weights.block");
  if (netuid !== expected.netuid) {
    throw new RangeError(`weights.netuid ${netuid} does not match metagraph.netuid ${expected.netuid}`);
  }
  if (block !== expected.block) {
    throw new RangeError(`weights.block ${block} does not match metagraph.block ${expected.block}`);
  }
  const { validators } = value;
  if (!Array.isArray(validators)) {
    throw new TypeError("weights.validators must be an array");
  }
  const seen = new Set<string>();
  return validators.map((raw, index) => {
    const field = `weights.validators[${index}]`;
    if (!isObject(raw)) {
      throw new TypeError(`${field} must be an object`);
    }
    const hotkey = readHotkey(raw.hotkey, `${field}.hotkey`);
    if (seen.has(hotkey)) {
      throw new RangeError(`duplicate weight record for hotkey ${hotkey}`);
    }
    seen.add(hotkey);
    return { hotkey, weights: readWeightEntries(raw, field) };
  });
}

/** Integer quotient rounded half-up; `denominator` is positive. */
function roundHalfUpBig(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator);
}

/** `floor(sqrt(value * 10^(2 * decimals)))`: the square root of `value` at `decimals` places. */
function isqrtScaled(value: bigint, decimals: number): bigint {
  if (value <= 0n) return 0n;
  const factor = 10n ** BigInt(decimals);
  const scaled = value * factor * factor;
  let guess = scaled;
  let next = (guess + scaled / guess) >> 1n;
  while (next < guess) {
    guess = next;
    next = (guess + scaled / guess) >> 1n;
  }
  return guess;
}

/** Decimal places kept when weights are fractional and must be scaled to integers. */
const WEIGHT_DECIMALS = ALIGNMENT_DECIMALS + 3;

/**
 * Integer weight vector of one validator. Weights that are all integers are
 * used as-is; fractional weights are scaled so the largest becomes
 * `10^WEIGHT_DECIMALS`, which keeps the vector direction faithful.
 */
function integerVectorOf(weights: Map<number, number>, maxWeight: number): Map<number, bigint> {
  const scaled = new Map<number, bigint>();
  let integral = true;
  for (const weight of weights.values()) {
    if (!Number.isSafeInteger(weight)) integral = false;
  }
  if (integral) {
    for (const [uid, weight] of weights) scaled.set(uid, BigInt(weight));
    return scaled;
  }
  const factor = maxWeight / 10 ** WEIGHT_DECIMALS;
  for (const [uid, weight] of weights) {
    if (weight > 0) scaled.set(uid, BigInt(Math.max(1, Math.round(weight / factor))));
  }
  return scaled;
}

/**
 * Compute validator consensus health from injected metagraph and weight
 * snapshots. Pure and deterministic: the result depends only on its inputs,
 * which are never mutated.
 *
 * Each validator's positive weights (duplicate targets summed; zero and
 * omitted weights dropped) form a vector over target uids. The consensus
 * vector is the stake-weighted mean of the vectors of validators that set any
 * positive weight, weighted by share of validated stake. A validator's
 * `alignment` is the cosine similarity between its vector and the consensus
 * vector, in `[0, 1]`, rounded to 6 decimals; it is `aligned` when the
 * similarity before rounding is at least `minSimilarity` (0.9 by default).
 * Validators that set no positive weight are never aligned.
 *
 * A validator is `burnOnly` (diverged on burn weight only) when its positive
 * weight is entirely on burn uids: a neuron flagged `isBurn` / `burn`, else uid
 * `metagraph.burnUid`, else the subnet `netuid`. Burn-only validators are
 * reported as `burn_only` and are never aligned, even when their vector is the
 * consensus vector on its own. `yumaMajority` is true when aligned stake is at
 * least {@link YUMA_MAJORITY_SHARE} of validator stake, compared exactly so
 * the boundary is inclusive.
 *
 * Throws `TypeError` for malformed input and `RangeError` for invalid values,
 * duplicate uids or hotkeys, a weight record for a hotkey that is not a
 * validator of the metagraph, or snapshots taken at a different netuid or
 * block.
 */
export function computeValidatorConsensusHealth(
  input: ValidatorConsensusHealthInput,
): ValidatorConsensusHealthReport {
  if (!isObject(input)) {
    throw new TypeError("input must be an object");
  }
  const snapshot = parseMetagraphSnapshot(input.metagraph);
  const records = parseWeightsSnapshot(input.weights, snapshot);
  const minSimilarity = readMinSimilarity(input.minSimilarity);

  const weightsByHotkey = new Map<string, Map<number, number>>();
  for (const record of records) {
    const neuron = snapshot.byHotkey.get(record.hotkey);
    if (neuron === undefined || !neuron.isValidator) {
      throw new RangeError(`weights record for hotkey ${record.hotkey} is not a validator of the metagraph`);
    }
    weightsByHotkey.set(record.hotkey, record.weights);
  }

  const validators = [...snapshot.byUid.values()]
    .filter((neuron) => neuron.isValidator)
    .sort((a, b) => a.uid - b.uid);
  const stakes = validators.map((neuron) => neuron.stake);
  const totalStake = stakes.reduce((sum, stake) => sum + stake, 0);

  // Stake in exact integer units (1e6 per stake unit, rounded half-up), so the
  // consensus weights and the majority boundary never depend on float sums.
  const stakeUnits: bigint[] = stakes.map(
    (stake) => BigInt(Math.round(stake * Number(SHARE_SCALE))),
  );
  const totalStakeUnits = stakeUnits.reduce((sum, units) => sum + units, 0n);

  // Validator vectors scaled to integers, and the consensus vector as the
  // stake-weighted sum of those vectors (consensus = sum stakeUnits * vector).
  const vectors: Array<Map<number, bigint>> = validators.map((neuron) => {
    const weights = weightsByHotkey.get(neuron.hotkey) ?? new Map<number, number>();
    let maxWeight = 0;
    for (const weight of weights.values()) {
      if (weight > maxWeight) maxWeight = weight;
    }
    return integerVectorOf(weights, maxWeight);
  });
  const consensus = new Map<number, bigint>();
  vectors.forEach((vector, index) => {
    const units = stakeUnits[index];
    for (const [uid, weight] of vector) {
      consensus.set(uid, (consensus.get(uid) ?? 0n) + units * weight);
    }
  });
  let consensusNormSquared = 0n;
  for (const value of consensus.values()) {
    consensusNormSquared += value * value;
  }

  // Similarities are computed at 15 decimals in exact integer arithmetic; the
  // threshold is compared at the same scale, before the reported rounding, so
  // the 6-decimal report never changes whether a validator is aligned.
  const SIMILARITY_DECIMALS = 15;
  const SIMILARITY_SCALE = 10n ** BigInt(SIMILARITY_DECIMALS);
  const thresholdScaled = BigInt(Math.round(minSimilarity * 10 ** SIMILARITY_DECIMALS));
  let alignedCount = 0;
  let burnOnlyCount = 0;
  const burnOnlyUids: number[] = [];
  let weightedValidatorCount = 0;
  let alignedStake = 0;
  let burnOnlyStake = 0;
  let alignedStakeUnits = 0n;

  const rows: ValidatorConsensusHealthRow[] = validators.map((neuron, index) => {
    const weights = weightsByHotkey.get(neuron.hotkey) ?? new Map<number, number>();
    const vector = vectors[index];
    const hasWeights = weights.size > 0;
    if (hasWeights) weightedValidatorCount += 1;

    let burnWeight = 0;
    let totalWeight = 0;
    for (const [uid, weight] of weights) {
      totalWeight += weight;
      const target = snapshot.byUid.get(uid);
      if (target !== undefined && target.isBurnUid) burnWeight += weight;
    }
    const burnOnly = hasWeights && burnWeight === totalWeight;
    const burnWeightShare = totalWeight === 0 ? 0 : round6(burnWeight / totalWeight);

    let similarity = 0n;
    if (hasWeights && consensusNormSquared > 0n) {
      let dot = 0n;
      let normSquared = 0n;
      for (const [uid, weight] of vector) {
        const consensusValue = consensus.get(uid);
        if (consensusValue === undefined) continue;
        dot += weight * consensusValue;
        normSquared += weight * weight;
      }
      if (dot > 0n && normSquared > 0n) {
        // `magnitude` is `sqrt(normSquared * consensusNormSquared)` at
        // SIMILARITY_DECIMALS places, so the cosine at that scale is
        // `dot * 10^(2 * decimals) / magnitude`.
        const magnitude = isqrtScaled(normSquared * consensusNormSquared, Number(SIMILARITY_DECIMALS));
        if (magnitude > 0n) {
          similarity = roundHalfUpBig(dot * SIMILARITY_SCALE * SIMILARITY_SCALE, magnitude);
          if (similarity > SIMILARITY_SCALE) similarity = SIMILARITY_SCALE;
        }
      }
    }
    // A burn-only vector is diverged on burn weight, so it never counts as
    // aligned even when it happens to be the whole consensus vector.
    const aligned = hasWeights && !burnOnly && similarity >= thresholdScaled;
    const status: ConsensusAlignmentStatus = !hasWeights
      ? "no_weights"
      : burnOnly
        ? "burn_only"
        : aligned
          ? "aligned"
          : similarity > 0n
            ? "partial"
            : "diverged";

    if (aligned) {
      alignedCount += 1;
      alignedStake += neuron.stake;
      alignedStakeUnits += stakeUnits[index];
    }
    if (burnOnly) {
      burnOnlyCount += 1;
      burnOnlyUids.push(neuron.uid);
      burnOnlyStake += neuron.stake;
    }
    return {
      uid: neuron.uid,
      hotkey: neuron.hotkey,
      stake: neuron.stake,
      stakeShare:
        totalStakeUnits === 0n
          ? 0
          : Number(roundHalfUpBig(stakeUnits[index] * SHARE_SCALE, totalStakeUnits)) / Number(SHARE_SCALE),
      alignment: Number(roundHalfUpBig(similarity, 10n ** BigInt(SIMILARITY_DECIMALS - ALIGNMENT_DECIMALS))) /
        10 ** ALIGNMENT_DECIMALS,
      status,
      burnWeightShare,
      burnOnly,
      hasWeights,
      aligned,
    };
  });

  // Yuma majority: aligned stake is at least 50% of validator stake. The
  // boundary is inclusive, so exactly half already holds a majority; the
  // comparison is made in integer stake units so float noise cannot move it.
  const yumaMajority = totalStakeUnits > 0n && alignedStakeUnits * 2n >= totalStakeUnits;
  const alignedStakeShare =
    totalStakeUnits === 0n
      ? 0
      : Number(roundHalfUpBig(alignedStakeUnits * SHARE_SCALE, totalStakeUnits)) / Number(SHARE_SCALE);
  const alignmentPercent = round6(alignedStakeShare * 100);

  const summary =
    `SN${snapshot.netuid} validator consensus health at block #${snapshot.block}: ` +
    `${alignedCount} of ${validators.length} validators aligned ` +
    `(${alignmentPercent}% of validated stake, threshold ${minSimilarity}), ` +
    `${burnOnlyCount} burn-only, Yuma majority ${yumaMajority ? "holds" : "does not hold"}. ` +
    "Informational analytics only; non-advisory.";

  return {
    netuid: snapshot.netuid,
    block: snapshot.block,
    burnUid: snapshot.burnUid,
    validatorCount: validators.length,
    weightedValidatorCount,
    alignedCount,
    burnOnlyCount,
    burnOnlyUids,
    totalStake: round6(totalStake),
    alignedStake: round6(alignedStake),
    burnOnlyStake: round6(burnOnlyStake),
    unalignedStake: round6(Math.max(0, totalStake - alignedStake)),
    alignedStakeShare,
    majorityThreshold: YUMA_MAJORITY_SHARE,
    yumaMajority,
    alignmentPercent,
    similarityThreshold: minSimilarity,
    readOnly: true,
    disclaimer: CONSENSUS_HEALTH_DISCLAIMER,
    validators: rows,
    summary,
  };
}

function readNetuidArg(args: Args): number {
  return readNetuid(args.netuid, "netuid");
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${VALIDATOR_CONSENSUS_HEALTH_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the definition and `tools/call` handler for
 * `sn0_validator_consensus_health`.
 *
 * The handler accepts only `netuid` and `minSimilarity`, rejects extrinsic-style
 * and unknown arguments before consulting the guard, asks the guard to approve
 * a non-mutating hub call, then computes the report from the injected metagraph
 * and weight snapshots. The `netuid` argument selects which subnet's snapshots
 * are summarised: it must match both injected snapshots. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildValidatorConsensusHealthTool(deps: ConsensusHealthToolDeps): ConsensusHealthTool {
  const { metagraph, weights, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): ValidatorConsensusHealthReport => {
    assertReadOnlyArgs(args);
    const netuid = readNetuidArg(args);
    const minSimilarity = readMinSimilarity(args.minSimilarity);
    const decision = guard.check({
      toolName: VALIDATOR_CONSENSUS_HEALTH_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    if (netuid !== metagraph.netuid || netuid !== weights.netuid) {
      throw new RangeError(
        `subnet ${netuid} does not match the injected snapshots ` +
          `(metagraph netuid ${metagraph.netuid}, weights netuid ${weights.netuid})`,
      );
    }
    return computeValidatorConsensusHealth({ metagraph, weights, minSimilarity });
  };

  return {
    definition: validatorConsensusHealthToolDefinition(),
    handlers: { [VALIDATOR_CONSENSUS_HEALTH_TOOL]: handler },
  };
}
