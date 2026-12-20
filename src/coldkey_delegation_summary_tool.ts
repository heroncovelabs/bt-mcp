/**
 * Read-only MCP tool `sn0_coldkey_delegation_summary`.
 *
 * Summarizes how much stake each coldkey has delegated: the total in rao and
 * TAO, its share of all delegated stake, the hotkeys and subnets it delegates
 * to, and its largest delegation. Records are injected from outside
 * (`summarizeColdkeyDelegation(records)`), so the summary depends only on its
 * input and is fully deterministic plain JSON.
 *
 * Stake amounts are non-negative integer rao held as `bigint` (or a decimal
 * integer string, so records can arrive as JSON) and emitted as decimal
 * strings, so totals stay exact beyond the float-safe range. No clock, no
 * network and no state are read: the tool only shapes the records it is given.
 */

import { formatRaoToTao } from "./formatters.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_coldkey_delegation_summary`. */
export const COLDKEY_DELEGATION_SUMMARY_TOOL_NAME = "coldkey_delegation_summary";
export const COLDKEY_DELEGATION_SUMMARY_QUALIFIED_NAME = qualifyToolName(
  HUB_NETUID,
  COLDKEY_DELEGATION_SUMMARY_TOOL_NAME,
);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;

/** Shares are reported in percent with 2 decimals, i.e. in units of 1/10,000. */
const SHARE_SCALE = 10_000n;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["records"]);

/** One injected delegation: `coldkey` delegates `stakeRao` to `hotkey` on subnet `netuid`. */
export interface DelegationRecord {
  coldkey: string;
  hotkey: string;
  netuid: number;
  /** Non-negative integer rao, as a `bigint` or a decimal integer string. */
  stakeRao: bigint | string;
}

/** One delegation of a coldkey, with its stake as a decimal rao string. */
export interface ColdkeyDelegation {
  hotkey: string;
  netuid: number;
  stakeRao: string;
}

/** Delegated stake of one coldkey. */
export interface ColdkeyDelegationEntry {
  coldkey: string;
  /** Sum of the coldkey's delegations, in rao. */
  totalStakeRao: string;
  /** `totalStakeRao` as an exact TAO decimal string. */
  totalStakeTao: string;
  /**
   * `totalStakeRao` as a percentage of all delegated stake, rounded half-up to
   * 2 decimals; `null` when no stake is delegated at all.
   */
  shareOfTotalPercent: number | null;
  delegationCount: number;
  /** Distinct hotkeys delegated to, in ascending order. */
  hotkeys: string[];
  /** Distinct subnets delegated on, in ascending order. */
  netuids: number[];
  /** Delegations by descending stake, then ascending netuid, then ascending hotkey. */
  delegations: ColdkeyDelegation[];
  /** First entry of `delegations`: the coldkey's largest delegation. */
  largestDelegation: ColdkeyDelegation;
}

export interface ColdkeyDelegationSummary {
  /** Coldkeys by descending total stake, ties by ascending coldkey. */
  coldkeys: ColdkeyDelegationEntry[];
  coldkeyCount: number;
  delegationCount: number;
  /** Sum of every delegation, in rao. */
  totalStakeRao: string;
  totalStakeTao: string;
  /** Coldkey with the largest non-zero total stake, or `null` when none has stake. */
  topColdkey: string | null;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

/** Validated, normalized copy of one record: never the caller's object. */
interface Delegation {
  coldkey: string;
  hotkey: string;
  netuid: number;
  stakeRao: bigint;
}

function readKey(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function readNetuid(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_NETUID) {
    throw new RangeError(`${field} must be an integer between 0 and ${MAX_NETUID}, got ${String(value)}`);
  }
  return value;
}

function readStake(value: unknown, field: string): bigint {
  const stake = typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : value;
  if (typeof stake !== "bigint" || stake < 0n) {
    throw new RangeError(`${field} must be a non-negative integer rao amount, got ${String(value)}`);
  }
  return stake;
}

function readDelegation(record: unknown, index: number): Delegation {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError(`records[${index}] must be a delegation record object`);
  }
  const { coldkey, hotkey, netuid, stakeRao } = record as Record<string, unknown>;
  return {
    coldkey: readKey(coldkey, `records[${index}].coldkey`),
    hotkey: readKey(hotkey, `records[${index}].hotkey`),
    netuid: readNetuid(netuid, `records[${index}].netuid`),
    stakeRao: readStake(stakeRao, `records[${index}].stakeRao`),
  };
}

/** Locale-independent string order, so the output never depends on the host. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareBigIntDesc(a: bigint, b: bigint): number {
  return a > b ? -1 : a < b ? 1 : 0;
}

function compareDelegations(a: Delegation, b: Delegation): number {
  return compareBigIntDesc(a.stakeRao, b.stakeRao) || a.netuid - b.netuid || compareStrings(a.hotkey, b.hotkey);
}

/** `part / total` as a percentage rounded half-up to 2 decimals; `total` is positive. */
function sharePercent(part: bigint, total: bigint): number {
  return Number((2n * part * SHARE_SCALE + total) / (2n * total)) / 100;
}

function toOutput(delegation: Delegation): ColdkeyDelegation {
  return { hotkey: delegation.hotkey, netuid: delegation.netuid, stakeRao: delegation.stakeRao.toString() };
}

