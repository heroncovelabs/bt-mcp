/**
 * Strictly read-only MCP tool `sn0_miner_deregistration_risk`.
 *
 * Ranks the UIDs of one injected metagraph snapshot by deregistration risk.
 * Mirroring subtensor's pruning rule, a new registration replaces the
 * lowest-scoring neuron that is no longer immune, where a neuron is immune
 * while `currentBlock - registeredAtBlock < immunityPeriod`. Each UID reports
 * its immunity blocks remaining and incentive rank, and the snapshot reports
 * registration burn pressure: how far the burn sits between its bounds and how
 * registration demand compares with the per-interval target.
 *
 * The snapshot is injected as the call arguments (`rankMinerDeregistrationRisk(input)`),
 * so the output depends only on its input and is deterministic plain JSON. No
 * clock, chain or state is read and nothing is signed or submitted. The output
 * is informational analytics only and carries an explicit non-advisory
 * disclaimer.
 */

import { formatRaoToTao } from "./formatters.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_miner_deregistration_risk`. */
export const MINER_DEREGISTRATION_RISK_TOOL_NAME = "miner_deregistration_risk";
export const MINER_DEREGISTRATION_RISK_QUALIFIED_NAME = qualifyToolName(
  HUB_NETUID,
  MINER_DEREGISTRATION_RISK_TOOL_NAME,
);

/** Attached to every report: the output is analytics, never a recommendation. */
export const MINER_DEREGISTRATION_RISK_DISCLAIMER =
  "Strictly read-only informational analytics derived from the injected metagraph snapshot. " +
  "This is not financial, tax, or investment advice and does not recommend any action.";

const MAX_NETUID = 65_535;
const MAX_UID = 65_535;
const MAX_BLOCK = 0xffff_ffff;

/** Percentages are reported with 2 decimals, i.e. in units of 1/10,000. */
const PERCENT_SCALE = 10_000n;

/** Registration demand ratio at or above which burn pressure is "moderate" or "high". */
const MODERATE_DEMAND_RATIO = 0.5;
const HIGH_DEMAND_RATIO = 1;

const ALLOWED_ARGS: ReadonlySet<string> = new Set([
  "netuid",
  "currentBlock",
  "immunityPeriod",
  "burnRao",
  "minBurnRao",
  "maxBurnRao",
  "registrationsThisInterval",
  "targetRegistrationsPerInterval",
  "neurons",
  "limit",
]);

/** One injected neuron of the metagraph snapshot. */
export interface MinerNeuronSnapshot {
  /** Neuron UID (u16), unique within the snapshot. */
  uid: number;
  /** Block at which the UID was registered (u32); must not follow `currentBlock`. */
  registeredAtBlock: number;
  /** Normalized incentive in `[0, 1]`; the pruning score the ranking is based on. */
  incentive: number;
}

/** Injected metagraph snapshot of one subnet. */
export interface MinerDeregistrationRiskInput {
  netuid: number;
  currentBlock: number;
  /** Immunity period in blocks (u32); 0 means no UID is ever immune. */
  immunityPeriod: number;
  /** Current registration burn, minimum and maximum burn, in rao (`bigint` or decimal string). */
  burnRao: bigint | string;
  minBurnRao: bigint | string;
  maxBurnRao: bigint | string;
  /** Registrations already made in the current adjustment interval. */
  registrationsThisInterval: number;
  /** Target registrations per adjustment interval. */
  targetRegistrationsPerInterval: number;
  neurons: readonly MinerNeuronSnapshot[];
  /** Maximum number of ranked UIDs to return; defaults to all of them. */
  limit?: number;
}

/** Deregistration risk of one UID. */
export interface MinerDeregistrationRiskEntry {
  /** 1 is the UID a new registration would replace first. */
  riskRank: number;
  uid: number;
  registeredAtBlock: number;
  incentive: number;
  /** 1 is the highest incentive; ties by ascending UID. */
  incentiveRank: number;
  inImmunity: boolean;
  /** Blocks until immunity ends; 0 once it has ended. */
  immunityBlocksRemaining: number;
  /** True when the UID is outside immunity and can therefore be replaced. */
  atRisk: boolean;
}

