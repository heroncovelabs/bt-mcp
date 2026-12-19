/**
 * High-level read-only MCP tool `sn0_subnet_emission_watch`.
 *
 * Watches one or more subnets at the current head block: tempo, progress
 * through the current epoch, and how each subnet's share of network emission
 * moved over the last epoch. Chain data comes from an injected `ChainReader`,
 * emission shares from an injected `EmissionShareReader` and time from an
 * injected clock, so outputs are deterministic plain JSON values.
 */

import { computeFinneyEpoch } from "./epoch_math.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID, type ChainReader, type ReadOnlyToolDeps } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_emission_watch`. */
export const SUBNET_EMISSION_WATCH_TOOL_NAME = "subnet_emission_watch";
export const SUBNET_EMISSION_WATCH_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, SUBNET_EMISSION_WATCH_TOOL_NAME);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Most subnets watched in one call, keeping responses concise. */
export const MAX_WATCH_SUBNETS = 16;

/** Read-only view of historical subnet emission shares. */
export interface EmissionShareReader {
  /**
   * Share of total network emission (between 0 and 1) flowing to subnet
   * `netuid` at `block`, or `undefined` when no data is available.
   */
  emissionShare(netuid: number, block: number): number | undefined;
}

export interface SubnetEmissionWatchDeps extends ReadOnlyToolDeps {
  emissions: EmissionShareReader;
}

/** Direction of an emission share change; `unknown` when no baseline exists. */
export type EmissionTrend = "up" | "down" | "flat" | "unknown";

/** Tempo, epoch progress and emission movement of one subnet. */
export interface SubnetEmissionWatchEntry {
  netuid: number;
  tempo: number;
  /** Blocks between consecutive epochs (`tempo + 1`), or `null` when tempo 0 disables epochs. */
  epochLengthBlocks: number | null;
  epochIndex: number | null;
  blocksSinceLastEpoch: number | null;
  blocksUntilNextEpoch: number | null;
  nextEpochBlock: number | null;
  /** Fraction of the current epoch elapsed, rounded to 6 decimals; `null` when epochs are disabled. */
  epochProgress: number | null;
  /** Emission share at the head block, rounded to 6 decimals; `null` when unknown. */
  emissionShare: number | null;
  /** Block one epoch before the head the delta is measured against, or `null` when there is none. */
  baselineBlock: number | null;
  /** Emission share at `baselineBlock`, rounded to 6 decimals; `null` when unknown. */
  baselineEmissionShare: number | null;
  /** `emissionShare - baselineEmissionShare`, rounded to 6 decimals; `null` when either is unknown. */
  emissionShareDelta: number | null;
  trend: EmissionTrend;
}

