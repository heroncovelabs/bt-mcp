/**
 * High-level read-only MCP tool `sn0_subnet_fee_estimator`.
 *
 * Estimates what common Bittensor operations (stake, unstake, set_weights,
 * register) cost on a subnet: the transaction fee of the signed extrinsic
 * (base + length + weight fee), the TAO/alpha swap fee charged by the subnet
 * pool on stake and unstake, and the registration burn. Fee parameters come
 * from an injected `FeeParameterReader`; nothing is signed or submitted. Rao
 * amounts are handled as `bigint` and emitted as decimal strings, so outputs
 * are exact, deterministic plain JSON values.
 */

import { formatRaoToTao } from "./formatters.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { taoToRao } from "./tao_conversion_tool.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_fee_estimator`. */
export const FEE_ESTIMATOR_TOOL_NAME = "subnet_fee_estimator";
export const FEE_ESTIMATOR_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, FEE_ESTIMATOR_TOOL_NAME);

/** Operations the tool can estimate, in report order. */
export const FEE_OPERATIONS = ["stake", "unstake", "set_weights", "register"] as const;
export type FeeOperation = (typeof FEE_OPERATIONS)[number];

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Root subnet: stake is held as TAO, so stake and unstake involve no swap. */
const ROOT_NETUID = 0;
/** Swap fee rates are u16 fractions of this denominator, as in the subtensor swap pallet. */
export const SWAP_FEE_RATE_DENOMINATOR = 65_535;
/** Default stake/unstake amount: 1 TAO (or 1 alpha). */
export const DEFAULT_AMOUNT_TAO = "1";
/** Default and largest number of UIDs a `set_weights` call carries. */
export const DEFAULT_WEIGHT_COUNT = 256;
export const MAX_WEIGHT_COUNT = 4_096;

/**
 * Estimated bytes of a signed extrinsic outside its call: version, signer
 * address, sr25519 signature, era, nonce and tip.
 */
export const SIGNED_ENVELOPE_BYTES = 110;
/** Pallet and call index prefix of every call. */
const CALL_INDEX_BYTES = 2;
const ACCOUNT_ID_BYTES = 32;
const NETUID_BYTES = 2;
const U16_BYTES = 2;
const U64_BYTES = 8;

/** Fractions are reported in millionths, i.e. rounded to 6 decimals. */
const PPM = 1_000_000;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid", "operations", "amountTao", "weightCount"]);

/** Runtime fee parameters of one subnet. */
export interface RuntimeFeeParameters {
  /** Fixed fee charged on every signed extrinsic. */
  baseFeeRao: bigint;
  /** Length fee charged per encoded extrinsic byte. */
  byteFeeRao: bigint;
  /** Dispatch weight fee of each operation. */
  weightFeeRao: Readonly<Record<FeeOperation, bigint>>;
  /** Pool swap fee as a u16 fraction of {@link SWAP_FEE_RATE_DENOMINATOR}. */
  swapFeeRate: number;
  /** Current UID registration burn. */
  burnRao: bigint;
  /** Subnet pool reserves (1 alpha = 10^9 alpha rao). */
  taoReserveRao: bigint;
  alphaReserveRao: bigint;
}

/** Read-only view of runtime fee parameters; implementations must not submit extrinsics. */
export interface FeeParameterReader {
  /** Fee parameters of subnet `netuid`, or `undefined` when no data is available. */
  feeParameters(netuid: number): RuntimeFeeParameters | undefined;
}

export interface SubnetFeeEstimatorDeps {
  fees: FeeParameterReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface FeeEstimateRequest {
  /** Operations to estimate; defaults to all of {@link FEE_OPERATIONS}. */
  operations?: readonly FeeOperation[];
  /** TAO staked, or alpha unstaked, in rao; defaults to 1 TAO. */
  amountRao?: bigint;
  /** UIDs carried by `set_weights`; defaults to {@link DEFAULT_WEIGHT_COUNT}. */
  weightCount?: number;
}

/** Transaction fee of one signed extrinsic, in rao as decimal strings. */
export interface ExtrinsicFee {
  encodedLengthBytes: number;
  baseFeeRao: string;
  lengthFeeRao: string;
  weightFeeRao: string;
  totalRao: string;
}

/** Pool swap performed by a stake (TAO -> alpha) or unstake (alpha -> TAO). */
export interface SwapFeeBreakdown {
  direction: "tao_to_alpha" | "alpha_to_tao";
  /** Amounts are rao of the input asset, except `amountOutRao` (output asset) and `feeTaoRao`. */
  amountInRao: string;
  feeRao: string;
  netAmountInRao: string;
  /** Constant-product output of swapping `netAmountInRao`, rounded down. */
  amountOutRao: string;
  /** Swap fee valued in TAO rao at the pool spot price, rounded down. */
  feeTaoRao: string;
}

export interface OperationFeeEstimate {
  operation: FeeOperation;
  extrinsicFee: ExtrinsicFee;
  /** `null` for operations without a swap, and for stake/unstake on the root subnet. */
  swap: SwapFeeBreakdown | null;
  /** Registration burn for `register`, otherwise `null`. */
  burnRao: string | null;
  /** Extrinsic fee + swap fee in TAO + burn. */
  totalCostRao: string;
  totalCostTao: string;
}

export interface SubnetFeeEstimate {
  netuid: number;
  /** Swap fee as a fraction in [0, 1], rounded to 6 decimals. */
  swapFeeRate: number;
  estimates: OperationFeeEstimate[];
  /** One-line human-readable summary for the agent. */
  summary: string;
}

type Args = Record<string, unknown>;

function assertRao(name: string, value: bigint): void {
  if (typeof value !== "bigint" || value < 0n) {
    throw new RangeError(`${name} must be a non-negative bigint rao amount`);
  }
}

function validateParameters(params: RuntimeFeeParameters): void {
  assertRao("baseFeeRao", params.baseFeeRao);
  assertRao("byteFeeRao", params.byteFeeRao);
  for (const operation of FEE_OPERATIONS) {
    assertRao(`weightFeeRao.${operation}`, params.weightFeeRao[operation]);
  }
  const { swapFeeRate } = params;
  if (!Number.isInteger(swapFeeRate) || swapFeeRate < 0 || swapFeeRate > SWAP_FEE_RATE_DENOMINATOR) {
    throw new RangeError(`swapFeeRate must be an integer between 0 and ${SWAP_FEE_RATE_DENOMINATOR}`);
  }
  assertRao("burnRao", params.burnRao);
  assertRao("taoReserveRao", params.taoReserveRao);
  assertRao("alphaReserveRao", params.alphaReserveRao);
}

/** Bytes of the SCALE compact length prefix of a vector with `length` items. */
function compactLengthBytes(length: number): number {
  if (length < 1 << 6) return 1;
  if (length < 1 << 14) return 2;
  return 4;
}

/** Estimated encoded length of the signed extrinsic performing `operation`. */
export function encodedExtrinsicLength(operation: FeeOperation, weightCount: number = DEFAULT_WEIGHT_COUNT): number {
  let callBytes: number;
  switch (operation) {
    case "stake":
    case "unstake":
      // add_stake / remove_stake(hotkey, netuid, amount)
      callBytes = ACCOUNT_ID_BYTES + NETUID_BYTES + U64_BYTES;
      break;
    case "register":
      // burned_register(netuid, hotkey)
      callBytes = NETUID_BYTES + ACCOUNT_ID_BYTES;
      break;
    case "set_weights": {
      // set_weights(netuid, dests: Vec<u16>, weights: Vec<u16>, version_key)
      const vectorBytes = compactLengthBytes(weightCount) + weightCount * U16_BYTES;
      callBytes = NETUID_BYTES + 2 * vectorBytes + U64_BYTES;
      break;
    }
  }
  return SIGNED_ENVELOPE_BYTES + CALL_INDEX_BYTES + callBytes;
}

function estimateSwap(
  netuid: number,
  operation: "stake" | "unstake",
  params: RuntimeFeeParameters,
  amountRao: bigint,
): SwapFeeBreakdown {
  const { taoReserveRao, alphaReserveRao } = params;
  if (taoReserveRao === 0n || alphaReserveRao === 0n) {
    throw new RangeError(`subnet ${netuid} alpha pool is empty; cannot price a ${operation} swap`);
  }
  const fee = (amountRao * BigInt(params.swapFeeRate)) / BigInt(SWAP_FEE_RATE_DENOMINATOR);
  const net = amountRao - fee;
  const [reserveIn, reserveOut] =
    operation === "stake" ? [taoReserveRao, alphaReserveRao] : [alphaReserveRao, taoReserveRao];
  return {
    direction: operation === "stake" ? "tao_to_alpha" : "alpha_to_tao",
    amountInRao: amountRao.toString(),
    feeRao: fee.toString(),
    netAmountInRao: net.toString(),
    amountOutRao: ((reserveOut * net) / (reserveIn + net)).toString(),
    feeTaoRao: (operation === "stake" ? fee : (fee * taoReserveRao) / alphaReserveRao).toString(),
  };
}

/**
 * Estimate the cost of each requested operation on subnet `netuid` from its
 * runtime fee parameters.
 *
 * Swap fees round down, as does the constant-product output. Stake and
 * unstake on the root subnet involve no swap.
 *
 * @throws RangeError for invalid parameters or request values, or when a
 *   stake/unstake swap must be priced against an empty pool.
 */
export function estimateOperationFees(
  netuid: number,
  params: RuntimeFeeParameters,
  request: FeeEstimateRequest = {},
): OperationFeeEstimate[] {
  const {
    operations = FEE_OPERATIONS,
    amountRao = taoToRao(DEFAULT_AMOUNT_TAO),
    weightCount = DEFAULT_WEIGHT_COUNT,
  } = request;
  validateParameters(params);
  if (typeof amountRao !== "bigint" || amountRao <= 0n) {
    throw new RangeError("amountRao must be a positive bigint rao amount");
  }
  if (!Number.isInteger(weightCount) || weightCount < 1 || weightCount > MAX_WEIGHT_COUNT) {
    throw new RangeError(`weightCount must be an integer between 1 and ${MAX_WEIGHT_COUNT}`);
  }

  return operations.map((operation) => {
    if (!FEE_OPERATIONS.includes(operation)) {
      throw new RangeError(`unknown operation "${String(operation)}"`);
    }
    const encodedLengthBytes = encodedExtrinsicLength(operation, weightCount);
    const lengthFee = params.byteFeeRao * BigInt(encodedLengthBytes);
    const weightFee = params.weightFeeRao[operation];
    const extrinsicTotal = params.baseFeeRao + lengthFee + weightFee;
    const swap =
      (operation === "stake" || operation === "unstake") && netuid !== ROOT_NETUID
        ? estimateSwap(netuid, operation, params, amountRao)
        : null;
    const burn = operation === "register" ? params.burnRao : null;
    const total = extrinsicTotal + (swap === null ? 0n : BigInt(swap.feeTaoRao)) + (burn ?? 0n);
    return {
      operation,
      extrinsicFee: {
        encodedLengthBytes,
        baseFeeRao: params.baseFeeRao.toString(),
        lengthFeeRao: lengthFee.toString(),
        weightFeeRao: weightFee.toString(),
        totalRao: extrinsicTotal.toString(),
      },
      swap,
      burnRao: burn === null ? null : burn.toString(),
      totalCostRao: total.toString(),
      totalCostTao: formatRaoToTao(total),
    };
  });
}

/**
 * Build the fee estimate report of subnet `netuid`.
 *
 * @throws Error when the subnet has no fee parameters, plus anything
 *   {@link estimateOperationFees} throws.
 */
export function buildSubnetFeeEstimate(
  fees: FeeParameterReader,
  netuid: number,
  request: FeeEstimateRequest = {},
): SubnetFeeEstimate {
  const params = fees.feeParameters(netuid);
  if (params === undefined) {
    throw new Error(`no fee parameters for subnet ${netuid}`);
  }
  const estimates = estimateOperationFees(netuid, params, request);
  const swapFeeRate = Math.round((params.swapFeeRate / SWAP_FEE_RATE_DENOMINATOR) * PPM) / PPM;
  const costs = estimates.map((e) => `${e.operation} ${e.totalCostTao} TAO`).join(", ");
  return {
    netuid,
    swapFeeRate,
    estimates,
    summary: `SN${netuid} estimated costs: ${costs} (swap fee ${(swapFeeRate * 100).toFixed(4)}%)`,
  };
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function readOperations(args: Args): FeeOperation[] {
  const { operations = [...FEE_OPERATIONS] } = args;
  if (!Array.isArray(operations) || operations.length === 0 || operations.length > FEE_OPERATIONS.length) {
    throw new RangeError(`operations must be a non-empty array of ${FEE_OPERATIONS.join(", ")}`);
  }
  for (const operation of operations) {
    if (!FEE_OPERATIONS.includes(operation as FeeOperation)) {
      throw new RangeError(`unknown operation "${String(operation)}"; expected one of ${FEE_OPERATIONS.join(", ")}`);
    }
  }
  if (new Set(operations).size !== operations.length) {
    throw new RangeError("operations must not contain duplicates");
  }
  return operations as FeeOperation[];
}

function readAmount(args: Args): bigint {
  const { amountTao = DEFAULT_AMOUNT_TAO } = args;
  if (typeof amountTao === "number" && !Number.isFinite(amountTao)) {
    throw new RangeError(`amountTao must be a finite amount, got ${amountTao}`);
  }
  if (typeof amountTao !== "number" && typeof amountTao !== "string") {
    throw new TypeError("amountTao must be a number or decimal string");
  }
  const rao = taoToRao(String(amountTao));
  if (rao <= 0n) {
    throw new RangeError(`amountTao must be positive, got ${String(amountTao)}`);
  }
  return rao;
}

function readWeightCount(args: Args): number {
  const { weightCount = DEFAULT_WEIGHT_COUNT } = args;
  if (
    typeof weightCount !== "number" ||
    !Number.isInteger(weightCount) ||
    weightCount < 1 ||
    weightCount > MAX_WEIGHT_COUNT
  ) {
    throw new RangeError(`weightCount must be an integer between 1 and ${MAX_WEIGHT_COUNT}`);
  }
  return weightCount;
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetFeeEstimatorToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: FEE_ESTIMATOR_TOOL_NAME,
          description:
            "Read-only fee estimate for stake, unstake, set_weights and register on a subnet: " +
            "extrinsic base/length/weight fees, TAO/alpha swap fee breakdown and registration burn.",
          inputSchema: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
              operations: {
                type: "array",
                items: { type: "string", enum: [...FEE_OPERATIONS] },
                minItems: 1,
                maxItems: FEE_OPERATIONS.length,
                uniqueItems: true,
                description: "Operations to estimate; defaults to all",
              },
              amountTao: {
                type: ["number", "string"],
                default: DEFAULT_AMOUNT_TAO,
                description: "Positive TAO staked or alpha unstaked",
              },
              weightCount: {
                type: "integer",
                minimum: 1,
                maximum: MAX_WEIGHT_COUNT,
                default: DEFAULT_WEIGHT_COUNT,
                description: "UIDs carried by set_weights",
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
 * Build the `sn0_subnet_fee_estimator` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler rejects unknown arguments, validates the rest, then asks the
 * guard to approve a non-mutating call before reading fee parameters.
 * Failures are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetFeeEstimatorTool(deps: SubnetFeeEstimatorDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { fees, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${FEE_ESTIMATOR_QUALIFIED_NAME} is read-only`);
      }
    }
    const netuid = readNetuid(args);
    const request: FeeEstimateRequest = {
      operations: readOperations(args),
      amountRao: readAmount(args),
      weightCount: readWeightCount(args),
    };
    const decision = guard.check({
      toolName: FEE_ESTIMATOR_QUALIFIED_NAME,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return buildSubnetFeeEstimate(fees, netuid, request);
  };

  return {
    definition: subnetFeeEstimatorToolDefinition(),
    handlers: { [FEE_ESTIMATOR_QUALIFIED_NAME]: handler },
  };
}
