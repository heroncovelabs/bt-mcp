/**
 * Read-only `sn0_hotkey_activity` tool.
 *
 * Summarises a single SS58 hotkey across every subnet it is registered on:
 * - which subnets it is active on;
 * - where it holds a validator permit;
 * - how its incentive moved over a lookback window of blocks, per subnet and
 *   in aggregate.
 *
 * Chain data comes from an injected `HotkeyReader` and time from an injected
 * clock, so outputs are deterministic plain JSON values. Calls pass the
 * `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { validateSs58Format } from "./ss58_validate.js";
import { HUB_NETUID } from "./tools.js";

/** Roughly one day of 12-second blocks. */
const DEFAULT_LOOKBACK_BLOCKS = 7_200;
const MAX_LOOKBACK_BLOCKS = 1_000_000;
/** Incentive changes no larger than this (in absolute terms) count as flat. */
const TREND_TOLERANCE = 1e-6;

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
  "transfer",
  "unstake",
];

/** Incentive of the hotkey observed at one block, normalised to [0, 1]. */
export interface IncentiveSample {
  block: number;
  incentive: number;
}

/** One subnet registration of a hotkey. */
export interface HotkeyRegistration {
  netuid: number;
  uid: number;
  /** Whether the neuron is currently marked active on the subnet. */
  active: boolean;
  validatorPermit: boolean;
  /** Incentive history in any order; samples outside the lookback window are ignored. */
  incentiveHistory: readonly IncentiveSample[];
}

/** Read-only view of hotkey state; implementations must not submit extrinsics. */
export interface HotkeyReader {
  currentBlock(): number;
  /** Every subnet registration of `hotkey`; empty when it is not registered anywhere. */
  hotkeyRegistrations(hotkey: string): readonly HotkeyRegistration[];
}

