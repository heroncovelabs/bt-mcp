/**
 * Read-only `sn0_subnet_owner_take_inspector` tool.
 *
 * Reports the owner take settings of one subnet together with the source block
 * and chain metadata they were read at:
 * - `ownerColdkey`: SS58 coldkey that owns the subnet (`SubnetOwner`);
 * - `ownerHotkey`: SS58 hotkey registered as the subnet owner hotkey, if any
 *   (`SubnetOwnerHotkey`);
 * - `ownerTake`: share of subnet emission paid to the owner, as the raw u16
 *   proportion (`SubnetOwnerCut`, where 65535 is 100%) and an exact percentage.
 *
 * Snapshots come from an injected `OwnerTakeSnapshotReader` and time from an
 * injected clock, so outputs are deterministic plain JSON values. Calls pass
 * the `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { validateSs58Format } from "./ss58_validate.js";
import { normalizeSnapshotSource, type SnapshotSource } from "./subnet_hyperparameter_inspector_tool.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_owner_take_inspector`. */
export const OWNER_TAKE_INSPECTOR_TOOL_NAME = "subnet_owner_take_inspector";

/** Largest valid Bittensor netuid and the u16 proportion denominator (100%). */
const MAX_U16 = 65_535;
/** Percentages are reported with this many decimal places. */
const PERCENT_DECIMALS = 4;
const PERCENT_SCALE = 10 ** PERCENT_DECIMALS;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid"]);

/** Owner take settings of one subnet, as read from one chain snapshot. */
export interface SubnetOwnerTakeSnapshot {
  netuid: number;
  /** Block and chain metadata the snapshot was read at. */
  source: SnapshotSource;
  /** SS58 coldkey that owns the subnet. */
  ownerColdkey: string;
  /** SS58 owner hotkey of the subnet, or `null` when none is set. */
  ownerHotkey: string | null;
  /** Owner share of subnet emission as a u16 proportion; 65535 is 100%. */
  ownerCut: number;
}

/** Read-only view of subnet owner settings; implementations must not submit extrinsics. */
export interface OwnerTakeSnapshotReader {
  /** Snapshot of subnet `netuid`, or `undefined` when the subnet does not exist. */
  ownerTakeSnapshot(netuid: number): SubnetOwnerTakeSnapshot | undefined;
}

export interface SubnetOwnerTakeInspectorToolDeps {
  reader: OwnerTakeSnapshotReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** Owner take as the raw u16 proportion and a fixed four-decimal percentage string. */
export interface OwnerTake {
  raw: number;
  percent: string;
}

export interface SubnetOwnerTakeRecord {
  netuid: number;
  /** Chain and block metadata the snapshot was read at. */
  source: SnapshotSource;
  ownerColdkey: string;
  ownerHotkey: string | null;
  ownerTake: OwnerTake;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: OWNER_TAKE_INSPECTOR_TOOL_NAME,
  description:
    "Read-only inspection of a subnet's owner take settings (owner coldkey, owner hotkey, owner emission cut) " +
    "with the source block they were read at. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_U16, description: "Subnet netuid" },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_subnet_owner_take_inspector`. */
export const OWNER_TAKE_INSPECTOR_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isU16(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_U16;
}

function assertU16(name: string, value: unknown): asserts value is number {
  if (!isU16(value)) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_U16}`);
  }
}

function assertSs58(name: string, value: unknown): asserts value is string {
  if (typeof value !== "string") {
    throw new TypeError(`${name} must be an SS58 address string`);
  }
  const { valid, reason } = validateSs58Format(value);
  if (!valid) {
    throw new RangeError(`${name} is not a valid SS58 address: ${reason}`);
  }
}

/**
 * Format a u16 proportion (65535 = 100%) as a fixed four-decimal percentage
 * string, rounding half up, e.g. `11796` -> `"17.9995"`.
 *
 * @throws RangeError when `raw` is not an integer between 0 and 65535.
 */
export function formatU16Percent(raw: unknown): string {
  assertU16("proportion", raw);
  // raw * 100 * PERCENT_SCALE stays well below 2^53, so integer math is exact.
  const scaled = Math.floor((2 * raw * 100 * PERCENT_SCALE + MAX_U16) / (2 * MAX_U16));
  const fraction = (scaled % PERCENT_SCALE).toString().padStart(PERCENT_DECIMALS, "0");
  return `${Math.floor(scaled / PERCENT_SCALE)}.${fraction}`;
}

function summarize(record: Omit<SubnetOwnerTakeRecord, "summary">): string {
  return (
    `SN${record.netuid} at ${record.source.network} block #${record.source.block}: ` +
    `owner coldkey ${record.ownerColdkey}, owner hotkey ${record.ownerHotkey ?? "none"}, ` +
    `owner take ${record.ownerTake.percent}% (${record.ownerTake.raw}/${MAX_U16})`
  );
}

/**
 * Report the owner take settings of one subnet snapshot with the metadata of
 * the block it was read at. Pure and deterministic: nothing is read from the
 * chain and the snapshot is not mutated.
 *
 * @throws RangeError when the netuid, owner cut, source block or an owner key
 *   is malformed, and TypeError when the snapshot, `source` or a key has the
 *   wrong type.
 */
export function inspectSubnetOwnerTake(snapshot: SubnetOwnerTakeSnapshot): SubnetOwnerTakeRecord {
  const raw: unknown = snapshot;
  if (!isObject(raw)) {
    throw new TypeError("snapshot must be an object");
  }
  const { netuid, source: rawSource, ownerColdkey, ownerHotkey, ownerCut } = raw;
  assertU16("netuid", netuid);
  assertU16("ownerCut", ownerCut);
  assertSs58("ownerColdkey", ownerColdkey);
  if (ownerHotkey !== null && ownerHotkey !== undefined) {
    assertSs58("ownerHotkey", ownerHotkey);
  }
  const source = normalizeSnapshotSource(netuid, rawSource);

  const record = {
    netuid,
    source,
    ownerColdkey,
    ownerHotkey: ownerHotkey ?? null,
    ownerTake: { raw: ownerCut, percent: formatU16Percent(ownerCut) },
  };
  return { ...record, summary: summarize(record) };
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  assertU16("netuid", netuid);
  return netuid;
}

function assertReadOnlyArgs(args: Args): void {
  for (const key of Object.keys(args).sort()) {
    if (!ALLOWED_ARGS.has(key)) {
      throw new TypeError(`unknown argument "${key}"; ${OWNER_TAKE_INSPECTOR_TOOL} is read-only`);
    }
  }
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function ownerTakeInspectorToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return definition;
}

/**
 * Build the `sn0_subnet_owner_take_inspector` tool: its registry definition
 * and `tools/call` handler.
 *
 * The handler rejects any argument other than `netuid`, asks the guard to
 * approve a non-mutating hub call, then reads the subnet's owner take snapshot
 * and reports it. Failures are thrown so `handleMcpRequest` reports them as
 * tool errors.
 */
export function buildSubnetOwnerTakeInspectorTool(deps: SubnetOwnerTakeInspectorToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const decision = guard.check({
      toolName: OWNER_TAKE_INSPECTOR_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    const snapshot = reader.ownerTakeSnapshot(netuid);
    if (snapshot === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    return inspectSubnetOwnerTake(snapshot);
  };

  return { definition: ownerTakeInspectorToolDefinition(), handlers: { [OWNER_TAKE_INSPECTOR_TOOL]: handler } };
}
