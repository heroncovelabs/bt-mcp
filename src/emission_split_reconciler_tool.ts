/**
 * Read-only MCP tool `sn0_emission_split_reconciler`.
 *
 * Reconciles each subnet's asymmetric validator/miner `SubnetEmissionWeights`
 * against the credits actually observed per UID. Both sides are reduced to the
 * same split ratio `2 * miner / (validator + miner)`, which is `1` for a
 * symmetric 50/50 split, above `1` when miners are favoured and below `1` when
 * validators are:
 * - `expectedRatio` comes from the configured validator and miner weights;
 * - `observedRatio` comes from the summed credits of miner and validator UIDs.
 *
 * `driftPercent` is `(observedRatio - expectedRatio) * 100`, and a subnet is
 * flagged when its absolute drift is greater than 1%. Splits are injected
 * records, so the result depends only on its input: no chain, clock or state is
 * read and nothing is signed or submitted. The output is strictly read-only
 * informational analytics and carries an explicit non-advisory disclaimer.
 */

import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_emission_split_reconciler`. */
export const EMISSION_SPLIT_RECONCILER_TOOL_NAME = "emission_split_reconciler";
export const EMISSION_SPLIT_RECONCILER_QUALIFIED_NAME = qualifyToolName(
  HUB_NETUID,
  EMISSION_SPLIT_RECONCILER_TOOL_NAME,
);

/** Absolute drift, in percent of the split ratio, above which a subnet is flagged. */
export const EMISSION_SPLIT_DRIFT_THRESHOLD_PERCENT = 1;

/** Non-advisory disclaimer attached to every result. */
export const EMISSION_SPLIT_RECONCILER_DISCLAIMER =
  "Strictly read-only informational analytics derived from the supplied records only; " +
  "this is not financial, tax, or investment advice.";

/** Largest valid Bittensor netuid and UID (u16). */
const MAX_U16 = 65_535;
/** Decimal places kept for derived values so outputs are stable plain JSON. */
const RATIO_DECIMALS = 1e6;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["splits"]);

export type EmissionRole = "validator" | "miner";

/** Credit observed for one UID of a subnet. */
export interface UidCreditRecord {
  /** UID in [0, 65535], unique within its subnet. */
  uid: number;
  role: EmissionRole;
  /** Non-negative finite credit received by the UID. */
  credit: number;
}

/** Configured emission weights and observed per-UID credits of one subnet. */
export interface EmissionSplitRecord {
  netuid: number;
  /** Validator side of `SubnetEmissionWeights`; non-negative and finite. */
  validatorWeight: number;
  /** Miner side of `SubnetEmissionWeights`; non-negative and finite. */
  minerWeight: number;
  credits: readonly UidCreditRecord[];
}

export interface EmissionSplitReconcilerInput {
  splits: readonly EmissionSplitRecord[];
}

/** Reconciliation of one subnet's configured split with its observed credits. */
export interface EmissionSplitReconciliation {
  netuid: number;
  validatorWeight: number;
  minerWeight: number;
  /** `2 * minerWeight / (validatorWeight + minerWeight)`, rounded to 6 decimals. */
  expectedRatio: number;
  uidCount: number;
  validatorCredits: number;
  minerCredits: number;
  totalCredits: number;
  /** `2 * minerCredits / totalCredits`, rounded to 6 decimals; `null` when no credit was observed. */
  observedRatio: number | null;
  /** `(observedRatio - expectedRatio) * 100`, rounded to 6 decimals; `null` when no credit was observed. */
  driftPercent: number | null;
  /** `true` when the absolute drift is greater than the threshold. */
  flagged: boolean;
}

export interface EmissionSplitReconcilerResult {
  driftThresholdPercent: number;
  subnetCount: number;
  flaggedCount: number;
  /** Netuids of flagged subnets, ascending. */
  flaggedNetuids: number[];
  /** Every subnet, by ascending netuid. */
  subnets: EmissionSplitReconciliation[];
  /** One-line human-readable summary for the agent. */
  summary: string;
  disclaimer: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function round6(value: number): number {
  // `|| 0` normalizes -0 so drifts serialize and compare as plain 0.
  return Math.round(value * RATIO_DECIMALS) / RATIO_DECIMALS || 0;
}

function readU16(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_U16) {
    throw new RangeError(`${field} must be an integer between 0 and ${MAX_U16}, got ${String(value)}`);
  }
  return value;
}

function readAmount(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative finite number, got ${String(value)}`);
  }
  return value;
}

