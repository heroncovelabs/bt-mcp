/**
 * Read-only `sn0_validator_weight_skew` tool.
 *
 * Measures how far each validator's weight vector deviates from the subnet
 * average. Every validator's weights are normalised to sum to 1, the subnet
 * average is the mean of those normalised vectors per target uid, and a
 * validator's skew is the total variation distance between its vector and the
 * average: `0.5 * sum(|weight - average|)`, in [0, 1] (0 means it weights
 * exactly like the average validator).
 *
 * Validators whose weights are all zero (or empty) have no weight vector; they
 * are excluded from the average and listed in `unweightedHotkeys`.
 *
 * Weight records come from an injected `ValidatorWeightSkewReader` and time
 * from an injected clock, so outputs are deterministic plain JSON values.
 * Calls pass the `CallGuard` as non-mutating requests and never sign or submit
 * extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

const MAX_NETUID = 65_535;
const MAX_UID = 65_535;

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

/** One weight target: `weight` assigned to neuron `uid`. */
export interface WeightSkewEntry {
  uid: number;
  weight: number;
}

/**
 * Weights set by one validator. Additional fields (coldkey, ...) may be
 * present and are ignored.
 */
export interface ValidatorWeightSkewRecord {
  /** Validator hotkey; must be a non-empty string unique within the records. */
  hotkey: string;
  /** Weight targets in any order; each uid may appear at most once. */
  weights: readonly WeightSkewEntry[];
}

/** Validator weight records of a subnet at a given block. */
export interface ValidatorWeightSkewSnapshot {
  block: number;
  validators: readonly ValidatorWeightSkewRecord[];
}

/** Read-only view of validator weights; implementations must not submit extrinsics. */
export interface ValidatorWeightSkewReader {
  /** Validator weight records of a subnet, or `undefined` when the subnet does not exist. */
  validatorWeights(netuid: number): ValidatorWeightSkewSnapshot | undefined;
}

export interface ValidatorWeightSkewToolDeps {
  reader: ValidatorWeightSkewReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface ValidatorWeightSkew {
  hotkey: string;
  /** Number of uids that received a positive weight. */
  targetCount: number;
  /** Sum of the validator's raw weights, rounded to 6 decimals. */
  totalWeight: number;
  /** Total variation distance from the subnet average, in [0, 1], rounded to 6 decimals. */
  skew: number;
  /** Uid with the largest absolute deviation from the average (lowest uid on ties). */
  maxDeviationUid: number;
  /** Signed `weight - average` on `maxDeviationUid`; positive when over-weighting it. */
  maxDeviation: number;
}

export interface ValidatorWeightSkewSummary {
  /** Number of records examined, including unweighted validators. */
  validatorCount: number;
  /** Mean skew of the weighted validators; 0 when there are none. */
  meanSkew: number;
  /** Largest skew of the weighted validators; 0 when there are none. */
  maxSkew: number;
  /** Subnet average normalised weight per uid, by ascending uid. */
  averageWeights: WeightSkewEntry[];
  /** Weighted validators ordered by skew descending, then hotkey ascending. */
  skews: ValidatorWeightSkew[];
  /** Hotkeys without any positive weight, sorted ascending. */
  unweightedHotkeys: string[];
}

export interface ValidatorWeightSkewReport extends ValidatorWeightSkewSummary {
  netuid: number;
  block: number;
}

export interface ValidatorWeightSkewTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "validator_weight_skew",
  description:
    "Measure each validator's weight skew (total variation distance) against the subnet average weight vector. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_validator_weight_skew`. */
export const VALIDATOR_WEIGHT_SKEW_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

/** Round to 6 decimals; `+ 0` turns `-0` into `0` for stable JSON. */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6 + 0;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Validate one record and return its weights keyed by uid, without zero weights. */
function readWeights(hotkey: string, weights: unknown): Map<number, number> {
  if (!Array.isArray(weights)) {
    throw new TypeError(`weights of "${hotkey}" must be an array`);
  }
  const byUid = new Map<number, number>();
  const seen = new Set<number>();
  for (const entry of weights as unknown[]) {
    const { uid, weight } = (entry ?? {}) as Partial<WeightSkewEntry>;
    if (typeof uid !== "number" || !Number.isInteger(uid) || uid < 0 || uid > MAX_UID) {
      throw new RangeError(`uid must be an integer between 0 and ${MAX_UID}, got ${String(uid)}`);
    }
    if (seen.has(uid)) {
      throw new TypeError(`duplicate uid ${uid} in weights of "${hotkey}"`);
    }
    seen.add(uid);
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0) {
      throw new RangeError(`weight must be a finite non-negative number, got ${String(weight)}`);
    }
    if (weight > 0) {
      byUid.set(uid, weight);
    }
  }
  return new Map([...byUid].sort(([a], [b]) => a - b));
}

