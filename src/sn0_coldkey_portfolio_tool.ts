/**
 * Read-only `sn0_coldkey_portfolio` tool.
 *
 * Aggregates the holdings of a single SS58 coldkey:
 * - its free (unstaked) TAO balance;
 * - its alpha stake positions, grouped per subnet and valued in TAO;
 * - how concentrated the staked value is across subnets.
 *
 * Chain data comes from an injected `ColdkeyReader` and time from an injected
 * clock, so outputs are deterministic plain JSON values. The tool only accepts
 * a public coldkey address: key material and signing arguments are refused, and
 * calls pass the `CallGuard` as non-mutating requests.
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

/** One alpha stake of the coldkey, delegated to `hotkey` on subnet `netuid`. */
export interface AlphaStakePosition {
  netuid: number;
  hotkey: string;
  /** Alpha amount held, in alpha units. */
  alpha: number;
  /** Current subnet alpha price, in TAO per alpha. */
  alphaPriceTao: number;
}

/** Read-only view of coldkey state; implementations must not submit extrinsics. */
export interface ColdkeyReader {
  currentBlock(): number;
  /** Free (unstaked) TAO balance of `coldkey`. */
  freeBalanceTao(coldkey: string): number;
  /** Every alpha stake position of `coldkey`; empty when it has none. */
  stakePositions(coldkey: string): readonly AlphaStakePosition[];
}

export interface ColdkeyPortfolioToolDeps {
  reader: ColdkeyReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface SubnetStake {
  netuid: number;
  /** Total alpha held on the subnet, rounded to 9 decimals. */
  alpha: number;
  /** TAO value of that alpha at the current price, rounded to 9 decimals. */
  taoValue: number;
  /** Distinct hotkeys the coldkey stakes to on the subnet, ascending. */
  hotkeys: string[];
  /** Share of the total staked TAO value, in [0, 1], rounded to 6 decimals. */
  weight: number;
}

export interface ColdkeyPortfolioSummary {
  coldkey: string;
  block: number;
  freeTao: number;
  stakedTao: number;
  /** `freeTao + stakedTao`, rounded to 9 decimals. */
  totalTao: number;
  subnetCount: number;
  /** Netuid with the highest TAO value (lowest netuid on ties), or `null` without stake. */
  largestNetuid: number | null;
  /** Sum of squared subnet weights: 1 when fully concentrated, 0 without stake. */
  herfindahlIndex: number;
  /** Subnet positions ordered by netuid; zero-alpha positions are omitted. */
  subnets: SubnetStake[];
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "coldkey_portfolio",
  description:
    "Summarise an SS58 coldkey's free TAO, per-subnet alpha stake, and concentration. Read-only: never accepts keys or signs payloads.",
  inputSchema: {
    type: "object",
    properties: {
      coldkey: { type: "string", description: "SS58 address of the coldkey" },
    },
    required: ["coldkey"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_coldkey_portfolio`. */
export const COLDKEY_PORTFOLIO_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

/** Round to `decimals` places; `+ 0` turns `-0` into `0` for stable JSON. */
function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor + 0;
}

function assertNonNegative(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number, got ${String(value)}`);
  }
}

/** Summarise a coldkey's balance and stake positions at `block`. Pure and deterministic. */
export function summarizeColdkeyPortfolio(
  coldkey: string,
  block: number,
  freeTao: number,
  positions: readonly AlphaStakePosition[],
): ColdkeyPortfolioSummary {
  assertNonNegative("freeTao", freeTao);

  const byNetuid = new Map<number, { alpha: number; taoValue: number; hotkeys: Set<string> }>();
  for (const position of positions) {
    assertNonNegative(`alpha on netuid ${position.netuid}`, position.alpha);
    assertNonNegative(`alphaPriceTao on netuid ${position.netuid}`, position.alphaPriceTao);
    if (position.alpha === 0) continue;
    const entry = byNetuid.get(position.netuid) ?? { alpha: 0, taoValue: 0, hotkeys: new Set<string>() };
    entry.alpha += position.alpha;
    entry.taoValue += position.alpha * position.alphaPriceTao;
    entry.hotkeys.add(position.hotkey);
    byNetuid.set(position.netuid, entry);
  }

  const netuids = [...byNetuid.keys()].sort((a, b) => a - b);
  const stakedRaw = netuids.reduce((sum, netuid) => sum + byNetuid.get(netuid)!.taoValue, 0);
  const subnets: SubnetStake[] = netuids.map((netuid) => {
    const entry = byNetuid.get(netuid)!;
    return {
      netuid,
      alpha: round(entry.alpha, 9),
      taoValue: round(entry.taoValue, 9),
      hotkeys: [...entry.hotkeys].sort(),
      weight: stakedRaw > 0 ? round(entry.taoValue / stakedRaw, 6) : 0,
    };
  });

  const largest = subnets.reduce<SubnetStake | null>(
    (best, s) => (best === null || s.taoValue > best.taoValue ? s : best),
    null,
  );
  const herfindahl =
    stakedRaw > 0 ? netuids.reduce((sum, netuid) => sum + (byNetuid.get(netuid)!.taoValue / stakedRaw) ** 2, 0) : 0;

  return {
    coldkey,
    block,
    freeTao: round(freeTao, 9),
    stakedTao: round(stakedRaw, 9),
    totalTao: round(freeTao + stakedRaw, 9),
    subnetCount: subnets.length,
    largestNetuid: largest === null || largest.taoValue === 0 ? null : largest.netuid,
    herfindahlIndex: round(herfindahl, 6),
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
      throw new Error(`refusing mutating/extrinsic call: "${COLDKEY_PORTFOLIO_TOOL}" is read-only (argument "${key}")`);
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
export function buildColdkeyPortfolioTool(deps: ColdkeyPortfolioToolDeps): {
  definitions: RegisteredTool[];
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const coldkey = readColdkey(args);
    const decision = guard.check({
      toolName: COLDKEY_PORTFOLIO_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    return summarizeColdkeyPortfolio(
      coldkey,
      reader.currentBlock(),
      reader.freeBalanceTao(coldkey),
      reader.stakePositions(coldkey),
    );
  };

  return {
    definitions: buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]),
    handlers: { [COLDKEY_PORTFOLIO_TOOL]: handler },
  };
}
