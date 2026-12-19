/**
 * Read-only `sn0_delegate_take_audit` tool.
 *
 * Ranks the validators (delegates) of a subnet snapshot by:
 * - take percentage (lowest take first);
 * - nominator count (most nominators first);
 * - total delegated stake (largest stake first);
 * - net APY to nominators after take (highest net APY first), alongside the
 *   APY impact of the take, i.e. the percentage points the take removes from
 *   the gross APY.
 *
 * Chain data comes from an injected `DelegateTakeReader` and time from an
 * injected clock, so outputs are deterministic plain JSON values. Calls pass
 * the `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { formatTao, HUB_NETUID } from "./tools.js";

const MAX_NETUID = 65_535;
const MAX_LIMIT = 256;
/** Decimal places kept for percentages so outputs are stable plain JSON. */
const PERCENT_DECIMALS = 1e4;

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

export const DELEGATE_SORT_KEYS = ["take", "nominators", "stake", "net_apy"] as const;
export type DelegateSortKey = (typeof DELEGATE_SORT_KEYS)[number];
const DEFAULT_SORT_KEY: DelegateSortKey = "net_apy";

/** One validator of a subnet, as relevant to delegation. */
export interface DelegateValidator {
  uid: number;
  hotkey: string;
  /** Delegate take as a fraction in [0, 1] (0.18 is 18%). */
  take: number;
  nominatorCount: number;
  /** Total stake delegated to the validator, in rao. */
  delegatedStakeRao: bigint;
  /** Annualised yield before take as a non-negative fraction (0.2 is 20%). */
  grossApy: number;
}

export interface DelegateTakeSnapshot {
  validators: readonly DelegateValidator[];
}

/** Read-only view of delegate state; implementations must not submit extrinsics. */
export interface DelegateTakeReader {
  currentBlock(): number;
  /** Delegate snapshot of a subnet, or `undefined` when the subnet does not exist. */
  delegateSnapshot(netuid: number): DelegateTakeSnapshot | undefined;
}