export type BurnPressureLevel = "low" | "moderate" | "high";

/** Registration burn pressure of the subnet. */
export interface RegistrationBurnPressure {
  burnRao: string;
  burnTao: string;
  minBurnRao: string;
  maxBurnRao: string;
  /** Burn position between its bounds in percent (2 decimals); `null` when the bounds are equal. */
  burnPositionPercent: number | null;
  registrationsThisInterval: number;
  targetRegistrationsPerInterval: number;
  /** `registrationsThisInterval / targetRegistrationsPerInterval` (4 decimals); `null` for a zero target. */
  registrationDemandRatio: number | null;
  level: BurnPressureLevel;
}

export interface MinerDeregistrationRiskReport {
  netuid: number;
  currentBlock: number;
  immunityPeriod: number;
  neuronCount: number;
  atRiskCount: number;
  immuneCount: number;
  /** UID a new registration would replace first, or `null` for an empty snapshot. */
  nextDeregistrationUid: number | null;
  burnPressure: RegistrationBurnPressure;
  /** UIDs by descending deregistration risk, truncated to `limit`. */
  rankings: MinerDeregistrationRiskEntry[];
  summary: string;
  disclaimer: string;
}

function readInteger(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${field} must be an integer between 0 and ${max}, got ${String(value)}`);
  }
  return value;
}

function readRao(value: unknown, field: string): bigint {
  const rao = typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : value;
  if (typeof rao !== "bigint" || rao < 0n) {
    throw new RangeError(`${field} must be a non-negative integer rao amount, got ${String(value)}`);
  }
  return rao;
}

function readIncentive(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${field} must be a number between 0 and 1, got ${String(value)}`);
  }
  return value;
}

function readNeuron(neuron: unknown, index: number, currentBlock: number): MinerNeuronSnapshot {
  if (neuron === null || typeof neuron !== "object" || Array.isArray(neuron)) {
    throw new TypeError(`neurons[${index}] must be a neuron object`);
  }
  const { uid, registeredAtBlock, incentive } = neuron as Record<string, unknown>;
  const snapshot = {
    uid: readInteger(uid, `neurons[${index}].uid`, MAX_UID),
    registeredAtBlock: readInteger(registeredAtBlock, `neurons[${index}].registeredAtBlock`, MAX_BLOCK),
    incentive: readIncentive(incentive, `neurons[${index}].incentive`),
  };
  if (snapshot.registeredAtBlock > currentBlock) {
    throw new RangeError(
      `neurons[${index}].registeredAtBlock ${snapshot.registeredAtBlock} follows currentBlock ${currentBlock}`,
    );
  }
  return snapshot;
}

function burnPressure(input: MinerDeregistrationRiskInput): RegistrationBurnPressure {
  const burn = readRao(input.burnRao, "burnRao");
  const minBurn = readRao(input.minBurnRao, "minBurnRao");
  const maxBurn = readRao(input.maxBurnRao, "maxBurnRao");
  if (burn < minBurn || burn > maxBurn) {
    throw new RangeError(`burnRao ${burn} must lie between minBurnRao ${minBurn} and maxBurnRao ${maxBurn}`);
  }
  const registrations = readInteger(input.registrationsThisInterval, "registrationsThisInterval", MAX_BLOCK);
  const target = readInteger(input.targetRegistrationsPerInterval, "targetRegistrationsPerInterval", MAX_BLOCK);

  const span = maxBurn - minBurn;
  // Half-up rounding in integer arithmetic keeps the percentage exact for any rao amount.
  const burnPositionPercent =
    span === 0n ? null : Number((2n * (burn - minBurn) * PERCENT_SCALE + span) / (2n * span)) / 100;
  const registrationDemandRatio = target === 0 ? null : Math.round((registrations / target) * 10_000) / 10_000;
  // With a zero target any registration at all exceeds the target.
  const demand = registrationDemandRatio ?? (registrations > 0 ? HIGH_DEMAND_RATIO : 0);
  const level: BurnPressureLevel =
    demand >= HIGH_DEMAND_RATIO ? "high" : demand >= MODERATE_DEMAND_RATIO ? "moderate" : "low";

  return {
    burnRao: burn.toString(),
    burnTao: formatRaoToTao(burn),
    minBurnRao: minBurn.toString(),
    maxBurnRao: maxBurn.toString(),
    burnPositionPercent,
    registrationsThisInterval: registrations,
    targetRegistrationsPerInterval: target,
    registrationDemandRatio,
    level,
  };
}

