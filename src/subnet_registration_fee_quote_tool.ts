/**
 * Read-only MCP tool `sn0_subnet_registration_fee_quote`.
 *
 * Quotes what registering a UID on a subnet costs from injected difficulty and
 * fee records: the latest proof-of-work registration difficulty, the current
 * registration burn (recycled fee) per slot, the number of registrations
 * already burned in the adjustment interval, and the difficulty and burn
 * ranges across the subnet's records. Nothing is signed or submitted; no
 * clock, network or state is read, so the quote depends only on the injected
 * records. Rao amounts and difficulties are handled as `bigint` and emitted
 * as decimal strings, so outputs are exact, deterministic plain JSON values.
 */

import { formatRaoToTao } from "./formatters.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_registration_fee_quote`. */
export const REGISTRATION_FEE_QUOTE_TOOL_NAME = "subnet_registration_fee_quote";
export const REGISTRATION_FEE_QUOTE_QUALIFIED_NAME = qualifyToolName(
  HUB_NETUID,
  REGISTRATION_FEE_QUOTE_TOOL_NAME,
);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Largest block number representable on chain (u32). */
const MAX_BLOCK = 0xffff_ffff;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid"]);

/** Registration difficulty and fee state of one subnet as read at `block`. */
export interface RegistrationFeeRecord {
  netuid: number;
  /** Block at which the record was taken (u32). */
  block: number;
  /** Proof-of-work registration difficulty at `block`; at least 1. */
  difficulty: bigint;
  /** TAO recycled (burned) to register one UID slot, in rao. */
  burnFeeRao: bigint;
  /** Registrations already burned in the current adjustment interval. */
  burnedCount: number;
}

/** Read-only view of registration fee records; implementations must not submit extrinsics. */
export interface RegistrationFeeRecordReader {
  /** Fee records of subnet `netuid` in any order, or `undefined` when no data is available. */
  registrationFeeRecords(netuid: number): readonly RegistrationFeeRecord[] | undefined;
}

export interface SubnetRegistrationFeeQuoteToolDeps {
  records: RegistrationFeeRecordReader;
}

/** Validated, normalized copy of one record: never the caller's object. */
interface FeeRecord {
  netuid: number;
  block: number;
  difficulty: bigint;
  burnFeeRao: bigint;
  burnedCount: number;
}

export interface RegistrationFeeQuote {
  netuid: number;
  /** Block of the latest record used for the quote. */
  block: number;
  /** Number of the subnet's records the quote was computed from. */
  records: number;
  /** Registration difficulty of the latest record. */
  difficulty: string;
  burnFeeRao: string;
  burnFeeTao: string;
  burnedCount: number;
  /** `burnFeeRao * burnedCount`: TAO recycled so far in the interval. */
  recycledThisIntervalRao: string;
  recycledThisIntervalTao: string;
  /** Sum of the difficulty across the subnet's records. */
  totalDifficulty: string;
  /** Lowest difficulty across the subnet's records. */
  minDifficulty: string;
  /** Highest difficulty across the subnet's records. */
  maxDifficulty: string;
  /** Lowest burn fee across the subnet's records, in rao. */
  lowestBurnFeeRao: string;
  /** Highest burn fee across the subnet's records, in rao. */
  highestBurnFeeRao: string;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

type Args = Record<string, unknown>;

function assertNetuid(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_NETUID) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_NETUID}, got ${value}`);
  }
}

function assertBlock(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_BLOCK) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_BLOCK}, got ${value}`);
  }
}

function assertCount(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${value}`);
  }
}

function assertDifficulty(name: string, value: bigint): void {
  if (typeof value !== "bigint" || value < 1n) {
    throw new RangeError(`${name} must be a positive bigint`);
  }
}

function assertRao(name: string, value: bigint): void {
  if (typeof value !== "bigint" || value < 0n) {
    throw new RangeError(`${name} must be a non-negative bigint rao amount`);
  }
}

function readRecord(record: unknown, index: number): FeeRecord {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError(`records[${index}] must be a registration fee record object`);
  }
  const { netuid, block, difficulty, burnFeeRao, burnedCount } = record as Record<string, unknown>;
  assertNetuid(`records[${index}].netuid`, netuid as number);
  assertBlock(`records[${index}].block`, block as number);
  assertDifficulty(`records[${index}].difficulty`, difficulty as bigint);
  assertRao(`records[${index}].burnFeeRao`, burnFeeRao as bigint);
  assertCount(`records[${index}].burnedCount`, burnedCount as number);
  return {
    netuid: netuid as number,
    block: block as number,
    difficulty: difficulty as bigint,
    burnFeeRao: burnFeeRao as bigint,
    burnedCount: burnedCount as number,
  };
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function summarize(quote: Omit<RegistrationFeeQuote, "summary">): string {
  return (
    `SN${quote.netuid} registration quote at block #${quote.block}: burn ${quote.burnFeeTao} TAO per slot ` +
    `(${quote.burnedCount} burned this interval, ${quote.recycledThisIntervalTao} TAO recycled), ` +
    `POW difficulty ${quote.difficulty} over ${quote.records} records`
  );
}

