/**
 * Read-only `sn0_root_weights_breakdown` tool.
 *
 * Aggregates the root network's validator weights into stake-weighted
 * allocations per subnet netuid. Each root validator's weights are normalised
 * to sum to 1 and scaled by its stake; the resulting allocations are summed per
 * subnet. The report includes each subnet's share of allocated stake, the
 * Herfindahl-Hirschman concentration index over subnet shares, and the
 * validators contributing most to each subnet.
 *
 * Chain data comes from an injected `RootWeightsReader` and time from an
 * injected clock, so outputs are deterministic plain JSON values. Calls pass
 * the `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

const MAX_NETUID = 65_535;
const ROOT_NETUID = 0;

/** Default number of top contributors reported per subnet. */
export const DEFAULT_TOP_CONTRIBUTORS = 3;
/** Upper bound accepted for the `topContributors` argument. */
export const MAX_TOP_CONTRIBUTORS = 64;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "sign",
  "signature",
  "submit",
];

/** Raw weight a root validator assigns to one subnet. */
export interface SubnetWeight {
  netuid: number;
  /** Non-negative weight (normalised float or raw u16). */
  weight: number;
}

/** Stake and weight vector of one root validator. */
export interface RootValidatorWeights {
  uid: number;
  hotkey: string;
  /** Non-negative stake backing the validator. */
  stake: number;
  weights: readonly SubnetWeight[];
}

/** Root validator weights at a given block. */
export interface RootWeightsSnapshot {
  block: number;
  validators: readonly RootValidatorWeights[];
}

/** Read-only view of root network state; implementations must not submit extrinsics. */
export interface RootWeightsReader {
  rootWeights(): RootWeightsSnapshot;
}

export interface RootWeightsBreakdownToolDeps {
  reader: RootWeightsReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface ValidatorContribution {
  uid: number;
  hotkey: string;
  /** Stake this validator allocates to the subnet, rounded to 6 decimals. */
  allocation: number;
  /** Fraction of the subnet's allocation contributed by this validator. */
  shareOfSubnet: number;
}

export interface SubnetAllocation {
  netuid: number;
  /** Stake-weighted allocation summed over validators, rounded to 6 decimals. */
  allocation: number;
  /** Fraction of all allocated stake directed at this subnet. */
  share: number;
  /** Number of validators assigning a positive weight to this subnet. */
  validatorCount: number;
  /** Largest contributors, by allocation descending then uid ascending. */
  topContributors: ValidatorContribution[];
}

export interface RootWeightsBreakdown {
  validatorCount: number;
  totalStake: number;
  /** Stake of validators that set at least one positive weight. */
  allocatedStake: number;
  /** Sum of squared subnet shares in [0, 1]; 0 when no stake is allocated. */
  herfindahl: number;
  /** Subnets with a positive allocation, by allocation descending then netuid ascending. */
  subnets: SubnetAllocation[];
}

export interface RootWeightsBreakdownReport extends RootWeightsBreakdown {
  block: number;
}

export interface RootWeightsBreakdownTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "root_weights_breakdown",
  description:
    "Aggregate stake-weighted root validator weights by subnet netuid: per-subnet share, Herfindahl concentration index, and top validator contributors. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      topContributors: {
        type: "integer",
        minimum: 1,
        maximum: MAX_TOP_CONTRIBUTORS,
        description: `Validators listed per subnet (default ${DEFAULT_TOP_CONTRIBUTORS})`,
      },
    },
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_root_weights_breakdown`. */
export const ROOT_WEIGHTS_BREAKDOWN_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function assertNonNegative(name: string, value: number): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number, got ${String(value)}`);
  }
}

