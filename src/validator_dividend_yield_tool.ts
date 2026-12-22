/**
 * Read-only `validator_dividend_yield` tool.
 *
 * Computes the dividend yield of a validator from injected inputs alone: its
 * stake, the emission paid to it per block and the dividends it earns per
 * block. Per-block amounts are annualised over {@link BLOCKS_PER_YEAR} blocks
 * (7200 blocks per day at 12 seconds per block, 365 days per year) and divided
 * by the stake.
 *
 * Inputs are injected (`ValidatorDividendYieldReader`) and time comes from an
 * injected clock, so outputs are deterministic plain JSON values. Amounts are
 * `bigint` rao and are returned as decimal strings; only rates are returned as
 * numbers, rounded half up to fixed decimals. Calls pass the `CallGuard` as
 * non-mutating requests and never sign or submit extrinsics.
 */

import { BLOCKS_PER_YEAR } from "./delegation_apr_breakdown_tool.js";
import { formatRaoToTao } from "./formatters.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_validator_dividend_yield`. */
export const VALIDATOR_DIVIDEND_YIELD_TOOL_NAME = "validator_dividend_yield";

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;

/** Decimals kept for rates reported as fractions. */
export const FRACTION_DECIMALS = 6;
/** Decimals kept for rates reported in percent. */
export const PERCENT_DECIMALS = 4;

/** Units of every figure in a {@link DividendYieldRecord}. */
export const DIVIDEND_YIELD_UNITS = Object.freeze({
  amounts: "rao",
  perBlockAmounts: "rao/block",
  annualizedAmounts: "rao/year",
  stakeTao: "tao",
  yields: "fraction/year",
  yieldPercents: "percent/year",
  dividendShare: "fraction",
} as const);

export type DividendYieldUnits = typeof DIVIDEND_YIELD_UNITS;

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

/** Injected inputs of one validator dividend yield. */
export interface DividendYieldInput {
  /** Total stake of the validator in rao, positive. */
  stakeRao: bigint;
  /** Emission paid to the validator per block, in rao per block; >= 0. */
  emissionRaoPerBlock: bigint;
  /** Dividends earned by the validator per block, in rao per block; >= 0, at most the emission. */
  dividendRaoPerBlock: bigint;
}

/** Deterministic dividend yield of a validator. */
export interface DividendYieldRecord {
  stakeRao: string;
  stakeTao: string;
  emissionRaoPerBlock: string;
  dividendRaoPerBlock: string;
  blocksPerYear: number;
  /** `emissionRaoPerBlock * blocksPerYear`. */
  annualEmissionRao: string;
  /** `dividendRaoPerBlock * blocksPerYear`. */
  annualDividendRao: string;
  /** Dividends as a share of emission in [0, 1]; 0 when emission is zero. */
  dividendShare: number;
  /** Annual emission divided by stake, rounded to 6 decimals. */
  emissionYield: number;
  /** Annual dividends divided by stake, rounded to 6 decimals. */
  dividendYield: number;
  /** `emissionYield * 100`, rounded to 4 decimals. */
  emissionYieldPercent: number;
  /** `dividendYield * 100`, rounded to 4 decimals. */
  dividendYieldPercent: number;
  units: DividendYieldUnits;
}

/** Inputs of one validator, as read by a `ValidatorDividendYieldReader`. */
export interface DividendYieldSnapshot extends DividendYieldInput {
  /** Block the inputs were read at. */
  block: number;
}

/** Read-only view of validator yield inputs; implementations must not submit extrinsics. */
export interface ValidatorDividendYieldReader {
  /** Yield inputs of a validator on a subnet, or `undefined` when none are available. */
  dividendYieldInputs(netuid: number, hotkey: string): DividendYieldSnapshot | undefined;
}