/**
 * Risk order: UIDs outside immunity come first by ascending incentive, as the
 * lowest one is replaced first; immune UIDs follow by fewest immunity blocks
 * remaining, then ascending incentive. Remaining ties go to the lower UID.
 */
function compareRisk(a: MinerDeregistrationRiskEntry, b: MinerDeregistrationRiskEntry): number {
  if (a.inImmunity !== b.inImmunity) {
    return a.inImmunity ? 1 : -1;
  }
  return a.immunityBlocksRemaining - b.immunityBlocksRemaining || a.incentive - b.incentive || a.uid - b.uid;
}

function summarize(report: Omit<MinerDeregistrationRiskReport, "summary" | "disclaimer">): string {
  const prefix =
    `SN${report.netuid} at block #${report.currentBlock}: ${report.atRiskCount} of ${report.neuronCount} UIDs ` +
    `outside immunity; burn pressure ${report.burnPressure.level} at ${report.burnPressure.burnTao} TAO`;
  if (report.nextDeregistrationUid === null) {
    return `${prefix}; no UIDs in snapshot`;
  }
  return `${prefix}; highest deregistration risk UID ${report.nextDeregistrationUid}`;
}

/**
 * Rank the UIDs of an injected metagraph snapshot by deregistration risk. Pure
 * and deterministic: `input` is never mutated and the output order depends only
 * on the neuron values, never on their order in the snapshot.
 *
 * @throws TypeError when `input` is not an object, `neurons` is not an array or
 *   a neuron is not an object.
 * @throws RangeError for out-of-range integers, incentives or rao amounts, a
 *   burn outside its bounds, duplicate UIDs, or a UID registered after
 *   `currentBlock`.
 */
export function rankMinerDeregistrationRisk(input: MinerDeregistrationRiskInput): MinerDeregistrationRiskReport {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("input must be a metagraph snapshot object");
  }
  const netuid = readInteger(input.netuid, "netuid", MAX_NETUID);
  const currentBlock = readInteger(input.currentBlock, "currentBlock", MAX_BLOCK);
  const immunityPeriod = readInteger(input.immunityPeriod, "immunityPeriod", MAX_BLOCK);
  if (!Array.isArray(input.neurons)) {
    throw new TypeError("neurons must be an array of neuron snapshots");
  }
  const limit = input.limit === undefined ? undefined : readInteger(input.limit, "limit", MAX_UID + 1);
  const pressure = burnPressure(input);

  const neurons = input.neurons.map((neuron, index) => readNeuron(neuron, index, currentBlock));
  const seen = new Set<number>();
  for (const { uid } of neurons) {
    if (seen.has(uid)) {
      throw new RangeError(`uid ${uid} appears more than once in the snapshot`);
    }
    seen.add(uid);
  }

  const byIncentive = [...neurons].sort((a, b) => b.incentive - a.incentive || a.uid - b.uid);
  const incentiveRank = new Map(byIncentive.map((neuron, index) => [neuron.uid, index + 1]));

  const entries = neurons.map((neuron): MinerDeregistrationRiskEntry => {
    const immunityEndBlock = neuron.registeredAtBlock + immunityPeriod;
    const inImmunity = currentBlock < immunityEndBlock;
    return {
      riskRank: 0,
      uid: neuron.uid,
      registeredAtBlock: neuron.registeredAtBlock,
      incentive: neuron.incentive,
      incentiveRank: incentiveRank.get(neuron.uid) as number,
      inImmunity,
      immunityBlocksRemaining: inImmunity ? immunityEndBlock - currentBlock : 0,
      atRisk: !inImmunity,
    };
  });
  entries.sort(compareRisk);
  const ranked = entries.map((entry, index) => ({ ...entry, riskRank: index + 1 }));

  const atRiskCount = ranked.filter((entry) => entry.atRisk).length;
  const report = {
    netuid,
    currentBlock,
    immunityPeriod,
    neuronCount: ranked.length,
    atRiskCount,
    immuneCount: ranked.length - atRiskCount,
    nextDeregistrationUid: ranked.length > 0 ? ranked[0].uid : null,
    burnPressure: pressure,
    rankings: limit === undefined ? ranked : ranked.slice(0, limit),
  };
  return { ...report, summary: summarize(report), disclaimer: MINER_DEREGISTRATION_RISK_DISCLAIMER };
}

