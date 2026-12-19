/**
 * High-level read-only MCP tool `sn0_subnet_registration_cost`.
 *
 * Summarizes what it costs to register a UID on a subnet right now: the
 * current burn and its bounds, when the burn is next adjusted, how many blocks
 * remain in the current tempo, and how the burn moved across recent history.
 * Chain data comes from an injected `ChainReader`, registration state from an
 * injected Finney RPC snapshot reader and time from an injected clock. Rao
 * amounts are handled as `bigint` and emitted as decimal strings, so outputs
 * are exact, deterministic plain JSON values.
 */

import { computeFinneyEpoch } from "./epoch_math.js";
import { formatRaoToTao } from "./formatters.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID, type ReadOnlyToolDeps } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_registration_cost`. */
export const REGISTRATION_COST_TOOL_NAME = "subnet_registration_cost";
export const REGISTRATION_COST_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, REGISTRATION_COST_TOOL_NAME);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Default and largest number of most recent burn samples used for the trend. */
export const DEFAULT_HISTORY_LIMIT = 32;
export const MAX_HISTORY_LIMIT = 256;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid", "historyLimit"]);

/** Subnet burn observed at one block. */
export interface BurnSample {
  block: number;
  burnRao: bigint;
}

/** Registration state of one subnet as read from a Finney RPC snapshot. */
export interface RegistrationSnapshot {
  /** Current UID registration burn. */
  burnRao: bigint;
  minBurnRao: bigint;
  maxBurnRao: bigint;
  /** Blocks between burn adjustments; 0 disables adjustment. */
  adjustmentInterval: number;
  lastAdjustmentBlock: number;
  registrationsThisInterval: number;
  targetRegistrationsPerInterval: number;
  /** Historical burn samples, in any order. */
  burnHistory: readonly BurnSample[];
}

/** Read-only view of subnet registration snapshots. */
export interface RegistrationSnapshotReader {
  /** Registration snapshot of subnet `netuid`, or `undefined` when no data is available. */
  registrationSnapshot(netuid: number): RegistrationSnapshot | undefined;
}

export interface RegistrationCostToolDeps extends ReadOnlyToolDeps {
  registrations: RegistrationSnapshotReader;
}

/** Direction of the burn across the sampled history; `unknown` with fewer than two samples. */
export type BurnDirection = "rising" | "falling" | "flat" | "unknown";

export interface BurnTrend {
  samples: number;
  firstBlock: number | null;
  lastBlock: number | null;
  /** Rao amounts as decimal strings; `null` when there are no samples. */
  startBurnRao: string | null;
  endBurnRao: string | null;
  lowestBurnRao: string | null;
  highestBurnRao: string | null;
  /** `endBurnRao - startBurnRao`, or `null` with fewer than two samples. */
  changeRao: string | null;
  /** Change relative to the start burn, truncated to 2 decimals; `null` when undefined. */
  changePercent: number | null;
  direction: BurnDirection;
}

