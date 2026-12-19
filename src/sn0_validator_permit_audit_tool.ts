/**
 * Read-only `sn0_validator_permit_audit` tool.
 *
 * Audits the validator permits of a subnet metagraph snapshot:
 * - the active stake cutoff: the smallest stake that still ranks inside the
 *   `maxAllowedValidators` permit slots;
 * - stale validators: permit holders whose last update is older than the
 *   subnet's activity cutoff;
 * - upcoming permit turnover at the next epoch: holders that rank outside the
 *   permit slots, non-holders that rank inside them, and holders or
 *   contenders whose stake lies within `turnoverMargin` of the boundary.
 *
 * Chain data comes from an injected `PermitMetagraphReader` and time from an
 * injected clock, so outputs are deterministic plain JSON values. Calls pass
 * the `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 */

import { computeFinneyEpoch } from "./epoch_math.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { formatTao, HUB_NETUID } from "./tools.js";

const MAX_NETUID = 65_535;
const DEFAULT_TURNOVER_MARGIN = 0.05;
/** Fixed-point scale used to apply `turnoverMargin` to rao amounts exactly. */
const PPM = 1_000_000n;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "sign",
  "signature",
  "stake",
  "submit",
];

/** One neuron of a subnet metagraph, as relevant to validator permits. */
export interface PermitNeuron {
  uid: number;
  hotkey: string;
  stakeRao: bigint;
  validatorPermit: boolean;
  /** Block at which the neuron last updated (set weights). */
  lastUpdateBlock: number;
}

/** Permit-related hyperparameters and neurons of a subnet. */
export interface PermitMetagraphSnapshot {
  tempo: number;
  /** Number of validator permit slots (`max_allowed_validators`). */
  maxAllowedValidators: number;
  /** Blocks without an update after which a neuron is inactive (`activity_cutoff`). */
  activityCutoffBlocks: number;
  neurons: readonly PermitNeuron[];
}

/** Read-only view of metagraph state; implementations must not submit extrinsics. */
export interface PermitMetagraphReader {
  currentBlock(): number;
  /** Metagraph snapshot of a subnet, or `undefined` when the subnet does not exist. */
  permitMetagraph(netuid: number): PermitMetagraphSnapshot | undefined;
}

export interface ValidatorPermitAuditToolDeps {
  reader: PermitMetagraphReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/**
 * Expected permit movement at the next epoch:
 * - `secure`: holds a permit with a comfortable stake lead;
 * - `at_risk`: holds a permit but leads the best contender by at most the margin;
 * - `losing`: holds a permit but ranks outside the permit slots;
 * - `gaining`: lacks a permit but ranks inside the permit slots;
 * - `contender`: lacks a permit and trails the cutoff by at most the margin.
 */
export type PermitTurnover = "secure" | "at_risk" | "losing" | "gaining" | "contender";

export type PermitFindingCode =
  | "empty_metagraph"
  | "no_active_validators"
  | "permit_overflow"
  | "stale_validator"
  | "permit_loss_expected"
  | "permit_gain_expected"
  | "permit_at_risk";

export interface PermitFinding {
  code: PermitFindingCode;
  /** `info` findings describe expected changes and do not affect `status`. */
  severity: "info" | "warn" | "fail";
  /** Neuron uid the finding is about; absent for subnet-level findings. */
  uid?: number;
  message: string;
}

export interface PermitNeuronAudit {
  uid: number;
  hotkey: string;
  /** 1-based stake rank (stake descending, ties by ascending uid). */
  rank: number;
  stakeTao: string;
  validatorPermit: boolean;
  /** Whether the stake rank falls inside the permit slots. */
  expectedPermit: boolean;
  lastUpdateBlock: number;
  blocksSinceUpdate: number;
  active: boolean;
  turnover: PermitTurnover;
}

export interface ValidatorPermitAudit {
  netuid: number;
  block: number;
  tempo: number;
  status: "ok" | "warn" | "fail";
  /** Block at which permits are next recomputed, or `null` when tempo 0 disables epochs. */
  nextEpochBlock: number | null;
  blocksUntilNextEpoch: number | null;
  maxAllowedValidators: number;
  activityCutoffBlocks: number;
  turnoverMargin: number;
  neuronCount: number;
  permitCount: number;
  activePermitCount: number;
  /** Smallest stake inside the permit slots, or `null` while there are free slots. */
  activeStakeCutoffTao: string | null;
  /** Largest stake outside the permit slots, or `null` when every neuron fits. */
  bestContenderStakeTao: string | null;
  /** Permit holders, expected holders and contenders, by stake rank. */
  validators: PermitNeuronAudit[];
  findings: PermitFinding[];
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "validator_permit_audit",
  description:
    "Audit a subnet's validator permits: active stake cutoff, stale last_update blocks, and permit turnover risk at the next epoch. Never stakes or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
      turnoverMargin: {
        type: "number",
        minimum: 0,
        maximum: 1,
        default: DEFAULT_TURNOVER_MARGIN,
        description: "Relative stake gap to the permit boundary below which a permit counts as at risk",
      },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_validator_permit_audit`. */
export const VALIDATOR_PERMIT_AUDIT_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function readTurnoverMargin(args: Args): number {
  const { turnoverMargin = DEFAULT_TURNOVER_MARGIN } = args;
  if (typeof turnoverMargin !== "number" || !(turnoverMargin >= 0 && turnoverMargin <= 1)) {
    throw new RangeError("turnoverMargin must be a number between 0 and 1");
  }
  return turnoverMargin;
}

function assertNonNegativeInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${value}`);
  }
}

