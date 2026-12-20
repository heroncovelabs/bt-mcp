/**
 * High-level read-only MCP tool `sn0_subnet_emission_rank`.
 *
 * Ranks subnets by their share of total network emission. Raw per-subnet
 * emission records come from an injected `SubnetEmissionRecordReader` and time
 * from an injected clock, so outputs are deterministic plain JSON values. Ties
 * are broken by ascending netuid, so the ranking is total.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_emission_rank`. */
export const SUBNET_EMISSION_RANK_TOOL_NAME = "subnet_emission_rank";
export const SUBNET_EMISSION_RANK_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, SUBNET_EMISSION_RANK_TOOL_NAME);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Most subnets returned in one call, keeping responses concise. */
export const MAX_RANK_LIMIT = 256;

/** Emission of one subnet, as read from chain state. */
export interface SubnetEmissionRecord {
  netuid: number;
  /** Emission flowing to the subnet (e.g. TAO per block); finite and non-negative. */
  emission: number;
}

/** Read-only view of per-subnet emission; implementations must not submit extrinsics. */
export interface SubnetEmissionRecordReader {
  /** Emission records of every registered subnet, in any order. */
  subnetEmissions(): readonly SubnetEmissionRecord[];
}

export interface SubnetEmissionRankDeps {
  records: SubnetEmissionRecordReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** One ranked subnet; `rank` is its 1-based position. */
export interface RankedSubnetEmission {
  rank: number;
  netuid: number;
  emission: number;
  /** `emission / totalEmission`, rounded to 6 decimals; 0 when the total is 0. */
  emissionShare: number;
}

export interface SubnetEmissionRanking {
  /** Sum of every record's emission, before any limit is applied. */
  totalEmission: number;
  /** Subnets ranked, before any limit is applied. */
  total: number;
  subnets: RankedSubnetEmission[];
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function assertRecord(record: SubnetEmissionRecord): void {
  const { netuid, emission } = record;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`invalid netuid ${String(netuid)}`);
  }
  if (typeof emission !== "number" || !Number.isFinite(emission) || emission < 0) {
    throw new RangeError(`subnet ${netuid} emission must be a finite non-negative number`);
  }
}

function readLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_RANK_LIMIT) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_RANK_LIMIT}`);
  }
  return value;
}

/**
 * Rank `records` by emission share, largest first, breaking ties by ascending
 * netuid. When `limit` is given only the top `limit` subnets are returned.
 *
 * @throws RangeError for duplicate or out-of-range netuids, negative or
 *   non-finite emission, or an invalid limit.
 */
export function rankSubnetEmissions(records: readonly SubnetEmissionRecord[], limit?: number): SubnetEmissionRanking {
  const maxEntries = readLimit(limit);
  const seen = new Set<number>();
  for (const record of records) {
    assertRecord(record);
    if (seen.has(record.netuid)) {
      throw new RangeError(`duplicate emission record for subnet ${record.netuid}`);
    }
    seen.add(record.netuid);
  }

  const totalEmission = records.reduce((sum, r) => sum + r.emission, 0);
  const ranked = [...records]
    .sort((a, b) => b.emission - a.emission || a.netuid - b.netuid)
    .slice(0, maxEntries)
    .map(({ netuid, emission }, index) => ({
      rank: index + 1,
      netuid,
      emission,
      emissionShare: totalEmission === 0 ? 0 : round6(emission / totalEmission),
    }));
  return { totalEmission, total: records.length, subnets: ranked };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetEmissionRankToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: SUBNET_EMISSION_RANK_TOOL_NAME,
          description:
            "Read-only subnet emission ranking: ranks subnets by their share of total network " +
            "emission, largest first, ties broken by netuid.",
          inputSchema: {
            type: "object",
            properties: {
              limit: {
                type: "integer",
                minimum: 1,
                maximum: MAX_RANK_LIMIT,
                description: "Most subnets to return; defaults to all",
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
 * Build the `tools/call` handler for `sn0_subnet_emission_rank`.
 *
 * The handler rejects any argument other than `limit`, asks the guard to
 * approve a non-mutating hub-level call, then reads emission records. Failures
 * are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetEmissionRankTool(deps: SubnetEmissionRankDeps): Record<string, ToolHandler> {
  const { records, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (key !== "limit") {
        throw new TypeError(`unknown argument "${key}"; ${SUBNET_EMISSION_RANK_QUALIFIED_NAME} is read-only`);
      }
    }
    const limit = readLimit(args.limit);
    const decision = guard.check({
      toolName: SUBNET_EMISSION_RANK_QUALIFIED_NAME,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return rankSubnetEmissions(records.subnetEmissions(), limit);
  };

  return { [SUBNET_EMISSION_RANK_QUALIFIED_NAME]: handler };
}
