/**
 * High-level read-only MCP tool `sn0_subnet_ranking_board`.
 *
 * Ranks subnets by one configurable metric (emission share, alpha price, pool
 * TAO, active validators or miner utilization) and returns one page of the
 * board. Ties are always broken by ascending netuid, so the ranking is total
 * and deterministic. Metrics come from an injected `SubnetRankingReader` and
 * time from an injected clock, so outputs are deterministic plain JSON values.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_ranking_board`. */
export const SUBNET_RANKING_BOARD_TOOL_NAME = "subnet_ranking_board";
export const SUBNET_RANKING_BOARD_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, SUBNET_RANKING_BOARD_TOOL_NAME);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Most subnets returned on one page, keeping responses concise. */
export const MAX_PAGE_LIMIT = 256;
/** Page size used when the caller configures none. */
export const DEFAULT_PAGE_LIMIT = 20;

/** Metrics a board can be sorted by. */
export const SORT_KEYS = ["emission_share", "alpha_price", "pool_tao", "active_validators", "miner_utilization"] as const;
export type SortKey = (typeof SORT_KEYS)[number];
export type SortOrder = "asc" | "desc";

/** Metrics of one subnet, as read from chain state. */
export interface SubnetMetrics {
  netuid: number;
  /** Share of total network emission, between 0 and 1. */
  emissionShare: number;
  /** Spot price in TAO per alpha. */
  alphaPrice: number;
  /** TAO held in the subnet's alpha pool. */
  poolTao: number;
  /** Validators with a permit that are currently active. */
  activeValidators: number;
  /** Fraction of miner slots in use, between 0 and 1. */
  minerUtilization: number;
}

/** Read-only view of per-subnet metrics; implementations must not submit extrinsics. */
export interface SubnetRankingReader {
  /** Metrics of every registered subnet, in any order. */
  subnetMetrics(): readonly SubnetMetrics[];
}

export interface SubnetRankingBoardDeps {
  metrics: SubnetRankingReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface RankingOptions {
  sortKey?: SortKey;
  /** Defaults to `desc`, i.e. the largest value ranks first. */
  order?: SortOrder;
  /** Zero-based index of the first ranked subnet returned. */
  offset?: number;
  limit?: number;
}

/** One subnet on the board; `rank` is its 1-based position in the full ranking. */
export interface RankedSubnet extends SubnetMetrics {
  rank: number;
  /** Value of the metric the board is sorted by. */
  value: number;
}

export interface SubnetRankingBoard {
  sortKey: SortKey;
  order: SortOrder;
  /** Subnets ranked, before pagination. */
  total: number;
  offset: number;
  limit: number;
  /** Offset of the next page, or `null` when this page is the last one. */
  nextOffset: number | null;
  subnets: RankedSubnet[];
}

type Args = Record<string, unknown>;

/** Metric field read for each sort key. */
const SORT_FIELDS: Record<SortKey, Exclude<keyof SubnetMetrics, "netuid">> = {
  emission_share: "emissionShare",
  alpha_price: "alphaPrice",
  pool_tao: "poolTao",
  active_validators: "activeValidators",
  miner_utilization: "minerUtilization",
};

/** Fields that must be fractions in [0, 1]. */
const FRACTION_FIELDS: ReadonlySet<string> = new Set(["emissionShare", "minerUtilization"]);

function isSortKey(value: unknown): value is SortKey {
  return typeof value === "string" && (SORT_KEYS as readonly string[]).includes(value);
}

function assertMetrics(subnet: SubnetMetrics): void {
  const { netuid } = subnet;
  if (!Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`invalid netuid ${String(netuid)}`);
  }
  for (const field of Object.values(SORT_FIELDS)) {
    const value = subnet[field];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new RangeError(`subnet ${netuid} ${field} must be a finite non-negative number`);
    }
    if (FRACTION_FIELDS.has(field) && value > 1) {
      throw new RangeError(`subnet ${netuid} ${field} must be between 0 and 1`);
    }
  }
  if (!Number.isInteger(subnet.activeValidators)) {
    throw new RangeError(`subnet ${netuid} activeValidators must be an integer`);
  }
}

