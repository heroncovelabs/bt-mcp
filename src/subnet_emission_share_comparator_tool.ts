/**
 * Read-only `sn0_subnet_emission_share_comparator` tool.
 *
 * Ranks subnets by their share of total network emission and compares each
 * ranked subnet with the network total and the leader of the ranking:
 * - `emissionShare`: fraction of total network emission in [0, 1];
 * - `shareOfTotal`: share of the emission the snapshot accounts for
 *   (`emissionShare / totalEmissionShare`), i.e. how much of the captured
 *   emission the subnet takes relative to the rest;
 * - `relativeToLeader` and `gapToLeader`: ratio to the top-ranked subnet's
 *   share (`1` for the leader) and the absolute share difference to it.
 *
 * Records are injected snapshot records (plain objects carrying `netuid` and
 * `emissionShare`); the comparator never reads the chain, never signs or
 * submits extrinsics, and returns deterministic plain JSON values. Ties are
 * always broken by ascending netuid, so the order is total and independent of
 * the input order.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_emission_share_comparator`. */
export const SUBNET_EMISSION_SHARE_COMPARATOR_TOOL_NAME = "subnet_emission_share_comparator";

/** Qualified MCP name of the tool: `sn0_subnet_emission_share_comparator`. */
export const SUBNET_EMISSION_SHARE_COMPARATOR_QUALIFIED_NAME = qualifyToolName(
  HUB_NETUID,
  SUBNET_EMISSION_SHARE_COMPARATOR_TOOL_NAME,
);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Decimal places kept for derived ratios so outputs are stable plain JSON. */
const RATIO_DECIMALS = 1e6;
/** Decimal places kept for percentages. */
const PERCENT_DECIMALS = 1e2;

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

/** One emission share snapshot record of a subnet. */
export interface SubnetEmissionShareRecord {
  /** Subnet netuid (integer in [0, 65535]). */
  netuid: number;
  /** Share of total network emission flowing to the subnet, a fraction in [0, 1]. */
  emissionShare: number;
}

/** A ranked subnet and its share comparison against the snapshot. */
export interface SubnetEmissionShareComparison {
  /** 1-based position in the ranking; highest share first, ties by ascending netuid. */
  rank: number;
  netuid: number;
  /** Share of total network emission, as reported by the snapshot. */
  emissionShare: number;
  /** `emissionShare` of this subnet divided by the snapshot's total, rounded to 6 decimals. */
  shareOfTotal: number;
  /** `emissionShare` of this subnet divided by the leader's share, rounded to 6 decimals. */
  relativeToLeader: number;
  /** Leader's share minus this subnet's share, rounded to 6 decimals; 0 for the leader. */
  gapToLeader: number;
}

/** Deterministic ranked comparison of subnet emission shares. */
export interface SubnetEmissionShareComparisonResult {
  /** Netuid of the highest-ranked subnet, or `null` when there are no records. */
  leader: number | null;
  /** Subnets compared. */
  subnetCount: number;
  /** Sum of every `emissionShare` in the snapshot, rounded to 6 decimals. */
  totalEmissionShare: number;
  /** Total that would remain if emission were spread evenly, rounded to 6 decimals. */
  equalShare: number;
  /** Leader's share divided by `equalShare`, rounded to 6 decimals; `null` when there are no records. */
  leaderMultipleOfEqual: number | null;
  /** Lowest emission share in the snapshot, or `0` when there are no records. */
  lowestEmissionShare: number;
  /** Leader's share minus the lowest share in the snapshot, rounded to 6 decimals; `0` when empty. */
  spread: number;
  /**
   * Share of the captured emission held by the leader, in percent (0-100),
   * rounded to 2 decimals; `null` when no emission is captured.
   */
  leaderPercentOfCaptured: number | null;
  /** Every subnet, ranked best-first. */
  ranked: SubnetEmissionShareComparison[];
  /** One-line human-readable summary for the agent. */
  summary: string;
}

const TOOL: SubnetTool = {
  name: SUBNET_EMISSION_SHARE_COMPARATOR_TOOL_NAME,
  description:
    "Read-only comparison of subnet emission shares from injected snapshot records: a deterministic " +
    "ranking by emission share (ties by ascending netuid) with each subnet's share of the captured " +
    "emission and its gap to the leader. Never reads the chain or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      records: {
        type: "array",
        items: {
          type: "object",
          properties: {
            netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
            emissionShare: {
              type: "number",
              minimum: 0,
              maximum: 1,
              description: "Share of total network emission flowing to the subnet",
            },
          },
          required: ["netuid", "emissionShare"],
          additionalProperties: false,
        },
        description: "Snapshot records of the subnets to compare",
      },
    },
    required: ["records"],
    additionalProperties: false,
  },
};

type Args = Record<string, unknown>;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function round6(value: number): number {
  // `|| 0` normalizes -0 so ratios and gaps serialize and compare as plain 0.
  return Math.round(value * RATIO_DECIMALS) / RATIO_DECIMALS || 0;
}

function toPercent(value: number): number {
  return Math.round(value * PERCENT_DECIMALS) / PERCENT_DECIMALS || 0;
}

/**
 * Validate the snapshot records and return a normalized copy sorted in
 * ranking order: highest `emissionShare` first, ties broken by ascending
 * netuid. The input array and its records are never mutated.
 *
 * @throws TypeError when `records` is not an array or a record is not an object.
 * @throws RangeError when a netuid is out of range or duplicated, or an
 *   emission share is not a finite number in [0, 1].
 */