function assertValidSnapshot(snapshot: PermitMetagraphSnapshot): void {
  assertNonNegativeInteger("tempo", snapshot.tempo);
  assertNonNegativeInteger("maxAllowedValidators", snapshot.maxAllowedValidators);
  assertNonNegativeInteger("activityCutoffBlocks", snapshot.activityCutoffBlocks);
  const seen = new Set<number>();
  for (const neuron of snapshot.neurons) {
    if (seen.has(neuron.uid)) {
      throw new RangeError(`duplicate neuron uid ${neuron.uid}`);
    }
    if (neuron.stakeRao < 0n) {
      throw new RangeError(`neuron ${neuron.uid} has negative stake`);
    }
    seen.add(neuron.uid);
  }
}

/** `a` is at most `margin` (in ppm) above `b`: `a <= b * (1 + margin)`. */
function withinMarginAbove(a: bigint, b: bigint, marginPpm: bigint): boolean {
  return a * PPM <= b * (PPM + marginPpm);
}

function classify(
  holds: boolean,
  expected: boolean,
  stakeRao: bigint,
  cutoffRao: bigint | null,
  contenderRao: bigint | null,
  marginPpm: bigint,
): PermitTurnover | null {
  if (holds && !expected) return "losing";
  if (!holds && expected) return "gaining";
  if (holds) {
    return contenderRao !== null && withinMarginAbove(stakeRao, contenderRao, marginPpm) ? "at_risk" : "secure";
  }
  return cutoffRao !== null && withinMarginAbove(cutoffRao, stakeRao, marginPpm) ? "contender" : null;
}

/**
 * Audit a subnet metagraph snapshot at `block`. Pure and deterministic.
 *
 * Permits are expected to go to the `maxAllowedValidators` highest stakes
 * (ties by ascending uid) at the next epoch. Throws a RangeError on a
 * malformed snapshot (negative or fractional parameters, duplicate uids,
 * negative stake).
 */