export interface RegistrationCost {
  network: string;
  headBlock: number;
  netuid: number;
  burnRao: string;
  burnTao: string;
  minBurnRao: string;
  maxBurnRao: string;
  adjustmentInterval: number;
  lastAdjustmentBlock: number;
  /** First block at which the burn may be adjusted again, or `null` when adjustment is disabled. */
  nextAdjustmentBlock: number | null;
  blocksUntilAdjustment: number | null;
  registrationsThisInterval: number;
  targetRegistrationsPerInterval: number;
  tempo: number;
  /** Blocks until the subnet's next epoch, or `null` when tempo 0 disables epochs. */
  tempoBlocksRemaining: number | null;
  nextEpochBlock: number | null;
  trend: BurnTrend;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

type Args = Record<string, unknown>;

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function readHistoryLimit(args: Args): number {
  const { historyLimit = DEFAULT_HISTORY_LIMIT } = args;
  if (
    typeof historyLimit !== "number" ||
    !Number.isInteger(historyLimit) ||
    historyLimit < 1 ||
    historyLimit > MAX_HISTORY_LIMIT
  ) {
    throw new RangeError(`historyLimit must be an integer between 1 and ${MAX_HISTORY_LIMIT}`);
  }
  return historyLimit;
}

function assertBlock(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${value}`);
  }
}

function assertRao(name: string, value: bigint): void {
  if (typeof value !== "bigint" || value < 0n) {
    throw new RangeError(`${name} must be a non-negative bigint rao amount`);
  }
}

/**
 * Summarize the burn trend of `history`, ordered by ascending block.
 *
 * The percentage change is computed with integer arithmetic and truncated
 * toward zero to 2 decimals; it is `null` when the start burn is 0.
 *
 * @throws RangeError for negative or non-integer blocks, negative burns, or
 *   two samples at the same block.
 */
export function computeBurnTrend(history: readonly BurnSample[]): BurnTrend {
  history.forEach((sample, i) => {
    assertBlock(`burnHistory[${i}].block`, sample.block);
    assertRao(`burnHistory[${i}].burnRao`, sample.burnRao);
  });
  const sorted = [...history].sort((a, b) => a.block - b.block);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].block === sorted[i - 1].block) {
      throw new RangeError(`burnHistory has more than one sample at block ${sorted[i].block}`);
    }
  }

  const first = sorted.at(0);
  const last = sorted.at(-1);
  if (first === undefined || last === undefined) {
    return {
      samples: 0,
      firstBlock: null,
      lastBlock: null,
      startBurnRao: null,
      endBurnRao: null,
      lowestBurnRao: null,
      highestBurnRao: null,
      changeRao: null,
      changePercent: null,
      direction: "unknown",
    };
  }

  let lowest = first.burnRao;
  let highest = first.burnRao;
  for (const { burnRao } of sorted) {
    if (burnRao < lowest) lowest = burnRao;
    if (burnRao > highest) highest = burnRao;
  }
  const change = sorted.length < 2 ? null : last.burnRao - first.burnRao;
  const changePercent =
    change === null || first.burnRao === 0n ? null : Number((change * 10_000n) / first.burnRao) / 100;

  return {
    samples: sorted.length,
    firstBlock: first.block,
    lastBlock: last.block,
    startBurnRao: first.burnRao.toString(),
    endBurnRao: last.burnRao.toString(),
    lowestBurnRao: lowest.toString(),
    highestBurnRao: highest.toString(),
    changeRao: change === null ? null : change.toString(),
    changePercent,
    direction: change === null ? "unknown" : change > 0n ? "rising" : change < 0n ? "falling" : "flat",
  };
}

function validateSnapshot(netuid: number, snapshot: RegistrationSnapshot, headBlock: number): void {
  assertRao("burnRao", snapshot.burnRao);
  assertRao("minBurnRao", snapshot.minBurnRao);
  assertRao("maxBurnRao", snapshot.maxBurnRao);
  if (snapshot.minBurnRao > snapshot.maxBurnRao) {
    throw new RangeError(`minBurnRao of subnet ${netuid} exceeds its maxBurnRao`);
  }
  assertBlock("adjustmentInterval", snapshot.adjustmentInterval);
  assertBlock("lastAdjustmentBlock", snapshot.lastAdjustmentBlock);
  assertBlock("registrationsThisInterval", snapshot.registrationsThisInterval);
  assertBlock("targetRegistrationsPerInterval", snapshot.targetRegistrationsPerInterval);
  if (snapshot.lastAdjustmentBlock > headBlock) {
    throw new RangeError(`lastAdjustmentBlock of subnet ${netuid} is after head block ${headBlock}`);
  }
  for (const sample of snapshot.burnHistory) {
    if (sample.block > headBlock) {
      throw new RangeError(`burnHistory of subnet ${netuid} has a sample after head block ${headBlock}`);
    }
  }
}

function summarize(cost: Omit<RegistrationCost, "summary">): string {
  const adjustment =
    cost.blocksUntilAdjustment === null ? "burn adjustment disabled" : `adjusts in ${cost.blocksUntilAdjustment} blocks`;
  const tempo = cost.tempoBlocksRemaining === null ? "epochs disabled" : `${cost.tempoBlocksRemaining} blocks left in tempo`;
  const { trend } = cost;
  const trendText =
    trend.direction === "unknown"
      ? "trend unknown"
      : `trend ${trend.direction} over ${trend.samples} samples` +
        (trend.changePercent === null ? "" : ` (${trend.changePercent > 0 ? "+" : ""}${trend.changePercent}%)`);
  return (
    `SN${cost.netuid} registration burn ${cost.burnTao} TAO at ${cost.network} block #${cost.headBlock}: ` +
    `${adjustment}, ${cost.registrationsThisInterval}/${cost.targetRegistrationsPerInterval} registrations ` +
    `this interval, ${tempo}; ${trendText}`
  );
}

