/**
 * High-level read-only MCP tool `sn0_compare_subnets`.
 *
 * Compares several subnets side by side at the current head block: tempo,
 * validator density, active neurons and epoch timing, plus per-metric rankings
 * so an agent can pick out the fastest, densest or most active subnet from a
 * single call. Chain data comes from an injected `ChainReader` and time from
 * an injected clock, so outputs are deterministic plain JSON values.
 */

import { computeFinneyEpoch } from "./epoch_math.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID, type ChainReader, type ReadOnlyToolDeps } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_compare_subnets`. */
export const SUBNET_COMPARE_TOOL_NAME = "compare_subnets";
export const SUBNET_COMPARE_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, SUBNET_COMPARE_TOOL_NAME);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Fewest subnets a comparison needs. */
export const MIN_COMPARE_SUBNETS = 2;
/** Most subnets compared in one call, keeping responses concise. */
export const MAX_COMPARE_SUBNETS = 16;

/** Metrics of one subnet at the head block. */
export interface SubnetComparisonEntry {
  netuid: number;
  tempo: number;
  /** Blocks between consecutive epochs (`tempo + 1`), or `null` when tempo 0 disables epochs. */
  epochLengthBlocks: number | null;
  /** Blocks until the next epoch block, or `null` when epochs are disabled. */
  blocksUntilNextEpoch: number | null;
  nextEpochBlock: number | null;
  lastEpochBlock: number | null;
  neuronCount: number;
  activeNeurons: number;
  /** Share of neurons that are active, rounded to 6 decimals; 0 for an empty metagraph. */
  activeNeuronRatio: number;
  /** Neurons holding a validator permit. */
  permittedValidators: number;
  activeValidators: number;
  /** Share of neurons holding a validator permit, rounded to 6 decimals; 0 for an empty metagraph. */
  validatorDensity: number;
}

/** Netuids ordered best-first per metric; ties are broken by ascending netuid. */
export interface SubnetComparisonRankings {
  /** Shortest tempo first; tempo 0 (epochs disabled) last. */
  tempo: number[];
  /** Highest validator density first. */
  validatorDensity: number[];
  /** Most active neurons first. */
  activeNeurons: number[];
  /** Soonest next epoch first; subnets with epochs disabled last. */
  nextEpoch: number[];
}

export interface SubnetComparison {
  network: string;
  headBlock: number;
  /** Subnets in the order requested. */
  subnets: SubnetComparisonEntry[];
  rankings: SubnetComparisonRankings;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

type Args = Record<string, unknown>;

function readNetuids(args: Args): number[] {
  const { netuids } = args;
  if (!Array.isArray(netuids) || netuids.length < MIN_COMPARE_SUBNETS || netuids.length > MAX_COMPARE_SUBNETS) {
    throw new RangeError(
      `netuids must be an array of ${MIN_COMPARE_SUBNETS} to ${MAX_COMPARE_SUBNETS} subnet netuids`,
    );
  }
  for (const netuid of netuids) {
    if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
      throw new RangeError(`netuids must contain integers between 0 and ${MAX_NETUID}`);
    }
  }
  if (new Set(netuids).size !== netuids.length) {
    throw new RangeError("netuids must not contain duplicates");
  }
  return netuids as number[];
}

function roundRatio(ratio: number): number {
  return Math.round(ratio * 1e6) / 1e6;
}

function describeEntry(chain: ChainReader, netuid: number, headBlock: number): SubnetComparisonEntry {
  const tempo = chain.subnetTempo(netuid);
  const neurons = chain.metagraph(netuid);
  if (tempo === undefined || neurons === undefined) {
    throw new Error(`subnet ${netuid} does not exist`);
  }
  const epoch = tempo === 0 ? null : computeFinneyEpoch(headBlock, netuid, tempo);
  const neuronCount = neurons.length;
  const activeNeurons = neurons.filter((n) => n.active).length;
  const validators = neurons.filter((n) => n.validatorPermit);

  return {
    netuid,
    tempo,
    epochLengthBlocks: tempo === 0 ? null : tempo + 1,
    blocksUntilNextEpoch: epoch?.blocksUntilNextEpoch ?? null,
    nextEpochBlock: epoch?.nextEpochBlock ?? null,
    lastEpochBlock: epoch?.lastEpochBlock ?? null,
    neuronCount,
    activeNeurons,
    activeNeuronRatio: neuronCount === 0 ? 0 : roundRatio(activeNeurons / neuronCount),
    permittedValidators: validators.length,
    activeValidators: validators.filter((n) => n.active).length,
    validatorDensity: neuronCount === 0 ? 0 : roundRatio(validators.length / neuronCount),
  };
}

