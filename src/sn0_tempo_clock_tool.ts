/**
 * High-level read-only MCP tool `sn0_subnet_tempo_clock`.
 *
 * Tells a validator where a subnet stands in its tempo: how many blocks remain
 * until the next weight-commit epoch, roughly how long that is in wall-clock
 * time at 12 seconds per block, which phase of the commit window the block
 * falls in, and when a weight commit made now would be revealed. Tempo comes
 * from an injected `ChainReader` and time from an injected clock, so outputs
 * are deterministic plain JSON values.
 */

import { computeFinneyEpoch, MEV_MORTAL_ERA_PERIOD } from "./epoch_math.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID, type ReadOnlyToolDeps } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_tempo_clock`. */
export const TEMPO_CLOCK_TOOL_NAME = "subnet_tempo_clock";
export const TEMPO_CLOCK_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, TEMPO_CLOCK_TOOL_NAME);

/** Target Finney block time used for wall-clock estimates. */
export const SECONDS_PER_BLOCK = 12;
/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Largest block number representable on chain (u32). */
const MAX_BLOCK = 0xffff_ffff;
/** Default and largest number of epochs between a weight commit and its reveal. */
export const DEFAULT_REVEAL_PERIOD_EPOCHS = 1;
export const MAX_REVEAL_PERIOD_EPOCHS = 255;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid", "currentBlock", "revealPeriodEpochs"]);

/**
 * Phase of the commit window at a block:
 * - `epoch`: the block itself runs the subnet epoch;
 * - `closing`: the epoch is fewer than `MEV_MORTAL_ERA_PERIOD` blocks away, so a
 *   commit signed now may land after the boundary;
 * - `open`: a commit signed now lands well inside the current tempo.
 */
export type TempoPhaseName = "epoch" | "closing" | "open";

export interface TempoPhase {
  netuid: number;
  tempo: number;
  currentBlock: number;
  /** Epoch boundaries on the subnet's schedule up to and including `currentBlock`. */
  epochIndex: number;
  blocksSinceLastEpoch: number;
  /** Blocks until the next weight-commit epoch; 0 when `currentBlock` runs an epoch. */
  blocksRemaining: number;
  nextEpochBlock: number;
  /** `blocksRemaining` at `SECONDS_PER_BLOCK` seconds per block. */
  estimatedSecondsRemaining: number;
  phase: TempoPhaseName;
  revealPeriodEpochs: number;
  /** Epoch block at which a weight commit made at `currentBlock` is revealed. */
  revealBlock: number;
  blocksUntilReveal: number;
  estimatedSecondsUntilReveal: number;
}

