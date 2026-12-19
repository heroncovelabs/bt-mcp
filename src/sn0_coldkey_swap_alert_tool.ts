/**
 * Read-only `sn0_coldkey_swap_alert` tool.
 *
 * Inspects the coldkey swaps scheduled on chain against the current block:
 * - the execution countdown of every swap, in blocks and estimated seconds;
 * - its phase: `pending`, `imminent` (executes within `imminentWithinBlocks`)
 *   or `due` (its execution block has been reached);
 * - alerts for swaps that move a validator-owning coldkey whose stake is at
 *   least `highStakeThresholdTao`.
 *
 * Chain data comes from an injected `ColdkeySwapReader` and time from an
 * injected clock, so outputs are deterministic plain JSON values. Calls pass
 * the `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { formatTao, HUB_NETUID } from "./tools.js";

const SECONDS_PER_BLOCK = 12;
const RAO_PER_TAO = 1_000_000_000;
const DEFAULT_HIGH_STAKE_THRESHOLD_TAO = 1_000;
/** Roughly one day of 12-second blocks. */
const DEFAULT_IMMINENT_WITHIN_BLOCKS = 7_200;

/** Argument names that indicate key material or an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "cancel",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "schedule",
  "seed",
  "sign",
  "signature",
  "submit",
  "swap",
];

/** One coldkey swap scheduled on chain. */
export interface ScheduledColdkeySwap {
  oldColdkey: string;
  newColdkey: string;
  /** Block at which the swap was scheduled. */
  scheduledBlock: number;
  /** Block at which the swap executes. */
  executionBlock: number;
  /** Total stake owned by the old coldkey. */
  stakeRao: bigint;
  /** Validator hotkeys owned by the old coldkey; empty when it owns none. */
  validatorHotkeys: readonly string[];
}

/** Read-only view of scheduled swaps; implementations must not submit extrinsics. */
export interface ColdkeySwapReader {
  currentBlock(): number;
  scheduledColdkeySwaps(): readonly ScheduledColdkeySwap[];
}

export interface ColdkeySwapAlertToolDeps {
  reader: ColdkeySwapReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface ColdkeySwapAlertOptions {
  /** Minimum stake, in TAO, for a validator swap to raise an alert. */
  highStakeThresholdTao?: number;
  /** Countdown, in blocks, at or below which a swap counts as imminent. */
  imminentWithinBlocks?: number;
}

export type ColdkeySwapPhase = "pending" | "imminent" | "due";

export interface ColdkeySwapEvaluation {
  oldColdkey: string;
  newColdkey: string;
  scheduledBlock: number;
  executionBlock: number;
  /** Blocks left until execution; 0 once the swap is due. */
  blocksUntilExecution: number;
  estimatedSecondsUntilExecution: number;
  phase: ColdkeySwapPhase;
  stakeTao: string;
  /** Validator hotkeys owned by the old coldkey, ascending. */
  validatorHotkeys: string[];
  /** Whether the swap moves a validator coldkey staking at least the threshold. */
  highStakeValidator: boolean;
}

export interface ColdkeySwapAlert {
  /** `critical` when the swap is imminent or due, otherwise `warn`. */
  severity: "warn" | "critical";
  oldColdkey: string;
  newColdkey: string;
  executionBlock: number;
  blocksUntilExecution: number;
  message: string;
}

export interface ColdkeySwapAlertReport {
  block: number;
  status: "ok" | "warn" | "critical";
  highStakeThresholdTao: string;
  imminentWithinBlocks: number;
  swapCount: number;
  /** Scheduled swaps, by execution block then old coldkey. */
  swaps: ColdkeySwapEvaluation[];
  alerts: ColdkeySwapAlert[];
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "coldkey_swap_alert",
  description:
    "Inspect scheduled coldkey swaps against the current block: execution countdowns and alerts for high-stake validator swaps. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      highStakeThresholdTao: {
        type: "number",
        minimum: 0,
        default: DEFAULT_HIGH_STAKE_THRESHOLD_TAO,
        description: "Minimum stake, in TAO, for a validator coldkey swap to raise an alert",
      },
      imminentWithinBlocks: {
        type: "integer",
        minimum: 0,
        default: DEFAULT_IMMINENT_WITHIN_BLOCKS,
        description: "Countdown, in blocks, at or below which a swap counts as imminent",
      },
    },
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_coldkey_swap_alert`. */
export const COLDKEY_SWAP_ALERT_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function assertNonNegativeInteger(name: string, value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${String(value)}`);
  }
}

function assertThresholdTao(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`highStakeThresholdTao must be a non-negative finite number, got ${String(value)}`);
  }
}

function assertValidSwaps(swaps: readonly ScheduledColdkeySwap[]): void {
  const seen = new Set<string>();
  for (const swap of swaps) {
    if (seen.has(swap.oldColdkey)) {
      throw new RangeError(`duplicate scheduled swap for coldkey ${swap.oldColdkey}`);
    }
    seen.add(swap.oldColdkey);
    assertNonNegativeInteger("scheduledBlock", swap.scheduledBlock);
    assertNonNegativeInteger("executionBlock", swap.executionBlock);
    if (swap.executionBlock < swap.scheduledBlock) {
      throw new RangeError(`swap of ${swap.oldColdkey} executes before it was scheduled`);
    }
    if (swap.stakeRao < 0n) {
      throw new RangeError(`swap of ${swap.oldColdkey} has negative stake`);
    }
  }
}

