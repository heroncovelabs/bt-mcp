/**
 * Read-only `sn0_metagraph_stake_distribution` tool.
 *
 * Summarises how stake is distributed across a subnet's metagraph snapshot:
 * the total stake, the share held by the top 1 / 5 / 10 staked neurons, the
 * number of neurons without stake, and a Gini-style concentration coefficient.
 *
 * Metagraph data comes from an injected `StakeDistributionReader` and time
 * from an injected clock, so outputs are deterministic plain JSON values.
 * Calls pass the `CallGuard` as non-mutating requests and never sign or submit
 * extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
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

/**
 * Stake of one neuron in a metagraph snapshot. Only `stake` is read; additional
 * metagraph fields (uid, hotkey, ...) may be present and are ignored.
 */
export interface StakeNeuron {
  /** Non-negative stake amount (TAO, or any consistent unit). */
  stake: number;
}

/** Neurons of a subnet metagraph at a given block. */
export interface MetagraphStakeSnapshot {
  block: number;
  neurons: readonly StakeNeuron[];
}

/** Read-only view of metagraph state; implementations must not submit extrinsics. */
export interface StakeDistributionReader {
  /**
   * Metagraph snapshot of a subnet, or `undefined` when the subnet does not
   * exist. Neurons are plain objects with a non-negative finite `stake` field;
   * any additional metagraph fields are ignored.
   */
  metagraph(netuid: number): MetagraphStakeSnapshot | undefined;
}

export interface MetagraphStakeDistributionToolDeps {
  reader: StakeDistributionReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface StakeDistributionStats {
  neuronCount: number;
  /** Sum of all neuron stake, rounded to 6 decimals. */
  totalStake: number;
  /** Share of total stake held by the largest staked neuron, in [0, 1]. */
  top1Share: number;
  /** Share of total stake held by the 5 largest staked neurons, in [0, 1]. */
  top5Share: number;
  /** Share of total stake held by the 10 largest staked neurons, in [0, 1]. */
  top10Share: number;
  /** Gini-style concentration coefficient in [0, 1); 0 when empty or all stake is zero. */
  gini: number;
  /** Neurons whose stake is zero. */
  zeroStakeCount: number;
}

export interface StakeDistributionReport extends StakeDistributionStats {
  netuid: number;
  block: number;
}

export interface MetagraphStakeDistributionTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "metagraph_stake_distribution",
  description:
    "Summarise how stake is distributed across a subnet metagraph: total stake, top-1/top-5/top-10 shares, Gini-style concentration, and zero-stake neurons. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_metagraph_stake_distribution`. */
export const METAGRAPH_STAKE_DISTRIBUTION_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

/** Round to 6 decimals; `+ 0` turns `-0` into `0` for stable JSON. */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6 + 0;
}

/** Share of `total` held by the `n` largest values of a descending array. */
function topShare(descending: readonly number[], n: number, total: number): number {
  if (total === 0) {
    return 0;
  }
  return descending.slice(0, n).reduce((sum, x) => sum + x, 0) / total;
}

function readStake(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`stake must be a finite non-negative number, got ${String(value)}`);
  }
  return value;
}

/**
 * Compute stake distribution statistics for a list of neurons. Pure and
 * deterministic; the input list is not mutated.
 *
 * Throws a `RangeError` when any stake is negative or not finite.
 */
export function summarizeStakeDistribution(neurons: readonly StakeNeuron[]): StakeDistributionStats {
  const stakes = neurons.map((neuron) => readStake(neuron.stake));
  const ascending = [...stakes].sort((a, b) => a - b);
  const descending = [...ascending].reverse();
  const n = ascending.length;
  const total = ascending.reduce((sum, x) => sum + x, 0);

  // G = (2 * Σ i·x_i) / (n · Σ x) − (n + 1) / n, with x ascending and i from 1.
  let gini = 0;
  if (n > 0 && total > 0) {
    const weighted = ascending.reduce((sum, x, i) => sum + (i + 1) * x, 0);
    gini = (2 * weighted) / (n * total) - (n + 1) / n;
  }

  return {
    neuronCount: n,
    totalStake: round6(total),
    top1Share: round6(topShare(descending, 1, total)),
    top5Share: round6(topShare(descending, 5, total)),
    top10Share: round6(topShare(descending, 10, total)),
    gini: round6(Math.max(0, gini)),
    zeroStakeCount: ascending.filter((x) => x === 0).length,
  };
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${METAGRAPH_STAKE_DISTRIBUTION_TOOL}" is read-only (argument "${key}")`,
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
 * approve a non-mutating call, then reads the subnet's metagraph snapshot and
 * computes its stake distribution. Failures are thrown so `handleMcpRequest`
 * reports them as tool errors.
 */
export function buildMetagraphStakeDistributionTool(
  deps: MetagraphStakeDistributionToolDeps,
): MetagraphStakeDistributionTool {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): StakeDistributionReport => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const decision = guard.check({
      toolName: METAGRAPH_STAKE_DISTRIBUTION_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const snapshot = reader.metagraph(netuid);
    if (snapshot === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    const stats = summarizeStakeDistribution(snapshot.neurons);
    return { netuid, block: snapshot.block, ...stats };
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [METAGRAPH_STAKE_DISTRIBUTION_TOOL]: handler } };
}