const RAO_SCHEMA = {
  type: ["integer", "string"],
  pattern: "^[0-9]+$",
  minimum: 0,
};

/** Registry entry for the tool, qualified under the hub netuid. */
export function minerDeregistrationRiskToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: MINER_DEREGISTRATION_RISK_TOOL_NAME,
          description:
            "Strictly read-only ranking of subnet UIDs by deregistration risk from an injected metagraph " +
            "snapshot: immunity blocks remaining, incentive rank and registration burn pressure. " +
            "Informational analytics only; not financial, tax, or investment advice. Never signs or " +
            "submits extrinsics.",
          inputSchema: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
              currentBlock: { type: "integer", minimum: 0, maximum: MAX_BLOCK, description: "Snapshot block" },
              immunityPeriod: { type: "integer", minimum: 0, maximum: MAX_BLOCK, description: "Immunity in blocks" },
              burnRao: { ...RAO_SCHEMA, description: "Current registration burn in rao" },
              minBurnRao: { ...RAO_SCHEMA, description: "Minimum registration burn in rao" },
              maxBurnRao: { ...RAO_SCHEMA, description: "Maximum registration burn in rao" },
              registrationsThisInterval: { type: "integer", minimum: 0, maximum: MAX_BLOCK },
              targetRegistrationsPerInterval: { type: "integer", minimum: 0, maximum: MAX_BLOCK },
              neurons: {
                type: "array",
                description: "Neurons of the snapshot with unique UIDs",
                items: {
                  type: "object",
                  properties: {
                    uid: { type: "integer", minimum: 0, maximum: MAX_UID },
                    registeredAtBlock: { type: "integer", minimum: 0, maximum: MAX_BLOCK },
                    incentive: { type: "number", minimum: 0, maximum: 1 },
                  },
                  required: ["uid", "registeredAtBlock", "incentive"],
                  additionalProperties: false,
                },
              },
              limit: { type: "integer", minimum: 0, description: "Maximum number of ranked UIDs to return" },
            },
            required: [
              "netuid",
              "currentBlock",
              "immunityPeriod",
              "burnRao",
              "minBurnRao",
              "maxBurnRao",
              "registrationsThisInterval",
              "targetRegistrationsPerInterval",
              "neurons",
            ],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `sn0_miner_deregistration_risk` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler is strictly read-only: it rejects every argument outside the
 * snapshot fields (including `submit` or `sign`) before doing any work, then
 * passes the snapshot to {@link rankMinerDeregistrationRisk}. Failures are
 * thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildMinerDeregistrationRiskTool(): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const handler: ToolHandler = (args) => {
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      throw new TypeError("arguments must be an object");
    }
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${MINER_DEREGISTRATION_RISK_QUALIFIED_NAME} is read-only`);
      }
    }
    return rankMinerDeregistrationRisk(args as unknown as MinerDeregistrationRiskInput);
  };

  return {
    definition: minerDeregistrationRiskToolDefinition(),
    handlers: { [MINER_DEREGISTRATION_RISK_QUALIFIED_NAME]: handler },
  };
}
