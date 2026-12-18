/**
 * Read-only `sn0_validator_weights_audit` tool.
 *
 * Audits the weights set by a subnet's validators for three risks:
 * - concentration: a validator putting more than `maxWeightShare` of its
 *   normalised weight on a single uid;
 * - staleness: a validator whose last weight update is older than
 *   `staleAfterEpochs` epochs (plus the reveal delay under commit-reveal);
 * - commit-reveal posture: commit-reveal disabled, or enabled with an unusable
 *   reveal period.
 *
 * Chain data comes from an injected `WeightsReader` and time from an injected
 * clock, so outputs are deterministic plain JSON values. Calls pass the
 * `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

const MAX_NETUID = 65_535;
const DEFAULT_MAX_WEIGHT_SHARE = 0.5;
const DEFAULT_STALE_AFTER_EPOCHS = 2;
const MAX_STALE_AFTER_EPOCHS = 1_000;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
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

/** One weight entry set by a validator. Values are raw on-chain u16 weights. */
export interface WeightEntry {
  uid: number;
  weight: number;
}

/** Weights currently set on chain by one validator. */
export interface ValidatorWeights {
  uid: number;
  hotkey: string;
  /** Block at which the validator last set (or revealed) weights. */
  lastUpdateBlock: number;
  weights: readonly WeightEntry[];
}

/** Weight-related hyperparameters and validator weights of a subnet. */
export interface SubnetWeightsSnapshot {
  tempo: number;
  commitRevealEnabled: boolean;
  /** Number of epochs between a weight commit and its reveal. */
  revealPeriodEpochs: number;
  validators: readonly ValidatorWeights[];
}

/** Read-only view of weight state; implementations must not submit extrinsics. */
export interface WeightsReader {
  currentBlock(): number;
  /** Weight snapshot of a subnet, or `undefined` when the subnet does not exist. */
  subnetWeights(netuid: number): SubnetWeightsSnapshot | undefined;
}