function assertValidators(validators: readonly RootValidatorWeights[]): void {
  const uids = new Set<number>();
  for (const v of validators) {
    if (uids.has(v.uid)) {
      throw new RangeError(`duplicate validator uid ${v.uid}`);
    }
    uids.add(v.uid);
    assertNonNegative("stake", v.stake);
    const netuids = new Set<number>();
    for (const { netuid, weight } of v.weights) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
        throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}, got ${String(netuid)}`);
      }
      if (netuids.has(netuid)) {
        throw new RangeError(`validator ${v.uid} sets duplicate weight for netuid ${netuid}`);
      }
      netuids.add(netuid);
      assertNonNegative("weight", weight);
    }
  }
}

interface Contribution {
  uid: number;
  hotkey: string;
  allocation: number;
}

/**
 * Aggregate root validator weights into stake-weighted subnet allocations.
 * Pure and deterministic: the result does not depend on validator or weight order.
 *
 * Each validator's positive weights are normalised to sum to 1 and multiplied by
 * its stake. Validators with no positive weight allocate nothing.
 *
 * Throws a `RangeError` on negative or non-finite stakes or weights, invalid
 * netuids, duplicate validator uids, or duplicate netuids within one validator.
 */
export function aggregateRootWeights(
  validators: readonly RootValidatorWeights[],
  topContributors: number = DEFAULT_TOP_CONTRIBUTORS,
): RootWeightsBreakdown {
  assertValidators(validators);

  const byUid = [...validators].sort((a, b) => a.uid - b.uid);
  const perSubnet = new Map<number, Contribution[]>();
  let totalStake = 0;
  let allocatedStake = 0;

  for (const v of byUid) {
    totalStake += v.stake;
    const positive = v.weights.filter((w) => w.weight > 0).sort((a, b) => a.netuid - b.netuid);
    const weightSum = positive.reduce((sum, w) => sum + w.weight, 0);
    if (weightSum === 0) {
      continue;
    }
    allocatedStake += v.stake;
    for (const { netuid, weight } of positive) {
      const contributions = perSubnet.get(netuid) ?? [];
      contributions.push({ uid: v.uid, hotkey: v.hotkey, allocation: (v.stake * weight) / weightSum });
      perSubnet.set(netuid, contributions);
    }
  }

  const totals = [...perSubnet.entries()]
    .map(([netuid, contributions]) => ({
      netuid,
      contributions,
      allocation: contributions.reduce((sum, c) => sum + c.allocation, 0),
    }))
    .filter((s) => s.allocation > 0)
    .sort((a, b) => b.allocation - a.allocation || a.netuid - b.netuid);
  const allocated = totals.reduce((sum, s) => sum + s.allocation, 0);

  let herfindahl = 0;
  const subnets = totals.map(({ netuid, contributions, allocation }): SubnetAllocation => {
    const share = allocation / allocated;
    herfindahl += share * share;
    return {
      netuid,
      allocation: round6(allocation),
      share: round6(share),
      validatorCount: contributions.length,
      topContributors: [...contributions]
        .sort((a, b) => b.allocation - a.allocation || a.uid - b.uid)
        .slice(0, topContributors)
        .map((c) => ({
          uid: c.uid,
          hotkey: c.hotkey,
          allocation: round6(c.allocation),
          shareOfSubnet: round6(c.allocation / allocation),
        })),
    };
  });

  return {
    validatorCount: validators.length,
    totalStake: round6(totalStake),
    allocatedStake: round6(allocatedStake),
    herfindahl: round6(herfindahl),
    subnets,
  };
}

function readTopContributors(args: Args): number {
  const { topContributors } = args;
  if (topContributors === undefined) {
    return DEFAULT_TOP_CONTRIBUTORS;
  }
  if (
    typeof topContributors !== "number" ||
    !Number.isInteger(topContributors) ||
    topContributors < 1 ||
    topContributors > MAX_TOP_CONTRIBUTORS
  ) {
    throw new RangeError(`topContributors must be an integer between 1 and ${MAX_TOP_CONTRIBUTORS}`);
  }
  return topContributors;
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${ROOT_WEIGHTS_BREAKDOWN_TOOL}" is read-only (argument "${key}")`,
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
 * approve a non-mutating call on the root netuid, then reads the root weights
 * snapshot and aggregates it by subnet. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildRootWeightsBreakdownTool(deps: RootWeightsBreakdownToolDeps): RootWeightsBreakdownTool {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): RootWeightsBreakdownReport => {
    assertReadOnlyArgs(args);
    const topContributors = readTopContributors(args);
    const decision = guard.check({
      toolName: ROOT_WEIGHTS_BREAKDOWN_TOOL,
      netuid: ROOT_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const snapshot = reader.rootWeights();
    return { block: snapshot.block, ...aggregateRootWeights(snapshot.validators, topContributors) };
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [ROOT_WEIGHTS_BREAKDOWN_TOOL]: handler } };
}
