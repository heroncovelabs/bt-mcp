/**
 * High-level read-only MCP tool `sn0_subnet_registration_cost_report`.
 *
 * Reports what registering a UID on a subnet costs from two injected inputs:
 * the subnet's registration hyperparameters (burn bounds, adjustment interval,
 * target registrations and adjustment alpha) and its current burn state. The
 * report places the burn within its bounds, compares registration demand with
 * the target, and projects the burn after the next adjustment using the
 * subtensor burn-adjustment rule. Nothing is signed or submitted. Rao amounts
 * are handled as `bigint` and emitted as decimal strings, so outputs are
 * exact, deterministic plain JSON values.
 */

import { formatRaoToTao } from "./formatters.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_registration_cost_report`. */
export const SUBNET_REGISTRATION_COST_TOOL_NAME = "subnet_registration_cost_report";
export const SUBNET_REGISTRATION_COST_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, SUBNET_REGISTRATION_COST_TOOL_NAME);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Largest block number representable on chain (u32). */
const MAX_BLOCK = 0xffff_ffff;
/** Denominator of the u64 `adjustment_alpha` smoothing factor. */
export const MAX_ADJUSTMENT_ALPHA = 2n ** 64n - 1n;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid"]);

/** Registration hyperparameters of one subnet. */
export interface RegistrationHyperparameters {
  netuid: number;
  minBurnRao: bigint;
  maxBurnRao: bigint;
  /** Blocks between burn adjustments; 0 disables adjustment. */
  adjustmentInterval: number;
  /** Registrations per interval the burn adjusts towards; 0 disables the projection. */
  targetRegistrationsPerInterval: number;
  /** Weight of the current burn in the adjusted burn, out of `MAX_ADJUSTMENT_ALPHA`. */
  adjustmentAlpha: bigint;
}

/** Burn state of one subnet as read at `block`. */
export interface RegistrationBurnState {
  netuid: number;
  /** Block the state was read at (u32). */
  block: number;
  /** Current UID registration burn. */
  burnRao: bigint;
  registrationsThisInterval: number;
  lastAdjustmentBlock: number;
}

/** Read-only view of registration hyperparameters; implementations must not submit extrinsics. */
export interface RegistrationHyperparameterReader {
  /** Hyperparameters of subnet `netuid`, or `undefined` when no data is available. */
  registrationHyperparameters(netuid: number): RegistrationHyperparameters | undefined;
}

/** Read-only view of registration burn state; implementations must not submit extrinsics. */
export interface RegistrationBurnReader {
  /** Burn state of subnet `netuid`, or `undefined` when no data is available. */
  burnState(netuid: number): RegistrationBurnState | undefined;
}

export interface SubnetRegistrationCostToolDeps {
  hyperparameters: RegistrationHyperparameterReader;
  burns: RegistrationBurnReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** Where the current burn sits within its bounds. */
export type BurnBoundStatus = "at_min" | "at_max" | "within";

/** Registrations this interval compared with the target. */
export type RegistrationDemand = "below_target" | "at_target" | "above_target";

export interface SubnetRegistrationCost {
  netuid: number;
  block: number;
  burnRao: string;
  burnTao: string;
  minBurnRao: string;
  maxBurnRao: string;
  boundStatus: BurnBoundStatus;
  registrationsThisInterval: number;
  targetRegistrationsPerInterval: number;
  demand: RegistrationDemand;
  adjustmentInterval: number;
  lastAdjustmentBlock: number;
  /** First block at which the burn is adjusted again, or `null` when adjustment is disabled. */
  nextAdjustmentBlock: number | null;
  blocksUntilAdjustment: number | null;
  /** Burn after the next adjustment, or `null` when adjustment or the target is disabled. */
  projectedBurnRao: string | null;
  projectedBurnTao: string | null;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

type Args = Record<string, unknown>;

function assertNetuid(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_NETUID) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_NETUID}, got ${value}`);
  }
}

function assertCount(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${value}`);
  }
}

