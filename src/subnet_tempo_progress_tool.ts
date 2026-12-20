/**
 * Strictly read-only MCP tool `subnet_tempo_progress`.
 *
 * Reports how far subnet `netuid` is through its current tempo (epoch) at an
 * injected block height, using injected block and tempo records:
 * - the epoch schedule of the subnet: the epoch length in blocks, the epoch
 *   index of the block, the most recent epoch block at or before it and the
 *   next epoch block after it;
 * - the progress within the current epoch: elapsed and remaining blocks, the
 *   fraction of the epoch elapsed (between 0 and 1, rounded half up to 6
 *   decimals) with its percentage, the wall-clock estimate of the remaining
 *   blocks at 12 seconds per block and the phase of the block (`epoch` when
 *   it runs an epoch, `closing` when the next epoch block is fewer than
 *   `MEV_MORTAL_ERA_PERIOD` blocks away and `open` otherwise);
 * - a one-line human-readable summary for the agent.
 *
 * Epoch blocks follow subtensor's schedule (see `epoch_math.ts`): a subnet
 * with `netuid` and `tempo` runs its epoch at every block where
 * `(block + netuid + 1) % (tempo + 1) === tempo`. On an epoch block the block
 * is the first block of the new epoch, so 0 blocks are elapsed, the progress
 * is 0 and `nextEpochBlock` is the following epoch block one epoch length
 * later. Before a subnet's first epoch block (`lastEpochBlock === null`) the
 * elapsed blocks include the prefix that precedes the first scheduled epoch
 * block, mirroring `computeFinneyEpoch`.
 *
 * The injected records are validated on every call, never mutated and read in
 * any order, so every output is a deterministic plain JSON value. Calls pass
 * the `CallGuard` as non-mutating requests, and the tool never signs or
 * submits extrinsics.
 *
 * Usage:
 *
 *     const progress = computeSubnetTempoProgress(records, 1);
 *     const { definition, handlers } = buildSubnetTempoProgressTool({
 *       records,
 *       guard: new CallGuard(policy),
 *       now: () => 0,
 *     });
 */

import { computeFinneyEpoch, MEV_MORTAL_ERA_PERIOD } from "./epoch_math.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_tempo_progress`. */
export const SUBNET_TEMPO_PROGRESS_TOOL_NAME = "subnet_tempo_progress";
export const SUBNET_TEMPO_PROGRESS_QUALIFIED_NAME = qualifyToolName(
  HUB_NETUID,
  SUBNET_TEMPO_PROGRESS_TOOL_NAME,
);
/** Qualified MCP name of the tool: `sn0_subnet_tempo_progress`. */
export const SUBNET_TEMPO_PROGRESS_TOOL = SUBNET_TEMPO_PROGRESS_QUALIFIED_NAME;

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Largest tempo that enables epochs (u16); tempo 0 disables epochs. */
const MAX_TEMPO = 65_535;
/** Largest block number representable on chain (u32). */
const MAX_BLOCK = 0xffff_ffff;
/** Target Finney block time used for wall-clock estimates. */
const SECONDS_PER_BLOCK = 12;
/** Fractions are reported in millionths, i.e. rounded half up to 6 decimals. */
const PPM = 1_000_000n;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid", "block"]);

/** Phase of the tempo at the evaluated block (see `SubnetTempoProgress.phase`). */
export type TempoProgressPhase = "epoch" | "closing" | "open";

/**
 * Whether a weight commit signed at the evaluated block can still land in the
 * current epoch, from the remaining blocks of the epoch:
 * - `same-epoch` when at least `MEV_MORTAL_ERA_PERIOD` blocks remain, so the
 *   mortal era of the commit ends before the next epoch block;
 * - `crosses-epoch` when fewer blocks remain, so the commit may land on or
 *   after the next epoch block.
 */
export type TempoProgressCommitWindow = "same-epoch" | "crosses-epoch";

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

/**
 * Injected chain block record: the block height (u32) the progress is
 * evaluated at.
 */
export interface TempoProgressBlockRecord {
  /** Block height, an integer in `0..4294967295`. */
  block: number;
}

/**
 * Injected subnet tempo record: the tempo in blocks of one subnet. A subnet
 * may have several records at different block heights; the record with the
 * highest `block` at or before the evaluated block wins, so a new tempo takes
 * effect from the block it was recorded at. A record without a `block` (or
 * with `block: null`) applies at every height but is superseded by any record
 * observed at a block.
 */