export interface DelegateTakeAuditToolDeps {
  reader: DelegateTakeReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** 1-based rank of a validator per metric; ties break by ascending uid. */
export interface DelegateRanks {
  take: number;
  nominators: number;
  stake: number;
  netApy: number;
}

export interface DelegateAudit {
  uid: number;
  hotkey: string;
  /** Position in the requested `sortBy` order. */
  rank: number;
  takePercent: number;
  nominatorCount: number;
  delegatedStakeTao: string;
  grossApyPercent: number;
  /** Nominator APY after take: `grossApy * (1 - take)`. */
  netApyPercent: number;
  /** Percentage points of APY the take removes: `grossApy * take`. */
  apyImpactPercent: number;
  ranks: DelegateRanks;
}

export interface DelegateTakeAudit {
  netuid: number;
  block: number;
  sortBy: DelegateSortKey;
  validatorCount: number;
  totalNominators: number;
  totalDelegatedStakeTao: string;
  /** Validators in `sortBy` order, truncated to `limit` when given. */
  validators: DelegateAudit[];
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "delegate_take_audit",
  description:
    "Rank a subnet's validators by take percentage, nominator count, total delegated stake, and net APY impact of the take. Never stakes or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
      sortBy: {
        type: "string",
        enum: [...DELEGATE_SORT_KEYS],
        default: DEFAULT_SORT_KEY,
        description: "Metric to order validators by",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_LIMIT,
        description: "Maximum number of validators to return",
      },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_delegate_take_audit`. */
export const DELEGATE_TAKE_AUDIT_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function readSortBy(args: Args): DelegateSortKey {
  const { sortBy = DEFAULT_SORT_KEY } = args;
  if (!DELEGATE_SORT_KEYS.includes(sortBy as DelegateSortKey)) {
    throw new RangeError(`sortBy must be one of ${DELEGATE_SORT_KEYS.join(", ")}`);
  }
  return sortBy as DelegateSortKey;
}

function readLimit(args: Args): number | undefined {
  const { limit } = args;
  if (limit === undefined) return undefined;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return limit;
}

function assertValidSnapshot(snapshot: DelegateTakeSnapshot): void {
  const seen = new Set<number>();
  for (const v of snapshot.validators) {
    if (seen.has(v.uid)) {
      throw new RangeError(`duplicate validator uid ${v.uid}`);
    }
    if (!(v.take >= 0 && v.take <= 1)) {
      throw new RangeError(`validator ${v.uid} take must be between 0 and 1`);
    }
    if (!Number.isInteger(v.nominatorCount) || v.nominatorCount < 0) {
      throw new RangeError(`validator ${v.uid} nominatorCount must be a non-negative integer`);
    }
    if (v.delegatedStakeRao < 0n) {
      throw new RangeError(`validator ${v.uid} has negative delegated stake`);
    }
    if (!(v.grossApy >= 0 && Number.isFinite(v.grossApy))) {
      throw new RangeError(`validator ${v.uid} grossApy must be a non-negative finite number`);
    }
    seen.add(v.uid);
  }
}

function toPercent(fraction: number): number {
  return Math.round(fraction * 100 * PERCENT_DECIMALS) / PERCENT_DECIMALS;
}

function netApy(v: DelegateValidator): number {
  return v.grossApy * (1 - v.take);
}

/** Comparators per metric, best first; ties break by ascending uid. */
const COMPARATORS: Record<DelegateSortKey, (a: DelegateValidator, b: DelegateValidator) => number> = {
  take: (a, b) => a.take - b.take || a.uid - b.uid,
  nominators: (a, b) => b.nominatorCount - a.nominatorCount || a.uid - b.uid,
  stake: (a, b) =>
    a.delegatedStakeRao === b.delegatedStakeRao ? a.uid - b.uid : a.delegatedStakeRao > b.delegatedStakeRao ? -1 : 1,
  net_apy: (a, b) => netApy(b) - netApy(a) || a.uid - b.uid,
};

function rankBy(validators: readonly DelegateValidator[], key: DelegateSortKey): Map<number, number> {
  const sorted = [...validators].sort(COMPARATORS[key]);
  return new Map(sorted.map((v, index) => [v.uid, index + 1]));
}

/**
 * Audit the delegate takes of a subnet snapshot at `block`. Pure and
 * deterministic.
 *
 * Every validator is ranked on each metric; the result lists validators in
 * `sortBy` order, truncated to `limit` when given. Throws a RangeError on a
 * malformed snapshot (duplicate uids, take outside [0, 1], negative or
 * fractional nominator count, negative stake, negative or non-finite APY).
 */
export function auditDelegateTakes(
  netuid: number,
  block: number,
  snapshot: DelegateTakeSnapshot,
  sortBy: DelegateSortKey = DEFAULT_SORT_KEY,
  limit?: number,
): DelegateTakeAudit {
  assertValidSnapshot(snapshot);
  const { validators } = snapshot;
  const takeRanks = rankBy(validators, "take");
  const nominatorRanks = rankBy(validators, "nominators");
  const stakeRanks = rankBy(validators, "stake");
  const netApyRanks = rankBy(validators, "net_apy");

  const ordered = [...validators].sort(COMPARATORS[sortBy]).slice(0, limit);
  const audits = ordered.map(
    (v, index): DelegateAudit => ({
      uid: v.uid,
      hotkey: v.hotkey,
      rank: index + 1,
      takePercent: toPercent(v.take),
      nominatorCount: v.nominatorCount,
      delegatedStakeTao: formatTao(v.delegatedStakeRao),
      grossApyPercent: toPercent(v.grossApy),
      netApyPercent: toPercent(netApy(v)),
      apyImpactPercent: toPercent(v.grossApy * v.take),
      ranks: {
        take: takeRanks.get(v.uid) as number,
        nominators: nominatorRanks.get(v.uid) as number,
        stake: stakeRanks.get(v.uid) as number,
        netApy: netApyRanks.get(v.uid) as number,
      },
    }),
  );

  return {
    netuid,
    block,
    sortBy,
    validatorCount: validators.length,
    totalNominators: validators.reduce((sum, v) => sum + v.nominatorCount, 0),
    totalDelegatedStakeTao: formatTao(validators.reduce((sum, v) => sum + v.delegatedStakeRao, 0n)),
    validators: audits,
  };
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(`refusing mutating/extrinsic call: "${DELEGATE_TAKE_AUDIT_TOOL}" is read-only (argument "${key}")`);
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
 * approve a non-mutating call, then reads and audits the subnet's delegates.
 * Failures are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildDelegateTakeAuditTool(deps: DelegateTakeAuditToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const sortBy = readSortBy(args);
    const limit = readLimit(args);
    const decision = guard.check({
      toolName: DELEGATE_TAKE_AUDIT_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const snapshot = reader.delegateSnapshot(netuid);
    if (snapshot === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    return auditDelegateTakes(netuid, reader.currentBlock(), snapshot, sortBy, limit);
  };

  return { definition, handlers: { [DELEGATE_TAKE_AUDIT_TOOL]: handler } };
}
