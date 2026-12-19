/**
 * Read-only `sn0_subnet_hyperparameter_inspector` tool.
 *
 * Reports the key hyperparameters of one subnet together with the source
 * block and chain metadata they were read at:
 * - `tempo`: blocks per epoch (0 disables epochs);
 * - `maxValidators`: validator permit slots (`max_allowed_validators`);
 * - `weightsRateLimit`: minimum blocks between weight submissions
 *   (`weights_rate_limit`);
 * - `activityCutoff`: blocks without an update after which a neuron is
 *   inactive (`activity_cutoff`);
 * - `registrationCost`: current UID registration burn in rao and TAO.
 *
 * Snapshots come from an injected `HyperparameterSnapshotReader` and time from
 * an injected clock, so outputs are deterministic plain JSON values. Rao
 * amounts are handled as `bigint`. Calls pass the `CallGuard` as non-mutating
 * requests and never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_hyperparameter_inspector`. */
export const HYPERPARAMETER_INSPECTOR_TOOL_NAME = "subnet_hyperparameter_inspector";

/** Largest valid Bittensor netuid or hyperparameter value (u16). */
const MAX_U16 = 65_535;
/** Largest block number representable on chain (u32). */
const MAX_BLOCK = 0xffff_ffff;
const RAO_PER_TAO = 1_000_000_000n;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid"]);

/** Chain metadata of the block a snapshot was read at. */
export interface SnapshotSource {
  /** Chain the snapshot was read from, e.g. `finney`. */
  network: string;
  /** Block number the snapshot was read at (u32). */
  block: number;
  blockHash: string | null;
  specVersion: number | null;
}

/** Key hyperparameters of one subnet, as read from one chain snapshot. */
export interface SubnetHyperparameterSnapshot {
  netuid: number;
  /** Block and chain metadata the snapshot was read at. */
  source: SnapshotSource;
  /** Blocks per epoch; 0 disables epochs. */
  tempo: number;
  /** Validator permit slots (`max_allowed_validators`). */
  maxValidators: number;
  /** Minimum blocks between weight submissions (`weights_rate_limit`). */
  weightsRateLimit: number;
  /** Blocks without an update after which a neuron is inactive (`activity_cutoff`). */
  activityCutoff: number;
  /** Current UID registration burn in rao. */
  registrationCostRao: bigint;
}

/** Read-only view of subnet hyperparameters; implementations must not submit extrinsics. */
export interface HyperparameterSnapshotReader {
  /** Snapshot of subnet `netuid`, or `undefined` when the subnet does not exist. */
  hyperparameterSnapshot(netuid: number): SubnetHyperparameterSnapshot | undefined;
  /**
   * Block a snapshot read by this reader was sourced at. Used as the source
   * block when the snapshot itself carries no `source` block metadata.
   */
  currentBlock?(): number;
}

export interface SubnetHyperparameterInspectorToolDeps {
  reader: HyperparameterSnapshotReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** Registration cost of a subnet, in rao and as an exact TAO decimal string. */
export interface RegistrationCost {
  rao: string;
  tao: string;
}

export interface SubnetHyperparameterInspector {
  netuid: number;
  /** Chain and block metadata the snapshot was read at. */
  source: SnapshotSource;
  tempo: number;
  maxValidators: number;
  weightsRateLimit: number;
  activityCutoff: number;
  registrationCost: RegistrationCost;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: HYPERPARAMETER_INSPECTOR_TOOL_NAME,
  description:
    "Read-only inspection of a subnet's key hyperparameters (tempo, max validators, weights rate limit, " +
    "activity cutoff, registration cost) with the source block they were read at. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_U16, description: "Subnet netuid" },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_subnet_hyperparameter_inspector`. */
export const HYPERPARAMETER_INSPECTOR_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isU16(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_U16;
}

function isBlock(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_BLOCK;
}

function assertU16(name: string, value: unknown): asserts value is number {
  if (!isU16(value)) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_U16}`);
  }
}

function assertBlock(name: string, value: unknown): asserts value is number {
  if (!isBlock(value)) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_BLOCK}`);
  }
}

/**
 * Normalize the source metadata of a snapshot.
 *
 * `source` must be a `SnapshotSource` (or a bare block number). Missing
 * `network`, `blockHash` and `specVersion` fall back to `"unknown"`, `null`
 * and `null`.
 *
 * @throws RangeError when the source block is not a valid u32 block number.
 */
export function normalizeSnapshotSource(netuid: number, source: unknown): SnapshotSource {
  if (typeof source === "number") {
    assertBlock(`source block of subnet ${netuid}`, source);
    return { network: "unknown", block: source, blockHash: null, specVersion: null };
  }
  if (!isObject(source)) {
    throw new TypeError(`source of subnet ${netuid} must be an object with a block number`);
  }
  const { block, network, blockHash, specVersion } = source;
  assertBlock(`source.block of subnet ${netuid}`, block);
  return {
    network: typeof network === "string" && network !== "" ? network : "unknown",
    block,
    blockHash: typeof blockHash === "string" && blockHash !== "" ? blockHash : null,
    specVersion:
      typeof specVersion === "number" && Number.isInteger(specVersion) && specVersion >= 0 ? specVersion : null,
  };
}