export interface ValidatorWeightsToolDeps {
  reader: WeightsReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export type FindingCode =
  | "commit_reveal_disabled"
  | "invalid_reveal_period"
  | "weight_concentration"
  | "empty_weights"
  | "stale_weights";

export interface AuditFinding {
  code: FindingCode;
  severity: "warn" | "fail";
  /** Validator uid the finding is about; absent for subnet-level findings. */
  uid?: number;
  message: string;
}

export interface ValidatorAudit {
  uid: number;
  hotkey: string;
  lastUpdateBlock: number;
  blocksSinceUpdate: number;
  stale: boolean;
  targetCount: number;
  /** Uid receiving the largest weight, or `null` when no weight is set. */
  topTargetUid: number | null;
  /** Share of the validator's total weight on `topTargetUid`, rounded to 6 decimals. */
  topTargetShare: number;
}

export interface ValidatorWeightsAudit {
  netuid: number;
  block: number;
  tempo: number;
  status: "ok" | "warn" | "fail";
  commitReveal: { enabled: boolean; revealPeriodEpochs: number; revealDelayBlocks: number };
  thresholds: { maxWeightShare: number; staleAfterEpochs: number; staleAfterBlocks: number };
  validators: ValidatorAudit[];
  findings: AuditFinding[];
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "validator_weights_audit",
  description:
    "Audit a subnet's validator weights for concentration, stale weight blocks, and commit-reveal posture. Never sets weights.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
      maxWeightShare: {
        type: "number",
        exclusiveMinimum: 0,
        maximum: 1,
        default: DEFAULT_MAX_WEIGHT_SHARE,
        description: "Largest acceptable share of a validator's weight on a single uid",
      },
      staleAfterEpochs: {
        type: "integer",
        minimum: 1,
        maximum: MAX_STALE_AFTER_EPOCHS,
        default: DEFAULT_STALE_AFTER_EPOCHS,
        description: "Epochs without a weight update before a validator is stale",
      },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_validator_weights_audit`. */
export const VALIDATOR_WEIGHTS_AUDIT_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function readMaxWeightShare(args: Args): number {
  const { maxWeightShare = DEFAULT_MAX_WEIGHT_SHARE } = args;
  if (typeof maxWeightShare !== "number" || !(maxWeightShare > 0 && maxWeightShare <= 1)) {
    throw new RangeError("maxWeightShare must be a number greater than 0 and at most 1");
  }
  return maxWeightShare;
}

function readStaleAfterEpochs(args: Args): number {
  const { staleAfterEpochs = DEFAULT_STALE_AFTER_EPOCHS } = args;
  if (
    typeof staleAfterEpochs !== "number" ||
    !Number.isInteger(staleAfterEpochs) ||
    staleAfterEpochs < 1 ||
    staleAfterEpochs > MAX_STALE_AFTER_EPOCHS
  ) {
    throw new RangeError(`staleAfterEpochs must be an integer between 1 and ${MAX_STALE_AFTER_EPOCHS}`);
  }
  return staleAfterEpochs;
}

function roundShare(share: number): number {
  return Math.round(share * 1e6) / 1e6;
}

/** Largest positive weight, ties broken by lowest uid. */
function topTarget(weights: readonly WeightEntry[]): { uid: number | null; share: number; count: number } {
  const positive = weights.filter((w) => w.weight > 0);
  const total = positive.reduce((sum, w) => sum + w.weight, 0);
  if (total === 0) {
    return { uid: null, share: 0, count: 0 };
  }
  const top = positive.reduce((best, w) =>
    w.weight > best.weight || (w.weight === best.weight && w.uid < best.uid) ? w : best,
  );
  return { uid: top.uid, share: top.weight / total, count: positive.length };
}

/** Audit a subnet weight snapshot at `block`. Pure and deterministic. */
export function auditValidatorWeights(
  netuid: number,
  block: number,
  snapshot: SubnetWeightsSnapshot,
  maxWeightShare = DEFAULT_MAX_WEIGHT_SHARE,
  staleAfterEpochs = DEFAULT_STALE_AFTER_EPOCHS,
): ValidatorWeightsAudit {
  const { tempo, commitRevealEnabled, revealPeriodEpochs } = snapshot;
  const epochBlocks = tempo + 1;
  const findings: AuditFinding[] = [];

  const validRevealPeriod = Number.isInteger(revealPeriodEpochs) && revealPeriodEpochs >= 1;
  const revealDelayBlocks = commitRevealEnabled && validRevealPeriod ? revealPeriodEpochs * epochBlocks : 0;
  if (!commitRevealEnabled) {
    findings.push({
      code: "commit_reveal_disabled",
      severity: "warn",
      message: "commit-reveal is disabled; validator weights are visible to weight copiers when set",
    });
  } else if (!validRevealPeriod) {
    findings.push({
      code: "invalid_reveal_period",
      severity: "fail",
      message: `commit-reveal is enabled with invalid reveal period ${revealPeriodEpochs}; expected an integer of at least 1 epoch`,
    });
  }

  const staleAfterBlocks = staleAfterEpochs * epochBlocks + revealDelayBlocks;
  const validators = [...snapshot.validators]
    .sort((a, b) => a.uid - b.uid)
    .map((v): ValidatorAudit => {
      const blocksSinceUpdate = Math.max(0, block - v.lastUpdateBlock);
      const stale = blocksSinceUpdate > staleAfterBlocks;
      const top = topTarget(v.weights);

      if (top.uid === null) {
        findings.push({
          code: "empty_weights",
          severity: "warn",
          uid: v.uid,
          message: `validator ${v.uid} has no positive weights set`,
        });
      } else if (top.share > maxWeightShare) {
        findings.push({
          code: "weight_concentration",
          severity: "warn",
          uid: v.uid,
          message: `validator ${v.uid} puts ${roundShare(top.share)} of its weight on uid ${top.uid} (max ${maxWeightShare})`,
        });
      }
      if (stale) {
        findings.push({
          code: "stale_weights",
          severity: "warn",
          uid: v.uid,
          message: `validator ${v.uid} last updated weights ${blocksSinceUpdate} blocks ago (max ${staleAfterBlocks})`,
        });
      }

      return {
        uid: v.uid,
        hotkey: v.hotkey,
        lastUpdateBlock: v.lastUpdateBlock,
        blocksSinceUpdate,
        stale,
        targetCount: top.count,
        topTargetUid: top.uid,
        topTargetShare: roundShare(top.share),
      };
    });

  const status = findings.some((f) => f.severity === "fail")
    ? "fail"
    : findings.length > 0
      ? "warn"
      : "ok";

  return {
    netuid,
    block,
    tempo,
    status,
    commitReveal: { enabled: commitRevealEnabled, revealPeriodEpochs, revealDelayBlocks },
    thresholds: { maxWeightShare, staleAfterEpochs, staleAfterBlocks },
    validators,
    findings,
  };
}

/** Registry entry for the tool. */
export function listValidatorWeightsToolDefinitions(): RegisteredTool[] {
  return buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${VALIDATOR_WEIGHTS_AUDIT_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the `tools/call` handler keyed by its qualified name.
 *
 * The handler rejects extrinsic-style and unknown arguments, asks the guard to
 * approve a non-mutating call, then reads and audits the subnet's weights.
 * Failures are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildValidatorWeightsToolHandlers(deps: ValidatorWeightsToolDeps): Record<string, ToolHandler> {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const maxWeightShare = readMaxWeightShare(args);
    const staleAfterEpochs = readStaleAfterEpochs(args);
    const decision = guard.check({
      toolName: VALIDATOR_WEIGHTS_AUDIT_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const snapshot = reader.subnetWeights(netuid);
    if (snapshot === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    return auditValidatorWeights(netuid, reader.currentBlock(), snapshot, maxWeightShare, staleAfterEpochs);
  };

  return { [VALIDATOR_WEIGHTS_AUDIT_TOOL]: handler };
}