/**
 * Summarize the UID registration cost of subnet `netuid` at the current head
 * block, using the `historyLimit` most recent burn samples for the trend.
 *
 * Throws when the subnet does not exist, has no registration snapshot, or the
 * snapshot holds invalid values.
 */
export function buildRegistrationCost(
  deps: Pick<RegistrationCostToolDeps, "chain" | "registrations">,
  netuid: number,
  historyLimit: number = DEFAULT_HISTORY_LIMIT,
): RegistrationCost {
  const { chain, registrations } = deps;
  const { network, blockNumber: headBlock } = chain.chainStatus();
  const tempo = chain.subnetTempo(netuid);
  if (tempo === undefined) {
    throw new Error(`subnet ${netuid} does not exist`);
  }
  const snapshot = registrations.registrationSnapshot(netuid);
  if (snapshot === undefined) {
    throw new Error(`no registration snapshot for subnet ${netuid}`);
  }
  validateSnapshot(netuid, snapshot, headBlock);

  const epoch = tempo === 0 ? null : computeFinneyEpoch(headBlock, netuid, tempo);
  const nextAdjustmentBlock =
    snapshot.adjustmentInterval === 0 ? null : snapshot.lastAdjustmentBlock + snapshot.adjustmentInterval;
  const recent = [...snapshot.burnHistory].sort((a, b) => a.block - b.block).slice(-historyLimit);

  const cost = {
    network,
    headBlock,
    netuid,
    burnRao: snapshot.burnRao.toString(),
    burnTao: formatRaoToTao(snapshot.burnRao),
    minBurnRao: snapshot.minBurnRao.toString(),
    maxBurnRao: snapshot.maxBurnRao.toString(),
    adjustmentInterval: snapshot.adjustmentInterval,
    lastAdjustmentBlock: snapshot.lastAdjustmentBlock,
    nextAdjustmentBlock,
    blocksUntilAdjustment: nextAdjustmentBlock === null ? null : Math.max(0, nextAdjustmentBlock - headBlock),
    registrationsThisInterval: snapshot.registrationsThisInterval,
    targetRegistrationsPerInterval: snapshot.targetRegistrationsPerInterval,
    tempo,
    tempoBlocksRemaining: epoch?.blocksUntilNextEpoch ?? null,
    nextEpochBlock: epoch?.nextEpochBlock ?? null,
    trend: computeBurnTrend(recent),
  };
  return { ...cost, summary: summarize(cost) };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function registrationCostToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: REGISTRATION_COST_TOOL_NAME,
          description:
            "Read-only subnet UID registration cost: current burn and bounds, next burn adjustment, " +
            "blocks remaining in the tempo and the historical burn trend.",
          inputSchema: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
              historyLimit: {
                type: "integer",
                minimum: 1,
                maximum: MAX_HISTORY_LIMIT,
                default: DEFAULT_HISTORY_LIMIT,
                description: "Most recent burn samples to include in the trend",
              },
            },
            required: ["netuid"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `sn0_subnet_registration_cost` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler rejects unknown arguments, validates `netuid` and
 * `historyLimit`, then asks the guard to approve a non-mutating call before
 * reading state. Failures are thrown so `handleMcpRequest` reports them as
 * tool errors.
 */
export function buildRegistrationCostTool(deps: RegistrationCostToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${REGISTRATION_COST_QUALIFIED_NAME} is read-only`);
      }
    }
    const netuid = readNetuid(args);
    const historyLimit = readHistoryLimit(args);
    const decision = guard.check({
      toolName: REGISTRATION_COST_QUALIFIED_NAME,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return buildRegistrationCost(deps, netuid, historyLimit);
  };

  return {
    definition: registrationCostToolDefinition(),
    handlers: { [REGISTRATION_COST_QUALIFIED_NAME]: handler },
  };
}