function readPageNumber(name: string, value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/**
 * Validate ranking options, filling in defaults.
 *
 * @throws RangeError for an unknown sort key or order, or invalid pagination.
 */
function resolveOptions(options: Args): Required<RankingOptions> {
  const { sortKey = "emission_share", order = "desc", offset, limit } = options;
  if (!isSortKey(sortKey)) {
    throw new RangeError(`sortKey must be one of ${SORT_KEYS.join(", ")}`);
  }
  if (order !== "asc" && order !== "desc") {
    throw new RangeError('order must be "asc" or "desc"');
  }
  return {
    sortKey,
    order,
    offset: readPageNumber("offset", offset, 0, 0, Number.MAX_SAFE_INTEGER),
    limit: readPageNumber("limit", limit, DEFAULT_PAGE_LIMIT, 1, MAX_PAGE_LIMIT),
  };
}

/**
 * Rank `subnets` by `sortKey` in `order`, breaking ties by ascending netuid,
 * and return the page starting at `offset` of at most `limit` subnets.
 *
 * @throws RangeError for duplicate or out-of-range netuids, negative or
 *   non-finite metrics, fractions above 1, or invalid options.
 */
export function rankSubnets(subnets: readonly SubnetMetrics[], options: RankingOptions = {}): SubnetRankingBoard {
  const { sortKey, order, offset, limit } = resolveOptions({ ...options });

  const seen = new Set<number>();
  for (const subnet of subnets) {
    assertMetrics(subnet);
    if (seen.has(subnet.netuid)) {
      throw new RangeError(`duplicate metrics for subnet ${subnet.netuid}`);
    }
    seen.add(subnet.netuid);
  }

  const field = SORT_FIELDS[sortKey];
  const direction = order === "asc" ? 1 : -1;
  const ranked = [...subnets]
    .sort((a, b) => (a[field] - b[field]) * direction || a.netuid - b.netuid)
    .map((subnet, index) => ({ rank: index + 1, ...subnet, value: subnet[field] }));
  const end = offset + limit;
  return {
    sortKey,
    order,
    total: ranked.length,
    offset,
    limit,
    nextOffset: end < ranked.length ? end : null,
    subnets: ranked.slice(offset, end),
  };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetRankingBoardToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: SUBNET_RANKING_BOARD_TOOL_NAME,
          description:
            "Read-only subnet ranking board: ranks subnets by emission share, alpha price, " +
            "pool TAO, active validators or miner utilization, paginated, ties broken by netuid.",
          inputSchema: {
            type: "object",
            properties: {
              sortKey: { type: "string", enum: [...SORT_KEYS], description: "Metric to rank by; defaults to emission_share" },
              order: { type: "string", enum: ["asc", "desc"], description: "Sort direction; defaults to desc" },
              offset: { type: "integer", minimum: 0, description: "Zero-based rank of the first subnet returned" },
              limit: {
                type: "integer",
                minimum: 1,
                maximum: MAX_PAGE_LIMIT,
                description: `Most subnets to return; defaults to ${DEFAULT_PAGE_LIMIT}`,
              },
            },
            required: [],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `tools/call` handler for `sn0_subnet_ranking_board`.
 *
 * The handler rejects any argument other than `sortKey`, `order`, `offset`
 * and `limit`, asks the guard to approve a non-mutating hub-level call, then
 * reads subnet metrics. Failures are thrown so `handleMcpRequest` reports them
 * as tool errors.
 */
export function buildSubnetRankingBoardTool(deps: SubnetRankingBoardDeps): Record<string, ToolHandler> {
  const { metrics, guard, now } = deps;
  const encoder = new TextEncoder();
  const allowed = new Set(["sortKey", "order", "offset", "limit"]);

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!allowed.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${SUBNET_RANKING_BOARD_QUALIFIED_NAME} is read-only`);
      }
    }
    const options = resolveOptions(args);
    const decision = guard.check({
      toolName: SUBNET_RANKING_BOARD_QUALIFIED_NAME,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return rankSubnets(metrics.subnetMetrics(), options);
  };

  return { [SUBNET_RANKING_BOARD_QUALIFIED_NAME]: handler };
}