function assertBlock(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_BLOCK) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_BLOCK}, got ${value}`);
  }
}

function assertRao(name: string, value: bigint): void {
  if (typeof value !== "bigint" || value < 0n) {
    throw new RangeError(`${name} must be a non-negative bigint rao amount`);
  }
}

function validateInputs(hyperparameters: RegistrationHyperparameters, burn: RegistrationBurnState): void {
  assertNetuid("hyperparameters.netuid", hyperparameters.netuid);
  assertNetuid("burn.netuid", burn.netuid);
  if (hyperparameters.netuid !== burn.netuid) {
    throw new RangeError(
      `hyperparameters of subnet ${hyperparameters.netuid} do not match burn state of subnet ${burn.netuid}`,
    );
  }
  assertRao("minBurnRao", hyperparameters.minBurnRao);
  assertRao("maxBurnRao", hyperparameters.maxBurnRao);
  if (hyperparameters.minBurnRao > hyperparameters.maxBurnRao) {
    throw new RangeError("minBurnRao exceeds maxBurnRao");
  }
  assertBlock("adjustmentInterval", hyperparameters.adjustmentInterval);
  assertCount("targetRegistrationsPerInterval", hyperparameters.targetRegistrationsPerInterval);
  const alpha = hyperparameters.adjustmentAlpha;
  if (typeof alpha !== "bigint" || alpha < 0n || alpha > MAX_ADJUSTMENT_ALPHA) {
    throw new RangeError(`adjustmentAlpha must be a bigint between 0 and ${MAX_ADJUSTMENT_ALPHA}`);
  }

  assertBlock("block", burn.block);
  assertRao("burnRao", burn.burnRao);
  if (burn.burnRao < hyperparameters.minBurnRao || burn.burnRao > hyperparameters.maxBurnRao) {
    throw new RangeError("burnRao is outside [minBurnRao, maxBurnRao]");
  }
  assertCount("registrationsThisInterval", burn.registrationsThisInterval);
  assertBlock("lastAdjustmentBlock", burn.lastAdjustmentBlock);
  if (burn.lastAdjustmentBlock > burn.block) {
    throw new RangeError(`lastAdjustmentBlock ${burn.lastAdjustmentBlock} is after block ${burn.block}`);
  }
}

/**
 * Burn after the next adjustment, following subtensor's `upgraded_burn`:
 * the burn scales by `(registrations + target) / (2 * target)`, is smoothed
 * towards the current burn by `adjustmentAlpha / MAX_ADJUSTMENT_ALPHA`, then
 * clamped to the bounds. Integer division truncates toward zero.
 */
export function projectNextBurn(hyperparameters: RegistrationHyperparameters, burn: RegistrationBurnState): bigint {
  const target = BigInt(hyperparameters.targetRegistrationsPerInterval);
  const registrations = BigInt(burn.registrationsThisInterval);
  const updated = (burn.burnRao * (registrations + target)) / (2n * target);
  const alpha = hyperparameters.adjustmentAlpha;
  const smoothed = (alpha * burn.burnRao + (MAX_ADJUSTMENT_ALPHA - alpha) * updated) / MAX_ADJUSTMENT_ALPHA;
  if (smoothed < hyperparameters.minBurnRao) return hyperparameters.minBurnRao;
  if (smoothed > hyperparameters.maxBurnRao) return hyperparameters.maxBurnRao;
  return smoothed;
}

function summarize(cost: Omit<SubnetRegistrationCost, "summary">): string {
  const bound = cost.boundStatus === "within" ? "within bounds" : cost.boundStatus.replace("_", " ");
  const adjustment =
    cost.blocksUntilAdjustment === null ? "burn adjustment disabled" : `adjusts in ${cost.blocksUntilAdjustment} blocks`;
  const projection = cost.projectedBurnTao === null ? "" : ` to ${cost.projectedBurnTao} TAO`;
  return (
    `SN${cost.netuid} registration burn ${cost.burnTao} TAO (${bound}) at block #${cost.block}: ` +
    `${cost.registrationsThisInterval}/${cost.targetRegistrationsPerInterval} registrations this interval ` +
    `(${cost.demand.replace("_", " ")}), ${adjustment}${projection}`
  );
}

