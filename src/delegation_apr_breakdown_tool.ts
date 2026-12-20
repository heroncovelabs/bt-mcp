/**
 * Read-only `delegation_apr_breakdown` tool.
 *
 * Breaks the annual percentage rate (APR) of a stake delegated to a validator
 * into its steps from the injected inputs alone:
 * - gross: the emission that reaches the validator's stake before take;
 * - take: the validator's cut, taken from that emission;
 * - take-adjusted: the emission left to nominators;
 * - net: take-adjusted minus the validator permit cost;
 * - annualized: each step repeated over a year (7200 blocks per day at 12
 *   seconds per block, 365 days per year), as amounts in rao and as fractions
 *   of the stake and of the emission (`takeShare`).
 *
 * Inputs are injected (`DelegationAprReader`) and time comes from an injected
 * clock, so outputs are deterministic plain JSON values. Rate math uses
 * `bigint` rao amounts, so no stake size can produce NaN, Infinity or
 * rounding drift; only bounded shares in [0, 1] are returned as numbers. Calls
 * pass the `CallGuard` as non-mutating requests and never sign or submit
 * extrinsics.
 */

import { formatRaoToTao } from "./formatters.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { BLOCK_TIME_SECONDS } from "./tao_conversion_tool.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_delegation_apr_breakdown`. */
export const DELEGATION_APR_BREAKDOWN_TOOL_NAME = "delegation_apr_breakdown";

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;

/** Seconds in a day and days in an annualised year (365-day year). */
const SECONDS_PER_DAY = 86_400;
const DAYS_PER_YEAR = 365;
/** Blocks per day at Finney's 12 second block time: `86400 / 12 = 7200`. */
export const BLOCKS_PER_DAY = SECONDS_PER_DAY / BLOCK_TIME_SECONDS;
/** Blocks in one annualised period: 7200 * 365 = 2_628_000. */
export const BLOCKS_PER_YEAR = BLOCKS_PER_DAY * DAYS_PER_YEAR;

/** Basis points in 100%: take is a u16 fraction in basis points. */
export const BASIS_POINTS = 10_000n;
/** Fractions are reported in millionths, i.e. rounded to 6 decimals. */
export const PPM = 1_000_000n;
/** Decimals kept for annual rates reported in percent. */
export const PERCENT_DECIMALS = 4;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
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
];

/** Injected inputs of one delegation APR breakdown. */
export interface DelegationAprInputs {
  /** Total stake of the validator in rao, positive. */
  stakeRao: bigint;
  /** Validator take in basis points of 100% (18 is 18%); integer in [0, 10000]. */
  takeBps: number;
  /** Emission paid per block to the validator's stake, in rao per block; integer >= 0. */
  emissionRaoPerBlock: bigint;
  /** Validator permit cost per block, in rao per block; integer >= 0, at most the emission. */
  validatorPermitCostRaoPerBlock: bigint;
}

/** Annualised emission amounts of the inputs, in rao. */
export interface DelegationAprAnnualized {
  /** Emission of one block repeated for a year: `emissionRaoPerBlock * BLOCKS_PER_YEAR`. */
  grossEmissionRao: string;
  /** Validator take for a year. */
  takeRao: string;
  /** Emission left to nominators for a year: gross emission minus take. */
  takeAdjustedRao: string;
  /** Net emission for a year: take-adjusted minus the permit cost for a year. */
  netRao: string;
}

/** Full APR breakdown of a delegated stake. */
export interface DelegationAprBreakdown {
  stakeRao: string;
  stakeTao: string;
  takeBps: number;
  emissionRaoPerBlock: string;
  validatorPermitCostRaoPerBlock: string;
  blocksPerYear: number;
  annualized: DelegationAprAnnualized;
  /** Annualised gross emission as a fraction of stake, rounded to 6 decimals. */
  grossApr: number;
  /** Share of the gross emission taken by the validator, in [0, 1], rounded to 6 decimals. */
  takeShare: number;
  /** Annualised take-adjusted emission as a fraction of stake, rounded to 6 decimals. */
  takeAdjustedApr: number;
  /** Annualised permit cost as a fraction of stake, rounded to 6 decimals. */
  permitCostApr: number;
  /** Annualised net emission as a fraction of stake, rounded to 6 decimals. */
  netApr: number;
  /** `grossApr * 100`, rounded to 4 decimals. */
  grossAprPercent: number;
  /** `takeAdjustedApr * 100`, rounded to 4 decimals. */
  takeAdjustedAprPercent: number;
  /** `permitCostApr * 100`, rounded to 4 decimals. */
  permitCostAprPercent: number;
  /** `netApr * 100`, rounded to 4 decimals. */
  netAprPercent: number;
}

/** Inputs of one validator delegation, as read by a `DelegationAprReader`. */
export interface DelegationAprSnapshot extends DelegationAprInputs {
  /** Netuid the inputs belong to; when present it must match the requested netuid. */
  netuid?: number;
  /** Block the inputs were read at; falls back to `reader.currentBlock()`. */
  block?: number;
}

/** Read-only view of delegation APR inputs; implementations must not submit extrinsics. */
export interface DelegationAprReader {
  /**
   * APR inputs of one validator delegation, or `undefined` when no data is
   * available for it. The injected inputs are used as-is: the tool never
   * derives stake, take, emission or permit cost from chain state.
   */
  delegationAprInputs(netuid: number): DelegationAprSnapshot | undefined;
  /** Block the inputs were read at, used when the snapshot carries no block. */
  currentBlock?(): number;
}

export interface DelegationAprBreakdownToolDeps {
  reader: DelegationAprReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** Handler output: the breakdown plus the request context it was computed in. */
export interface DelegationAprBreakdownReport extends DelegationAprBreakdown {
  /** Netuid named by the request, or `null` when the request names none (hub netuid 0 is used then). */
  netuid: number | null;
  /** Block the inputs were read at, or `null` when the reader reports none. */
  block: number | null;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: DELEGATION_APR_BREAKDOWN_TOOL_NAME,
  description:
    "Break down delegation APR from injected stake, take, emission and validator permit cost inputs: " +
    "gross, take, take-adjusted, net and annualized. Read-only: never stakes or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: {
        type: "integer",
        minimum: 0,
        maximum: MAX_NETUID,
        description: "Subnet netuid whose injected delegation inputs are broken down; defaults to the hub netuid 0",
      },
    },
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_delegation_apr_breakdown`. */
export const DELEGATION_APR_BREAKDOWN_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function assertBigInt(name: string, value: unknown): asserts value is bigint {
  if (typeof value !== "bigint") {
    throw new TypeError(`${name} must be a bigint rao amount, got ${String(value)}`);
  }
}