export interface SubnetEmissionWatch {
  network: string;
  headBlock: number;
  /** Subnets in the order requested. */
  subnets: SubnetEmissionWatchEntry[];
  /** Sum of the known head emission shares, rounded to 6 decimals. */
  totalEmissionShare: number;
  /** Netuid with the largest absolute share delta (ties by ascending netuid), or `null` when none moved. */
  biggestMover: number | null;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

type Args = Record<string, unknown>;

function readNetuids(args: Args): number[] {
  const { netuids } = args;
  if (!Array.isArray(netuids) || netuids.length < 1 || netuids.length > MAX_WATCH_SUBNETS) {
    throw new RangeError(`netuids must be an array of 1 to ${MAX_WATCH_SUBNETS} subnet netuids`);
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

function round6(value: number): number {
  // `|| 0` normalizes -0 so deltas serialize and compare as plain 0.
  return Math.round(value * 1e6) / 1e6 || 0;
}

function readShare(emissions: EmissionShareReader, netuid: number, block: number): number | null {
  const share = emissions.emissionShare(netuid, block);
  if (share === undefined) return null;
  if (!Number.isFinite(share) || share < 0 || share > 1) {
    throw new RangeError(`emission share of subnet ${netuid} at block ${block} must be between 0 and 1`);
  }
  return share;
}

function trendOf(delta: number | null): EmissionTrend {
  if (delta === null) return "unknown";
  return delta > 0 ? "up" : delta < 0 ? "down" : "flat";
}

function describeEntry(
  chain: ChainReader,
  emissions: EmissionShareReader,
  netuid: number,
  headBlock: number,
): SubnetEmissionWatchEntry {
  const tempo = chain.subnetTempo(netuid);
  if (tempo === undefined) {
    throw new Error(`subnet ${netuid} does not exist`);
  }
  const epoch = tempo === 0 ? null : computeFinneyEpoch(headBlock, netuid, tempo);
  const epochLengthBlocks = tempo === 0 ? null : tempo + 1;
  const baselineBlock =
    epochLengthBlocks !== null && headBlock >= epochLengthBlocks ? headBlock - epochLengthBlocks : null;

  const share = readShare(emissions, netuid, headBlock);
  const baseline = baselineBlock === null ? null : readShare(emissions, netuid, baselineBlock);
  const delta = share === null || baseline === null ? null : round6(share - baseline);

  return {
    netuid,
    tempo,
    epochLengthBlocks,
    epochIndex: epoch?.epochIndex ?? null,
    blocksSinceLastEpoch: epoch?.blocksSinceLastEpoch ?? null,
    blocksUntilNextEpoch: epoch?.blocksUntilNextEpoch ?? null,
    nextEpochBlock: epoch?.nextEpochBlock ?? null,
    epochProgress: epoch && epochLengthBlocks ? round6(epoch.blocksSinceLastEpoch / epochLengthBlocks) : null,
    emissionShare: share === null ? null : round6(share),
    baselineBlock,
    baselineEmissionShare: baseline === null ? null : round6(baseline),
    emissionShareDelta: delta,
    trend: trendOf(delta),
  };
}

function findBiggestMover(entries: readonly SubnetEmissionWatchEntry[]): number | null {
  let best: SubnetEmissionWatchEntry | null = null;
  for (const entry of entries) {
    const magnitude = Math.abs(entry.emissionShareDelta ?? 0);
    if (magnitude === 0) continue;
    const bestMagnitude = Math.abs(best?.emissionShareDelta ?? 0);
    if (best === null || magnitude > bestMagnitude || (magnitude === bestMagnitude && entry.netuid < best.netuid)) {
      best = entry;
    }
  }
  return best?.netuid ?? null;
}

function formatDelta(delta: number): string {
  return `${delta > 0 ? "+" : ""}${delta}`;
}

function summarize(watch: Omit<SubnetEmissionWatch, "summary">): string {
  const counts = { up: 0, down: 0, flat: 0, unknown: 0 };
  for (const entry of watch.subnets) counts[entry.trend] += 1;
  const mover = watch.subnets.find((e) => e.netuid === watch.biggestMover);
  const moverText = mover ? `biggest mover SN${mover.netuid} (${formatDelta(mover.emissionShareDelta ?? 0)})` : "no movers";
  return (
    `Watched ${watch.subnets.length} subnets at ${watch.network} block #${watch.headBlock}: ` +
    `total emission share ${watch.totalEmissionShare}, ` +
    `${counts.up} up, ${counts.down} down, ${counts.flat} flat, ${counts.unknown} unknown; ${moverText}`
  );
}

/**
 * Summarize tempo, epoch progress and emission share deltas of subnets
 * `netuids` at the current head block.
 *
 * Deltas compare the head block against the block one epoch earlier; they are
 * `null` when tempo 0 disables epochs, the chain is younger than one epoch, or
 * either share is unknown. Throws when any subnet does not exist or a reported
 * share lies outside [0, 1].
 */
export function buildSubnetEmissionWatch(
  chain: ChainReader,
  emissions: EmissionShareReader,
  netuids: readonly number[],
): SubnetEmissionWatch {
  const { network, blockNumber: headBlock } = chain.chainStatus();
  const subnets = netuids.map((netuid) => describeEntry(chain, emissions, netuid, headBlock));
  const totalEmissionShare = round6(subnets.reduce((sum, e) => sum + (e.emissionShare ?? 0), 0));
  const watch = { network, headBlock, subnets, totalEmissionShare, biggestMover: findBiggestMover(subnets) };
  return { ...watch, summary: summarize(watch) };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetEmissionWatchToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: SUBNET_EMISSION_WATCH_TOOL_NAME,
          description:
            "Read-only subnet emission watch: tempo, epoch progress and the change in each " +
            "subnet's share of network emission over the last epoch.",
          inputSchema: {
            type: "object",
            properties: {
              netuids: {
                type: "array",
                items: { type: "integer", minimum: 0, maximum: MAX_NETUID },
                minItems: 1,
                maxItems: MAX_WATCH_SUBNETS,
                uniqueItems: true,
                description: "Netuids of the subnets to watch",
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
 * Build the `tools/call` handler for `sn0_subnet_emission_watch`.
 *
 * The handler rejects any argument other than `netuids`, then asks the guard
 * to approve a non-mutating call for each requested netuid before reading
 * state. Failures are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetEmissionWatchToolHandler(deps: SubnetEmissionWatchDeps): Record<string, ToolHandler> {
  const { chain, emissions, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (key !== "netuids") {
        throw new TypeError(`unknown argument "${key}"; ${SUBNET_EMISSION_WATCH_QUALIFIED_NAME} is read-only`);
      }
    }
    const netuids = readNetuids(args);
    const payloadBytes = encoder.encode(JSON.stringify(args)).length;
    for (const netuid of netuids) {
      const decision = guard.check({
        toolName: SUBNET_EMISSION_WATCH_QUALIFIED_NAME,
        netuid,
        mutatesState: false,
        payloadBytes,
        timestampMs: now(),
      });
      if (!decision.allowed) {
        throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
      }
    }
    return buildSubnetEmissionWatch(chain, emissions, netuids);
  };

  return { [SUBNET_EMISSION_WATCH_QUALIFIED_NAME]: handler };
}