/**
 * Compute the registration cost record of one subnet from its hyperparameters
 * and burn state. Pure: the same inputs always yield the same record.
 *
 * @throws RangeError when the inputs hold invalid values or describe different subnets.
 */
export function computeSubnetRegistrationCost(
  hyperparameters: RegistrationHyperparameters,
  burn: RegistrationBurnState,
): SubnetRegistrationCost {
  validateInputs(hyperparameters, burn);
  const { minBurnRao, maxBurnRao, adjustmentInterval, targetRegistrationsPerInterval } = hyperparameters;
  const { netuid, block, burnRao, registrationsThisInterval, lastAdjustmentBlock } = burn;

  const boundStatus: BurnBoundStatus = burnRao === minBurnRao ? "at_min" : burnRao === maxBurnRao ? "at_max" : "within";
  const demand: RegistrationDemand =
    registrationsThisInterval < targetRegistrationsPerInterval
      ? "below_target"
      : registrationsThisInterval === targetRegistrationsPerInterval
        ? "at_target"
        : "above_target";
  const nextAdjustmentBlock = adjustmentInterval === 0 ? null : lastAdjustmentBlock + adjustmentInterval;
  const projected =
    nextAdjustmentBlock === null || targetRegistrationsPerInterval === 0 ? null : projectNextBurn(hyperparameters, burn);

  const cost = {
    netuid,
    block,
    burnRao: burnRao.toString(),
    burnTao: formatRaoToTao(burnRao),
    minBurnRao: minBurnRao.toString(),
    maxBurnRao: maxBurnRao.toString(),
    boundStatus,
    registrationsThisInterval,
    targetRegistrationsPerInterval,
    demand,
    adjustmentInterval,
    lastAdjustmentBlock,
    nextAdjustmentBlock,
    blocksUntilAdjustment: nextAdjustmentBlock === null ? null : Math.max(0, nextAdjustmentBlock - block),
    projectedBurnRao: projected === null ? null : projected.toString(),
    projectedBurnTao: projected === null ? null : formatRaoToTao(projected),
  };
  return { ...cost, summary: summarize(cost) };
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetRegistrationCostReportToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: SUBNET_REGISTRATION_COST_TOOL_NAME,
          description:
            "Read-only subnet UID registration cost: current burn within its bounds, registration demand " +
            "against the target, next burn adjustment and the projected burn after it.",
          inputSchema: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
            },
            required: ["netuid"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `sn0_subnet_registration_cost_report` tool: its registry
 * definition and `tools/call` handler.
 *
 * The handler rejects unknown arguments, validates `netuid`, then asks the
 * guard to approve a non-mutating call before reading the injected inputs.
 * Failures are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetRegistrationCostTool(deps: SubnetRegistrationCostToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { hyperparameters, burns, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${SUBNET_REGISTRATION_COST_QUALIFIED_NAME} is read-only`);
      }
    }
    const netuid = readNetuid(args);
    const decision = guard.check({
      toolName: SUBNET_REGISTRATION_COST_QUALIFIED_NAME,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    const params = hyperparameters.registrationHyperparameters(netuid);
    if (params === undefined) {
      throw new Error(`no registration hyperparameters for subnet ${netuid}`);
    }
    const burn = burns.burnState(netuid);
    if (burn === undefined) {
      throw new Error(`no burn state for subnet ${netuid}`);
    }
    if (params.netuid !== netuid || burn.netuid !== netuid) {
      throw new Error(`registration inputs for subnet ${netuid} report another netuid`);
    }
    return computeSubnetRegistrationCost(params, burn);
  };

  return {
    definition: subnetRegistrationCostReportToolDefinition(),
    handlers: { [SUBNET_REGISTRATION_COST_QUALIFIED_NAME]: handler },
  };
}