/**
 * Quote the registration fee of subnet `netuid` from injected difficulty and
 * fee records. Pure and deterministic: `records` is read once and never
 * mutated, and the quote is taken from the record with the highest block
 * regardless of record order.
 *
 * @throws TypeError for a non-array input or records that are not objects,
 *   RangeError for invalid record values, records of another subnet, duplicate
 *   record blocks, or when `netuid` has no records.
 */
export function computeRegistrationFeeQuote(
  records: readonly RegistrationFeeRecord[],
  netuid: number,
): RegistrationFeeQuote {
  const raw: unknown = records;
  if (!Array.isArray(raw)) {
    throw new TypeError("computeRegistrationFeeQuote: records must be an array");
  }
  assertNetuid("netuid", netuid);

  const validated: FeeRecord[] = [];
  const blocks = new Set<number>();

  raw.forEach((entry, index) => {
    const record = readRecord(entry, index);
    if (record.netuid !== netuid) {
      throw new RangeError(`records[${index}] belongs to subnet ${record.netuid}, expected subnet ${netuid}`);
    }
    if (blocks.has(record.block)) {
      throw new RangeError(`records has more than one record for subnet ${netuid} at block ${record.block}`);
    }
    blocks.add(record.block);
    validated.push(record);
  });

  const [first, ...rest] = validated;
  if (first === undefined) {
    throw new RangeError(`no registration fee record for subnet ${netuid}`);
  }

  let latest = first;
  let totalDifficulty = first.difficulty;
  let minDifficulty = first.difficulty;
  let maxDifficulty = first.difficulty;
  let lowestBurnFee = first.burnFeeRao;
  let highestBurnFee = first.burnFeeRao;
  for (const record of rest) {
    totalDifficulty += record.difficulty;
    if (record.difficulty < minDifficulty) minDifficulty = record.difficulty;
    if (record.difficulty > maxDifficulty) maxDifficulty = record.difficulty;
    if (record.burnFeeRao < lowestBurnFee) lowestBurnFee = record.burnFeeRao;
    if (record.burnFeeRao > highestBurnFee) highestBurnFee = record.burnFeeRao;
    if (record.block > latest.block) latest = record;
  }

  const recycledThisInterval = latest.burnFeeRao * BigInt(latest.burnedCount);
  const quote = {
    netuid,
    block: latest.block,
    records: validated.length,
    difficulty: latest.difficulty.toString(),
    burnFeeRao: latest.burnFeeRao.toString(),
    burnFeeTao: formatRaoToTao(latest.burnFeeRao),
    burnedCount: latest.burnedCount,
    recycledThisIntervalRao: recycledThisInterval.toString(),
    recycledThisIntervalTao: formatRaoToTao(recycledThisInterval),
    totalDifficulty: totalDifficulty.toString(),
    minDifficulty: minDifficulty.toString(),
    maxDifficulty: maxDifficulty.toString(),
    lowestBurnFeeRao: lowestBurnFee.toString(),
    highestBurnFeeRao: highestBurnFee.toString(),
  };
  return { ...quote, summary: summarize(quote) };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetRegistrationFeeQuoteToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: REGISTRATION_FEE_QUOTE_TOOL_NAME,
          description:
            "Read-only subnet UID registration fee quote: latest proof-of-work difficulty, burn per " +
            "slot, registrations burned this interval and the difficulty and burn ranges across " +
            "injected fee records.",
          inputSchema: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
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
 * Build the `sn0_subnet_registration_fee_quote` tool: its registry definition
 * and `tools/call` handler.
 *
 * The handler is strictly read-only: it accepts only `netuid`, rejecting every
 * other argument (including `submit` or `sign`) before reading anything, then
 * reads the injected records for that subnet and quotes the registration fee.
 * It reads no clock or chain state and mutates nothing. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetRegistrationFeeQuoteTool(deps: SubnetRegistrationFeeQuoteToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { records } = deps;

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${REGISTRATION_FEE_QUOTE_QUALIFIED_NAME} is read-only`);
      }
    }
    const netuid = readNetuid(args);
    const subnetRecords = records.registrationFeeRecords(netuid);
    if (subnetRecords === undefined) {
      throw new Error(`no registration fee records for subnet ${netuid}`);
    }
    return computeRegistrationFeeQuote(subnetRecords, netuid);
  };

  return {
    definition: subnetRegistrationFeeQuoteToolDefinition(),
    handlers: { [REGISTRATION_FEE_QUOTE_QUALIFIED_NAME]: handler },
  };
}