function normalizeRecords(records: readonly SubnetEmissionShareRecord[]): SubnetEmissionShareRecord[] {
  const raw: unknown = records;
  if (!Array.isArray(raw)) {
    throw new TypeError("records must be an array of emission share snapshot records");
  }
  const seen = new Set<number>();
  const normalized: SubnetEmissionShareRecord[] = [];
  raw.forEach((entry, index) => {
    if (!isObject(entry)) {
      throw new TypeError(`records[${index}] must be an object with netuid and emissionShare`);
    }
    const { netuid, emissionShare } = entry;
    if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
      throw new RangeError(`invalid netuid ${String(netuid)}; expected an integer between 0 and ${MAX_NETUID}`);
    }
    if (seen.has(netuid)) {
      throw new RangeError(`duplicate emission share record for subnet ${netuid}`);
    }
    if (typeof emissionShare !== "number" || !Number.isFinite(emissionShare) || emissionShare < 0 || emissionShare > 1) {
      throw new RangeError(`subnet ${netuid} emissionShare must be between 0 and 1`);
    }
    seen.add(netuid);
    normalized.push({ netuid, emissionShare });
  });
  return normalized.sort((a, b) => b.emissionShare - a.emissionShare || a.netuid - b.netuid);
}

function summarize(result: Omit<SubnetEmissionShareComparisonResult, "summary">): string {
  if (result.leader === null) {
    return "Compared 0 subnets: no emission share records";
  }
  const top = result.ranked[0];
  return (
    `Compared ${result.subnetCount} subnets: leader SN${result.leader} at share ${top.emissionShare}, ` +
    `${top.shareOfTotal} of captured emission, ${result.leaderMultipleOfEqual}x equal share; ` +
    `total emission share ${result.totalEmissionShare}, spread ${result.spread}`
  );
}

/**
 * Rank subnets by emission share from snapshot `records` and compare each
 * subnet with the snapshot total and the leader. Pure, deterministic and
 * strictly read-only: the records are not mutated and nothing is read from
 * the chain.
 *
 * Records may be given in any order; the result lists them highest share
 * first with ties broken by ascending netuid, so the output depends only on
 * the set of records. An empty snapshot returns an empty ranking with a
 * `null` leader. `shareOfTotal` is `0` for every subnet when no emission is
 * captured (`totalEmissionShare` rounds to 0), `relativeToLeader` is `0`
 * when the leader's share is 0, and `leaderPercentOfCaptured` and
 * `leaderMultipleOfEqual` are `null` in those cases; `gapToLeader` is always
 * defined because the leader's share is at least the subnet's own.
 *
 * @throws TypeError when `records` is not an array or a record is not an object.
 * @throws RangeError for duplicate or out-of-range netuids, or emission shares
 *   that are not finite numbers in [0, 1].
 */
export function compareSubnetEmissionShares(
  records: readonly SubnetEmissionShareRecord[],
): SubnetEmissionShareComparisonResult {
  const ordered = normalizeRecords(records);
  const totalEmissionShare = round6(ordered.reduce((sum, record) => sum + record.emissionShare, 0));
  const leaderShare = ordered.length > 0 ? ordered[0].emissionShare : 0;
  const lowestEmissionShare = ordered.length > 0 ? ordered[ordered.length - 1].emissionShare : 0;
  const subnetCount = ordered.length;
  const equalShare = subnetCount === 0 ? 0 : round6(totalEmissionShare / subnetCount);
  const leaderMultipleOfEqual =
    subnetCount === 0 || equalShare === 0 ? null : round6(leaderShare / equalShare);
  const leaderPercentOfCaptured =
    totalEmissionShare === 0 ? null : toPercent((leaderShare / totalEmissionShare) * 100);

  const ranked = ordered.map(
    (record, index): SubnetEmissionShareComparison => ({
      rank: index + 1,
      netuid: record.netuid,
      emissionShare: record.emissionShare,
      shareOfTotal: totalEmissionShare === 0 ? 0 : round6(record.emissionShare / totalEmissionShare),
      relativeToLeader: leaderShare === 0 ? 0 : round6(record.emissionShare / leaderShare),
      gapToLeader: round6(leaderShare - record.emissionShare),
    }),
  );

  const result = {
    leader: ordered.length > 0 ? ordered[0].netuid : null,
    subnetCount,
    totalEmissionShare,
    equalShare,
    leaderMultipleOfEqual,
    leaderPercentOfCaptured,
    lowestEmissionShare,
    spread: round6(leaderShare - lowestEmissionShare),
    ranked,
  };
  return { ...result, summary: summarize(result) };
}

function assertReadOnlyArgs(args: Args): void {
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${SUBNET_EMISSION_SHARE_COMPARATOR_QUALIFIED_NAME}" is read-only ` +
          `(argument "${key}")`,
      );
    }
    if (key !== "records") {
      throw new TypeError(
        `unknown argument "${key}"; ${SUBNET_EMISSION_SHARE_COMPARATOR_QUALIFIED_NAME} is read-only`,
      );
    }
  }
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetEmissionShareComparatorToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return definition;
}

/**
 * Build the `sn0_subnet_emission_share_comparator` tool: its registry
 * definition and `tools/call` handler.
 *
 * The handler rejects extrinsic-style and unknown arguments, validates the
 * injected `records`, asks the guard to approve a non-mutating hub call, then
 * compares the records. Failures are thrown so `handleMcpRequest` reports them
 * as tool errors.
 */
export function buildSubnetEmissionShareComparatorTool(deps: {
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const result = compareSubnetEmissionShares(args.records as readonly SubnetEmissionShareRecord[]);
    const decision = guard.check({
      toolName: SUBNET_EMISSION_SHARE_COMPARATOR_QUALIFIED_NAME,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return result;
  };

  return {
    definition: subnetEmissionShareComparatorToolDefinition(),
    handlers: { [SUBNET_EMISSION_SHARE_COMPARATOR_QUALIFIED_NAME]: handler },
  };
}
