/**
 * Strictly read-only MCP tool `subnet_tempo_countdown`.
 *
 * Reports how many blocks remain until the next tempo boundary (epoch block)
 * of a subnet. The current block height and each subnet's tempo are injected,
 * so every output is a deterministic plain JSON value. The tool never signs or
 * submits extrinsics.
 */

import { computeFinneyEpoch } from "./epoch_math.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified in `buildSubnetTempoCountdownTool` under the hub netuid. */
export const SUBNET_TEMPO_COUNTDOWN_TOOL_NAME = "subnet_tempo_countdown";

const MAX_BLOCK = 0xffff_ffff;
const MAX_NETUID = 65_535;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid", "block"]);

/** Injected chain state: the current block and the tempo of each known subnet. */
export interface SubnetTempoState {
  /** Current block height (u32). */
  block: number;
  /** Tempo in blocks keyed by netuid. */
  tempos: Readonly<Record<number, number>>;
}

/** Input of the pure countdown computation. */
export interface SubnetTempoCountdownInput {
  netuid: number;
  block: number;
  tempo: number;
}

/** Deterministic tempo countdown for one subnet at one block. */
export interface SubnetTempoCountdown {
  netuid: number;
  block: number;
  tempo: number;
  /** Blocks until the next tempo boundary; 0 when `block` is a boundary. */
  blocksRemaining: number;
  /** Blocks since the most recent tempo boundary; 0 when `block` is a boundary. */
  blocksSinceLastBoundary: number;
  /** Most recent boundary block at or before `block`, or null before the first one. */
  lastBoundaryBlock: number | null;
  /** Next boundary block at or after `block`. */
  nextBoundaryBlock: number;
  /** True when `block` itself is a tempo boundary. */
  isBoundaryBlock: boolean;
}

const TOOL: SubnetTool = {
  name: SUBNET_TEMPO_COUNTDOWN_TOOL_NAME,
  description:
    "Strictly read-only subnet tempo countdown: blocks remaining until the next tempo boundary " +
    "from injected block height and subnet tempo. Never signs or submits extrinsics.",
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
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

export const SUBNET_TEMPO_COUNTDOWN_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

/**
 * Compute blocks remaining until the next tempo boundary of `input.netuid`.
 *
 * @throws RangeError when `block` is not a u32 integer, `netuid` is not a u16
 *   integer, or `tempo` is not an integer in 1..65535 (tempo 0 disables epochs).
 */
export function computeSubnetTempoCountdown(input: SubnetTempoCountdownInput): SubnetTempoCountdown {
  const epoch = computeFinneyEpoch(input.block, input.netuid, input.tempo);
  return {
    netuid: epoch.netuid,
    block: epoch.block,
    tempo: epoch.tempo,
    blocksRemaining: epoch.blocksUntilNextEpoch,
    blocksSinceLastBoundary: epoch.blocksSinceLastEpoch,
    lastBoundaryBlock: epoch.lastEpochBlock,
    nextBoundaryBlock: epoch.nextEpochBlock,
    isBoundaryBlock: epoch.blocksUntilNextEpoch === 0,
  };
}

export interface SubnetTempoCountdownToolDeps {
  /** Injected state used for every tools/call. */
  state: SubnetTempoState;
  guard: CallGuard;
  /** Injected clock used for guard rate limiting. */
  now: () => number;
}

function assertInteger(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, got ${String(value)}`);
  }
  return value;
}

/**
 * Build the `sn0_subnet_tempo_countdown` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler accepts only `netuid` and an optional `block`, looks up the
 * subnet's tempo in the injected state and asks the guard to approve a
 * non-mutating call before computing. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetTempoCountdownTool(deps: SubnetTempoCountdownToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { state, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = buildToolRegistry([
    { netuid: HUB_NETUID, tools: [{ ...TOOL, inputSchema: { ...TOOL.inputSchema } }] },
  ]);
  const qualifiedName = definition.qualifiedName;

  const handler: ToolHandler = (args) => {
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      throw new TypeError("arguments must be an object");
    }
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${qualifiedName} is read-only`);
      }
    }
    const netuid = assertInteger("netuid", args.netuid, 0, MAX_NETUID);
    const block = args.block === undefined ? state.block : assertInteger("block", args.block, 0, MAX_BLOCK);
    if (!Object.hasOwn(state.tempos, netuid)) {
      throw new RangeError(`no tempo known for netuid ${netuid}`);
    }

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

    return computeSubnetTempoCountdown({ netuid, block, tempo: state.tempos[netuid] });
  };

  return {
    definition,
    handlers: { [qualifiedName]: handler },
  };
}