export function auditValidatorPermits(
  netuid: number,
  block: number,
  snapshot: PermitMetagraphSnapshot,
  turnoverMargin = DEFAULT_TURNOVER_MARGIN,
): ValidatorPermitAudit {
  assertValidSnapshot(snapshot);
  const { tempo, maxAllowedValidators, activityCutoffBlocks } = snapshot;
  const marginPpm = BigInt(Math.round(turnoverMargin * 1e6));
  const findings: PermitFinding[] = [];

  const ranked = [...snapshot.neurons].sort((a, b) =>
    a.stakeRao === b.stakeRao ? a.uid - b.uid : a.stakeRao > b.stakeRao ? -1 : 1,
  );
  const slotsFull = ranked.length >= maxAllowedValidators && maxAllowedValidators > 0;
  const cutoffRao = slotsFull ? ranked[maxAllowedValidators - 1].stakeRao : null;
  const contenderRao = ranked.length > maxAllowedValidators ? ranked[maxAllowedValidators].stakeRao : null;

  const validators: PermitNeuronAudit[] = [];
  let permitCount = 0;
  let activePermitCount = 0;
  ranked.forEach((neuron, index) => {
    const expectedPermit = index < maxAllowedValidators;
    const blocksSinceUpdate = Math.max(0, block - neuron.lastUpdateBlock);
    const active = blocksSinceUpdate <= activityCutoffBlocks;
    if (neuron.validatorPermit) {
      permitCount += 1;
      if (active) {
        activePermitCount += 1;
      } else {
        findings.push({
          code: "stale_validator",
          severity: "warn",
          uid: neuron.uid,
          message: `validator ${neuron.uid} last updated ${blocksSinceUpdate} blocks ago (activity cutoff ${activityCutoffBlocks})`,
        });
      }
    }

    const turnover = classify(neuron.validatorPermit, expectedPermit, neuron.stakeRao, cutoffRao, contenderRao, marginPpm);
    if (turnover === null) {
      return;
    }
    if (turnover === "losing") {
      findings.push({
        code: "permit_loss_expected",
        severity: "warn",
        uid: neuron.uid,
        message: `validator ${neuron.uid} holds a permit but ranks ${index + 1} of ${maxAllowedValidators} slots`,
      });
    } else if (turnover === "gaining") {
      findings.push({
        code: "permit_gain_expected",
        severity: "info",
        uid: neuron.uid,
        message: `neuron ${neuron.uid} ranks ${index + 1} of ${maxAllowedValidators} slots and should gain a permit`,
      });
    } else if (turnover === "at_risk") {
      findings.push({
        code: "permit_at_risk",
        severity: "warn",
        uid: neuron.uid,
        message: `validator ${neuron.uid} leads the best contender by at most ${turnoverMargin} of stake`,
      });
    }
    validators.push({
      uid: neuron.uid,
      hotkey: neuron.hotkey,
      rank: index + 1,
      stakeTao: formatTao(neuron.stakeRao),
      validatorPermit: neuron.validatorPermit,
      expectedPermit,
      lastUpdateBlock: neuron.lastUpdateBlock,
      blocksSinceUpdate,
      active,
      turnover,
    });
  });

  if (ranked.length === 0) {
    findings.push({ code: "empty_metagraph", severity: "warn", message: `subnet ${netuid} has no neurons` });
  } else if (activePermitCount === 0) {
    findings.push({
      code: "no_active_validators",
      severity: "fail",
      message: `subnet ${netuid} has no active validator permit holder`,
    });
  }
  if (permitCount > maxAllowedValidators) {
    findings.push({
      code: "permit_overflow",
      severity: "fail",
      message: `${permitCount} permits are held but only ${maxAllowedValidators} slots exist`,
    });
  }

  const status = findings.some((f) => f.severity === "fail")
    ? "fail"
    : findings.some((f) => f.severity === "warn")
      ? "warn"
      : "ok";
  const epoch = tempo > 0 ? computeFinneyEpoch(block, netuid, tempo) : null;

  return {
    netuid,
    block,
    tempo,
    status,
    nextEpochBlock: epoch?.nextEpochBlock ?? null,
    blocksUntilNextEpoch: epoch?.blocksUntilNextEpoch ?? null,
    maxAllowedValidators,
    activityCutoffBlocks,
    turnoverMargin,
    neuronCount: ranked.length,
    permitCount,
    activePermitCount,
    activeStakeCutoffTao: cutoffRao === null ? null : formatTao(cutoffRao),
    bestContenderStakeTao: contenderRao === null ? null : formatTao(contenderRao),
    validators,
    findings,
  };
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${VALIDATOR_PERMIT_AUDIT_TOOL}" is read-only (argument "${key}")`,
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
 * approve a non-mutating call, then reads and audits the subnet's metagraph.
 * Failures are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildValidatorPermitAuditTool(deps: ValidatorPermitAuditToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const turnoverMargin = readTurnoverMargin(args);
    const decision = guard.check({
      toolName: VALIDATOR_PERMIT_AUDIT_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const snapshot = reader.permitMetagraph(netuid);
    if (snapshot === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    return auditValidatorPermits(netuid, reader.currentBlock(), snapshot, turnoverMargin);
  };

  return { definition, handlers: { [VALIDATOR_PERMIT_AUDIT_TOOL]: handler } };
}
