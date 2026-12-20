/**
 * Strictly read-only MCP tool `yuma_zero_emission_diagnose`.
 *
 * Explains why a miner UID received zero emission from an injected (offline or
 * mocked) metagraph snapshot plus the validators' weight matrix. It replays the
 * Yuma consensus clipping step for the UID's column: each permitted, staked
 * validator's weight row is normalized to sum 1, the consensus weight is the
 * largest value that validators holding at least `kappa` of the stake set at
 * or above, and every weight is clipped to it. A consensus of 0 clips the
 * UID's rank, and therefore its incentive, to 0.
 *
 * Findings are reported as structured root-cause codes with evidence and a
 * plain-English hint. No clock, network or state is read and nothing is signed
 * or submitted; the output is deterministic plain JSON.
 */

import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_yuma_zero_emission_diagnose`. */
export const YUMA_ZERO_EMISSION_DIAGNOSE_TOOL_NAME = "yuma_zero_emission_diagnose";
export const YUMA_ZERO_EMISSION_DIAGNOSE_QUALIFIED_NAME = qualifyToolName(
  HUB_NETUID,
  YUMA_ZERO_EMISSION_DIAGNOSE_TOOL_NAME,
);

export const YUMA_ZERO_EMISSION_DISCLAIMER =
  "Strictly read-only informational analytics derived from the supplied snapshot. " +
  "This is not financial, tax, or investment advice, and no extrinsics are signed or submitted.";

/** Subtensor's default consensus majority. */
export const DEFAULT_KAPPA = 0.5;

const MAX_NETUID = 65_535;
const MAX_UID = 65_535;
const MAX_BLOCK = 0xffff_ffff;
/** Metrics are rounded to this many decimals so the JSON output is stable. */
const METRIC_DECIMALS = 6;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid", "uid", "metagraph", "weights", "kappa"]);

export type RootCauseCode =
  | "UID_NOT_REGISTERED"
  | "NEURON_INACTIVE"
  | "VALIDATOR_PERMIT_HELD"
  | "AXON_NOT_SERVING"
  | "IN_IMMUNITY_PERIOD"
  | "NO_PERMITTED_VALIDATORS"
  | "WEIGHTS_FROM_UNPERMITTED_ONLY"
  | "NO_VALIDATOR_WEIGHTS"
  | "CLIPPED_BY_CONSENSUS";

/** `blocking` causes alone force zero incentive; `contributing` ones make it likely. */
export type RootCauseSeverity = "blocking" | "contributing";

export interface RootCause {
  code: RootCauseCode;
  severity: RootCauseSeverity;
  /** Snapshot values the finding is based on. */
  evidence: Record<string, number | boolean | number[] | null>;
  /** Plain-English explanation of the finding. */
  hint: string;
}

/** One neuron of the injected metagraph snapshot. */
export interface MetagraphNeuron {
  uid: number;
  hotkey?: string;
  /** Total stake behind the neuron, in TAO; non-negative. */
  stake: number;
  validatorPermit: boolean;
  /** Defaults to true when omitted. */
  active?: boolean;
  /** Whether the neuron serves an axon endpoint; unknown when omitted. */
  axonServing?: boolean;
  registeredAtBlock?: number;
}

export interface MetagraphSnapshot {
  neurons: MetagraphNeuron[];
  /** Needed together with `immunityPeriod` and `registeredAtBlock` for the immunity check. */
  currentBlock?: number;
  immunityPeriod?: number;
}

/** One row of the sparse weight matrix: the weights `validatorUid` set on other UIDs. */
export interface WeightRow {
  validatorUid: number;
  entries: Array<{ uid: number; weight: number }>;
}

export interface YumaZeroEmissionInput {
  netuid: number;
  uid: number;
  metagraph: MetagraphSnapshot;
  weights: WeightRow[];
  /** Stake majority required for consensus, in (0, 1]; defaults to {@link DEFAULT_KAPPA}. */
  kappa?: number;
}

export interface YumaZeroEmissionMetrics {
  /** Permitted validators with positive stake and a weight row. */
  permittedValidatorCount: number;
  /** Permitted validators setting a positive weight on the UID. */
  supportingValidatorCount: number;
  /** Stake share of the supporting validators among permitted validators. */
  supportingStakeShare: number;
  /** Stake-weighted mean of the UID's normalized weight before clipping. */
  preClipRank: number;
  /** Yuma consensus weight of the UID's column. */
  consensusWeight: number;
  /** Stake-weighted mean of the UID's normalized weight after clipping. */
  clippedRank: number;
}

export interface YumaZeroEmissionDiagnosis {
  netuid: number;
  uid: number;
  hotkey: string | null;
  kappa: number;
  /** Code of the first blocking cause, or `null` when no cause blocks emission. */
  primaryCause: RootCauseCode | null;
  rootCauses: RootCause[];
  /** `null` when the UID is not in the metagraph. */
  metrics: YumaZeroEmissionMetrics | null;
  summary: string;
  disclaimer: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readInteger(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${field} must be an integer between 0 and ${max}, got ${String(value)}`);
  }
  return value;
}