export interface TempoClock extends TempoPhase {
  network: string;
  headBlock: number;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

function readInteger(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/**
 * Locate `currentBlock` within the tempo of subnet `netuid`, estimate the
 * wall-clock time to the next epoch and the reveal block of a commit made now.
 *
 * @throws RangeError for out-of-range blocks or netuids, tempo 0 (epochs
 *   disabled) and reveal periods below 1 epoch.
 */
export function computeTempoPhase(
  currentBlock: number,
  netuid: number,
  tempo: number,
  revealPeriodEpochs: number = DEFAULT_REVEAL_PERIOD_EPOCHS,
): TempoPhase {
  if (!Number.isInteger(revealPeriodEpochs) || revealPeriodEpochs < 1 || revealPeriodEpochs > MAX_REVEAL_PERIOD_EPOCHS) {
    throw new RangeError(
      `revealPeriodEpochs must be an integer between 1 and ${MAX_REVEAL_PERIOD_EPOCHS}, got ${revealPeriodEpochs}`,
    );
  }
  const epoch = computeFinneyEpoch(currentBlock, netuid, tempo);
  const blocksRemaining = epoch.blocksUntilNextEpoch;
  const revealBlock = epoch.nextEpochBlock + (revealPeriodEpochs - 1) * (tempo + 1);
  const blocksUntilReveal = revealBlock - currentBlock;

  return {
    netuid,
    tempo,
    currentBlock,
    epochIndex: epoch.epochIndex,
    blocksSinceLastEpoch: epoch.blocksSinceLastEpoch,
    blocksRemaining,
    nextEpochBlock: epoch.nextEpochBlock,
    estimatedSecondsRemaining: blocksRemaining * SECONDS_PER_BLOCK,
    phase: blocksRemaining === 0 ? "epoch" : blocksRemaining < MEV_MORTAL_ERA_PERIOD ? "closing" : "open",
    revealPeriodEpochs,
    revealBlock,
    blocksUntilReveal,
    estimatedSecondsUntilReveal: blocksUntilReveal * SECONDS_PER_BLOCK,
  };
}

function summarize(clock: Omit<TempoClock, "summary">): string {
  return (
    `SN${clock.netuid} at block #${clock.currentBlock} (${clock.network} head #${clock.headBlock}): ` +
    `${clock.phase} phase, ${clock.blocksRemaining} blocks (~${clock.estimatedSecondsRemaining}s) until epoch ` +
    `at #${clock.nextEpochBlock}; commits made now reveal at #${clock.revealBlock}`
  );
}

/**
 * Build the tempo clock of subnet `netuid` at `currentBlock`, defaulting to
 * the chain head block.
 *
 * Throws when the subnet does not exist or has epochs disabled (tempo 0).
 */
export function buildTempoClock(
  deps: Pick<ReadOnlyToolDeps, "chain">,
  netuid: number,
  currentBlock?: number,
  revealPeriodEpochs: number = DEFAULT_REVEAL_PERIOD_EPOCHS,
): TempoClock {
  const { network, blockNumber: headBlock } = deps.chain.chainStatus();
  const tempo = deps.chain.subnetTempo(netuid);
  if (tempo === undefined) {
    throw new Error(`subnet ${netuid} does not exist`);
  }
  if (tempo === 0) {
    throw new Error(`subnet ${netuid} has epochs disabled (tempo 0)`);
  }
  const clock = {
    network,
    headBlock,
    ...computeTempoPhase(currentBlock ?? headBlock, netuid, tempo, revealPeriodEpochs),
  };
  return { ...clock, summary: summarize(clock) };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function tempoClockToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: TEMPO_CLOCK_TOOL_NAME,
          description:
            "Read-only subnet tempo clock: blocks and estimated seconds (12s/block) until the next " +
            "weight-commit epoch, commit window phase and the reveal block of a commit made now.",
          inputSchema: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
              currentBlock: {
                type: "integer",
                minimum: 0,
                maximum: MAX_BLOCK,
                description: "Block to evaluate; defaults to the chain head",
              },
              revealPeriodEpochs: {
                type: "integer",
                minimum: 1,
                maximum: MAX_REVEAL_PERIOD_EPOCHS,
                default: DEFAULT_REVEAL_PERIOD_EPOCHS,
                description: "Epochs between a weight commit and its reveal",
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
 * Build the `sn0_subnet_tempo_clock` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler rejects unknown arguments, validates `netuid`, `currentBlock`
 * and `revealPeriodEpochs`, then asks the guard to approve a non-mutating call
 * before reading state. Failures are thrown so `handleMcpRequest` reports them
 * as tool errors.
 */
export function buildTempoClockTool(deps: ReadOnlyToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${TEMPO_CLOCK_QUALIFIED_NAME} is read-only`);
      }
    }
    const netuid = readInteger("netuid", args.netuid, 0, MAX_NETUID);
    const currentBlock =
      args.currentBlock === undefined ? undefined : readInteger("currentBlock", args.currentBlock, 0, MAX_BLOCK);
    const revealPeriodEpochs = readInteger(
      "revealPeriodEpochs",
      args.revealPeriodEpochs ?? DEFAULT_REVEAL_PERIOD_EPOCHS,
      1,
      MAX_REVEAL_PERIOD_EPOCHS,
    );
    const decision = guard.check({
      toolName: TEMPO_CLOCK_QUALIFIED_NAME,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return buildTempoClock(deps, netuid, currentBlock, revealPeriodEpochs);
  };

  return {
    definition: tempoClockToolDefinition(),
    handlers: { [TEMPO_CLOCK_QUALIFIED_NAME]: handler },
  };
}
