/**
 * Strictly read-only MCP tool `epoch_tempo_countdown`.
 *
 * Computes how many blocks remain until the next epoch boundary of a subnet
 * with an injected tempo and how long that is in wall-clock time at
 * `asOf.secondsPerBlock` seconds per block. All state (block height, tempo,
 * network name and seconds per block) is injected, so every output is a
 * deterministic plain JSON value. The tool never signs or submits extrinsics.
 */

import { computeFinneyEpoch } from "./epoch_math.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified in `buildEpochTempoCountdownTool` under the hub netuid. */
export const EPOCH_TEMPO_COUNTDOWN_TOOL_NAME = "epoch_tempo_countdown";

/** Finite seconds-per-block estimate. */
export const DEFAULT_SECONDS_PER_BLOCK = 12;

const MAX_BLOCK = 0xffff_ffff;
const MAX_NETUID = 65_535;
const MAX_TEMPO = 65_535;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid", "block", "tempo", "secondsPerBlock"]);

/** Arguments that would indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "sign",
  "signature",
  "stake",
  "submit",
  "transfer",
  "unstake",
];

/** Injected chain/tempo state the countdown is computed from. */
export interface EpochTempoState {
  /** Subnet identifier (u16). */
  netuid: number;
  /** Current block height (u32). */
  block: number;
  /** Subnet tempo in blocks; must be a positive integer (tempo 0 disables epochs). */
  tempo: number;
  /** Optional network label echoed in the result. */
  network?: string;
}

/** Injected time estimate parameters. */
export interface EpochTempoAsOf {
  /** Estimated seconds per block; defaults to `DEFAULT_SECONDS_PER_BLOCK`. */
  secondsPerBlock?: number;
}

/** Deterministic epoch countdown for one subnet at one block. */
export interface EpochTempoCountdown {
  netuid: number;
  /** Current block height when known. */
  block: number;
  tempo: number;
  secondsPerBlock: number;
  /** Epoch boundaries on the subnet's schedule up to and including `block`. */
  epochIndex: number;
  /** Blocks since the most recent epoch block; 0 when `block` runs an epoch. */
  blocksSinceLastEpoch: number;
  /** Remaining blocks until the next epoch boundary; 0 when `block` runs an epoch. */
  blocksRemaining: number;
  /** Most recent epoch block at or before `block`, or null before the first one. */
  lastEpochBlock: number | null;
  /** Next epoch block at or after `block`. */
  nextEpochBlock: number;
  /** `blocksRemaining * secondsPerBlock`. */
  estimatedSecondsRemaining: number;
  /** True when `block` itself runs the epoch (countdown is zero). */
  isEpochBlock: boolean;
  /** Human-readable one-line summary. */
  summary: string;
}

const TOOL: SubnetTool = {
  name: EPOCH_TEMPO_COUNTDOWN_TOOL_NAME,
  description:
    "Strictly read-only epoch countdown: remaining blocks and estimated seconds until the next epoch " +
    "boundary from injected block height and tempo parameters. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
      block: {
        type: "integer",
        minimum: 0,
        maximum: MAX_BLOCK,
        description: "Block height to evaluate; defaults to the injected current block",
      },
      tempo: {
        type: "integer",
        minimum: 1,
        maximum: MAX_TEMPO,
        description: "Subnet tempo in blocks; defaults to the injected tempo",
      },
      secondsPerBlock: {
        type: "number",
        exclusiveMinimum: 0,
        description: "Estimated seconds per block; defaults to the injected value or 12",
      },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Registry entry for the tool, qualified under the hub netuid. */
export function epochTempoCountdownToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    { netuid: HUB_NETUID, tools: [{ ...TOOL, inputSchema: { ...TOOL.inputSchema } }] },
  ]);
  return definition;
}

