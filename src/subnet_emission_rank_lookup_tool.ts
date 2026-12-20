/**
 * Read-only `sn0_subnet_emission_rank_lookup` tool.
 *
 * Ranks subnets by emission share from an injected list of per-subnet emission
 * inputs, largest first with ties broken by ascending netuid, and optionally
 * looks up the rank of a single netuid. Inputs are never mutated and results
 * are fresh plain JSON values, so repeated calls are deterministic. Calls pass
 * the `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import {
  MAX_RANK_LIMIT,
  rankSubnetEmissions,
  type RankedSubnetEmission,
  type SubnetEmissionRecord,
} from "./subnet_emission_rank_tool.js";
import { HUB_NETUID } from "./tools.js";

const MAX_NETUID = 65_535;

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

export interface SubnetEmissionRankLookupInput {
  /** Emission of every subnet, in any order; netuids must be unique. */
  emissions: readonly SubnetEmissionRecord[];
  /** When set, only the rank record of this subnet is returned. */
  netuid?: number;
  /** When set, only the top `limit` rank records are returned. */
  limit?: number;
}

export interface SubnetEmissionRankLookupResult {
  /** Sum of every subnet's emission. */
  totalEmission: number;
  /** Subnets ranked, before any lookup or limit is applied. */
  total: number;
  /** Rank records, best first; empty when a looked-up netuid is unknown. */
  ranks: RankedSubnetEmission[];
}

export interface SubnetEmissionRankLookupToolDeps {
  /** Per-subnet emission inputs ranked on every call. */
  emissions: readonly SubnetEmissionRecord[];
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface SubnetEmissionRankLookupTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "subnet_emission_rank_lookup",
  description:
    "Rank subnets by share of total emission, largest first with ties broken by netuid, " +
    "or look up the rank of one netuid. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid to look up" },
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
};

/** Qualified MCP name of the tool: `sn0_subnet_emission_rank_lookup`. */
export const SUBNET_EMISSION_RANK_LOOKUP_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function assertNetuid(netuid: unknown): asserts netuid is number | undefined {
  if (netuid === undefined) return;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
}

/**
 * Rank `input.emissions` by emission share, largest first, breaking ties by
 * ascending netuid. Pure and deterministic: the input is not mutated and the
 * order of `emissions` does not affect the result.
 *
 * @throws RangeError for duplicate or out-of-range netuids, negative or
 *   non-finite emission, an invalid `netuid` or `limit`, or when both `netuid`
 *   and `limit` are given.
 */
export function rankSubnetEmission(input: SubnetEmissionRankLookupInput): SubnetEmissionRankLookupResult {
  const { emissions, netuid, limit } = input;
  assertNetuid(netuid);
  if (netuid !== undefined && limit !== undefined) {
    throw new RangeError("netuid and limit cannot be combined");
  }
  const ranking = rankSubnetEmissions(emissions, netuid === undefined ? limit : undefined);
  const ranks = netuid === undefined ? ranking.subnets : ranking.subnets.filter((r) => r.netuid === netuid);
  return { totalEmission: ranking.totalEmission, total: ranking.total, ranks };
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${SUBNET_EMISSION_RANK_LOOKUP_TOOL}" is read-only (argument "${key}")`,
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
 * approve a non-mutating call (scoped to the looked-up netuid, or the hub when
 * ranking every subnet), then ranks the injected emissions. Failures are thrown
 * so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetEmissionRankLookupTool(deps: SubnetEmissionRankLookupToolDeps): SubnetEmissionRankLookupTool {
  const { emissions, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): SubnetEmissionRankLookupResult => {
    assertReadOnlyArgs(args);
    const { netuid, limit } = args;
    assertNetuid(netuid);
    const decision = guard.check({
      toolName: SUBNET_EMISSION_RANK_LOOKUP_TOOL,
      netuid: netuid ?? HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return rankSubnetEmission({ emissions, netuid, limit: limit as number | undefined });
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [SUBNET_EMISSION_RANK_LOOKUP_TOOL]: handler } };
}
