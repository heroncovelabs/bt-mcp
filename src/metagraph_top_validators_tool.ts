/**
 * Read-only `sn0_metagraph_top_validators` tool.
 *
 * Ranks the validators of a subnet metagraph snapshot by total stake and
 * returns the top `limit` of them. Ties are always broken by ascending uid,
 * so the ranking is total and deterministic regardless of snapshot order.
 *
 * Metagraph data comes from an injected `MetagraphValidatorSnapshot` and time
 * from an injected clock, so outputs are deterministic plain JSON values.
 * Calls pass the `CallGuard` as non-mutating requests and never sign or submit
 * extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Uids are stored on chain as u16. */
const MAX_UID = 65_535;

/** Number of validators returned when the caller configures no `limit`. */
export const DEFAULT_TOP_VALIDATORS_LIMIT = 10;

/** Upper bound accepted for `limit`, matching the neuron/top limits of sibling tools. */
export const MAX_TOP_VALIDATORS_LIMIT = 256;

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
 * One validator of a metagraph snapshot, as relevant to the stake ranking.
 * Only `uid`, `hotkey` and `totalStake` are read; additional metagraph fields
 * may be present and are ignored.
 */
export interface MetagraphValidator {
  uid: number;
  hotkey: string;
  /**
   * Total stake of the validator (TAO, or any consistent unit). For
   * convenience `stake` is accepted as an alias when `totalStake` is absent.
   */
  totalStake: number;
}

/** Validators of one subnet metagraph at a given block. */
export interface MetagraphValidatorSnapshot {
  block: number;
  validators: readonly MetagraphValidator[];
}

export interface MetagraphTopValidatorsToolDeps {
  /** Injected metagraph snapshot every call ranks; never fetched over the network. */
  snapshot: MetagraphValidatorSnapshot;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** One validator in the top-stake ranking. */
export interface RankedValidator {
  /** 1-based position in the full ranking (total stake descending, ties by ascending uid). */
  rank: number;
  uid: number;
  hotkey: string;
  /** Total stake, as read from the snapshot. */
  totalStake: number;
  /** Share of the snapshot's total stake, in [0, 1], rounded to 6 decimals. */
  stakeShare: number;
}

export interface TopValidatorsRanking {
  /** Number of validators in the snapshot, before the `limit` cut. */
  validatorCount: number;
  /** Sum of all validator total stake, rounded to 6 decimals. */
  totalStake: number;
  /** Effective number of validators returned at most. */
  limit: number;
  /** Top validators by total stake, at most `limit` entries. */
  validators: RankedValidator[];
}

export interface MetagraphTopValidatorsReport extends TopValidatorsRanking {
  block: number;
}

export interface MetagraphTopValidatorsTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "metagraph_top_validators",
  description:
    "Rank a subnet metagraph's validators by total stake and return the top `limit` of them, " +
    "breaking ties by ascending uid. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_TOP_VALIDATORS_LIMIT,
        default: DEFAULT_TOP_VALIDATORS_LIMIT,
        description: `Maximum number of validators to return (default ${DEFAULT_TOP_VALIDATORS_LIMIT})`,
      },
    },
    required: [],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_metagraph_top_validators`. */
export const METAGRAPH_TOP_VALIDATORS_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

/** Round to 6 decimals; `+ 0` turns `-0` into `0` for stable JSON. */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6 + 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readUid(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_UID) {
    throw new RangeError(`${field} must be an integer between 0 and ${MAX_UID}`);
  }
  // Normalize -0 to 0 so outputs are stable JSON without negative zero.
  return value === 0 ? 0 : value;
}

function readHotkey(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function readTotalStake(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${field} must be a finite non-negative number, got ${String(value)}`);
  }
  // Normalize -0 to 0 so outputs are stable JSON without negative zero.
  return value === 0 ? 0 : value;
}

/** Validate a standalone `limit` value (used by `rankMetagraphValidators`). */
function readLimitValue(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_TOP_VALIDATORS_LIMIT) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_TOP_VALIDATORS_LIMIT}`);
  }
  return value;
}

/** Validate the optional `limit` argument, applying the default when absent. */
function readLimit(args: Args): number {
  const { limit = DEFAULT_TOP_VALIDATORS_LIMIT } = args;
  return readLimitValue(limit);
}

/**
 * Rank metagraph validators by total stake and return the top `limit`.
 * Pure and deterministic: the input list is not mutated and the result does
 * not depend on input order. Ties in total stake break by ascending uid, so
 * the ranking is total.
 *
 * @throws TypeError when a validator is not an object or has an empty or
 *   non-string hotkey.
 * @throws RangeError when a uid is not an integer between 0 and 65535, a
 *   total stake is negative or not finite, a uid is duplicated, or `limit`
 *   is not an integer between 1 and `MAX_TOP_VALIDATORS_LIMIT`.
 */
export function rankMetagraphValidators(
  validators: readonly MetagraphValidator[],
  limit: number = DEFAULT_TOP_VALIDATORS_LIMIT,
): TopValidatorsRanking {
  if (!Array.isArray(validators)) {
    throw new TypeError("validators must be an array");
  }
  const effectiveLimit = readLimitValue(limit);

  const seen = new Set<number>();
  const parsed: MetagraphValidator[] = validators.map((raw, index) => {
    const field = `validators[${index}]`;
    if (!isObject(raw)) {
      throw new TypeError(`${field} must be an object`);
    }
    const uid = readUid(raw.uid, `${field}.uid`);
    if (seen.has(uid)) {
      throw new RangeError(`duplicate validator uid ${uid}`);
    }
    seen.add(uid);
    const hotkey = readHotkey(raw.hotkey, `${field}.hotkey`);
    const stake = raw.totalStake === undefined ? raw.stake : raw.totalStake;
    const totalStake = readTotalStake(stake, `${field}.totalStake`);
    return { uid, hotkey, totalStake };
  });

  const total = parsed.reduce((sum, validator) => sum + validator.totalStake, 0);
  const ordered = [...parsed].sort((a, b) =>
    a.totalStake === b.totalStake ? a.uid - b.uid : a.totalStake > b.totalStake ? -1 : 1,
  );
  const ranked = ordered.slice(0, effectiveLimit).map(
    (validator, index): RankedValidator => ({
      rank: index + 1,
      uid: validator.uid,
      hotkey: validator.hotkey,
      totalStake: validator.totalStake,
      stakeShare: total === 0 ? 0 : round6(validator.totalStake / total),
    }),
  );

  return {
    validatorCount: parsed.length,
    totalStake: round6(total),
    limit: effectiveLimit,
    validators: ranked,
  };
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${METAGRAPH_TOP_VALIDATORS_TOOL}" is read-only (argument "${key}")`,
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
 * approve a non-mutating hub call, then ranks the injected metagraph snapshot
 * and returns its top validators. Failures are thrown so `handleMcpRequest`
 * reports them as tool errors.
 */
export function buildMetagraphTopValidatorsTool(
  deps: MetagraphTopValidatorsToolDeps,
): MetagraphTopValidatorsTool {
  const { snapshot, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): MetagraphTopValidatorsReport => {
    assertReadOnlyArgs(args);
    const limit = readLimit(args);
    const decision = guard.check({
      toolName: METAGRAPH_TOP_VALIDATORS_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const ranking = rankMetagraphValidators(snapshot.validators, limit);
    return { block: snapshot.block, ...ranking };
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [METAGRAPH_TOP_VALIDATORS_TOOL]: handler } };
}