export const EPOCH_TEMPO_COUNTDOWN_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function assertInteger(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, got ${String(value)}`);
  }
  return value;
}

function assertSecondsPerBlock(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`secondsPerBlock must be a positive finite number, got ${String(value)}`);
  }
  return value;
}

interface ResolvedState {
  netuid: number;
  block: number;
  tempo: number;
  secondsPerBlock: number;
  network: string | undefined;
}

function resolveState(state: EpochTempoState, asOf: EpochTempoAsOf = {}): ResolvedState {
  if (state === null || typeof state !== "object") {
    throw new TypeError("state must be an object");
  }
  const netuid = assertInteger("netuid", state.netuid, 0, MAX_NETUID);
  const tempo = assertInteger("tempo", state.tempo, 1, MAX_TEMPO);
  const block = assertInteger("block", state.block, 0, MAX_BLOCK);
  const secondsPerBlock = assertSecondsPerBlock(asOf.secondsPerBlock ?? DEFAULT_SECONDS_PER_BLOCK);
  return { netuid, block, tempo, secondsPerBlock, network: state.network };
}

function summarize(c: Omit<EpochTempoCountdown, "summary">, network: string | undefined): string {
  const prefix = network === undefined ? `SN${c.netuid}` : `SN${c.netuid} (${network})`;
  if (c.isEpochBlock) {
    return `${prefix} at block #${c.block}: epoch block (0 blocks remaining, next epoch #${c.nextEpochBlock})`;
  }
  return (
    `${prefix} at block #${c.block}: ${c.blocksRemaining} blocks (~${c.estimatedSecondsRemaining}s at ` +
    `${c.secondsPerBlock}s/block) until epoch at #${c.nextEpochBlock}`
  );
}

/**
 * Compute the epoch countdown for `state` at `asOf`.
 *
 * @throws RangeError when `block` is not a u32 integer, `netuid` is not a u16
 *   integer, `tempo` is below 1 (tempo 0 disables epochs), or `secondsPerBlock`
 *   is not a positive finite number.
 */
export function computeEpochTempoCountdown(
  state: EpochTempoState,
  asOf: EpochTempoAsOf = {},
): EpochTempoCountdown {
  const { netuid, block, tempo, secondsPerBlock, network } = resolveState(state, asOf);
  const epoch = computeFinneyEpoch(block, netuid, tempo);
  const countdown = {
    netuid,
    block,
    tempo,
    secondsPerBlock,
    epochIndex: epoch.epochIndex,
    blocksSinceLastEpoch: epoch.blocksSinceLastEpoch,
    blocksRemaining: epoch.blocksUntilNextEpoch,
    lastEpochBlock: epoch.lastEpochBlock,
    nextEpochBlock: epoch.nextEpochBlock,
    estimatedSecondsRemaining: epoch.blocksUntilNextEpoch * secondsPerBlock,
    isEpochBlock: epoch.blocksUntilNextEpoch === 0,
  };
  return { ...countdown, summary: summarize(countdown, network) };
}

export interface EpochTempoCountdownToolDeps {
  /** Injected state used for every tools/call. */
  state: EpochTempoState;
  guard: CallGuard;
  /** Inject the estimated seconds per block for every tools/call. */
  asOf?: EpochTempoAsOf;
  /** Injected clock used for guard rate limiting. */
  now: () => number;
}

/**
 * Build the `sn0_epoch_tempo_countdown` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler rejects unknown (including mutating-looking) arguments, validates
 * `netuid`, `block`, `tempo` and `secondsPerBlock`, then asks the guard to
 * approve a non-mutating call before computing from injected state. Failures
 * are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildEpochTempoCountdownTool(deps: EpochTempoCountdownToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { state, guard, now } = deps;
  const asOf = deps.asOf ?? {};
  const encoder = new TextEncoder();
  const definition = epochTempoCountdownToolDefinition();
  const qualifiedName = definition.qualifiedName;

  const handler: ToolHandler = (args) => {
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      throw new TypeError("arguments must be an object");
    }
    for (const key of Object.keys(args).sort()) {
      if (MUTATING_ARG_KEYS.includes(key)) {
        throw new TypeError(`argument "${key}" is not accepted; ${qualifiedName} is read-only`);
      }
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${qualifiedName} is read-only`);
      }
    }
    const netuid = assertInteger("netuid", args.netuid, 0, MAX_NETUID);
    const block = args.block === undefined ? undefined : assertInteger("block", args.block, 0, MAX_BLOCK);
    const tempo = args.tempo === undefined ? undefined : assertInteger("tempo", args.tempo, 1, MAX_TEMPO);
    const secondsPerBlock =
      args.secondsPerBlock === undefined ? undefined : assertSecondsPerBlock(args.secondsPerBlock);

    const decision = guard.check({
      toolName: qualifiedName,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    return computeEpochTempoCountdown(
      {
        netuid,
        block: block ?? state.block,
        tempo: tempo ?? state.tempo,
        network: state.network,
      },
      { secondsPerBlock: secondsPerBlock ?? asOf.secondsPerBlock },
    );
  };

  return {
    definition,
    handlers: { [qualifiedName]: handler },
  };
}