export interface ValidatorDividendYieldToolDeps {
  reader: ValidatorDividendYieldReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** Handler output: the yield record plus the request context it was computed in. */
export interface ValidatorDividendYieldReport extends DividendYieldRecord {
  netuid: number;
  hotkey: string;
  block: number;
}

export interface ValidatorDividendYieldTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: VALIDATOR_DIVIDEND_YIELD_TOOL_NAME,
  description:
    "Compute a validator's annual dividend and emission yield from injected stake, emission and dividend inputs. " +
    "Read-only: never stakes or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
      hotkey: { type: "string", minLength: 1, description: "Validator hotkey" },
    },
    required: ["netuid", "hotkey"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_validator_dividend_yield`. */
export const VALIDATOR_DIVIDEND_YIELD_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function assertNonNegativeBigInt(name: string, value: unknown): asserts value is bigint {
  if (typeof value !== "bigint") {
    throw new TypeError(`${name} must be a bigint rao amount, got ${String(value)}`);
  }
  if (value < 0n) {
    throw new RangeError(`${name} must be non-negative, got ${value}`);
  }
}

function assertInput(input: DividendYieldInput): void {
  if (typeof input !== "object" || input === null) {
    throw new TypeError("dividend yield input must be an object");
  }
  assertNonNegativeBigInt("stakeRao", input.stakeRao);
  if (input.stakeRao === 0n) {
    throw new RangeError("stakeRao must be positive, got 0");
  }
  assertNonNegativeBigInt("emissionRaoPerBlock", input.emissionRaoPerBlock);
  assertNonNegativeBigInt("dividendRaoPerBlock", input.dividendRaoPerBlock);
  if (input.dividendRaoPerBlock > input.emissionRaoPerBlock) {
    throw new RangeError(
      `dividendRaoPerBlock ${input.dividendRaoPerBlock} exceeds emissionRaoPerBlock ${input.emissionRaoPerBlock}`,
    );
  }
}

/** `numerator / denominator` rounded half up to `decimals` decimals, for non-negative bigints. */
function toDecimals(numerator: bigint, denominator: bigint, decimals: number): number {
  const scale = 10n ** BigInt(decimals);
  const scaled = numerator * scale;
  const quotient = scaled / denominator;
  const rounded = (scaled % denominator) * 2n >= denominator ? quotient + 1n : quotient;
  return Number(rounded) / Number(scale);
}

/**
 * Compute a validator's dividend yield. Pure and deterministic: the input is
 * never mutated and equal inputs give equal records.
 *
 * - `annualEmissionRao` and `annualDividendRao` repeat the per-block amounts
 *   for {@link BLOCKS_PER_YEAR} blocks, so they are whole rao;
 * - `emissionYield` and `dividendYield` divide those by the stake and are
 *   rounded half up to 6 decimals; the `*Percent` figures are the same rates
 *   times 100 rounded half up to 4 decimals;
 * - `dividendShare` is dividends over emission rounded to 6 decimals, 0 when
 *   the emission is zero.
 *
 * @throws TypeError if an amount is not a bigint.
 * @throws RangeError if stake is not positive, an amount is negative, or the
 *   dividends exceed the emission.
 */
export function computeDividendYield(input: DividendYieldInput): DividendYieldRecord {
  assertInput(input);
  const { stakeRao, emissionRaoPerBlock, dividendRaoPerBlock } = input;

  const blocks = BigInt(BLOCKS_PER_YEAR);
  const annualEmissionRao = emissionRaoPerBlock * blocks;
  const annualDividendRao = dividendRaoPerBlock * blocks;

  return {
    stakeRao: stakeRao.toString(),
    stakeTao: formatRaoToTao(stakeRao),
    emissionRaoPerBlock: emissionRaoPerBlock.toString(),
    dividendRaoPerBlock: dividendRaoPerBlock.toString(),
    blocksPerYear: BLOCKS_PER_YEAR,
    annualEmissionRao: annualEmissionRao.toString(),
    annualDividendRao: annualDividendRao.toString(),
    dividendShare:
      emissionRaoPerBlock === 0n ? 0 : toDecimals(dividendRaoPerBlock, emissionRaoPerBlock, FRACTION_DECIMALS),
    emissionYield: toDecimals(annualEmissionRao, stakeRao, FRACTION_DECIMALS),
    dividendYield: toDecimals(annualDividendRao, stakeRao, FRACTION_DECIMALS),
    emissionYieldPercent: toDecimals(annualEmissionRao * 100n, stakeRao, PERCENT_DECIMALS),
    dividendYieldPercent: toDecimals(annualDividendRao * 100n, stakeRao, PERCENT_DECIMALS),
    units: DIVIDEND_YIELD_UNITS,
  };
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function readHotkey(args: Args): string {
  const { hotkey } = args;
  if (typeof hotkey !== "string" || hotkey === "") {
    throw new TypeError("hotkey must be a non-empty string");
  }
  return hotkey;
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${VALIDATOR_DIVIDEND_YIELD_TOOL}" is read-only (argument "${key}")`,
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
 * approve a non-mutating call, then reads the validator's injected stake,
 * emission and dividend inputs and computes its dividend yield. Failures are
 * thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildValidatorDividendYieldTool(deps: ValidatorDividendYieldToolDeps): ValidatorDividendYieldTool {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): ValidatorDividendYieldReport => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const hotkey = readHotkey(args);
    const decision = guard.check({
      toolName: VALIDATOR_DIVIDEND_YIELD_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const snapshot = reader.dividendYieldInputs(netuid, hotkey);
    if (snapshot === undefined) {
      throw new Error(`no dividend yield inputs for hotkey "${hotkey}" on netuid ${netuid}`);
    }
    return { netuid, hotkey, block: snapshot.block, ...computeDividendYield(snapshot) };
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [VALIDATOR_DIVIDEND_YIELD_TOOL]: handler } };
}
