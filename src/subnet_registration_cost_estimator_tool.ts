/**
 * High-level read-only MCP tool `sn0_subnet_registration_cost_estimator`.
 *
 * Estimates what registering a UID on a subnet costs from an injected chain
 * snapshot: the TAO recycled per registration slot, the proof-of-work
 * difficulty of the alternative POW registration, and how much TAO the
 * burned registrations already made in the current interval have recycled.
 * Nothing is signed or submitted. Rao amounts and difficulties are handled as
 * `bigint` and emitted as decimal strings, so outputs are exact,
 * deterministic plain JSON values.
 */

import { formatRaoToTao } from "./formatters.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_registration_cost_estimator`. */
export const REGISTRATION_COST_ESTIMATOR_TOOL_NAME = "subnet_registration_cost_estimator";
export const REGISTRATION_COST_ESTIMATOR_QUALIFIED_NAME = qualifyToolName(
  HUB_NETUID,
  REGISTRATION_COST_ESTIMATOR_TOOL_NAME,
);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid"]);

/** Registration state of one subnet as read from a chain snapshot. */
export interface RegistrationChainSnapshot {
  netuid: number;
  /** Block at which the snapshot was taken. */
  blockNumber: number;
  /** TAO recycled (burned) to register one UID slot, in rao. */
  recyclePerSlotRao: bigint;
  /** Current proof-of-work registration difficulty; at least 1. */
  difficulty: bigint;
  /** Burned registrations already made in the current adjustment interval. */
  burnedCount: number;
}

/** Read-only view of registration chain snapshots; implementations must not submit extrinsics. */
export interface RegistrationChainSnapshotReader {
  /** Snapshot of subnet `netuid`, or `undefined` when no data is available. */
  registrationSnapshot(netuid: number): RegistrationChainSnapshot | undefined;
}

export interface SubnetRegistrationCostToolDeps {
  snapshots: RegistrationChainSnapshotReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** Cost of a burned registration, in rao and TAO as decimal strings. */
export interface BurnedRegistrationCost {
  recyclePerSlotRao: string;
  recyclePerSlotTao: string;
  burnedCount: number;
  /** `recyclePerSlotRao * burnedCount`: TAO recycled so far in the interval. */
  recycledThisIntervalRao: string;
  recycledThisIntervalTao: string;
}

/** Cost of a proof-of-work registration. */
export interface PowRegistrationCost {
  difficulty: string;
  /** Expected hash attempts to find a valid seal, equal to the difficulty. */
  expectedHashes: string;
}

export interface RegistrationCostEstimate {
  netuid: number;
  blockNumber: number;
  burned: BurnedRegistrationCost;
  pow: PowRegistrationCost;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

type Args = Record<string, unknown>;

function assertCount(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${value}`);
  }
}

function validateSnapshot(snapshot: RegistrationChainSnapshot): void {
  const { netuid } = snapshot;
  if (!Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}, got ${netuid}`);
  }
  assertCount("blockNumber", snapshot.blockNumber);
  if (typeof snapshot.recyclePerSlotRao !== "bigint" || snapshot.recyclePerSlotRao < 0n) {
    throw new RangeError("recyclePerSlotRao must be a non-negative bigint rao amount");
  }
  if (typeof snapshot.difficulty !== "bigint" || snapshot.difficulty < 1n) {
    throw new RangeError("difficulty must be a positive bigint");
  }
  assertCount("burnedCount", snapshot.burnedCount);
}

/**
 * Estimate the registration cost described by `snapshot`.
 *
 * @throws RangeError when the snapshot holds invalid values.
 */
export function estimateRegistrationCost(snapshot: RegistrationChainSnapshot): RegistrationCostEstimate {
  validateSnapshot(snapshot);
  const { netuid, blockNumber, recyclePerSlotRao, difficulty, burnedCount } = snapshot;
  const recycledThisInterval = recyclePerSlotRao * BigInt(burnedCount);
  const recyclePerSlotTao = formatRaoToTao(recyclePerSlotRao);
  return {
    netuid,
    blockNumber,
    burned: {
      recyclePerSlotRao: recyclePerSlotRao.toString(),
      recyclePerSlotTao,
      burnedCount,
      recycledThisIntervalRao: recycledThisInterval.toString(),
      recycledThisIntervalTao: formatRaoToTao(recycledThisInterval),
    },
    pow: {
      difficulty: difficulty.toString(),
      expectedHashes: difficulty.toString(),
    },
    summary:
      `SN${netuid} registration at block #${blockNumber}: burned ${recyclePerSlotTao} TAO per slot ` +
      `(${burnedCount} burned this interval), POW difficulty ${difficulty}`,
  };
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetRegistrationCostToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: REGISTRATION_COST_ESTIMATOR_TOOL_NAME,
          description:
            "Read-only subnet UID registration cost estimate: TAO recycled per slot, burned " +
            "registrations this interval and proof-of-work difficulty.",
          inputSchema: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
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
 * Build the `sn0_subnet_registration_cost_estimator` tool: its registry
 * definition and `tools/call` handler.
 *
 * The handler rejects unknown arguments, validates `netuid`, then asks the
 * guard to approve a non-mutating call before reading the snapshot. Failures
 * are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetRegistrationCostTool(deps: SubnetRegistrationCostToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { snapshots, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${REGISTRATION_COST_ESTIMATOR_QUALIFIED_NAME} is read-only`);
      }
    }
    const netuid = readNetuid(args);
    const decision = guard.check({
      toolName: REGISTRATION_COST_ESTIMATOR_QUALIFIED_NAME,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    const snapshot = snapshots.registrationSnapshot(netuid);
    if (snapshot === undefined) {
      throw new Error(`no registration snapshot for subnet ${netuid}`);
    }
    if (snapshot.netuid !== netuid) {
      throw new Error(`registration snapshot for subnet ${netuid} reports netuid ${snapshot.netuid}`);
    }
    return estimateRegistrationCost(snapshot);
  };

  return {
    definition: subnetRegistrationCostToolDefinition(),
    handlers: { [REGISTRATION_COST_ESTIMATOR_QUALIFIED_NAME]: handler },
  };
}