/**
 * Evaluate scheduled coldkey swaps at `block`. Pure and deterministic.
 *
 * Throws a RangeError on invalid options or malformed swaps (negative or
 * fractional blocks, execution before scheduling, negative stake, two swaps
 * of the same coldkey).
 */
export function evaluateColdkeySwaps(
  block: number,
  swaps: readonly ScheduledColdkeySwap[],
  options: ColdkeySwapAlertOptions = {},
): ColdkeySwapAlertReport {
  const {
    highStakeThresholdTao = DEFAULT_HIGH_STAKE_THRESHOLD_TAO,
    imminentWithinBlocks = DEFAULT_IMMINENT_WITHIN_BLOCKS,
  } = options;
  assertNonNegativeInteger("block", block);
  assertThresholdTao(highStakeThresholdTao);
  assertNonNegativeInteger("imminentWithinBlocks", imminentWithinBlocks);
  assertValidSwaps(swaps);
  const thresholdRao = BigInt(Math.round(highStakeThresholdTao * RAO_PER_TAO));

  const ordered = [...swaps].sort((a, b) =>
    a.executionBlock !== b.executionBlock
      ? a.executionBlock - b.executionBlock
      : a.oldColdkey < b.oldColdkey
        ? -1
        : a.oldColdkey > b.oldColdkey
          ? 1
          : 0,
  );

  const alerts: ColdkeySwapAlert[] = [];
  const evaluations = ordered.map((swap): ColdkeySwapEvaluation => {
    const blocksUntilExecution = Math.max(0, swap.executionBlock - block);
    const phase: ColdkeySwapPhase =
      blocksUntilExecution === 0 ? "due" : blocksUntilExecution <= imminentWithinBlocks ? "imminent" : "pending";
    const validatorHotkeys = [...swap.validatorHotkeys].sort();
    const stakeTao = formatTao(swap.stakeRao);
    const highStakeValidator = validatorHotkeys.length > 0 && swap.stakeRao >= thresholdRao;
    if (highStakeValidator) {
      const when = phase === "due" ? "is due now" : `executes in ${blocksUntilExecution} blocks`;
      alerts.push({
        severity: phase === "pending" ? "warn" : "critical",
        oldColdkey: swap.oldColdkey,
        newColdkey: swap.newColdkey,
        executionBlock: swap.executionBlock,
        blocksUntilExecution,
        message:
          `validator coldkey ${swap.oldColdkey} (${stakeTao} TAO, ${validatorHotkeys.length} validator hotkeys) ` +
          `swaps to ${swap.newColdkey} and ${when}`,
      });
    }
    return {
      oldColdkey: swap.oldColdkey,
      newColdkey: swap.newColdkey,
      scheduledBlock: swap.scheduledBlock,
      executionBlock: swap.executionBlock,
      blocksUntilExecution,
      estimatedSecondsUntilExecution: blocksUntilExecution * SECONDS_PER_BLOCK,
      phase,
      stakeTao,
      validatorHotkeys,
      highStakeValidator,
    };
  });

  const status = alerts.some((a) => a.severity === "critical") ? "critical" : alerts.length > 0 ? "warn" : "ok";
  return {
    block,
    status,
    highStakeThresholdTao: formatTao(thresholdRao),
    imminentWithinBlocks,
    swapCount: evaluations.length,
    swaps: evaluations,
    alerts,
  };
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(`refusing mutating/extrinsic call: "${COLDKEY_SWAP_ALERT_TOOL}" is read-only (argument "${key}")`);
    }
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the tool's registry definition and its `tools/call` handler keyed by
 * the qualified name.
 *
 * The handler rejects extrinsic-style and unknown arguments, asks the guard to
 * approve a non-mutating call on the hub netuid, then reads and evaluates the
 * scheduled swaps. Failures are thrown so `handleMcpRequest` reports them as
 * tool errors.
 */
export function buildColdkeySwapAlertTool(deps: ColdkeySwapAlertToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const {
      highStakeThresholdTao = DEFAULT_HIGH_STAKE_THRESHOLD_TAO,
      imminentWithinBlocks = DEFAULT_IMMINENT_WITHIN_BLOCKS,
    } = args;
    assertThresholdTao(highStakeThresholdTao);
    assertNonNegativeInteger("imminentWithinBlocks", imminentWithinBlocks);
    const decision = guard.check({
      toolName: COLDKEY_SWAP_ALERT_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    return evaluateColdkeySwaps(reader.currentBlock(), reader.scheduledColdkeySwaps(), {
      highStakeThresholdTao,
      imminentWithinBlocks,
    });
  };

  return { definition, handlers: { [COLDKEY_SWAP_ALERT_TOOL]: handler } };
}