function assertNonNegativeBigInt(name: string, value: unknown): asserts value is bigint {
  assertBigInt(name, value);
  if (value < 0n) {
    throw new RangeError(`${name} must be non-negative, got ${value}`);
  }
}

function assertTakeBps(takeBps: unknown): asserts takeBps is number {
  if (typeof takeBps !== "number") {
    throw new TypeError(`takeBps must be an integer number of basis points, got ${String(takeBps)}`);
  }
  if (!Number.isInteger(takeBps)) {
    throw new RangeError(`takeBps must be an integer, got ${takeBps}`);
  }
  if (takeBps < 0 || BigInt(takeBps) > BASIS_POINTS) {
    throw new RangeError(`takeBps must be between 0 and ${BASIS_POINTS}, got ${takeBps}`);
  }
}

function assertInputs(inputs: DelegationAprInputs): void {
  if (typeof inputs !== "object" || inputs === null) {
    throw new TypeError("delegation APR inputs must be an object");
  }
  assertBigInt("stakeRao", inputs.stakeRao);
  if (inputs.stakeRao <= 0n) {
    throw new RangeError(`stakeRao must be positive, got ${inputs.stakeRao}`);
  }
  assertTakeBps(inputs.takeBps);
  assertNonNegativeBigInt("emissionRaoPerBlock", inputs.emissionRaoPerBlock);
  assertNonNegativeBigInt("validatorPermitCostRaoPerBlock", inputs.validatorPermitCostRaoPerBlock);
  if (inputs.validatorPermitCostRaoPerBlock > inputs.emissionRaoPerBlock) {
    throw new RangeError(
      `validatorPermitCostRaoPerBlock ${inputs.validatorPermitCostRaoPerBlock} exceeds ` +
        `emissionRaoPerBlock ${inputs.emissionRaoPerBlock}`,
    );
  }
}

/** `numerator / denominator` rounded half up for non-negative bigints. */
function roundHalfUpDiv(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return remainder * 2n >= denominator ? quotient + 1n : quotient;
}

/** `numerator / denominator` rounded half up to `decimals` decimals, as a number. */
function toDecimals(numerator: bigint, denominator: bigint, decimals: number): number {
  const scale = 10n ** BigInt(decimals);
  return Number(roundHalfUpDiv(numerator * scale, denominator)) / Number(scale);
}

/** `numerator / denominator` rounded half up to 6 decimals (`PPM` millionths). */
function toPpm(numerator: bigint, denominator: bigint): number {
  return Number(roundHalfUpDiv(numerator * PPM, denominator)) / Number(PPM);
}

/**
 * Break a delegation APR into gross, take, take-adjusted, net and annualized
 * figures. Pure and deterministic: the inputs are never mutated.
 *
 * Annualisation repeats the per-block emission, take and permit cost for
 * {@link BLOCKS_PER_YEAR} blocks (7200 blocks per day at 12 seconds per block,
 * 365 days per year), so every annualised amount is a whole number of rao:
 * - `grossEmissionRao = emissionRaoPerBlock * BLOCKS_PER_YEAR`;
 * - take is charged per block, `emissionRaoPerBlock * takeBps / 10000` rounded
 *   half up to whole rao, then repeated for the year;
 * - `takeAdjustedRao = grossEmissionRao - takeRao`;
 * - `netRao = takeAdjustedRao - validatorPermitCostRaoPerBlock * BLOCKS_PER_YEAR`.
 *
 * Rates divide those annualised amounts by the stake: `grossApr`,
 * `takeAdjustedApr`, `permitCostApr` and `netApr` are fractions rounded to 6
 * decimals, `takeShare` is the share of the gross emission taken in [0, 1],
 * and the `*Percent` figures are `rate * 100` rounded to 4 decimals.
 *
 * @throws TypeError if an amount is not a bigint or `takeBps` is not a number.
 * @throws RangeError if stake is not positive, `takeBps` is outside 0..10000,
 *   an amount is negative, or the permit cost exceeds the emission.
 */
