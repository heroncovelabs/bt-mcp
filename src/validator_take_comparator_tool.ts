/**
 * Read-only `sn0_validator_take_comparator` tool.
 *
 * Compares the delegate take rates of the validators in a metagraph snapshot:
 * - take in basis points, converted from the on-chain u16 take;
 * - effective take at stake, i.e. the share of the validator's stake that the
 *   take applies to (`stake * take`);
 * - a ranking from lowest to highest take, ties broken by larger stake and
 *   then by ascending uid;
 * - outlier flags for takes deviating from the median take by more than a
 *   threshold.
 *
 * Chain data comes from an injected `ValidatorTakeReader` and time from an
 * injected clock, so outputs are deterministic plain JSON values. Calls pass
 * the `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { formatTao, HUB_NETUID } from "./tools.js";

const MAX_NETUID = 65_535;
/** On-chain delegate take is a u16 where `U16_MAX` is a 100% take. */
const U16_MAX = 65_535;
const BPS_PER_UNIT = 10_000;
const DEFAULT_OUTLIER_THRESHOLD_BPS = 500;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "setTake",
  "sign",
  "signature",
  "submit",
];

/** One validator of a metagraph snapshot, as relevant to its delegate take. */
export interface ValidatorTake {
  uid: number;
  hotkey: string;
  /** Raw on-chain delegate take as a u16 (65535 is 100%). */
  takeRaw: number;
  /** Total stake on the validator, in rao. */
  stakeRao: bigint;
}

/** Read-only view of validator takes; implementations must not submit extrinsics. */
export interface ValidatorTakeReader {
  currentBlock(): number;
  /** Validators of a subnet's metagraph, or `undefined` when the subnet does not exist. */
  validatorTakes(netuid: number): readonly ValidatorTake[] | undefined;
}