function readOptionalInteger(value: unknown, field: string, max: number): number | undefined {
  return value === undefined ? undefined : readInteger(value, field, max);
}

function readAmount(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${field} must be a finite non-negative number, got ${String(value)}`);
  }
  return value;
}

function readOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") {
    throw new TypeError(`${field} must be a boolean`);
  }
  return value;
}

function readKappa(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_KAPPA;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new RangeError(`kappa must be a number in (0, 1], got ${String(value)}`);
  }
  return value;
}

function readNeurons(metagraph: unknown): Map<number, MetagraphNeuron> {
  if (!isObject(metagraph) || !Array.isArray(metagraph.neurons)) {
    throw new TypeError("metagraph must be an object with a neurons array");
  }
  const neurons = new Map<number, MetagraphNeuron>();
  metagraph.neurons.forEach((neuron: unknown, index) => {
    const field = `metagraph.neurons[${index}]`;
    if (!isObject(neuron)) {
      throw new TypeError(`${field} must be a neuron object`);
    }
    const uid = readInteger(neuron.uid, `${field}.uid`, MAX_UID);
    if (neurons.has(uid)) {
      throw new RangeError(`metagraph lists uid ${uid} more than once`);
    }
    if (neuron.hotkey !== undefined && typeof neuron.hotkey !== "string") {
      throw new TypeError(`${field}.hotkey must be a string`);
    }
    if (typeof neuron.validatorPermit !== "boolean") {
      throw new TypeError(`${field}.validatorPermit must be a boolean`);
    }
    neurons.set(uid, {
      uid,
      hotkey: neuron.hotkey,
      stake: readAmount(neuron.stake, `${field}.stake`),
      validatorPermit: neuron.validatorPermit,
      active: readOptionalBoolean(neuron.active, `${field}.active`),
      axonServing: readOptionalBoolean(neuron.axonServing, `${field}.axonServing`),
      registeredAtBlock: readOptionalInteger(neuron.registeredAtBlock, `${field}.registeredAtBlock`, MAX_BLOCK),
    });
  });
  return neurons;
}

/** Validated rows, keyed by validator UID, with each row's weights normalized to sum 1. */
function readWeightRows(weights: unknown, neurons: Map<number, MetagraphNeuron>): Map<number, Map<number, number>> {
  if (!Array.isArray(weights)) {
    throw new TypeError("weights must be an array of weight rows");
  }
  const rows = new Map<number, Map<number, number>>();
  weights.forEach((row: unknown, index) => {
    const field = `weights[${index}]`;
    if (!isObject(row) || !Array.isArray(row.entries)) {
      throw new TypeError(`${field} must be an object with an entries array`);
    }
    const validatorUid = readInteger(row.validatorUid, `${field}.validatorUid`, MAX_UID);
    if (!neurons.has(validatorUid)) {
      throw new RangeError(`${field}.validatorUid ${validatorUid} is not in the metagraph`);
    }
    if (rows.has(validatorUid)) {
      throw new RangeError(`weights lists validator uid ${validatorUid} more than once`);
    }
    const raw = new Map<number, number>();
    row.entries.forEach((entry: unknown, entryIndex) => {
      const entryField = `${field}.entries[${entryIndex}]`;
      if (!isObject(entry)) {
        throw new TypeError(`${entryField} must be an object`);
      }
      const uid = readInteger(entry.uid, `${entryField}.uid`, MAX_UID);
      if (raw.has(uid)) {
        throw new RangeError(`${field} sets a weight on uid ${uid} more than once`);
      }
      raw.set(uid, readAmount(entry.weight, `${entryField}.weight`));
    });
    const total = [...raw.values()].reduce((sum, weight) => sum + weight, 0);
    const normalized = new Map<number, number>();
    for (const [uid, weight] of raw) {
      normalized.set(uid, total > 0 ? weight / total : 0);
    }
    rows.set(validatorUid, normalized);
  });
  return rows;
}

function round(value: number): number {
  return Number(value.toFixed(METRIC_DECIMALS));
}

/**
 * Yuma consensus weight of one column: the largest weight `w` such that the
 * validators setting at least `w` hold at least `kappa` of the stake.
 */
function consensusWeight(column: ReadonlyArray<{ stakeShare: number; weight: number }>, kappa: number): number {
  const sorted = [...column].sort((a, b) => b.weight - a.weight);
  let cumulative = 0;
  for (const { stakeShare, weight } of sorted) {
    cumulative += stakeShare;
    if (cumulative >= kappa) {
      return weight;
    }
  }
  return 0;
}

function summarize(netuid: number, uid: number, causes: readonly RootCause[]): string {
  const prefix = `SN${netuid} UID ${uid}`;
  const blocking = causes.filter((cause) => cause.severity === "blocking").map((cause) => cause.code);
  const contributing = causes.filter((cause) => cause.severity === "contributing").map((cause) => cause.code);
  const extra = contributing.length > 0 ? `; contributing: ${contributing.join(", ")}` : "";
  if (blocking.length === 0) {
    return `${prefix}: no blocking cause found in the snapshot; the weights imply non-zero incentive${extra}`;
  }
  return `${prefix}: zero emission explained by ${blocking.join(", ")}${extra}`;
}

/**
 * Diagnose why `input.uid` received zero emission on `input.netuid`. Pure and
 * deterministic: the input is never mutated and causes are reported in a
 * fixed order.
 *
 * @throws TypeError for malformed objects and RangeError for out-of-range
 *   numbers, duplicate UIDs or weight rows from UIDs missing in the metagraph.
 */
export function diagnoseYumaZeroEmission(input: YumaZeroEmissionInput): YumaZeroEmissionDiagnosis {
  if (!isObject(input)) {
    throw new TypeError("input must be an object");
  }
  const netuid = readInteger(input.netuid, "netuid", MAX_NETUID);
  const uid = readInteger(input.uid, "uid", MAX_UID);
  const kappa = readKappa(input.kappa);
  const neurons = readNeurons(input.metagraph);
  const rows = readWeightRows(input.weights, neurons);
  const currentBlock = readOptionalInteger(input.metagraph.currentBlock, "metagraph.currentBlock", MAX_BLOCK);
  const immunityPeriod = readOptionalInteger(input.metagraph.immunityPeriod, "metagraph.immunityPeriod", MAX_BLOCK);

  const base = { netuid, uid, kappa, disclaimer: YUMA_ZERO_EMISSION_DISCLAIMER };
  const neuron = neurons.get(uid);
  if (neuron === undefined) {
    const causes: RootCause[] = [
      {
        code: "UID_NOT_REGISTERED",
        severity: "blocking",
        evidence: { neuronCount: neurons.size },
        hint: "The UID is not in the metagraph snapshot, so it holds no slot that could earn emission.",
      },
    ];
    return {
      ...base,
      hotkey: null,
      primaryCause: "UID_NOT_REGISTERED",
      rootCauses: causes,
      metrics: null,
      summary: summarize(netuid, uid, causes),
    };
  }

  const causes: RootCause[] = [];
  if (neuron.active === false) {
    causes.push({
      code: "NEURON_INACTIVE",
      severity: "blocking",
      evidence: { active: false },
      hint: "The neuron is marked inactive, and inactive neurons receive no incentive until they are active again.",
    });
  }
  if (neuron.validatorPermit) {
    causes.push({
      code: "VALIDATOR_PERMIT_HELD",
      severity: "contributing",
      evidence: { validatorPermit: true, stake: neuron.stake },
      hint: "The UID holds a validator permit; validators are rewarded through dividends, so miner incentive is usually 0.",
    });
  }
  if (neuron.axonServing === false) {
    causes.push({
      code: "AXON_NOT_SERVING",
      severity: "contributing",
      evidence: { axonServing: false },
      hint: "No axon endpoint is served, so validators cannot query the miner and tend to score it 0.",
    });
  }
  if (currentBlock !== undefined && immunityPeriod !== undefined && neuron.registeredAtBlock !== undefined) {
    const blocksSinceRegistration = currentBlock - neuron.registeredAtBlock;
    if (blocksSinceRegistration >= 0 && blocksSinceRegistration < immunityPeriod) {
      causes.push({
        code: "IN_IMMUNITY_PERIOD",
        severity: "contributing",
        evidence: { registeredAtBlock: neuron.registeredAtBlock, currentBlock, immunityPeriod, blocksSinceRegistration },
        hint: "The UID registered recently; validators may not have evaluated it or set weights on it yet.",
      });
    }
  }

  // Only permitted validators with stake take part in consensus.
  const permitted = [...rows.keys()]
    .sort((a, b) => a - b)
    .map((validatorUid) => neurons.get(validatorUid) as MetagraphNeuron)
    .filter((validator) => validator.validatorPermit && validator.stake > 0);
  const permittedStake = permitted.reduce((sum, validator) => sum + validator.stake, 0);
  const column = permitted.map((validator) => ({
    validatorUid: validator.uid,
    stakeShare: validator.stake / permittedStake,
    weight: rows.get(validator.uid)?.get(uid) ?? 0,
  }));
  const supporting = column.filter((cell) => cell.weight > 0);
  const consensus = consensusWeight(column, kappa);
  const metrics: YumaZeroEmissionMetrics = {
    permittedValidatorCount: permitted.length,
    supportingValidatorCount: supporting.length,
    supportingStakeShare: round(supporting.reduce((sum, cell) => sum + cell.stakeShare, 0)),
    preClipRank: round(column.reduce((sum, cell) => sum + cell.stakeShare * cell.weight, 0)),
    consensusWeight: round(consensus),
    clippedRank: round(column.reduce((sum, cell) => sum + cell.stakeShare * Math.min(cell.weight, consensus), 0)),
  };

  if (permitted.length === 0) {
    causes.push({
      code: "NO_PERMITTED_VALIDATORS",
      severity: "blocking",
      evidence: { weightRowCount: rows.size },
      hint: "No weight row comes from a validator with a permit and stake, so Yuma consensus has no input on this subnet.",
    });
  } else if (supporting.length === 0) {
    const unpermittedSupporters = [...rows.entries()]
      .filter(([validatorUid, row]) => (row.get(uid) ?? 0) > 0 && !permitted.some((v) => v.uid === validatorUid))
      .map(([validatorUid]) => validatorUid)
      .sort((a, b) => a - b);
    if (unpermittedSupporters.length > 0) {
      causes.push({
        code: "WEIGHTS_FROM_UNPERMITTED_ONLY",
        severity: "blocking",
        evidence: { unpermittedSupporterUids: unpermittedSupporters, permittedValidatorCount: permitted.length },
        hint: "Only validators without a permit or without stake set weights on this UID, and their weights are ignored.",
      });
    } else {
      causes.push({
        code: "NO_VALIDATOR_WEIGHTS",
        severity: "blocking",
        evidence: { permittedValidatorCount: permitted.length },
        hint: "No permitted validator sets a non-zero weight on this UID, so its rank and incentive are 0.",
      });
    }
  } else if (consensus === 0) {
    causes.push({
      code: "CLIPPED_BY_CONSENSUS",
      severity: "blocking",
      evidence: {
        supportingStakeShare: metrics.supportingStakeShare,
        kappa,
        preClipRank: metrics.preClipRank,
        consensusWeight: 0,
      },
      hint:
        "Validators holding less than the kappa stake majority weight this UID, so Yuma clips every weight on it to 0.",
    });
  }

  return {
    ...base,
    hotkey: neuron.hotkey ?? null,
    primaryCause: causes.find((cause) => cause.severity === "blocking")?.code ?? null,
    rootCauses: causes,
    metrics,
    summary: summarize(netuid, uid, causes),
  };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function yumaZeroEmissionDiagnoseToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: YUMA_ZERO_EMISSION_DIAGNOSE_TOOL_NAME,
          description:
            "Strictly read-only diagnosis of why a miner UID received zero emission, replaying Yuma consensus " +
            "clipping on an injected metagraph snapshot and weight matrix. Returns root-cause codes with " +
            "evidence and plain-English hints. Informational only; not financial, tax, or investment advice.",
          inputSchema: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
              uid: { type: "integer", minimum: 0, maximum: MAX_UID, description: "Miner UID to diagnose" },
              metagraph: {
                type: "object",
                description: "Metagraph snapshot: neurons plus optional currentBlock and immunityPeriod",
                properties: {
                  neurons: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        uid: { type: "integer", minimum: 0, maximum: MAX_UID },
                        hotkey: { type: "string" },
                        stake: { type: "number", minimum: 0, description: "Stake in TAO" },
                        validatorPermit: { type: "boolean" },
                        active: { type: "boolean" },
                        axonServing: { type: "boolean" },
                        registeredAtBlock: { type: "integer", minimum: 0, maximum: MAX_BLOCK },
                      },
                      required: ["uid", "stake", "validatorPermit"],
                    },
                  },
                  currentBlock: { type: "integer", minimum: 0, maximum: MAX_BLOCK },
                  immunityPeriod: { type: "integer", minimum: 0, maximum: MAX_BLOCK },
                },
                required: ["neurons"],
              },
              weights: {
                type: "array",
                description: "Sparse weight matrix: one row of { uid, weight } entries per validator UID",
                items: {
                  type: "object",
                  properties: {
                    validatorUid: { type: "integer", minimum: 0, maximum: MAX_UID },
                    entries: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          uid: { type: "integer", minimum: 0, maximum: MAX_UID },
                          weight: { type: "number", minimum: 0 },
                        },
                        required: ["uid", "weight"],
                      },
                    },
                  },
                  required: ["validatorUid", "entries"],
                },
              },
              kappa: {
                type: "number",
                exclusiveMinimum: 0,
                maximum: 1,
                description: `Consensus stake majority; defaults to ${DEFAULT_KAPPA}`,
              },
            },
            required: ["netuid", "uid", "metagraph", "weights"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `sn0_yuma_zero_emission_diagnose` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler is strictly read-only: it rejects every argument outside the
 * schema (including `submit` or `sign`) before doing any work and passes the
 * rest to {@link diagnoseYumaZeroEmission}. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildYumaZeroEmissionDiagnoseTool(): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${YUMA_ZERO_EMISSION_DIAGNOSE_QUALIFIED_NAME} is read-only`);
      }
    }
    return diagnoseYumaZeroEmission(args as unknown as YumaZeroEmissionInput);
  };

  return {
    definition: yumaZeroEmissionDiagnoseToolDefinition(),
    handlers: { [YUMA_ZERO_EMISSION_DIAGNOSE_QUALIFIED_NAME]: handler },
  };
}
