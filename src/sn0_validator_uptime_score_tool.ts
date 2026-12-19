/**
 * Read-only `sn0_validator_uptime_score` tool.
 *
 * Scores how reliably each validator of a subnet sets weights across the most
 * recent consecutive tempo windows. The window of an epoch block `E` covers
 * the blocks `E - tempo` through `E`, i.e. every block whose weights are in
 * time for that epoch. Per validator it reports:
 * - the on-time rate: the share of scored windows with at least one weight set;
 * - the longest streak of consecutive missed windows, and the current one;
 * - warning flags: `never_set`, `stale` (the current missed streak reaches
 *   `staleAfterEpochs`) and `low_on_time_rate` (below `minOnTimeRate`).
 *
 * Block histories come from an injected `WeightHistoryReader` and time from an
 * injected clock, so outputs are deterministic plain JSON values. Calls pass
 * the `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 */

import { computeFinneyEpoch } from "./epoch_math.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

const MAX_NETUID = 65_535;
const MAX_WINDOWS = 256;
const DEFAULT_WINDOWS = 10;
const DEFAULT_STALE_AFTER_EPOCHS = 2;
const DEFAULT_MIN_ON_TIME_RATE = 0.9;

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
  "weights",
];

/** Weight-setting history of one validator. */
export interface ValidatorWeightHistory {
  uid: number;
  hotkey: string;
  /** Blocks at which the validator set weights, in any order. */
  weightSetBlocks: readonly number[];
}

/** Tempo and validator weight-setting histories of a subnet. */
export interface SubnetWeightHistory {
  tempo: number;
  validators: readonly ValidatorWeightHistory[];
}

/** Read-only view of weight-setting history; implementations must not submit extrinsics. */
export interface WeightHistoryReader {
  currentBlock(): number;
  /** Weight-setting history of a subnet, or `undefined` when the subnet does not exist. */
  weightHistory(netuid: number): SubnetWeightHistory | undefined;
}