function readCredits(value: unknown, field: string): UidCreditRecord[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${field} must be an array of per-UID credit records`);
  }
  const seen = new Set<number>();
  return value.map((entry: unknown, index) => {
    const at = `${field}[${index}]`;
    if (!isObject(entry)) {
      throw new TypeError(`${at} must be an object with uid, role and credit`);
    }
    const uid = readU16(entry.uid, `${at}.uid`);
    if (seen.has(uid)) {
      throw new RangeError(`${field} has more than one credit record for uid ${uid}`);
    }
    seen.add(uid);
    if (entry.role !== "validator" && entry.role !== "miner") {
      throw new RangeError(`${at}.role must be "validator" or "miner", got ${String(entry.role)}`);
    }
    return { uid, role: entry.role, credit: readAmount(entry.credit, `${at}.credit`) };
  });
}

function reconcileSplit(entry: unknown, index: number): EmissionSplitReconciliation {
  const at = `splits[${index}]`;
  if (!isObject(entry)) {
    throw new TypeError(`${at} must be an object with netuid, validatorWeight, minerWeight and credits`);
  }
  const netuid = readU16(entry.netuid, `${at}.netuid`);
  const validatorWeight = readAmount(entry.validatorWeight, `${at}.validatorWeight`);
  const minerWeight = readAmount(entry.minerWeight, `${at}.minerWeight`);
  if (validatorWeight + minerWeight === 0) {
    throw new RangeError(`${at} validatorWeight and minerWeight must not both be 0`);
  }
  const credits = readCredits(entry.credits, `${at}.credits`);

  const sumCredits = (role: EmissionRole): number =>
    credits.reduce((sum, record) => (record.role === role ? sum + record.credit : sum), 0);
  const validatorCredits = sumCredits("validator");
  const minerCredits = sumCredits("miner");
  const totalCredits = validatorCredits + minerCredits;

  const expectedRatio = round6((2 * minerWeight) / (validatorWeight + minerWeight));
  const observedRatio = totalCredits === 0 ? null : round6((2 * minerCredits) / totalCredits);
  // Rounded before comparing so a drift of exactly 1% is not flagged through float noise.
  const driftPercent = observedRatio === null ? null : round6((observedRatio - expectedRatio) * 100);

  return {
    netuid,
    validatorWeight,
    minerWeight,
    expectedRatio,
    uidCount: credits.length,
    validatorCredits: round6(validatorCredits),
    minerCredits: round6(minerCredits),
    totalCredits: round6(totalCredits),
    observedRatio,
    driftPercent,
    flagged: driftPercent !== null && Math.abs(driftPercent) > EMISSION_SPLIT_DRIFT_THRESHOLD_PERCENT,
  };
}

function summarize(subnets: readonly EmissionSplitReconciliation[], flaggedNetuids: readonly number[]): string {
  const prefix = `Reconciled ${subnets.length} subnet emission splits`;
  if (flaggedNetuids.length === 0) {
    return `${prefix}: no drift greater than ${EMISSION_SPLIT_DRIFT_THRESHOLD_PERCENT}%`;
  }
  const flagged = flaggedNetuids.map((netuid) => `SN${netuid}`).join(", ");
  return (
    `${prefix}: ${flaggedNetuids.length} with drift greater than ` +
    `${EMISSION_SPLIT_DRIFT_THRESHOLD_PERCENT}% (${flagged})`
  );
}

/**
 * Reconcile every subnet's configured validator/miner emission weights with
 * its observed per-UID credits. Pure and deterministic: the input is never
 * mutated and subnets are reported by ascending netuid whatever their order.
 *
 * A subnet with no observed credit (no UIDs, or all credits 0) has `null`
 * `observedRatio` and `driftPercent` and is never flagged.
 *
 * @throws TypeError when `input`, `splits`, a split, its `credits` or a credit
 *   record has the wrong shape.
 * @throws RangeError for out-of-range or duplicate netuids and UIDs, unknown
 *   roles, negative or non-finite weights and credits, and splits whose two
 *   weights are both 0.
 */
export function reconcileEmissionSplits(input: EmissionSplitReconcilerInput): EmissionSplitReconcilerResult {
  if (!isObject(input) || !Array.isArray(input.splits)) {
    throw new TypeError("reconcileEmissionSplits: input.splits must be an array of emission split records");
  }
  const seen = new Set<number>();
  const subnets = input.splits.map((entry: unknown, index) => {
    const reconciled = reconcileSplit(entry, index);
    if (seen.has(reconciled.netuid)) {
      throw new RangeError(`duplicate emission split record for subnet ${reconciled.netuid}`);
    }
    seen.add(reconciled.netuid);
    return reconciled;
  });
  subnets.sort((a, b) => a.netuid - b.netuid);
  const flaggedNetuids = subnets.filter((subnet) => subnet.flagged).map((subnet) => subnet.netuid);

  return {
    driftThresholdPercent: EMISSION_SPLIT_DRIFT_THRESHOLD_PERCENT,
    subnetCount: subnets.length,
    flaggedCount: flaggedNetuids.length,
    flaggedNetuids,
    subnets,
    summary: summarize(subnets, flaggedNetuids),
    disclaimer: EMISSION_SPLIT_RECONCILER_DISCLAIMER,
  };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function emissionSplitReconcilerToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: EMISSION_SPLIT_RECONCILER_TOOL_NAME,
          description:
            "Read-only reconciliation of asymmetric validator/miner SubnetEmissionWeights against observed " +
            "per-UID credits, comparing the split ratio 2*miner/(validator+miner) of both and flagging " +
            `drift greater than ${EMISSION_SPLIT_DRIFT_THRESHOLD_PERCENT}%. ${EMISSION_SPLIT_RECONCILER_DISCLAIMER}`,
          inputSchema: {
            type: "object",
            properties: {
              splits: {
                type: "array",
                description: "One record per subnet; netuids are unique",
                items: {
                  type: "object",
                  properties: {
                    netuid: { type: "integer", minimum: 0, maximum: MAX_U16, description: "Subnet netuid" },
                    validatorWeight: { type: "number", minimum: 0, description: "Validator emission weight" },
                    minerWeight: { type: "number", minimum: 0, description: "Miner emission weight" },
                    credits: {
                      type: "array",
                      description: "Observed credit per UID; UIDs are unique within the subnet",
                      items: {
                        type: "object",
                        properties: {
                          uid: { type: "integer", minimum: 0, maximum: MAX_U16, description: "Neuron UID" },
                          role: { type: "string", enum: ["validator", "miner"], description: "UID role" },
                          credit: { type: "number", minimum: 0, description: "Observed credit" },
                        },
                        required: ["uid", "role", "credit"],
                        additionalProperties: false,
                      },
                    },
                  },
                  required: ["netuid", "validatorWeight", "minerWeight", "credits"],
                  additionalProperties: false,
                },
              },
            },
            required: ["splits"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `sn0_emission_split_reconciler` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler is strictly read-only: it accepts only `splits`, rejecting every
 * other argument (including `submit` or `sign`) before doing any work, and
 * passes them to {@link reconcileEmissionSplits}. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildEmissionSplitReconcilerTool(): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${EMISSION_SPLIT_RECONCILER_QUALIFIED_NAME} is read-only`);
      }
    }
    return reconcileEmissionSplits({ splits: args.splits as readonly EmissionSplitRecord[] });
  };

  return {
    definition: emissionSplitReconcilerToolDefinition(),
    handlers: { [EMISSION_SPLIT_RECONCILER_QUALIFIED_NAME]: handler },
  };
}
