/**
 * Read-only `sn0_validator_dividend_share` tool.
 *
 * Computes how a subnet's validator dividends are shared out: each validator's
 * share of total stake, its share of total dividends, and the difference
 * between the two, together with subnet-wide totals.
 *
 * Validator stake and dividends records come from an injected
 * `ValidatorDividendReader` and time from an injected clock, so outputs are
 * deterministic plain JSON values. Calls pass the `CallGuard` as non-mutating
 * requests and never sign or submit extrinsics.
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
 * Stake and dividends of one validator. Additional fields (uid, coldkey, ...)
 * may be present and are ignored.
 */
export interface ValidatorDividendRecord {
  /** Validator hotkey; must be a non-empty string unique within the records. */
  hotkey: string;
  /** Non-negative stake amount (TAO, or any consistent unit). */
  stake: number;
  /** Non-negative dividends earned over the reporting period. */
  dividends: number;
}

/** Validator records of a subnet at a given block. */
export interface ValidatorDividendSnapshot {
  block: number;
  validators: readonly ValidatorDividendRecord[];
}

/** Read-only view of validator state; implementations must not submit extrinsics. */
export interface ValidatorDividendReader {
  /** Validator records of a subnet, or `undefined` when the subnet does not exist. */
  validatorDividends(netuid: number): ValidatorDividendSnapshot | undefined;
}

export interface ValidatorDividendShareToolDeps {
  reader: ValidatorDividendReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface ValidatorDividendShare {
  hotkey: string;
  /** Stake rounded to 6 decimals. */
  stake: number;
  /** Dividends rounded to 6 decimals. */
  dividends: number;
  /** Share of total stake, in [0, 1]; 0 when total stake is zero. */
  stakeShare: number;
  /** Share of total dividends, in [0, 1]; 0 when total dividends are zero. */
  dividendShare: number;
  /** `dividendShare - stakeShare`: positive when earning more than its stake weight. */
  shareDelta: number;
}

export interface ValidatorDividendShareSummary {
  validatorCount: number;
  /** Sum of all validator stake, rounded to 6 decimals. */
  totalStake: number;
  /** Sum of all validator dividends, rounded to 6 decimals. */
  totalDividends: number;
  /** Validators ordered by dividend share descending, then hotkey ascending. */
  shares: ValidatorDividendShare[];
}

export interface ValidatorDividendShareReport extends ValidatorDividendShareSummary {
  netuid: number;
  block: number;
}

export interface ValidatorDividendShareTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "validator_dividend_share",
  description:
    "Compute each validator's share of subnet stake and dividends, and the gap between them, with subnet totals. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_validator_dividend_share`. */
export const VALIDATOR_DIVIDEND_SHARE_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

/** Round to 6 decimals; `+ 0` turns `-0` into `0` for stable JSON. */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6 + 0;
}

function share(part: number, total: number): number {
  return total === 0 ? 0 : part / total;
}

function readAmount(field: "stake" | "dividends", value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${field} must be a finite non-negative number, got ${String(value)}`);
  }
  return value;
}

/**
 * Compute validator dividend shares for a list of validator records. Pure and
 * deterministic: the result does not depend on input order and the input is
 * not mutated.
 *
 * Throws a `TypeError` for a missing or duplicate hotkey and a `RangeError`
 * when any stake or dividends value is negative or not finite.
 */
export function computeValidatorDividendShares(
  records: readonly ValidatorDividendRecord[],
): ValidatorDividendShareSummary {
  const seen = new Set<string>();
  const validators = records.map((record) => {
    const { hotkey } = record;
    if (typeof hotkey !== "string" || hotkey === "") {
      throw new TypeError("hotkey must be a non-empty string");
    }
    if (seen.has(hotkey)) {
      throw new TypeError(`duplicate hotkey "${hotkey}"`);
    }
    seen.add(hotkey);
    return {
      hotkey,
      stake: readAmount("stake", record.stake),
      dividends: readAmount("dividends", record.dividends),
    };
  });

  const totalStake = validators.reduce((sum, v) => sum + v.stake, 0);
  const totalDividends = validators.reduce((sum, v) => sum + v.dividends, 0);

  const shares = validators
    .map((v) => {
      const stakeShare = share(v.stake, totalStake);
      const dividendShare = share(v.dividends, totalDividends);
      return {
        hotkey: v.hotkey,
        stake: round6(v.stake),
        dividends: round6(v.dividends),
        stakeShare: round6(stakeShare),
        dividendShare: round6(dividendShare),
        shareDelta: round6(dividendShare - stakeShare),
      };
    })
    .sort((a, b) => b.dividendShare - a.dividendShare || (a.hotkey < b.hotkey ? -1 : a.hotkey > b.hotkey ? 1 : 0));

  return {
    validatorCount: validators.length,
    totalStake: round6(totalStake),
    totalDividends: round6(totalDividends),
    shares,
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
        `refusing mutating/extrinsic call: "${VALIDATOR_DIVIDEND_SHARE_TOOL}" is read-only (argument "${key}")`,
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
 * approve a non-mutating call, then reads the subnet's validator records and
 * computes their dividend shares. Failures are thrown so `handleMcpRequest`
 * reports them as tool errors.
 */
export function buildValidatorDividendShareTool(deps: ValidatorDividendShareToolDeps): ValidatorDividendShareTool {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): ValidatorDividendShareReport => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const decision = guard.check({
      toolName: VALIDATOR_DIVIDEND_SHARE_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const snapshot = reader.validatorDividends(netuid);
    if (snapshot === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    const summary = computeValidatorDividendShares(snapshot.validators);
    return { netuid, block: snapshot.block, ...summary };
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [VALIDATOR_DIVIDEND_SHARE_TOOL]: handler } };
}
