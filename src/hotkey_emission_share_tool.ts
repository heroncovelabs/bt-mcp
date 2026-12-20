/**
 * Read-only `sn0_hotkey_emission_share` tool.
 *
 * Computes each hotkey's deterministic share of emission from injected
 * per-UID emission records. Every record ties one UID to its hotkey and the
 * emission that UID earned; a hotkey that controls several UIDs (for example
 * a hotkey re-registered at a new UID) has those emissions pooled, so its
 * share reflects everything it earned.
 *
 * For each hotkey the report gives:
 * - `emission`: total emission pooled across its UIDs, rounded to 6 decimals;
 * - `emissionShare`: `emission / totalEmission`, a fraction in [0, 1] rounded
 *   to 6 decimals (`0` when the total emission is 0);
 * - `uids`: the UIDs the hotkey holds, ascending.
 *
 * Records are injected snapshot records (plain objects carrying `uid`,
 * `hotkey` and `emission`); the tool never reads the chain, never signs or
 * submits extrinsics, and returns deterministic plain JSON values. Hotkeys are
 * listed highest share first and ties are broken by ascending hotkey, so the
 * report depends only on the set of records and not on their input order.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_hotkey_emission_share`. */
export const HOTKEY_EMISSION_SHARE_TOOL_NAME = "hotkey_emission_share";

/** Qualified MCP name of the tool: `sn0_hotkey_emission_share`. */
export const HOTKEY_EMISSION_SHARE_QUALIFIED_NAME = qualifyToolName(
  HUB_NETUID,
  HOTKEY_EMISSION_SHARE_TOOL_NAME,
);

/** Largest UID stored on chain (u16). */
const MAX_UID = 65_535;
/** Decimal places kept for shares so outputs are stable plain JSON. */
const RATIO_DECIMALS = 1e6;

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

/** Emission earned by one hotkey at one UID. Extra fields are ignored. */
export interface HotkeyEmissionRecord {
  /** UID that earned the emission (integer in [0, 65535]). */
  uid: number;
  /** Hotkey controlling the UID; a non-empty string, reusable across UIDs. */
  hotkey: string;
  /** Emission earned at the UID; finite and non-negative. */
  emission: number;
}

/** A hotkey and its pooled share of total emission. */
export interface HotkeyEmissionShare {
  hotkey: string;
  /** Sum of the hotkey's emission across its UIDs, rounded to 6 decimals. */
  emission: number;
  /** `emission / totalEmission`, rounded to 6 decimals; 0 when the total is 0. */
  emissionShare: number;
  /** UIDs held by the hotkey, ascending. */
  uids: number[];
}

/** Deterministic emission share report across hotkeys. */
export interface HotkeyEmissionShareResult {
  /** Sum of every record's emission, rounded to 6 decimals. */
  totalEmission: number;
  /** Record count, before any per-UID limit. */
  uidCount: number;
  /** Distinct hotkeys reported. */
  hotkeyCount: number;
  /** Hotkeys ordered by emission share descending, then hotkey ascending. */
  shares: HotkeyEmissionShare[];
  /** One-line human-readable summary for the agent. */
  summary: string;
}

const TOOL: SubnetTool = {
  name: HOTKEY_EMISSION_SHARE_TOOL_NAME,
  description:
    "Read-only emission share per hotkey from injected per-UID emission records: pools each " +
    "hotkey's emission across its UIDs and reports its deterministic share of total emission " +
    "(highest share first, ties by ascending hotkey). Never reads the chain or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      records: {
        type: "array",
        items: {
          type: "object",
          properties: {
            uid: { type: "integer", minimum: 0, maximum: MAX_UID, description: "UID earning the emission" },
            hotkey: { type: "string", minLength: 1, description: "Hotkey controlling the UID" },
            emission: {
              type: "number",
              minimum: 0,
              description: "Emission earned at the UID (finite, non-negative)",
            },
          },
          required: ["uid", "hotkey", "emission"],
          additionalProperties: false,
        },
        description: "Per-UID emission records of the epoch to summarise",
      },
    },
    required: ["records"],
    additionalProperties: false,
  },
};

type Args = Record<string, unknown>;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function round6(value: number): number {
  // `|| 0` normalizes -0 so shares always serialize and compare as plain 0.
  return Math.round(value * RATIO_DECIMALS) / RATIO_DECIMALS || 0;
}

/**
 * Validate the emission records and return a normalized copy of the fields
 * the report uses. The input array and its records are never mutated.
 *
 * @throws TypeError when `records` is not an array, a record is not an object,
 *   or a hotkey is not a non-empty string.
 * @throws RangeError when a UID is out of range or duplicated, or an emission
 *   is not a finite non-negative number.
 */
