/**
 * Strictly read-only MCP tool `subnet_tempo_epoch_estimator`.
 *
 * Estimates how many epochs a subnet will run between the current block and a
 * target block. The subnet tempo and current block height come from injected
 * records, so every output is a deterministic plain JSON value. Epoch blocks
 * follow subtensor's schedule (see `epoch_math.ts`). The tool never signs or
 * submits extrinsics.
 */

import { computeFinneyEpoch } from "./epoch_math.js";
import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_tempo_epoch_estimator`. */
export const SUBNET_TEMPO_EPOCH_ESTIMATOR_TOOL_NAME = "subnet_tempo_epoch_estimator";
export const SUBNET_TEMPO_EPOCH_ESTIMATOR_QUALIFIED_NAME = qualifyToolName(
  HUB_NETUID,
  SUBNET_TEMPO_EPOCH_ESTIMATOR_TOOL_NAME,
);

const MAX_BLOCK = 0xffff_ffff;
const MAX_NETUID = 65_535;
const MAX_TEMPO = 65_535;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid", "targetBlock"]);

/** Tempo of one subnet as read from chain. */
export interface SubnetTempoRecord {
  netuid: number;
  /** Subnet tempo in blocks; tempo 0 disables epochs and is rejected. */
  tempo: number;
}

/** Current chain head as read from chain. */
export interface CurrentBlockRecord {
  block: number;
}

/** Fully resolved input of one estimate. */
export interface SubnetTempoEpochState {
  netuid: number;
  tempo: number;
  currentBlock: number;
  /** Block to estimate up to; must not precede `currentBlock`. */
  targetBlock: number;
}

/** Deterministic epoch estimate between `currentBlock` and `targetBlock`. */
export interface SubnetTempoEpochEstimate {
  netuid: number;
  tempo: number;
  currentBlock: number;
  targetBlock: number;
  /** `targetBlock - currentBlock`. */
  blocksRemaining: number;
  /** Epoch blocks after `currentBlock` up to and including `targetBlock`. */
  epochsRemaining: number;
  /** First epoch block counted in `epochsRemaining`, or null when none. */
  firstEpochBlock: number | null;
  /** Last epoch block counted in `epochsRemaining`, or null when none. */
  lastEpochBlock: number | null;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

function assertInteger(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, got ${String(value)}`);
  }
  return value;
}

/**
 * Estimate the epochs subnet `state.netuid` runs after `state.currentBlock`
 * up to and including `state.targetBlock`.
 *
 * @throws TypeError when `state` is not an object.
 * @throws RangeError when a field is out of range or `targetBlock` precedes
 *   `currentBlock`.
 */
export function estimateSubnetTempoEpochs(state: SubnetTempoEpochState): SubnetTempoEpochEstimate {
  if (state === null || typeof state !== "object") {
    throw new TypeError("state must be an object");
  }
  const netuid = assertInteger("netuid", state.netuid, 0, MAX_NETUID);
  const tempo = assertInteger("tempo", state.tempo, 1, MAX_TEMPO);
  const currentBlock = assertInteger("currentBlock", state.currentBlock, 0, MAX_BLOCK);
  const targetBlock = assertInteger("targetBlock", state.targetBlock, 0, MAX_BLOCK);
  if (targetBlock < currentBlock) {
    throw new RangeError(`targetBlock ${targetBlock} precedes currentBlock ${currentBlock}`);
  }

  const current = computeFinneyEpoch(currentBlock, netuid, tempo);
  const target = computeFinneyEpoch(targetBlock, netuid, tempo);
  const epochsRemaining = target.epochIndex - current.epochIndex;
  const firstEpochBlock =
    epochsRemaining === 0 ? null : computeFinneyEpoch(currentBlock + 1, netuid, tempo).nextEpochBlock;
  const lastEpochBlock = epochsRemaining === 0 ? null : target.lastEpochBlock;
  const blocksRemaining = targetBlock - currentBlock;

  return {
    netuid,
    tempo,
    currentBlock,
    targetBlock,
    blocksRemaining,
    epochsRemaining,
    firstEpochBlock,
    lastEpochBlock,
    summary:
      `SN${netuid} (tempo ${tempo}): ${epochsRemaining} epoch(s) in ${blocksRemaining} blocks ` +
      `from #${currentBlock} to #${targetBlock}`,
  };
}

export interface SubnetTempoEpochEstimatorToolDeps {
  /** Injected tempo records, at most one per netuid. */
  tempos: readonly SubnetTempoRecord[];
  /** Injected current block record. */
  currentBlock: CurrentBlockRecord;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetTempoEpochEstimatorToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: SUBNET_TEMPO_EPOCH_ESTIMATOR_TOOL_NAME,
          description:
            "Strictly read-only estimate of the epochs a subnet runs between the current block and " +
            "a target block, from injected tempo and current block records. Never signs or submits extrinsics.",
          inputSchema: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
              targetBlock: {
                type: "integer",
                minimum: 0,
                maximum: MAX_BLOCK,
                description: "Block to estimate up to; must not precede the current block",
              },
            },
            required: ["netuid", "targetBlock"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

function findTempoRecord(tempos: readonly SubnetTempoRecord[], netuid: number): SubnetTempoRecord {
  const matches = tempos.filter((record) => record.netuid === netuid);
  if (matches.length === 0) {
    throw new Error(`no tempo record for subnet ${netuid}`);
  }
  if (matches.length > 1) {
    throw new Error(`multiple tempo records for subnet ${netuid}`);
  }
  return matches[0];
}

/**
 * Build the `sn0_subnet_tempo_epoch_estimator` tool: its registry definition
 * and `tools/call` handler.
 *
 * The handler rejects unknown arguments, validates `netuid` and `targetBlock`,
 * then asks the guard to approve a non-mutating call before reading the
 * injected records. Failures are thrown so `handleMcpRequest` reports them as
 * tool errors.
 */
export function buildSubnetTempoEpochEstimatorTool(deps: SubnetTempoEpochEstimatorToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { tempos, currentBlock, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      throw new TypeError("arguments must be an object");
    }
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${SUBNET_TEMPO_EPOCH_ESTIMATOR_QUALIFIED_NAME} is read-only`);
      }
    }
    const netuid = assertInteger("netuid", args.netuid, 0, MAX_NETUID);
    const targetBlock = assertInteger("targetBlock", args.targetBlock, 0, MAX_BLOCK);

    const decision = guard.check({
      toolName: SUBNET_TEMPO_EPOCH_ESTIMATOR_QUALIFIED_NAME,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const { tempo } = findTempoRecord(tempos, netuid);
    return estimateSubnetTempoEpochs({ netuid, tempo, currentBlock: currentBlock.block, targetBlock });
  };

  return {
    definition: subnetTempoEpochEstimatorToolDefinition(),
    handlers: { [SUBNET_TEMPO_EPOCH_ESTIMATOR_QUALIFIED_NAME]: handler },
  };
}