/**
 * Format a non-negative rao amount as a fixed nine-decimal TAO string, e.g.
 * `1_500_000_000n` -> `"1.500000000"`.
 *
 * @throws RangeError when `rao` is not a non-negative bigint.
 */
export function formatRaoTao(rao: unknown): string {
  if (typeof rao !== "bigint" || rao < 0n) {
    throw new RangeError("rao must be a non-negative bigint rao amount");
  }
  const fraction = (rao % RAO_PER_TAO).toString().padStart(9, "0");
  return `${rao / RAO_PER_TAO}.${fraction}`;
}

function summarize(report: Omit<SubnetHyperparameterInspector, "summary">): string {
  return (
    `SN${report.netuid} at ${report.source.network} block #${report.source.block}: ` +
    `tempo ${report.tempo} blocks/epoch, max validators ${report.maxValidators}, ` +
    `weights rate limit ${report.weightsRateLimit} blocks, activity cutoff ${report.activityCutoff} blocks, ` +
    `registration cost ${report.registrationCost.tao} TAO`
  );
}

/**
 * Report the key hyperparameters of one subnet snapshot with the metadata of
 * the block it was read at. Pure and deterministic: nothing is read from the
 * chain and the snapshot is not mutated.
 *
 * @throws RangeError when the netuid, source block or a hyperparameter is
 *   malformed, and TypeError when `source` is not an object or block number.
 */
export function inspectSubnetHyperparameters(snapshot: SubnetHyperparameterSnapshot): SubnetHyperparameterInspector {
  const raw: unknown = snapshot;
  if (!isObject(raw)) {
    throw new TypeError("snapshot must be an object");
  }
  const { netuid, source: rawSource, tempo, maxValidators, weightsRateLimit, activityCutoff, registrationCostRao } =
    raw;
  assertU16("netuid", netuid);
  assertU16("tempo", tempo);
  assertU16("maxValidators", maxValidators);
  assertU16("weightsRateLimit", weightsRateLimit);
  assertU16("activityCutoff", activityCutoff);
  if (typeof registrationCostRao !== "bigint" || registrationCostRao < 0n) {
    throw new RangeError("registrationCostRao must be a non-negative bigint rao amount");
  }
  const source = normalizeSnapshotSource(netuid, rawSource);

  const report = {
    netuid,
    source,
    tempo,
    maxValidators,
    weightsRateLimit,
    activityCutoff,
    registrationCost: {
      rao: registrationCostRao.toString(),
      tao: formatRaoTao(registrationCostRao),
    },
  };
  return { ...report, summary: summarize(report) };
}

/**
 * Fill in the source metadata of a snapshot with the reader's current block
 * when the snapshot carries none. Snapshots that already carry a `source`
 * block are returned untouched.
 */
function withReaderSource(
  snapshot: SubnetHyperparameterSnapshot,
  reader: HyperparameterSnapshotReader,
): SubnetHyperparameterSnapshot {
  const raw = snapshot as unknown as Record<string, unknown>;
  const source = raw.source;
  if (isObject(source) && isBlock(source.block)) return snapshot;
  if (typeof source === "number" && isBlock(source)) return snapshot;
  if (typeof reader.currentBlock !== "function") return snapshot;
  const block = reader.currentBlock();
  if (!isBlock(block)) return snapshot;
  const merged = isObject(source) ? { ...source, block } : { block };
  const netuid = isU16(raw.netuid) ? raw.netuid : 0;
  return { ...snapshot, source: normalizeSnapshotSource(netuid, merged) };
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (!isU16(netuid)) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_U16}`);
  }
  return netuid;
}

function assertReadOnlyArgs(args: Args): void {
  for (const key of Object.keys(args).sort()) {
    if (!ALLOWED_ARGS.has(key)) {
      throw new TypeError(`unknown argument "${key}"; ${HYPERPARAMETER_INSPECTOR_TOOL} is read-only`);
    }
  }
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function hyperparameterInspectorToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return definition;
}

/**
 * Build the `sn0_subnet_hyperparameter_inspector` tool: its registry
 * definition and `tools/call` handler.
 *
 * The handler rejects any argument other than `netuid`, asks the guard to
 * approve a non-mutating hub call, then reads the subnet's hyperparameter
 * snapshot and reports it. Failures are thrown so `handleMcpRequest` reports
 * them as tool errors.
 */
export function buildSubnetHyperparameterInspectorTool(deps: SubnetHyperparameterInspectorToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const decision = guard.check({
      toolName: HYPERPARAMETER_INSPECTOR_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    const snapshot = reader.hyperparameterSnapshot(netuid);
    if (snapshot === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    return inspectSubnetHyperparameters(withReaderSource(snapshot, reader));
  };

  return { definition: hyperparameterInspectorToolDefinition(), handlers: { [HYPERPARAMETER_INSPECTOR_TOOL]: handler } };
}