function normalizeRecords(records: readonly HotkeyEmissionRecord[]): HotkeyEmissionRecord[] {
  const raw: unknown = records;
  if (!Array.isArray(raw)) {
    throw new TypeError("records must be an array of per-UID emission records");
  }
  const seenUids = new Set<number>();
  const normalized: HotkeyEmissionRecord[] = [];
  raw.forEach((entry, index) => {
    if (!isObject(entry)) {
      throw new TypeError(`records[${index}] must be an object with uid, hotkey and emission`);
    }
    const { uid, hotkey, emission } = entry;
    if (typeof uid !== "number" || !Number.isInteger(uid) || uid < 0 || uid > MAX_UID) {
      throw new RangeError(`invalid uid ${String(uid)}; expected an integer between 0 and ${MAX_UID}`);
    }
    if (seenUids.has(uid)) {
      throw new RangeError(`duplicate emission record for uid ${uid}`);
    }
    if (typeof hotkey !== "string" || hotkey.length === 0) {
      throw new TypeError(`record for uid ${uid} must have a non-empty string hotkey`);
    }
    if (typeof emission !== "number" || !Number.isFinite(emission) || emission < 0) {
      throw new RangeError(`uid ${uid} emission must be a finite non-negative number`);
    }
    seenUids.add(uid);
    normalized.push({ uid, hotkey, emission });
  });
  return normalized;
}

function summarize(result: Omit<HotkeyEmissionShareResult, "summary">): string {
  if (result.hotkeyCount === 0) {
    return "Computed emission shares for 0 hotkeys across 0 uids: no emission records";
  }
  const top = result.shares[0];
  return (
    `Computed emission shares for ${result.hotkeyCount} hotkeys across ${result.uidCount} uids: ` +
    `top hotkey ${top.hotkey} at share ${top.emissionShare} (emission ${top.emission}); ` +
    `total emission ${result.totalEmission}`
  );
}

/**
 * Compute each hotkey's share of total emission from per-UID emission
 * `records`. Pure, deterministic and strictly read-only: the records are not
 * mutated and nothing is read from the chain.
 *
 * Records may be given in any order; each hotkey's emission is the sum of its
 * records' emission and its share is that sum divided by the total emission.
 * The report lists hotkeys highest share first with ties broken by ascending
 * hotkey, so the output depends only on the set of records. An empty snapshot
 * returns an empty report. Every share is `0` when the total emission is `0`.
 *
 * @throws TypeError when `records` is not an array, a record is not an object,
 *   or a hotkey is not a non-empty string.
 * @throws RangeError for an out-of-range or duplicated uid, or an emission
 *   that is not a finite non-negative number.
 */
export function computeHotkeyEmissionShare(
  records: readonly HotkeyEmissionRecord[],
): HotkeyEmissionShareResult {
  const normalized = normalizeRecords(records);
  const totalEmission = round6(normalized.reduce((sum, record) => sum + record.emission, 0));

  const byHotkey = new Map<string, { emission: number; uids: number[] }>();
  for (const record of normalized) {
    const pooled = byHotkey.get(record.hotkey);
    if (pooled === undefined) {
      byHotkey.set(record.hotkey, { emission: record.emission, uids: [record.uid] });
    } else {
      pooled.emission += record.emission;
      pooled.uids.push(record.uid);
    }
  }

  const shares = [...byHotkey.entries()]
    .map(([hotkey, pooled]): HotkeyEmissionShare => {
      const emission = round6(pooled.emission);
      return {
        hotkey,
        emission,
        emissionShare: totalEmission === 0 ? 0 : round6(emission / totalEmission),
        uids: pooled.uids.slice().sort((a, b) => a - b),
      };
    })
    .sort((a, b) => b.emissionShare - a.emissionShare || compareStrings(a.hotkey, b.hotkey));

  const result = {
    totalEmission,
    uidCount: normalized.length,
    hotkeyCount: shares.length,
    shares,
  };
  return { ...result, summary: summarize(result) };
}

function assertReadOnlyArgs(args: Args): void {
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${HOTKEY_EMISSION_SHARE_QUALIFIED_NAME}" is read-only ` +
          `(argument "${key}")`,
      );
    }
    if (key !== "records") {
      throw new TypeError(
        `unknown argument "${key}"; ${HOTKEY_EMISSION_SHARE_QUALIFIED_NAME} is read-only`,
      );
    }
  }
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function hotkeyEmissionShareToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return definition;
}

/**
 * Build the `sn0_hotkey_emission_share` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler rejects extrinsic-style and unknown arguments, validates the
 * injected `records`, asks the guard to approve a non-mutating hub call, then
 * computes each hotkey's emission share. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildHotkeyEmissionShareTool(deps: {
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const result = computeHotkeyEmissionShare(args.records as readonly HotkeyEmissionRecord[]);
    const decision = guard.check({
      toolName: HOTKEY_EMISSION_SHARE_QUALIFIED_NAME,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return result;
  };

  return {
    definition: hotkeyEmissionShareToolDefinition(),
    handlers: { [HOTKEY_EMISSION_SHARE_QUALIFIED_NAME]: handler },
  };
}