export interface ValidatorUptimeScoreToolDeps {
  reader: WeightHistoryReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface UptimeOptions {
  /** Number of most recent complete tempo windows to score. */
  windows?: number;
  /** Consecutive trailing missed windows at which a validator is flagged stale. */
  staleAfterEpochs?: number;
  /** On-time rate below which a validator is flagged. */
  minOnTimeRate?: number;
}

export type UptimeFlag = "never_set" | "stale" | "low_on_time_rate";

/** Blocks `startBlock` through `epochBlock` (inclusive) feed the epoch at `epochBlock`. */
export interface TempoWindow {
  startBlock: number;
  epochBlock: number;
}

export interface ValidatorUptime {
  uid: number;
  hotkey: string;
  onTimeWindows: number;
  missedWindows: number;
  /** `onTimeWindows / windowsScored`, or `null` when no window is scored. */
  onTimeRate: number | null;
  longestMissedStreak: number;
  /** Missed windows ending at the most recent scored epoch. */
  currentMissedStreak: number;
  /** Latest weight-set block in the history, scored or not. */
  lastWeightSetBlock: number | null;
  blocksSinceLastWeightSet: number | null;
  /** Per scored window, oldest first: whether weights were set in time. */
  cadence: boolean[];
  flags: UptimeFlag[];
}

export interface ValidatorUptimeReport {
  netuid: number;
  block: number;
  tempo: number;
  status: "ok" | "warn";
  windowsRequested: number;
  windowsScored: number;
  staleAfterEpochs: number;
  minOnTimeRate: number;
  /** Scored windows, oldest first; the current incomplete window is excluded. */
  windows: TempoWindow[];
  validatorCount: number;
  flaggedCount: number;
  /** Validators by ascending uid. */
  validators: ValidatorUptime[];
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "validator_uptime_score",
  description:
    "Score validator weight-setting cadence across recent tempo windows: on-time rate, longest missed-epoch streak and stale warnings. Never sets weights or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
      windows: {
        type: "integer",
        minimum: 1,
        maximum: MAX_WINDOWS,
        default: DEFAULT_WINDOWS,
        description: "Number of most recent complete tempo windows to score",
      },
      staleAfterEpochs: {
        type: "integer",
        minimum: 1,
        maximum: MAX_WINDOWS,
        default: DEFAULT_STALE_AFTER_EPOCHS,
        description: "Consecutive trailing missed windows at which a validator is flagged stale",
      },
      minOnTimeRate: {
        type: "number",
        minimum: 0,
        maximum: 1,
        default: DEFAULT_MIN_ON_TIME_RATE,
        description: "On-time rate below which a validator is flagged",
      },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_validator_uptime_score`. */
export const VALIDATOR_UPTIME_SCORE_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function readInteger(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function readRate(value: unknown): number {
  if (typeof value !== "number" || !(value >= 0 && value <= 1)) {
    throw new RangeError("minOnTimeRate must be a number between 0 and 1");
  }
  return value;
}

function assertValidHistory(block: number, history: SubnetWeightHistory): void {
  readInteger("tempo", history.tempo, 1, MAX_NETUID);
  const seen = new Set<number>();
  for (const validator of history.validators) {
    if (seen.has(validator.uid)) {
      throw new RangeError(`duplicate validator uid ${validator.uid}`);
    }
    seen.add(validator.uid);
    for (const setBlock of validator.weightSetBlocks) {
      if (!Number.isInteger(setBlock) || setBlock < 0 || setBlock > block) {
        throw new RangeError(`validator ${validator.uid} has invalid weight-set block ${setBlock}`);
      }
    }
  }
}

/** The most recent `count` complete windows at `block`, oldest first. */
function scoredWindows(netuid: number, block: number, tempo: number, count: number): TempoWindow[] {
  const { lastEpochBlock } = computeFinneyEpoch(block, netuid, tempo);
  const windows: TempoWindow[] = [];
  if (lastEpochBlock === null) {
    return windows;
  }
  const period = tempo + 1;
  for (let epochBlock = lastEpochBlock; epochBlock >= 0 && windows.length < count; epochBlock -= period) {
    windows.push({ startBlock: Math.max(0, epochBlock - tempo), epochBlock });
  }
  return windows.reverse();
}

function scoreValidator(
  validator: ValidatorWeightHistory,
  block: number,
  windows: readonly TempoWindow[],
  staleAfterEpochs: number,
  minOnTimeRate: number,
): ValidatorUptime {
  const cadence = windows.map(({ startBlock, epochBlock }) =>
    validator.weightSetBlocks.some((setBlock) => setBlock >= startBlock && setBlock <= epochBlock),
  );

  let longestMissedStreak = 0;
  let currentMissedStreak = 0;
  for (const onTime of cadence) {
    currentMissedStreak = onTime ? 0 : currentMissedStreak + 1;
    longestMissedStreak = Math.max(longestMissedStreak, currentMissedStreak);
  }
  const onTimeWindows = cadence.filter(Boolean).length;
  const onTimeRate = cadence.length === 0 ? null : onTimeWindows / cadence.length;
  const lastWeightSetBlock = validator.weightSetBlocks.reduce<number | null>(
    (latest, setBlock) => (latest === null || setBlock > latest ? setBlock : latest),
    null,
  );

  const flags: UptimeFlag[] = [];
  if (lastWeightSetBlock === null) flags.push("never_set");
  if (currentMissedStreak >= staleAfterEpochs) flags.push("stale");
  if (onTimeRate !== null && onTimeRate < minOnTimeRate) flags.push("low_on_time_rate");

  return {
    uid: validator.uid,
    hotkey: validator.hotkey,
    onTimeWindows,
    missedWindows: cadence.length - onTimeWindows,
    onTimeRate,
    longestMissedStreak,
    currentMissedStreak,
    lastWeightSetBlock,
    blocksSinceLastWeightSet: lastWeightSetBlock === null ? null : block - lastWeightSetBlock,
    cadence,
    flags,
  };
}

/**
 * Score the weight-setting cadence of every validator of subnet `netuid` at
 * `block`. Pure and deterministic.
 *
 * Only complete windows (ending at an epoch block at or before `block`) are
 * scored; fewer than `windows` are scored near genesis. Throws a RangeError on
 * invalid options or a malformed history (tempo outside 1..65535, duplicate
 * uids, weight-set blocks that are negative, fractional or after `block`).
 */
export function computeValidatorUptime(
  netuid: number,
  block: number,
  history: SubnetWeightHistory,
  options: UptimeOptions = {},
): ValidatorUptimeReport {
  const {
    windows: windowsRequested = DEFAULT_WINDOWS,
    staleAfterEpochs = DEFAULT_STALE_AFTER_EPOCHS,
    minOnTimeRate = DEFAULT_MIN_ON_TIME_RATE,
  } = options;
  readInteger("windows", windowsRequested, 1, MAX_WINDOWS);
  readInteger("staleAfterEpochs", staleAfterEpochs, 1, MAX_WINDOWS);
  readRate(minOnTimeRate);
  assertValidHistory(block, history);

  const windows = scoredWindows(netuid, block, history.tempo, windowsRequested);
  const validators = [...history.validators]
    .sort((a, b) => a.uid - b.uid)
    .map((validator) => scoreValidator(validator, block, windows, staleAfterEpochs, minOnTimeRate));
  const flaggedCount = validators.filter((v) => v.flags.length > 0).length;

  return {
    netuid,
    block,
    tempo: history.tempo,
    status: flaggedCount > 0 ? "warn" : "ok",
    windowsRequested,
    windowsScored: windows.length,
    staleAfterEpochs,
    minOnTimeRate,
    windows,
    validatorCount: validators.length,
    flaggedCount,
    validators,
  };
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${VALIDATOR_UPTIME_SCORE_TOOL}" is read-only (argument "${key}")`,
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
 * approve a non-mutating call, then reads and scores the subnet's weight
 * history. Failures are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildValidatorUptimeScoreTool(deps: ValidatorUptimeScoreToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const netuid = readInteger("netuid", args.netuid, 0, MAX_NETUID);
    const options: UptimeOptions = {
      windows: readInteger("windows", args.windows ?? DEFAULT_WINDOWS, 1, MAX_WINDOWS),
      staleAfterEpochs: readInteger("staleAfterEpochs", args.staleAfterEpochs ?? DEFAULT_STALE_AFTER_EPOCHS, 1, MAX_WINDOWS),
      minOnTimeRate: readRate(args.minOnTimeRate ?? DEFAULT_MIN_ON_TIME_RATE),
    };
    const decision = guard.check({
      toolName: VALIDATOR_UPTIME_SCORE_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const history = reader.weightHistory(netuid);
    if (history === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    return computeValidatorUptime(netuid, reader.currentBlock(), history, options);
  };

  return { definition, handlers: { [VALIDATOR_UPTIME_SCORE_TOOL]: handler } };
}