/** Netuids sorted by `key` ascending, `null` keys last, ties by ascending netuid. */
function rankBy(entries: readonly SubnetComparisonEntry[], key: (e: SubnetComparisonEntry) => number | null): number[] {
  return [...entries]
    .sort((a, b) => {
      const ka = key(a);
      const kb = key(b);
      if (ka === null || kb === null) {
        return ka === kb ? a.netuid - b.netuid : ka === null ? 1 : -1;
      }
      return ka - kb || a.netuid - b.netuid;
    })
    .map((e) => e.netuid);
}

function summarize(network: string, headBlock: number, rankings: SubnetComparisonRankings): string {
  const [soonest] = rankings.nextEpoch;
  return (
    `Compared ${rankings.tempo.length} subnets at ${network} block #${headBlock}: ` +
    `fastest tempo SN${rankings.tempo[0]}, densest validators SN${rankings.validatorDensity[0]}, ` +
    `most active neurons SN${rankings.activeNeurons[0]}, next epoch SN${soonest}`
  );
}

/**
 * Compare subnets `netuids` at the current head block.
 *
 * Throws when any subnet does not exist. Entries keep the requested order;
 * rankings order netuids best-first per metric.
 */
export function buildSubnetComparison(chain: ChainReader, netuids: readonly number[]): SubnetComparison {
  const { network, blockNumber: headBlock } = chain.chainStatus();
  const subnets = netuids.map((netuid) => describeEntry(chain, netuid, headBlock));
  const rankings: SubnetComparisonRankings = {
    tempo: rankBy(subnets, (e) => (e.tempo === 0 ? null : e.tempo)),
    validatorDensity: rankBy(subnets, (e) => -e.validatorDensity),
    activeNeurons: rankBy(subnets, (e) => -e.activeNeurons),
    nextEpoch: rankBy(subnets, (e) => e.blocksUntilNextEpoch),
  };
  return { network, headBlock, subnets, rankings, summary: summarize(network, headBlock, rankings) };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetCompareToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: SUBNET_COMPARE_TOOL_NAME,
          description:
            "Read-only side-by-side comparison of subnets: tempo, validator density, " +
            "active neurons and epoch timing, with per-metric rankings.",
          inputSchema: {
            type: "object",
            properties: {
              netuids: {
                type: "array",
                items: { type: "integer", minimum: 0, maximum: MAX_NETUID },
                minItems: MIN_COMPARE_SUBNETS,
                maxItems: MAX_COMPARE_SUBNETS,
                uniqueItems: true,
                description: "Netuids of the subnets to compare",
              },
            },
            required: ["netuids"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `tools/call` handler for `sn0_compare_subnets`.
 *
 * The handler rejects any argument other than `netuids`, then asks the guard
 * to approve a non-mutating call for each requested netuid (so allow-lists
 * apply to every subnet compared) before reading chain state. Failures are
 * thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetCompareToolHandler(deps: ReadOnlyToolDeps): Record<string, ToolHandler> {
  const { chain, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (key !== "netuids") {
        throw new TypeError(`unknown argument "${key}"; ${SUBNET_COMPARE_QUALIFIED_NAME} is read-only`);
      }
    }
    const netuids = readNetuids(args);
    const payloadBytes = encoder.encode(JSON.stringify(args)).length;
    for (const netuid of netuids) {
      const decision = guard.check({
        toolName: SUBNET_COMPARE_QUALIFIED_NAME,
        netuid,
        mutatesState: false,
        payloadBytes,
        timestampMs: now(),
      });
      if (!decision.allowed) {
        throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
      }
    }
    return buildSubnetComparison(chain, netuids);
  };

  return { [SUBNET_COMPARE_QUALIFIED_NAME]: handler };
}