function summarize(report: Omit<ColdkeyDelegationSummary, "summary">): string {
  const prefix =
    `Delegation summary of ${report.coldkeyCount} coldkeys over ${report.delegationCount} delegations: ` +
    `total delegated ${report.totalStakeTao} TAO`;
  const top = report.coldkeys.find((entry) => entry.coldkey === report.topColdkey);
  if (top === undefined) {
    return `${prefix}; no coldkey has delegated stake`;
  }
  return `${prefix}; top coldkey ${top.coldkey} with ${top.totalStakeTao} TAO (${top.shareOfTotalPercent}%)`;
}

/**
 * Summarize the delegated stake of every coldkey in `records`. Pure and
 * deterministic: `records` is read once and never mutated, and the output
 * order depends only on the record values, never on the record order.
 *
 * @throws TypeError for records that are not objects or have empty keys, and
 *   RangeError for invalid netuids or stake amounts and for two records of the
 *   same coldkey, hotkey and netuid.
 */
export function summarizeColdkeyDelegation(records: readonly DelegationRecord[]): ColdkeyDelegationSummary {
  if (!Array.isArray(records)) {
    throw new TypeError("summarizeColdkeyDelegation: records must be an array");
  }

  const byColdkey = new Map<string, Delegation[]>();
  records.forEach((record, index) => {
    const delegation = readDelegation(record, index);
    const delegations = byColdkey.get(delegation.coldkey);
    if (delegations === undefined) {
      byColdkey.set(delegation.coldkey, [delegation]);
      return;
    }
    if (delegations.some((d) => d.hotkey === delegation.hotkey && d.netuid === delegation.netuid)) {
      throw new RangeError(
        `coldkey ${delegation.coldkey} has more than one delegation to hotkey ${delegation.hotkey} on subnet ${delegation.netuid}`,
      );
    }
    delegations.push(delegation);
  });

  const totals = [...byColdkey.entries()].map(([coldkey, delegations]) => ({
    coldkey,
    delegations: [...delegations].sort(compareDelegations),
    total: delegations.reduce((sum, d) => sum + d.stakeRao, 0n),
  }));
  totals.sort((a, b) => compareBigIntDesc(a.total, b.total) || compareStrings(a.coldkey, b.coldkey));
  const totalStake = totals.reduce((sum, { total }) => sum + total, 0n);

  const coldkeys = totals.map(({ coldkey, delegations, total }): ColdkeyDelegationEntry => {
    const outputs = delegations.map(toOutput);
    return {
      coldkey,
      totalStakeRao: total.toString(),
      totalStakeTao: formatRaoToTao(total),
      shareOfTotalPercent: totalStake === 0n ? null : sharePercent(total, totalStake),
      delegationCount: delegations.length,
      hotkeys: [...new Set(delegations.map((d) => d.hotkey))].sort(compareStrings),
      netuids: [...new Set(delegations.map((d) => d.netuid))].sort((a, b) => a - b),
      delegations: outputs,
      largestDelegation: outputs[0],
    };
  });

  const report = {
    coldkeys,
    coldkeyCount: coldkeys.length,
    delegationCount: coldkeys.reduce((count, entry) => count + entry.delegationCount, 0),
    totalStakeRao: totalStake.toString(),
    totalStakeTao: formatRaoToTao(totalStake),
    // Coldkeys are sorted by descending stake, so the first one is the top one unless nobody has stake.
    topColdkey: totals.length > 0 && totals[0].total > 0n ? totals[0].coldkey : null,
  };
  return { ...report, summary: summarize(report) };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function coldkeyDelegationSummaryToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: COLDKEY_DELEGATION_SUMMARY_TOOL_NAME,
          description:
            "Read-only summary of delegated stake per coldkey from injected delegation records: total " +
            "stake, share of all delegated stake, hotkeys, subnets and largest delegation. Accepts " +
            "`{ records: [{ coldkey, hotkey, netuid, stakeRao }] }` as arguments.",
          inputSchema: {
            type: "object",
            properties: {
              records: {
                type: "array",
                description:
                  "Delegation records, where stakeRao is a non-negative integer rao amount and " +
                  "(coldkey, hotkey, netuid) triples are unique",
                items: {
                  type: "object",
                  properties: {
                    coldkey: { type: "string", minLength: 1, description: "Delegating coldkey" },
                    hotkey: { type: "string", minLength: 1, description: "Hotkey delegated to" },
                    netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
                    stakeRao: {
                      type: ["integer", "string"],
                      pattern: "^[0-9]+$",
                      minimum: 0,
                      description: "Delegated stake in rao",
                    },
                  },
                  required: ["coldkey", "hotkey", "netuid", "stakeRao"],
                  additionalProperties: false,
                },
              },
            },
            required: ["records"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `sn0_coldkey_delegation_summary` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler is strictly read-only: it accepts only `records`, rejecting every
 * other argument (including `submit` or `sign`) before doing any work, and
 * passes them to {@link summarizeColdkeyDelegation}. It reads no clock, chain
 * or state and mutates nothing. Failures are thrown so `handleMcpRequest`
 * reports them as tool errors.
 */
export function buildColdkeyDelegationSummaryTool(): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${COLDKEY_DELEGATION_SUMMARY_QUALIFIED_NAME} is read-only`);
      }
    }
    const { records } = args;
    if (!Array.isArray(records)) {
      throw new TypeError("records must be an array of delegation records");
    }
    return summarizeColdkeyDelegation(records as readonly DelegationRecord[]);
  };

  return {
    definition: coldkeyDelegationSummaryToolDefinition(),
    handlers: { [COLDKEY_DELEGATION_SUMMARY_QUALIFIED_NAME]: handler },
  };
}