/**
 * Compute per-validator weight skew against the subnet average. Pure and
 * deterministic: the result does not depend on record or entry order and the
 * input is not mutated.
 *
 * Throws a `TypeError` for a missing or duplicate hotkey, a non-array
 * `weights` or a duplicate uid, and a `RangeError` for an invalid uid or a
 * negative or non-finite weight.
 */
export function computeValidatorWeightSkew(records: readonly ValidatorWeightSkewRecord[]): ValidatorWeightSkewSummary {
  const seen = new Set<string>();
  const weighted: { hotkey: string; total: number; normalised: Map<number, number> }[] = [];
  const unweightedHotkeys: string[] = [];

  for (const record of records) {
    const { hotkey } = record;
    if (typeof hotkey !== "string" || hotkey === "") {
      throw new TypeError("hotkey must be a non-empty string");
    }
    if (seen.has(hotkey)) {
      throw new TypeError(`duplicate hotkey "${hotkey}"`);
    }
    seen.add(hotkey);

    const byUid = readWeights(hotkey, record.weights);
    const total = [...byUid.values()].reduce((sum, w) => sum + w, 0);
    if (total === 0) {
      unweightedHotkeys.push(hotkey);
      continue;
    }
    const normalised = new Map<number, number>();
    for (const [uid, weight] of byUid) {
      normalised.set(uid, weight / total);
    }
    weighted.push({ hotkey, total, normalised });
  }
  // Fixed summation order keeps floating-point results independent of input order.
  weighted.sort((a, b) => compareStrings(a.hotkey, b.hotkey));

  const average = new Map<number, number>();
  for (const v of weighted) {
    for (const [uid, weight] of v.normalised) {
      average.set(uid, (average.get(uid) ?? 0) + weight / weighted.length);
    }
  }
  const uids = [...average.keys()].sort((a, b) => a - b);

  const skews = weighted
    .map((v): ValidatorWeightSkew => {
      let distance = 0;
      let maxDeviationUid = uids[0];
      let maxDeviation = 0;
      for (const uid of uids) {
        const deviation = (v.normalised.get(uid) ?? 0) - (average.get(uid) ?? 0);
        distance += Math.abs(deviation);
        // Compare rounded magnitudes so float noise cannot break ties between uids.
        if (round6(Math.abs(deviation)) > round6(Math.abs(maxDeviation))) {
          maxDeviationUid = uid;
          maxDeviation = deviation;
        }
      }
      return {
        hotkey: v.hotkey,
        targetCount: v.normalised.size,
        totalWeight: round6(v.total),
        skew: round6(distance / 2),
        maxDeviationUid,
        maxDeviation: round6(maxDeviation),
      };
    })
    .sort((a, b) => b.skew - a.skew || compareStrings(a.hotkey, b.hotkey));

  const skewValues = skews.map((s) => s.skew);
  return {
    validatorCount: records.length,
    meanSkew: skews.length === 0 ? 0 : round6(skewValues.reduce((sum, s) => sum + s, 0) / skews.length),
    maxSkew: skews.length === 0 ? 0 : Math.max(...skewValues),
    averageWeights: uids.map((uid) => ({ uid, weight: round6(average.get(uid) ?? 0) })),
    skews,
    unweightedHotkeys: unweightedHotkeys.sort(compareStrings),
  };
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${VALIDATOR_WEIGHT_SKEW_TOOL}" is read-only (argument "${key}")`,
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
 * approve a non-mutating call, then reads the subnet's validator weights and
 * computes their skew. Failures are thrown so `handleMcpRequest` reports them
 * as tool errors.
 */
export function buildValidatorWeightSkewTool(deps: ValidatorWeightSkewToolDeps): ValidatorWeightSkewTool {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): ValidatorWeightSkewReport => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const decision = guard.check({
      toolName: VALIDATOR_WEIGHT_SKEW_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const snapshot = reader.validatorWeights(netuid);
    if (snapshot === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    const summary = computeValidatorWeightSkew(snapshot.validators);
    return { netuid, block: snapshot.block, ...summary };
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [VALIDATOR_WEIGHT_SKEW_TOOL]: handler } };
}
