/**
 * Read-only MCP tool `sn0_coldkey_portfolio_summary`.
 *
 * Summarizes one coldkey's stake portfolio across subnets: a record per subnet
 * (total stake in rao and TAO, share of the portfolio, the hotkeys staked to
 * and the largest one) and a total record over the whole portfolio. Holdings
 * are injected from outside (`summarizeColdkeyPortfolio(holdings)`), so the
 * summary depends only on its input and is fully deterministic plain JSON.
 *
 * Stake amounts are non-negative integer rao held as `bigint` (or a decimal
 * integer string, so holdings can arrive as JSON) and emitted as decimal
 * strings, so totals stay exact beyond the float-safe range. No clock, no
 * network and no state are read: the tool only shapes the holdings it is given.
 */

import { formatRaoToTao } from "./formatters.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_coldkey_portfolio_summary`. */
export const COLDKEY_PORTFOLIO_SUMMARY_TOOL_NAME = "coldkey_portfolio_summary";
export const COLDKEY_PORTFOLIO_SUMMARY_QUALIFIED_NAME = qualifyToolName(
  HUB_NETUID,
  COLDKEY_PORTFOLIO_SUMMARY_TOOL_NAME,
);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;

/** Shares are reported in percent with 2 decimals, i.e. in units of 1/10,000. */
const SHARE_SCALE = 10_000n;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["coldkey", "holdings"]);

/** One injected holding: the coldkey stakes `stakeRao` to `hotkey` on subnet `netuid`. */
export interface PortfolioHolding {
  netuid: number;
  hotkey: string;
  /** Non-negative integer rao, as a `bigint` or a decimal integer string. */
  stakeRao: bigint | string;
}

/** Stake to one hotkey within a subnet, as a decimal rao string. */
export interface PortfolioHotkeyStake {
  hotkey: string;
  stakeRao: string;
}

/** Per-subnet record of the portfolio. */
export interface PortfolioSubnetEntry {
  netuid: number;
  /** Sum of the coldkey's stake on this subnet, in rao. */
  totalStakeRao: string;
  /** `totalStakeRao` as an exact TAO decimal string. */
  totalStakeTao: string;
  /**
   * `totalStakeRao` as a percentage of the whole portfolio, rounded half-up to
   * 2 decimals; `null` when the portfolio holds no stake at all.
   */
  shareOfPortfolioPercent: number | null;
  hotkeyCount: number;
  /** Hotkeys by descending stake, ties by ascending hotkey. */
  hotkeys: PortfolioHotkeyStake[];
  /** First entry of `hotkeys`: the largest stake on this subnet. */
  largestHotkey: PortfolioHotkeyStake;
}

/** Total record over the whole portfolio. */
export interface PortfolioTotals {
  subnetCount: number;
  /** Distinct hotkeys staked to, across all subnets. */
  hotkeyCount: number;
  holdingCount: number;
  /** Sum of every holding, in rao. */
  totalStakeRao: string;
  totalStakeTao: string;
  /** Subnet with the largest non-zero stake, or `null` when the portfolio holds no stake. */
  largestNetuid: number | null;
}

