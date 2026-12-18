/**
 * Strictly read-only Bittensor tools exposed by the hub.
 *
 * Tool definitions are qualified through the registry, every call passes the
 * `CallGuard` as a non-mutating request, and handlers plug directly into
 * `handleMcpRequest`. Chain data comes from an injected `ChainReader` and time
 * from an injected clock, so outputs are deterministic plain JSON values.
 */

import type { CallGuard } from "./guard.js";
import {
  buildToolRegistry,
  qualifyToolName,
  type RegisteredTool,
  type SubnetTool,
} from "./registry.js";
import type { ToolHandler } from "./rpc.js";

/** Netuid under which the hub's chain-level tools are registered (Finney root). */
export const HUB_NETUID = 0;

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
const DEFAULT_TOP_LIMIT = 10;
const MAX_TOP_LIMIT = 256;
const RAO_PER_TAO = 1_000_000_000n;
const SS58_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{47,48}$/;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "sign",
  "signature",
  "signedExtrinsic",
  "signer",
  "submit",
];

/** Head-of-chain snapshot. */
export interface ChainStatus {
  network: string;
  blockNumber: number;
  blockHash: string;
  specVersion: number;
}

/** One neuron of a subnet metagraph. */
export interface NeuronInfo {
  uid: number;
  hotkey: string;
  stakeRao: bigint;
  incentive: number;
  validatorPermit: boolean;
  active: boolean;
}

/** Read-only view of chain state; implementations must not submit extrinsics. */
export interface ChainReader {
  chainStatus(): ChainStatus;
  /** Subnet tempo in blocks, or `undefined` when the subnet does not exist. */
  subnetTempo(netuid: number): number | undefined;
  /** Subnet neurons, or `undefined` when the subnet does not exist. */
  metagraph(netuid: number): readonly NeuronInfo[] | undefined;
  /** Free balance of an SS58 address in rao. */
  freeBalanceRao(address: string): bigint;
}