export interface HotkeyActivityToolDeps {
  reader: HotkeyReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export type IncentiveTrend = "rising" | "falling" | "flat" | "insufficient_data";

export interface SubnetActivity {
  netuid: number;
  uid: number;
  active: boolean;
  validatorPermit: boolean;
  /** Samples inside the lookback window. */
  sampleCount: number;
  /** Most recent incentive inside the window, or `null` without samples. */
  latestIncentive: number | null;
  /** Latest minus earliest incentive inside the window, rounded to 6 decimals. */
  incentiveDelta: number;
  trend: IncentiveTrend;
}

export interface HotkeyActivitySummary {
  hotkey: string;
  block: number;
  lookbackBlocks: number;
  registeredSubnetCount: number;
  /** Netuids where the hotkey is active, ascending. */
  activeNetuids: number[];
  /** Netuids where the hotkey holds a validator permit, ascending. */
  validatorPermitNetuids: number[];
  /** Sum of `incentiveDelta` over subnets with at least two samples. */
  totalIncentiveDelta: number;
  overallTrend: IncentiveTrend;
  subnets: SubnetActivity[];
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "hotkey_activity",
  description:
    "Summarise an SS58 hotkey's active subnets, validator permits, and incentive trend. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      hotkey: { type: "string", description: "SS58 address of the hotkey" },
      lookbackBlocks: {
        type: "integer",
        minimum: 1,
        maximum: MAX_LOOKBACK_BLOCKS,
        default: DEFAULT_LOOKBACK_BLOCKS,
        description: "Number of blocks before the current block used for the incentive trend",
      },
    },
    required: ["hotkey"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_hotkey_activity`. */
export const HOTKEY_ACTIVITY_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function readHotkey(args: Args): string {
  const { hotkey } = args;
  if (typeof hotkey !== "string") {
    throw new TypeError("hotkey must be an SS58 address string");
  }
  const result = validateSs58Format(hotkey);
  if (!result.valid) {
    throw new RangeError(`hotkey is not a valid SS58 address: ${result.reason}`);
  }
  return hotkey;
}

function readLookbackBlocks(args: Args): number {
  const { lookbackBlocks = DEFAULT_LOOKBACK_BLOCKS } = args;
  if (
    typeof lookbackBlocks !== "number" ||
    !Number.isInteger(lookbackBlocks) ||
    lookbackBlocks < 1 ||
    lookbackBlocks > MAX_LOOKBACK_BLOCKS
  ) {
    throw new RangeError(`lookbackBlocks must be an integer between 1 and ${MAX_LOOKBACK_BLOCKS}`);
  }
  return lookbackBlocks;
}

/** Round to 6 decimals; `+ 0` turns `-0` into `0` for stable JSON. */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6 + 0;
}

function classifyTrend(delta: number): IncentiveTrend {
  if (delta > TREND_TOLERANCE) return "rising";
  if (delta < -TREND_TOLERANCE) return "falling";
  return "flat";
}

function summariseSubnet(registration: HotkeyRegistration, block: number, lookbackBlocks: number): SubnetActivity {
  const windowStart = block - lookbackBlocks;
  const samples = registration.incentiveHistory
    .filter((s) => s.block >= windowStart && s.block <= block && Number.isFinite(s.incentive))
    .sort((a, b) => a.block - b.block);
  const first = samples[0];
  const last = samples[samples.length - 1];
  const hasTrend = samples.length >= 2;
  const delta = hasTrend ? round6(last.incentive - first.incentive) : 0;

  return {
    netuid: registration.netuid,
    uid: registration.uid,
    active: registration.active,
    validatorPermit: registration.validatorPermit,
    sampleCount: samples.length,
    latestIncentive: last === undefined ? null : round6(last.incentive),
    incentiveDelta: delta,
    trend: hasTrend ? classifyTrend(delta) : "insufficient_data",
  };
}

/** Summarise a hotkey's registrations at `block`. Pure and deterministic. */
export function summariseHotkeyActivity(
  hotkey: string,
  block: number,
  registrations: readonly HotkeyRegistration[],
  lookbackBlocks = DEFAULT_LOOKBACK_BLOCKS,
): HotkeyActivitySummary {
  const subnets = [...registrations]
    .sort((a, b) => a.netuid - b.netuid)
    .map((r) => summariseSubnet(r, block, lookbackBlocks));
  const trended = subnets.filter((s) => s.trend !== "insufficient_data");
  const totalIncentiveDelta = round6(trended.reduce((sum, s) => sum + s.incentiveDelta, 0));

  return {
    hotkey,
    block,
    lookbackBlocks,
    registeredSubnetCount: subnets.length,
    activeNetuids: subnets.filter((s) => s.active).map((s) => s.netuid),
    validatorPermitNetuids: subnets.filter((s) => s.validatorPermit).map((s) => s.netuid),
    totalIncentiveDelta,
    overallTrend: trended.length === 0 ? "insufficient_data" : classifyTrend(totalIncentiveDelta),
    subnets,
  };
}

/** Registry entry for the tool. */
export function listHotkeyActivityToolDefinitions(): RegisteredTool[] {
  return buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(`refusing mutating/extrinsic call: "${HOTKEY_ACTIVITY_TOOL}" is read-only (argument "${key}")`);
    }
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the `tools/call` handler keyed by its qualified name.
 *
 * The handler rejects extrinsic-style and unknown arguments, validates the
 * hotkey, asks the guard to approve a non-mutating hub call, then reads and
 * summarises the hotkey's registrations. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildHotkeyActivityToolHandlers(deps: HotkeyActivityToolDeps): Record<string, ToolHandler> {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const hotkey = readHotkey(args);
    const lookbackBlocks = readLookbackBlocks(args);
    const decision = guard.check({
      toolName: HOTKEY_ACTIVITY_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    return summariseHotkeyActivity(hotkey, reader.currentBlock(), reader.hotkeyRegistrations(hotkey), lookbackBlocks);
  };

  return { [HOTKEY_ACTIVITY_TOOL]: handler };
}