export interface TempoProgressTempoRecord {
  /** Subnet netuid, an integer in `0..65535`. */
  netuid: number;
  /** Tempo in blocks, an integer in `0..65535`; tempo 0 disables epochs and is rejected when selected. */
  tempo: number;
  /** Block height the tempo was recorded at; omitted or `null` means no particular height. */
  block?: number | null;
}

/**
 * A record accepted by `computeSubnetTempoProgress`: either a block record
 * `{ block }` (exactly one block record is injected and every call validates
 * it) or a tempo record `{ netuid, tempo, block? }`.
 */
export type SubnetTempoProgressRecord = TempoProgressBlockRecord | TempoProgressTempoRecord;

/**
 * Deterministic tempo progress of subnet `netuid` over the tempo in force at
 * block `block`.
 */
export interface SubnetTempoProgress {
  netuid: number;
  /** Block height the progress is evaluated at. */
  block: number;
  tempo: number;
  /** Blocks between consecutive epoch blocks: `tempo + 1`. */
  epochLengthBlocks: number;
  /** Epoch boundaries on the subnet's schedule up to and including `block`. */
  epochIndex: number;
  /** Blocks elapsed in the current epoch: blocks since the last epoch block. */
  blocksElapsed: number;
  /**
   * Blocks remaining in the current epoch: `epochLengthBlocks - blocksElapsed`,
   * so 1 on the block before an epoch block and `epochLengthBlocks` on an
   * epoch block.
   */
  blocksRemaining: number;
  /** Most recent epoch block at or before `block`, or `null` before the first one. */
  lastEpochBlock: number | null;
  /** Next epoch block after `block` (on an epoch block, the following one); may exceed u32 near the chain end. */
  nextEpochBlock: number;
  /**
   * Fraction of the current epoch elapsed: `blocksElapsed / epochLengthBlocks`,
   * between 0 and 1, rounded half up to 6 decimals. 0 on an epoch block.
   */
  epochProgress: number;
  /** `blocksElapsed / epochLengthBlocks` as a percentage with up to 2 decimals, e.g. `"77.84"`. */
  progressPercent: string;
  /** Fraction of the current epoch remaining: `blocksRemaining / epochLengthBlocks`, rounded half up to 6 decimals. */
  remainingFraction: number;
  /** `blocksRemaining` at `SECONDS_PER_BLOCK` seconds per block. */
  estimatedSecondsRemaining: number;
  /** Whether a weight commit signed at `block` stays in the current epoch (see `TempoProgressCommitWindow`). */
  commitWindow: TempoProgressCommitWindow;
  /** `epoch` when `block` runs an epoch, `closing` fewer than `MEV_MORTAL_ERA_PERIOD` blocks before the next one, else `open`. */
  phase: TempoProgressPhase;
  /** True when `block` itself is an epoch block. */
  isEpochBlock: boolean;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

export interface SubnetTempoProgressToolDeps {
  /** Injected block and tempo records, in any order. */
  records: readonly SubnetTempoProgressRecord[];
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

type Args = Record<string, unknown>;

const TOOL: Pick<SubnetTool, "name" | "description"> = {
  name: SUBNET_TEMPO_PROGRESS_TOOL_NAME,
  description:
    "Strictly read-only subnet tempo progress: blocks elapsed and remaining in the current epoch, the " +
    "fraction and percentage of the epoch elapsed, the next epoch block, and the phase of the block, " +
    "from injected block and tempo records. Never signs or submits extrinsics.",
};

function isObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function describe(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

function assertNetuid(name: string, value: unknown): number {
  if (!isIntegerInRange(value, 0, MAX_NETUID)) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_NETUID}, got ${describe(value)}`);
  }
  return value;
}

function assertTempo(name: string, value: unknown): number {
  if (!isIntegerInRange(value, 1, MAX_TEMPO)) {
    throw new RangeError(`${name} must be an integer between 1 and ${MAX_TEMPO}, got ${describe(value)}`);
  }
  return value;
}

function assertBlock(name: string, value: unknown): number {
  if (!isIntegerInRange(value, 0, MAX_BLOCK)) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_BLOCK}, got ${describe(value)}`);
  }
  return value;
}