export interface ValidatorTakeComparatorToolDeps {
  reader: ValidatorTakeReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export type TakeOutlier = "high" | "low";

export interface ValidatorTakeComparison {
  uid: number;
  hotkey: string;
  /** 1-based position from lowest to highest take; ties break by larger stake, then ascending uid. */
  rank: number;
  takeBps: number;
  takePercent: number;
  stakeTao: string;
  /** Stake the take applies to: `stake * takeBps / 10000`, floored to whole rao. */
  effectiveTakeTao: string;
  /** Signed distance of `takeBps` from the median take, in basis points. */
  deviationBps: number;
  /** Set when `|deviationBps|` exceeds the outlier threshold, otherwise `null`. */
  outlier: TakeOutlier | null;
}

export interface TakeSummary {
  /** `null` for an empty snapshot. */
  minTakeBps: number | null;
  maxTakeBps: number | null;
  medianTakeBps: number | null;
  /** Arithmetic mean rounded to 2 decimals; `null` for an empty snapshot. */
  meanTakeBps: number | null;
  /** Stake-weighted mean rounded to whole bps; `null` when the total stake is zero. */
  stakeWeightedTakeBps: number | null;
}

export interface ValidatorTakeComparisonReport {
  validatorCount: number;
  outlierThresholdBps: number;
  totalStakeTao: string;
  totalEffectiveTakeTao: string;
  summary: TakeSummary;
  /** Validators in rank order. */
  validators: ValidatorTakeComparison[];
}

export interface ValidatorTakeComparatorResult extends ValidatorTakeComparisonReport {
  netuid: number;
  block: number;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "validator_take_comparator",
  description:
    "Compare delegate take rates across a subnet's validators: basis-point take, effective take at stake, ranking, and outlier flags. Never changes takes or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
      outlierThresholdBps: {
        type: "integer",
        minimum: 0,
        maximum: BPS_PER_UNIT,
        default: DEFAULT_OUTLIER_THRESHOLD_BPS,
        description: "Largest distance from the median take, in basis points, before a take is flagged",
      },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_validator_take_comparator`. */
export const VALIDATOR_TAKE_COMPARATOR_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function assertThreshold(threshold: unknown): asserts threshold is number {
  if (
    typeof threshold !== "number" ||
    !Number.isInteger(threshold) ||
    threshold < 0 ||
    threshold > BPS_PER_UNIT
  ) {
    throw new RangeError(`outlierThresholdBps must be an integer between 0 and ${BPS_PER_UNIT}`);
  }
}

function assertValidValidators(validators: readonly ValidatorTake[]): void {
  const seen = new Set<number>();
  for (const v of validators) {
    if (seen.has(v.uid)) {
      throw new RangeError(`duplicate validator uid ${v.uid}`);
    }
    if (!Number.isInteger(v.takeRaw) || v.takeRaw < 0 || v.takeRaw > U16_MAX) {
      throw new RangeError(`validator ${v.uid} takeRaw must be an integer between 0 and ${U16_MAX}`);
    }
    if (v.stakeRao < 0n) {
      throw new RangeError(`validator ${v.uid} has negative stake`);
    }
    seen.add(v.uid);
  }
}

/** Convert a u16 take to whole basis points, rounding half up. */
export function takeRawToBps(takeRaw: number): number {
  return Math.floor((takeRaw * BPS_PER_UNIT * 2 + U16_MAX) / (U16_MAX * 2));
}

function median(sorted: readonly number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Lowest take first; ties break by larger stake, then ascending uid. */
function compareRank(a: { takeBps: number; v: ValidatorTake }, b: { takeBps: number; v: ValidatorTake }): number {
  if (a.takeBps !== b.takeBps) return a.takeBps - b.takeBps;
  if (a.v.stakeRao !== b.v.stakeRao) return a.v.stakeRao > b.v.stakeRao ? -1 : 1;
  return a.v.uid - b.v.uid;
}

/**
 * Compare the delegate takes of a metagraph snapshot's validators. Pure and
 * deterministic: the result does not depend on input order.
 *
 * Throws a RangeError on duplicate uids, a take that is not a u16, negative
 * stake, or an invalid outlier threshold.
 */
export function compareValidatorTakes(
  validators: readonly ValidatorTake[],
  outlierThresholdBps = DEFAULT_OUTLIER_THRESHOLD_BPS,
): ValidatorTakeComparisonReport {
  assertThreshold(outlierThresholdBps);
  assertValidValidators(validators);

  const ranked = validators.map((v) => ({ v, takeBps: takeRawToBps(v.takeRaw) })).sort(compareRank);
  const takes = ranked.map((r) => r.takeBps);
  const medianBps = takes.length > 0 ? median(takes) : 0;

  let totalStakeRao = 0n;
  let totalEffectiveRao = 0n;
  let weightedBpsRao = 0n;
  const comparisons = ranked.map(({ v, takeBps }, index): ValidatorTakeComparison => {
    const effectiveRao = (v.stakeRao * BigInt(takeBps)) / BigInt(BPS_PER_UNIT);
    totalStakeRao += v.stakeRao;
    totalEffectiveRao += effectiveRao;
    weightedBpsRao += v.stakeRao * BigInt(takeBps);
    const deviationBps = takeBps - medianBps;
    return {
      uid: v.uid,
      hotkey: v.hotkey,
      rank: index + 1,
      takeBps,
      takePercent: takeBps / 100,
      stakeTao: formatTao(v.stakeRao),
      effectiveTakeTao: formatTao(effectiveRao),
      deviationBps,
      outlier: Math.abs(deviationBps) > outlierThresholdBps ? (deviationBps > 0 ? "high" : "low") : null,
    };
  });

  const empty = takes.length === 0;
  return {
    validatorCount: validators.length,
    outlierThresholdBps,
    totalStakeTao: formatTao(totalStakeRao),
    totalEffectiveTakeTao: formatTao(totalEffectiveRao),
    summary: {
      minTakeBps: empty ? null : takes[0],
      maxTakeBps: empty ? null : takes[takes.length - 1],
      medianTakeBps: empty ? null : medianBps,
      meanTakeBps: empty ? null : Math.round((takes.reduce((sum, t) => sum + t, 0) / takes.length) * 100) / 100,
      stakeWeightedTakeBps:
        totalStakeRao === 0n ? null : Number((weightedBpsRao * 2n + totalStakeRao) / (totalStakeRao * 2n)),
    },
    validators: comparisons,
  };
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${VALIDATOR_TAKE_COMPARATOR_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the tool's registry definition and its `tools/call` handler keyed by
 * the qualified name.
 *
 * The handler rejects extrinsic-style and unknown arguments, asks the guard to
 * approve a non-mutating call, then reads and compares the subnet's validator
 * takes. Failures are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildValidatorTakeComparatorTool(deps: ValidatorTakeComparatorToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);

  const handler: ToolHandler = (args): ValidatorTakeComparatorResult => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const { outlierThresholdBps = DEFAULT_OUTLIER_THRESHOLD_BPS } = args;
    assertThreshold(outlierThresholdBps);
    const decision = guard.check({
      toolName: VALIDATOR_TAKE_COMPARATOR_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const validators = reader.validatorTakes(netuid);
    if (validators === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    return {
      netuid,
      block: reader.currentBlock(),
      ...compareValidatorTakes(validators, outlierThresholdBps),
    };
  };

  return { definition, handlers: { [VALIDATOR_TAKE_COMPARATOR_TOOL]: handler } };
}
