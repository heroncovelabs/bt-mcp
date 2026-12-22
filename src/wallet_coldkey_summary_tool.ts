/**
 * Read-only `sn0_wallet_coldkey_summary` tool.
 *
 * Summarises what a single SS58 coldkey holds:
 * - its free (unstaked) TAO balance;
 * - its stake, as one row per subnet listing the hotkeys staked to on that subnet;
 * - the total TAO value and the number of distinct hotkeys it stakes to.
 *
 * Balances come from an injected `WalletBalanceReader` and time from an
 * injected clock, so outputs are deterministic plain JSON values. The tool only
 * accepts a public coldkey address: key material and signing arguments are
 * refused, and calls pass the `CallGuard` as non-mutating requests.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { validateSs58Format } from "./ss58_validate.js";
import { HUB_NETUID } from "./tools.js";

/** Argument names that indicate key material or an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "payload",
  "privateKey",
  "secretKey",
  "seed",
  "sign",
  "signature",
  "stake",
  "submit",
  "transfer",
  "unstake",
];

/** One stake of the coldkey, delegated to `hotkey` on subnet `netuid`, valued in TAO. */
export interface ColdkeyStake {
  netuid: number;
  hotkey: string;
  stakeTao: number;
}

/** Raw holdings of a coldkey as read from the chain. */
export interface ColdkeyHoldings {
  coldkey: string;
  /** Free (unstaked) TAO balance. */
  freeTao: number;
  /** Every stake of the coldkey; empty when it has none. */
  stakes: readonly ColdkeyStake[];
}

/** Read-only view of wallet balances; implementations must not submit extrinsics. */
export interface WalletBalanceReader {
  /** Free (unstaked) TAO balance of `coldkey`. */
  freeBalanceTao(coldkey: string): number;
  /** Every stake of `coldkey`; empty when it has none. */
  stakes(coldkey: string): readonly ColdkeyStake[];
}

export interface WalletColdkeySummaryToolDeps {
  reader: WalletBalanceReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface SubnetStakeRow {
  netuid: number;
  /** TAO staked on the subnet across all hotkeys, rounded to 9 decimals. */
  stakeTao: number;
  /** Distinct hotkeys the coldkey stakes to on the subnet, ascending. */
  hotkeys: string[];
}

export interface WalletColdkeySummary {
  coldkey: string;
  freeTao: number;
  stakedTao: number;
  /** `freeTao + stakedTao`, rounded to 9 decimals. */
  totalTao: number;
  /** Distinct hotkeys with non-zero stake across every subnet. */
  hotkeyCount: number;
  subnetCount: number;
  /** True when the coldkey holds neither free TAO nor stake. */
  empty: boolean;
  /** Per-subnet stake rows ordered by netuid; zero-stake entries are omitted. */
  subnets: SubnetStakeRow[];
}

type Args = Record<string, unknown>;

/** Unqualified tool name. */
export const WALLET_COLDKEY_SUMMARY_TOOL_NAME = "wallet_coldkey_summary";

const TOOL: SubnetTool = {
  name: WALLET_COLDKEY_SUMMARY_TOOL_NAME,
  description:
    "Summarise an SS58 coldkey's free TAO, per-subnet stake, total, and hotkey count. Read-only: never accepts keys or signs payloads.",
  inputSchema: {
    type: "object",
    properties: {
      coldkey: { type: "string", description: "SS58 address of the coldkey" },
    },
    required: ["coldkey"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_wallet_coldkey_summary`. */
export const WALLET_COLDKEY_SUMMARY_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

/** Round to 9 decimals (TAO precision); `+ 0` turns `-0` into `0` for stable JSON. */
function roundTao(value: number): number {
  return Math.round(value * 1e9) / 1e9 + 0;
}

function assertNonNegative(name: string, value: number): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number, got ${String(value)}`);
  }
}

function assertNetuid(value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`netuid must be a non-negative integer, got ${String(value)}`);
  }
}

/** Summarise a coldkey's free balance and stakes. Pure and deterministic. */
export function summarizeColdkeyWallet(holdings: ColdkeyHoldings): WalletColdkeySummary {
  const { coldkey, freeTao, stakes } = holdings;
  assertNonNegative("freeTao", freeTao);

  const byNetuid = new Map<number, { stakeTao: number; hotkeys: Set<string> }>();
  for (const stake of stakes) {
    assertNetuid(stake.netuid);
    assertNonNegative(`stakeTao on netuid ${stake.netuid}`, stake.stakeTao);
    if (stake.stakeTao === 0) continue;
    const entry = byNetuid.get(stake.netuid) ?? { stakeTao: 0, hotkeys: new Set<string>() };
    entry.stakeTao += stake.stakeTao;
    entry.hotkeys.add(stake.hotkey);
    byNetuid.set(stake.netuid, entry);
  }

  const netuids = [...byNetuid.keys()].sort((a, b) => a - b);
  const allHotkeys = new Set<string>();
  let stakedRaw = 0;
  const subnets: SubnetStakeRow[] = netuids.map((netuid) => {
    const entry = byNetuid.get(netuid)!;
    stakedRaw += entry.stakeTao;
    for (const hotkey of entry.hotkeys) allHotkeys.add(hotkey);
    return { netuid, stakeTao: roundTao(entry.stakeTao), hotkeys: [...entry.hotkeys].sort() };
  });

  return {
    coldkey,
    freeTao: roundTao(freeTao),
    stakedTao: roundTao(stakedRaw),
    totalTao: roundTao(freeTao + stakedRaw),
    hotkeyCount: allHotkeys.size,
    subnetCount: subnets.length,
    empty: freeTao === 0 && subnets.length === 0,
    subnets,
  };
}

function readColdkey(args: Args): string {
  const { coldkey } = args;
  if (typeof coldkey !== "string") {
    throw new TypeError("coldkey must be an SS58 address string");
  }
  const result = validateSs58Format(coldkey);
  if (!result.valid) {
    throw new RangeError(`coldkey is not a valid SS58 address: ${result.reason}`);
  }
  return coldkey;
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${WALLET_COLDKEY_SUMMARY_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the tool's registry definition and `tools/call` handler keyed by its
 * qualified name.
 *
 * The handler rejects key-material, extrinsic-style, and unknown arguments,
 * validates the coldkey, asks the guard to approve a non-mutating hub call,
 * then reads and summarises the coldkey's holdings. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildWalletColdkeySummaryTool(deps: WalletColdkeySummaryToolDeps): {
  definitions: RegisteredTool[];
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const coldkey = readColdkey(args);
    const decision = guard.check({
      toolName: WALLET_COLDKEY_SUMMARY_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    return summarizeColdkeyWallet({
      coldkey,
      freeTao: reader.freeBalanceTao(coldkey),
      stakes: reader.stakes(coldkey),
    });
  };

  return {
    definitions: buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]),
    handlers: { [WALLET_COLDKEY_SUMMARY_TOOL]: handler },
  };
}