export interface ColdkeyPortfolioSummary {
  /** Subnets by descending total stake, ties by ascending netuid. */
  subnets: PortfolioSubnetEntry[];
  totals: PortfolioTotals;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

/** Validated, normalized copy of one holding: never the caller's object. */
interface Holding {
  netuid: number;
  hotkey: string;
  stakeRao: bigint;
}

function readHotkey(value: unknown, field: string): string {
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

function readHolding(holding: unknown, index: number): Holding {
  if (holding === null || typeof holding !== "object" || Array.isArray(holding)) {
    throw new TypeError(`holdings[${index}] must be a holding object`);
  }
  const { netuid, hotkey, stakeRao } = holding as Record<string, unknown>;
  return {
    netuid: readNetuid(netuid, `holdings[${index}].netuid`),
    hotkey: readHotkey(hotkey, `holdings[${index}].hotkey`),
    stakeRao: readStake(stakeRao, `holdings[${index}].stakeRao`),
  };
}

/** Locale-independent string order, so the output never depends on the host. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareBigIntDesc(a: bigint, b: bigint): number {
  return a > b ? -1 : a < b ? 1 : 0;
}

/** `part / total` as a percentage rounded half-up to 2 decimals; `total` is positive. */
function sharePercent(part: bigint, total: bigint): number {
  return Number((2n * part * SHARE_SCALE + total) / (2n * total)) / 100;
}

function summarize(subnets: readonly PortfolioSubnetEntry[], totals: PortfolioTotals): string {
  const prefix =
    `Portfolio of ${totals.holdingCount} holdings across ${totals.subnetCount} subnets: ` +
    `total staked ${totals.totalStakeTao} TAO`;
  const largest = subnets.find((entry) => entry.netuid === totals.largestNetuid);
  if (largest === undefined) {
    return `${prefix}; no subnet holds stake`;
  }
  return (
    `${prefix}; largest subnet SN${largest.netuid} with ${largest.totalStakeTao} TAO ` +
    `(${largest.shareOfPortfolioPercent}%)`
  );
}

/**
 * Summarize a coldkey's `holdings` per subnet and in total. Pure and
 * deterministic: `holdings` is read once and never mutated, and the output
 * order depends only on the holding values, never on the holding order.
 *
 * @throws TypeError for holdings that are not objects or have empty hotkeys,
 *   and RangeError for invalid netuids or stake amounts and for two holdings
 *   of the same hotkey on the same subnet.
 */
export function summarizeColdkeyPortfolio(holdings: readonly PortfolioHolding[]): ColdkeyPortfolioSummary {
  if (!Array.isArray(holdings)) {
    throw new TypeError("summarizeColdkeyPortfolio: holdings must be an array");
  }

  const byNetuid = new Map<number, Holding[]>();
  holdings.forEach((raw, index) => {
    const holding = readHolding(raw, index);
    const subnetHoldings = byNetuid.get(holding.netuid);
    if (subnetHoldings === undefined) {
      byNetuid.set(holding.netuid, [holding]);
      return;
    }
    if (subnetHoldings.some((h) => h.hotkey === holding.hotkey)) {
      throw new RangeError(`more than one holding for hotkey ${holding.hotkey} on subnet ${holding.netuid}`);
    }
    subnetHoldings.push(holding);
  });

  const perSubnet = [...byNetuid.entries()].map(([netuid, subnetHoldings]) => ({
    netuid,
    holdings: [...subnetHoldings].sort(
      (a, b) => compareBigIntDesc(a.stakeRao, b.stakeRao) || compareStrings(a.hotkey, b.hotkey),
    ),
    total: subnetHoldings.reduce((sum, h) => sum + h.stakeRao, 0n),
  }));
  perSubnet.sort((a, b) => compareBigIntDesc(a.total, b.total) || a.netuid - b.netuid);
  const totalStake = perSubnet.reduce((sum, { total }) => sum + total, 0n);

  const subnets = perSubnet.map(({ netuid, holdings: subnetHoldings, total }): PortfolioSubnetEntry => {
    const hotkeys = subnetHoldings.map((h) => ({ hotkey: h.hotkey, stakeRao: h.stakeRao.toString() }));
    return {
      netuid,
      totalStakeRao: total.toString(),
      totalStakeTao: formatRaoToTao(total),
      shareOfPortfolioPercent: totalStake === 0n ? null : sharePercent(total, totalStake),
      hotkeyCount: hotkeys.length,
      hotkeys,
      largestHotkey: hotkeys[0],
    };
  });

  const totals: PortfolioTotals = {
    subnetCount: subnets.length,
    hotkeyCount: new Set(perSubnet.flatMap((entry) => entry.holdings.map((h) => h.hotkey))).size,
    holdingCount: subnets.reduce((count, entry) => count + entry.hotkeyCount, 0),
    totalStakeRao: totalStake.toString(),
    totalStakeTao: formatRaoToTao(totalStake),
    // Subnets are sorted by descending stake, so the first one is the largest unless nothing is staked.
    largestNetuid: perSubnet.length > 0 && perSubnet[0].total > 0n ? perSubnet[0].netuid : null,
  };
  return { subnets, totals, summary: summarize(subnets, totals) };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function coldkeyPortfolioSummaryToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: COLDKEY_PORTFOLIO_SUMMARY_TOOL_NAME,
          description:
            "Read-only summary of a coldkey's stake portfolio across subnets from injected holdings: " +
            "per-subnet stake, share of the portfolio and hotkeys, plus portfolio totals. Accepts " +
            "`{ coldkey, holdings: [{ netuid, hotkey, stakeRao }] }` as arguments.",
          inputSchema: {
            type: "object",
            properties: {
              coldkey: { type: "string", minLength: 1, description: "Coldkey owning the holdings" },
              holdings: {
                type: "array",
                description:
                  "Stake holdings of the coldkey, where stakeRao is a non-negative integer rao amount and " +
                  "(netuid, hotkey) pairs are unique",
                items: {
                  type: "object",
                  properties: {
                    netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
                    hotkey: { type: "string", minLength: 1, description: "Hotkey staked to" },
                    stakeRao: {
                      type: ["integer", "string"],
                      pattern: "^[0-9]+$",
                      minimum: 0,
                      description: "Staked amount in rao",
                    },
                  },
                  required: ["netuid", "hotkey", "stakeRao"],
                  additionalProperties: false,
                },
              },
            },
            required: ["coldkey", "holdings"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `sn0_coldkey_portfolio_summary` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler is strictly read-only: it accepts only `coldkey` and `holdings`,
 * rejecting every other argument (including `submit` or `sign`) before doing
 * any work, and returns the coldkey alongside the
 * {@link summarizeColdkeyPortfolio} summary. It reads no clock, chain or state
 * and mutates nothing. Failures are thrown so `handleMcpRequest` reports them
 * as tool errors.
 */
export function buildColdkeyPortfolioSummaryTool(): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${COLDKEY_PORTFOLIO_SUMMARY_QUALIFIED_NAME} is read-only`);
      }
    }
    const { coldkey, holdings } = args;
    if (typeof coldkey !== "string" || coldkey.trim() === "") {
      throw new TypeError("coldkey must be a non-empty string");
    }
    if (!Array.isArray(holdings)) {
      throw new TypeError("holdings must be an array of stake holdings");
    }
    return { coldkey, ...summarizeColdkeyPortfolio(holdings as readonly PortfolioHolding[]) };
  };

  return {
    definition: coldkeyPortfolioSummaryToolDefinition(),
    handlers: { [COLDKEY_PORTFOLIO_SUMMARY_QUALIFIED_NAME]: handler },
  };
}