export interface ReadOnlyToolDeps {
  chain: ChainReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

type Args = Record<string, unknown>;

interface ReadOnlyToolSpec {
  tool: SubnetTool;
  /** Resolves the netuid the guard should check for these arguments. */
  guardNetuid: (args: Args) => number;
  run: (chain: ChainReader, args: Args) => unknown;
}

const netuidProperty = {
  type: "integer",
  minimum: 0,
  maximum: MAX_NETUID,
  description: "Subnet netuid",
};

function objectSchema(
  properties: Record<string, unknown>,
  required: string[],
): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false };
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function readLimit(args: Args): number {
  const { limit = DEFAULT_TOP_LIMIT } = args;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_TOP_LIMIT) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_TOP_LIMIT}`);
  }
  return limit;
}

function readAddress(args: Args): string {
  const { address } = args;
  if (typeof address !== "string" || !SS58_PATTERN.test(address)) {
    throw new TypeError("address must be an SS58-encoded account address");
  }
  return address;
}

/** Format a rao amount as a fixed nine-decimal TAO string. */
export function formatTao(rao: bigint): string {
  const sign = rao < 0n ? "-" : "";
  const abs = rao < 0n ? -rao : rao;
  const fraction = (abs % RAO_PER_TAO).toString().padStart(9, "0");
  return `${sign}${abs / RAO_PER_TAO}.${fraction}`;
}

function chainStatus(chain: ChainReader): unknown {
  const { network, blockNumber, blockHash, specVersion } = chain.chainStatus();
  return { network, blockNumber, blockHash, specVersion };
}

/**
 * Epoch timing follows subtensor's `blocks_until_next_epoch`: a subnet runs its
 * epoch at block `b` when `(b + netuid + 1) % (tempo + 1) === tempo`. A tempo of
 * zero disables epochs, reported as `null` epoch blocks.
 */
function epochWindow(chain: ChainReader, args: Args): unknown {
  const netuid = readNetuid(args);
  const tempo = chain.subnetTempo(netuid);
  if (tempo === undefined) {
    throw new Error(`subnet ${netuid} does not exist`);
  }
  const currentBlock = chain.chainStatus().blockNumber;
  if (tempo === 0) {
    return { netuid, tempo, currentBlock, blocksUntilNextEpoch: null, nextEpochBlock: null, lastEpochBlock: null };
  }

  const blocksUntilNextEpoch = tempo - ((currentBlock + netuid + 1) % (tempo + 1));
  const nextEpochBlock = currentBlock + blocksUntilNextEpoch;
  const previous = nextEpochBlock - (tempo + 1);
  return {
    netuid,
    tempo,
    currentBlock,
    blocksUntilNextEpoch,
    nextEpochBlock,
    lastEpochBlock: previous >= 0 ? previous : null,
  };
}

function byIncentiveThenUid(a: NeuronInfo, b: NeuronInfo): number {
  return b.incentive - a.incentive || a.uid - b.uid;
}

function metagraphSummary(chain: ChainReader, args: Args): unknown {
  const netuid = readNetuid(args);
  const limit = readLimit(args);
  const neurons = chain.metagraph(netuid);
  if (neurons === undefined) {
    throw new Error(`subnet ${netuid} does not exist`);
  }

  const totalStakeRao = neurons.reduce((sum, n) => sum + n.stakeRao, 0n);
  const topByIncentive = [...neurons]
    .sort(byIncentiveThenUid)
    .slice(0, limit)
    .map((n) => ({
      uid: n.uid,
      hotkey: n.hotkey,
      incentive: n.incentive,
      stakeRao: n.stakeRao.toString(),
      validatorPermit: n.validatorPermit,
    }));

  return {
    netuid,
    block: chain.chainStatus().blockNumber,
    neuronCount: neurons.length,
    activeCount: neurons.filter((n) => n.active).length,
    validatorCount: neurons.filter((n) => n.validatorPermit).length,
    totalStakeRao: totalStakeRao.toString(),
    totalStakeTao: formatTao(totalStakeRao),
    topByIncentive,
  };
}

function walletBalance(chain: ChainReader, args: Args): unknown {
  const address = readAddress(args);
  const freeRao = chain.freeBalanceRao(address);
  return {
    address,
    block: chain.chainStatus().blockNumber,
    freeRao: freeRao.toString(),
    freeTao: formatTao(freeRao),
  };
}

const TOOL_SPECS: readonly ReadOnlyToolSpec[] = [
  {
    tool: {
      name: "finney_chain_status",
      description: "Read the current Finney head block, hash, and runtime spec version.",
      inputSchema: objectSchema({}, []),
    },
    guardNetuid: () => HUB_NETUID,
    run: (chain) => chainStatus(chain),
  },
  {
    tool: {
      name: "subnet_epoch_window",
      description: "Compute the current epoch window of a subnet from its tempo.",
      inputSchema: objectSchema({ netuid: netuidProperty }, ["netuid"]),
    },
    guardNetuid: readNetuid,
    run: epochWindow,
  },
  {
    tool: {
      name: "subnet_metagraph_summary",
      description: "Summarise a subnet metagraph: counts, total stake, and top neurons by incentive.",
      inputSchema: objectSchema(
        {
          netuid: netuidProperty,
          limit: { type: "integer", minimum: 1, maximum: MAX_TOP_LIMIT, default: DEFAULT_TOP_LIMIT },
        },
        ["netuid"],
      ),
    },
    guardNetuid: readNetuid,
    run: metagraphSummary,
  },
  {
    tool: {
      name: "wallet_balance_readonly",
      description: "Read the free balance of an SS58 address. Never signs or transfers.",
      inputSchema: objectSchema(
        { address: { type: "string", description: "SS58 account address" } },
        ["address"],
      ),
    },
    guardNetuid: () => HUB_NETUID,
    run: walletBalance,
  },
];

/** Registry entries for every read-only tool, sorted by qualified name. */
export function listToolDefinitions(): RegisteredTool[] {
  return buildToolRegistry([{ netuid: HUB_NETUID, tools: TOOL_SPECS.map((spec) => spec.tool) }]);
}

function assertReadOnlyArgs(toolName: string, args: Args, schema: Record<string, unknown>): void {
  const allowed = Object.keys(schema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(`refusing mutating/extrinsic call: "${toolName}" is read-only (argument "${key}")`);
    }
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build `tools/call` handlers keyed by qualified tool name.
 *
 * Each handler rejects extrinsic-style and unknown arguments, asks the guard to
 * approve a non-mutating call, then reads chain state. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildReadOnlyToolHandlers(deps: ReadOnlyToolDeps): Record<string, ToolHandler> {
  const { chain, guard, now } = deps;
  const encoder = new TextEncoder();
  const handlers: Record<string, ToolHandler> = {};

  for (const spec of TOOL_SPECS) {
    const toolName = qualifyToolName(HUB_NETUID, spec.tool.name);

    handlers[toolName] = (args) => {
      assertReadOnlyArgs(toolName, args, spec.tool.inputSchema);
      const decision = guard.check({
        toolName,
        netuid: spec.guardNetuid(args),
        mutatesState: false,
        payloadBytes: encoder.encode(JSON.stringify(args)).length,
        timestampMs: now(),
      });
      if (!decision.allowed) {
        throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
      }
      return spec.run(chain, args);
    };
  }

  return handlers;
}