function assertNetuidArgument(value: unknown): number {
  if (typeof value !== "number" || !isIntegerInRange(value, 0, MAX_NETUID)) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}, got ${describe(value)}`);
  }
  return value;
}

function assertBlockArgument(value: unknown): number {
  if (typeof value !== "number" || !isIntegerInRange(value, 0, MAX_BLOCK)) {
    throw new RangeError(`block must be an integer between 0 and ${MAX_BLOCK}, got ${describe(value)}`);
  }
  return value;
}

/**
 * `numerator / denominator` in millionths, rounded half up, as a number in
 * [0, 1]. All arithmetic is on integers; only the final quotient is a float.
 */
function roundFraction(numerator: number, denominator: number): number {
  const scaled = BigInt(numerator) * PPM;
  const divisor = BigInt(denominator);
  return Number((scaled * 2n + divisor) / (divisor * 2n)) / Number(PPM);
}

/** `count` with a singular or plural noun: `1 block`, `80 blocks`. */
function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** `numerator / denominator` as a percentage string with up to 2 decimals, input rounded half up. */
function formatPercent(numerator: number, denominator: number): string {
  const basisPoints = (BigInt(numerator) * 10_000n * 2n + BigInt(denominator)) / (BigInt(denominator) * 2n);
  const whole = basisPoints / 100n;
  const fraction = basisPoints % 100n;
  if (fraction === 0n) return whole.toString();
  const digits = fraction.toString().padStart(2, "0").replace(/0+$/, "");
  return `${whole}.${digits}`;
}

type BlockRecord = { index: number; block: number };
type TempoRecord = { index: number; netuid: number; tempo: number; block: number | null };

/**
 * Split the injected records into block records and tempo records, validating
 * every record on the way. Tempo records may carry tempo 0 (epochs disabled);
 * whether that tempo applies to a call is decided by `selectTempo`. Records
 * are never mutated.
 */
function partitionRecords(records: readonly SubnetTempoProgressRecord[]): {
  blocks: BlockRecord[];
  tempos: TempoRecord[];
} {
  if (!Array.isArray(records)) {
    throw new TypeError("records must be an array of block and tempo records");
  }
  const blocks: BlockRecord[] = [];
  const tempos: TempoRecord[] = [];
  // Indexed loop (not `forEach`) so sparse arrays are rejected as non-objects.
  for (let index = 0; index < records.length; index += 1) {
    const raw: unknown = records[index];
    if (!isObject(raw)) {
      throw new TypeError(`records[${index}] must be an object`);
    }
    const hasNetuid = raw.netuid !== undefined;
    const hasTempo = raw.tempo !== undefined;
    const hasBlock = raw.block !== undefined;
    if (hasNetuid !== hasTempo) {
      throw new TypeError(
        `records[${index}] must be a block record { block } or a tempo record { netuid, tempo, block? }`,
      );
    }
    if (hasNetuid) {
      const netuid = assertNetuid(`records[${index}].netuid`, raw.netuid);
      const tempo = raw.tempo;
      if (!isIntegerInRange(tempo, 0, MAX_TEMPO)) {
        throw new RangeError(
          `records[${index}].tempo must be an integer between 0 and ${MAX_TEMPO}, got ${describe(tempo)}`,
        );
      }
      const block =
        raw.block === undefined || raw.block === null ? null : assertBlock(`records[${index}].block`, raw.block);
      tempos.push({ index, netuid, tempo, block });
    } else if (hasBlock) {
      blocks.push({ index, block: assertBlock(`records[${index}].block`, raw.block) });
    } else {
      throw new TypeError(
        `records[${index}] must be a block record { block } or a tempo record { netuid, tempo, block? }`,
      );
    }
  }
  return { blocks, tempos };
}

/** The injected block record; exactly one is required in `records`. */
function selectBlock(blocks: readonly BlockRecord[]): BlockRecord {
  if (blocks.length === 0) {
    throw new Error("no block record provided");
  }
  if (blocks.length > 1) {
    const indexes = blocks.map((entry) => entry.index).join(", ");
    throw new Error(`multiple block records provided (records[${indexes}]); exactly one is required`);
  }
  return blocks[0];
}

/**
 * Select the tempo of `netuid` in force at `block`: the matching record with
 * the highest observation block at or before `block`, or the matching record
 * without an observation block. Ties at the same observation block are
 * rejected as ambiguous. A selected tempo of 0 means epochs are disabled and
 * is rejected.
 */
function selectTempo(tempos: readonly TempoRecord[], netuid: number, block: number): TempoRecord {
  const candidates: { record: TempoRecord; height: number }[] = [];
  for (const record of tempos) {
    if (record.netuid !== netuid) continue;
    if (record.block !== null && record.block > block) continue;
    // A record without an observation block ranks below any record observed at a block (0 included).
    candidates.push({ record, height: record.block ?? -1 });
  }
  if (candidates.length === 0) {
    throw new Error(`no tempo record for subnet ${netuid} at block ${block}`);
  }
  let best = candidates[0];
  let tied = false;
  for (const candidate of candidates.slice(1)) {
    if (candidate.height > best.height) {
      best = candidate;
      tied = false;
    } else if (candidate.height === best.height) {
      tied = true;
    }
  }
  if (tied) {
    throw new Error(`multiple tempo records for subnet ${netuid} at block ${block}`);
  }
  if (best.record.tempo === 0) {
    throw new Error(`subnet ${netuid} has epochs disabled (tempo 0) at block ${block}`);
  }
  return best.record;
}

/**
 * Resolve the block the progress is evaluated at: the caller's `block` when
 * given, else the single injected block record (which is always validated).
 */
function resolveBlock(records: readonly SubnetTempoProgressRecord[], block: number | undefined): {
  block: number;
  tempos: TempoRecord[];
} {
  const { blocks, tempos } = partitionRecords(records);
  const injected = selectBlock(blocks);
  return { block: block === undefined ? injected.block : assertBlockArgument(block), tempos };
}

/**
 * Position of `block` within its epoch: `epoch` on an epoch block, `closing`
 * when the next epoch block is fewer than `MEV_MORTAL_ERA_PERIOD` blocks away
 * (so a MEV mortal-era extrinsic signed now could land on it), else `open`.
 */
export function tempoProgressPhase(block: number, netuid: number, tempo: number): TempoProgressPhase {
  const epoch = computeFinneyEpoch(block, netuid, tempo);
  if (epoch.blocksUntilNextEpoch === 0) return "epoch";
  return epoch.blocksUntilNextEpoch < MEV_MORTAL_ERA_PERIOD ? "closing" : "open";
}

function describePosition(netuid: number, block: number, tempo: number, phase: TempoProgressPhase): string {
  return `SN${netuid} at block #${block} (tempo ${tempo}, ${phase} phase)`;
}