export function computeDelegationApr(inputs: DelegationAprInputs): DelegationAprBreakdown {
  assertInputs(inputs);
  const { stakeRao, takeBps, emissionRaoPerBlock, validatorPermitCostRaoPerBlock } = inputs;

  const blocks = BigInt(BLOCKS_PER_YEAR);
  const grossEmissionRao = emissionRaoPerBlock * blocks;
  const takePerBlockRao = roundHalfUpDiv(emissionRaoPerBlock * BigInt(takeBps), BASIS_POINTS);
  const takeRao = takePerBlockRao * blocks;
  const takeAdjustedRao = grossEmissionRao - takeRao;
  const permitCostRao = validatorPermitCostRaoPerBlock * blocks;
  const netRao = takeAdjustedRao - permitCostRao;

  return {
    stakeRao: stakeRao.toString(),
    stakeTao: formatRaoToTao(stakeRao),
    takeBps,
    emissionRaoPerBlock: emissionRaoPerBlock.toString(),
    validatorPermitCostRaoPerBlock: validatorPermitCostRaoPerBlock.toString(),
    blocksPerYear: BLOCKS_PER_YEAR,
    annualized: {
      grossEmissionRao: grossEmissionRao.toString(),
      takeRao: takeRao.toString(),
      takeAdjustedRao: takeAdjustedRao.toString(),
      netRao: netRao.toString(),
    },
    grossApr: toPpm(grossEmissionRao, stakeRao),
    takeShare: emissionRaoPerBlock === 0n ? 0 : toPpm(takePerBlockRao, emissionRaoPerBlock),
    takeAdjustedApr: toPpm(takeAdjustedRao, stakeRao),
    permitCostApr: toPpm(permitCostRao, stakeRao),
    netApr: toPpm(netRao, stakeRao),
    grossAprPercent: toDecimals(grossEmissionRao * 100n, stakeRao, PERCENT_DECIMALS),
    takeAdjustedAprPercent: toDecimals(takeAdjustedRao * 100n, stakeRao, PERCENT_DECIMALS),
    permitCostAprPercent: toDecimals(permitCostRao * 100n, stakeRao, PERCENT_DECIMALS),
    netAprPercent: toDecimals(netRao * 100n, stakeRao, PERCENT_DECIMALS),
  };
}

function readNetuid(args: Args): number | null {
  const { netuid } = args;
  if (netuid === undefined) return null;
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
        `refusing mutating/extrinsic call: "${DELEGATION_APR_BREAKDOWN_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function delegationAprBreakdownToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return definition;
}

function readBlock(reader: DelegationAprReader, snapshot: DelegationAprSnapshot): number | null {
  const block = snapshot.block ?? reader.currentBlock?.();
  if (block === undefined) return null;
  if (!Number.isInteger(block) || block < 0) {
    throw new RangeError(`block must be a non-negative integer, got ${block}`);
  }
  return block;
}

/**
 * Build the tool's registry definition and its `tools/call` handler keyed by
 * the qualified name `sn0_delegation_apr_breakdown`.
 *
 * The handler rejects extrinsic-style and unknown arguments, asks the guard to
 * approve a non-mutating call, then reads the injected stake, take, emission
 * and validator permit cost inputs and breaks the APR down. Calls without a
 * `netuid` are checked and read against the hub netuid 0. Failures are thrown
 * so `handleMcpRequest` reports them as tool errors.
 */
export function buildDelegationAprBreakdownTool(deps: DelegationAprBreakdownToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);

  const handler: ToolHandler = (args): DelegationAprBreakdownReport => {
    assertReadOnlyArgs(args);
    const requestedNetuid = readNetuid(args);
    const netuid = requestedNetuid ?? HUB_NETUID;
    const decision = guard.check({
      toolName: DELEGATION_APR_BREAKDOWN_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const snapshot = reader.delegationAprInputs(netuid);
    if (snapshot === undefined) {
      throw new Error(`no delegation APR inputs available for netuid ${netuid}`);
    }
    if (snapshot.netuid !== undefined && snapshot.netuid !== netuid) {
      throw new RangeError(`delegation APR inputs are for netuid ${snapshot.netuid}, not ${netuid}`);
    }
    const block = readBlock(reader, snapshot);
    return { netuid: requestedNetuid, block, ...computeDelegationApr(snapshot) };
  };

  return { definition, handlers: { [DELEGATION_APR_BREAKDOWN_TOOL]: handler } };
}
