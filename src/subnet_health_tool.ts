/**
 * High-level read-only MCP tool `sn0_subnet_health_report`.
 *
 * Combines the Finney head block, a subnet's epoch countdown, its active
 * validator count and a derived health status into one concise response, so an
 * agent gets the whole picture from a single call. Chain data comes from an
 * injected `ChainReader` and time from an injected clock, so outputs are
 * deterministic plain JSON values.
 */

import { computeFinneyEpoch } from "./epoch_math.js";
import type { HealthStatus } from "./health.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID, type ChainReader, type ReadOnlyToolDeps } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_health_report`. */
export const SUBNET_HEALTH_TOOL_NAME = "subnet_health_report";
export const SUBNET_HEALTH_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, SUBNET_HEALTH_TOOL_NAME);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;

/**
 * Share of permitted validators that must be active; below it the subnet is
 * degraded. With no active validators at all the subnet is unhealthy.
 */
export const MIN_ACTIVE_VALIDATOR_RATIO = 0.5;

/** Concise health snapshot of one subnet at the current head block. */
export interface SubnetHealthReport {
  netuid: number;
  network: string;
  headBlock: number;
  tempo: number;
  /** Blocks until the next epoch block, or `null` when tempo 0 disables epochs. */
  blocksUntilNextEpoch: number | null;
  nextEpochBlock: number | null;
  /** Validators holding a permit that are currently active. */
  activeValidators: number;
  /** Validators holding a permit, active or not. */
  permittedValidators: number;
  neuronCount: number;
  status: HealthStatus;
  /** Explanation for every non-ok signal, in a fixed order. */
  reasons: string[];
  /** One-line human-readable summary for the agent. */
  summary: string;
}

const SEVERITY: Record<HealthStatus, number> = { ok: 0, degraded: 1, unhealthy: 2 };

function readNetuid(args: Record<string, unknown>): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function summarize(report: Omit<SubnetHealthReport, "summary">): string {
  const epoch =
    report.blocksUntilNextEpoch === null
      ? "epochs disabled"
      : `next epoch in ${report.blocksUntilNextEpoch} blocks (#${report.nextEpochBlock})`;
  return (
    `SN${report.netuid} ${report.status} at ${report.network} block #${report.headBlock}: ` +
    `${epoch}, ${report.activeValidators}/${report.permittedValidators} validators active`
  );
}

/**
 * Build the health report of subnet `netuid` from chain state.
 *
 * Throws when the subnet does not exist. Status is the worst of: no active
 * validators (unhealthy), fewer than {@link MIN_ACTIVE_VALIDATOR_RATIO} of
 * permitted validators active (degraded), and tempo 0 (degraded).
 */
export function buildSubnetHealthReport(chain: ChainReader, netuid: number): SubnetHealthReport {
  const tempo = chain.subnetTempo(netuid);
  const neurons = chain.metagraph(netuid);
  if (tempo === undefined || neurons === undefined) {
    throw new Error(`subnet ${netuid} does not exist`);
  }
  const { network, blockNumber: headBlock } = chain.chainStatus();

  const epoch = tempo === 0 ? null : computeFinneyEpoch(headBlock, netuid, tempo);
  const validators = neurons.filter((n) => n.validatorPermit);
  const activeValidators = validators.filter((n) => n.active).length;
  const permittedValidators = validators.length;

  const checks: Array<[HealthStatus, string]> = [];
  if (activeValidators === 0) {
    checks.push(["unhealthy", "no active validators"]);
  } else if (activeValidators < permittedValidators * MIN_ACTIVE_VALIDATOR_RATIO) {
    checks.push(["degraded", `only ${activeValidators} of ${permittedValidators} validators active`]);
  }
  if (tempo === 0) {
    checks.push(["degraded", "epochs disabled (tempo 0)"]);
  }

  let status: HealthStatus = "ok";
  for (const [checkStatus] of checks) {
    if (SEVERITY[checkStatus] > SEVERITY[status]) status = checkStatus;
  }

  const report = {
    netuid,
    network,
    headBlock,
    tempo,
    blocksUntilNextEpoch: epoch?.blocksUntilNextEpoch ?? null,
    nextEpochBlock: epoch?.nextEpochBlock ?? null,
    activeValidators,
    permittedValidators,
    neuronCount: neurons.length,
    status,
    reasons: checks.map(([checkStatus, message]) => `${checkStatus}: ${message}`),
  };
  return { ...report, summary: summarize(report) };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetHealthToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: SUBNET_HEALTH_TOOL_NAME,
          description:
            "Read-only subnet health report: Finney head block, epoch countdown, " +
            "active validator count and overall health status in one response.",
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
 * Build the `tools/call` handler for `sn0_subnet_health_report`.
 *
 * The handler rejects any argument other than `netuid`, asks the guard to
 * approve a non-mutating call, then reads chain state. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetHealthToolHandler(deps: ReadOnlyToolDeps): Record<string, ToolHandler> {
  const { chain, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (key !== "netuid") {
        throw new TypeError(`unknown argument "${key}"; ${SUBNET_HEALTH_QUALIFIED_NAME} is read-only`);
      }
    }
    const netuid = readNetuid(args);
    const decision = guard.check({
      toolName: SUBNET_HEALTH_QUALIFIED_NAME,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return buildSubnetHealthReport(chain, netuid);
  };

  return { [SUBNET_HEALTH_QUALIFIED_NAME]: handler };
}