function commitWindowOf(blocksRemaining: number): TempoProgressCommitWindow {
  return blocksRemaining < MEV_MORTAL_ERA_PERIOD ? "crosses-epoch" : "same-epoch";
}

/**
 * Compute the deterministic tempo progress of subnet `netuid` at block
 * `block` for one resolved tempo.
 *
 * @throws TypeError when `netuid`, `block` or `tempo` is not a number.
 * @throws RangeError when `netuid` is not a u16 integer, `block` is not a u32
 *   integer or `tempo` is not an integer in 1..65535 (tempo 0 disables epochs).
 */
export function computeTempoProgress(netuid: number, block: number, tempo: number): SubnetTempoProgress {
  if (typeof netuid !== "number") throw new TypeError("netuid must be a number");
  if (typeof block !== "number") throw new TypeError("block must be a number");
  if (typeof tempo !== "number") throw new TypeError("tempo must be a number");
  const validNetuid = assertNetuid("netuid", netuid);
  const validBlock = assertBlock("block", block);
  const validTempo = assertTempo("tempo", tempo);

  const epoch = computeFinneyEpoch(validBlock, validNetuid, validTempo);
  const epochLengthBlocks = validTempo + 1;
  const blocksElapsed = epoch.blocksSinceLastEpoch;
  const blocksRemaining = epochLengthBlocks - blocksElapsed;
  const epochProgress = roundFraction(blocksElapsed, epochLengthBlocks);
  const progressPercent = formatPercent(blocksElapsed, epochLengthBlocks);
  const remainingFraction = roundFraction(blocksRemaining, epochLengthBlocks);
  const phase = tempoProgressPhase(validBlock, validNetuid, validTempo);
  const commitWindow = commitWindowOf(blocksRemaining);
  // The next epoch block lies one full epoch length after the last one; this
  // form stays exact even where `block + blocksRemaining` would exceed u32.
  const nextEpochBlock = validBlock - blocksElapsed + epochLengthBlocks;

  return {
    netuid: validNetuid,
    block: validBlock,
    tempo: validTempo,
    epochLengthBlocks,
    epochIndex: epoch.epochIndex,
    blocksElapsed,
    blocksRemaining,
    lastEpochBlock: epoch.lastEpochBlock,
    nextEpochBlock,
    epochProgress,
    progressPercent,
    remainingFraction,
    estimatedSecondsRemaining: blocksRemaining * SECONDS_PER_BLOCK,
    commitWindow,
    phase,
    isEpochBlock: blocksElapsed === 0,
    summary:
      `${describePosition(validNetuid, validBlock, validTempo, phase)}: ` +
      `${blocksElapsed}/${epochLengthBlocks} blocks elapsed (${progressPercent}%), ` +
      `${pluralize(blocksRemaining, "block")} until epoch at #${nextEpochBlock} (${commitWindow})`,
  };
}

/**
 * Compute the tempo progress of subnet `netuid` from injected block and tempo
 * records.
 *
 * `records` holds exactly one block record `{ block }` (the block height the
 * progress is evaluated at) and any number of tempo records
 * `{ netuid, tempo, block? }`. The tempo of `netuid` in force at the block is
 * the matching record with the highest observation block at or before it, or
 * the matching record without an observation block; records observed after the
 * block are ignored, and records of other subnets do not interfere. Every
 * record is validated and records are never mutated.
 *
 * @throws TypeError when `records` is not an array or a record is not a block
 *   or tempo record.
 * @throws RangeError when `netuid` is not a u16 integer or a record field is
 *   out of range.
 * @throws Error when there is no block record, more than one block record, no
 *   tempo record for `netuid` in force at the block, two equally applicable
 *   tempo records for `netuid`, or the tempo in force is 0 (epochs disabled).
 */
export function computeSubnetTempoProgress(
  records: readonly SubnetTempoProgressRecord[],
  netuid: number,
): SubnetTempoProgress {
  const validNetuid = assertNetuidArgument(netuid);
  const { block, tempos } = resolveBlock(records, undefined);
  const tempoRecord = selectTempo(tempos, validNetuid, block);
  return computeTempoProgress(validNetuid, block, tempoRecord.tempo);
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetTempoProgressToolDefinition(): RegisteredTool {
  // A fresh copy of the schema per definition so registry users cannot share mutable state.
  const schema: SubnetTool["inputSchema"] = {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
      block: {
        type: "integer",
        minimum: 0,
        maximum: MAX_BLOCK,
        description: "Block height to evaluate; defaults to the injected block record",
      },
    },
    required: ["netuid"],
    additionalProperties: false,
  };
  const [definition] = buildToolRegistry([
    { netuid: HUB_NETUID, tools: [{ name: TOOL.name, description: TOOL.description, inputSchema: schema }] },
  ]);
  return definition;
}

/** Reject unknown and mutating argument names so the tool stays strictly read-only. */
function checkArgumentNames(args: Args): void {
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${SUBNET_TEMPO_PROGRESS_QUALIFIED_NAME}" is read-only (argument "${key}")`,
      );
    }
    if (!ALLOWED_ARGS.has(key)) {
      throw new TypeError(`unknown argument "${key}"; ${SUBNET_TEMPO_PROGRESS_QUALIFIED_NAME} is read-only`);
    }
  }
}

/**
 * Build the `sn0_subnet_tempo_progress` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler rejects unknown arguments, validates `netuid` and the optional
 * `block` override, then asks the guard to approve a non-mutating call before
 * reading the injected records. When `block` is omitted, the injected block
 * record is evaluated; when it is given, the injected block record is still
 * validated while the override selects the tempo in force at that block.
 * Failures are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetTempoProgressTool(deps: SubnetTempoProgressToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { records, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    if (!isObject(args)) {
      throw new TypeError("arguments must be an object");
    }
    checkArgumentNames(args);
    const netuid = assertNetuidArgument(args.netuid);
    const block = args.block === undefined ? undefined : assertBlockArgument(args.block);

    const decision = guard.check({
      toolName: SUBNET_TEMPO_PROGRESS_QUALIFIED_NAME,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const resolved = resolveBlock(records, block);
    const tempoRecord = selectTempo(resolved.tempos, netuid, resolved.block);
    return computeTempoProgress(netuid, resolved.block, tempoRecord.tempo);
  };

  return {
    definition: subnetTempoProgressToolDefinition(),
    handlers: { [SUBNET_TEMPO_PROGRESS_QUALIFIED_NAME]: handler },
  };
}
