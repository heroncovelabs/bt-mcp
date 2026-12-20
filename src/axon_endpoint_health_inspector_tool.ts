/**
 * Read-only `sn0_axon_endpoint_health` tool.
 *
 * Classifies injected axon endpoint observations (reachability, round-trip
 * latency and protocol) into per-endpoint health and an overall summary:
 * - `down`: the endpoint was not reachable;
 * - `degraded`: reachable, but latency is unknown or above
 *   `DEGRADED_LATENCY_MS`;
 * - `healthy`: reachable within `DEGRADED_LATENCY_MS`.
 *
 * Observations come from an injected `AxonEndpointObservationReader` and time
 * from an injected clock, so outputs are deterministic plain JSON values. The
 * tool never probes endpoints itself, and calls pass the `CallGuard` as
 * non-mutating requests that never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Reachable endpoints slower than this many milliseconds are degraded. */
export const DEGRADED_LATENCY_MS = 500;

/** One externally gathered observation of an axon endpoint. */
export interface AxonEndpointObservation {
  /** Endpoint identifier, e.g. `ip:port`; unique within one inspection. */
  endpoint: string;
  reachable: boolean;
  /** Round-trip latency in milliseconds, or `null` when not measured. */
  latency_ms: number | null;
  /** Protocol the endpoint was observed on, e.g. `http`. */
  protocol: string;
}

/** Read-only source of observations; implementations must not submit extrinsics. */
export interface AxonEndpointObservationReader {
  axonEndpointObservations(): readonly AxonEndpointObservation[];
}

export interface AxonEndpointHealthToolDeps {
  reader: AxonEndpointObservationReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export type AxonEndpointHealthClass = "healthy" | "degraded" | "down";

export interface AxonEndpointHealth {
  endpoint: string;
  /** Protocol, lower-cased. */
  protocol: string;
  reachable: boolean;
  latency_ms: number | null;
  health: AxonEndpointHealthClass;
  /** Why the endpoint is not healthy; empty when healthy. */
  reason: string;
}

export interface AxonEndpointHealthSummary {
  /** `empty` without observations, `ok` when every endpoint is healthy, `down` when none is reachable. */
  status: "empty" | "ok" | "degraded" | "down";
  total: number;
  healthy: number;
  degraded: number;
  down: number;
  /** Endpoint counts by protocol, keys ascending. */
  protocols: Record<string, number>;
  /** Mean of measured latencies of reachable endpoints, or `null` when none was measured. */
  meanLatencyMs: number | null;
  /** Largest measured latency of a reachable endpoint, or `null` when none was measured. */
  maxLatencyMs: number | null;
}

export interface AxonEndpointHealthReport {
  /** Endpoints by ascending endpoint identifier. */
  endpoints: AxonEndpointHealth[];
  summary: AxonEndpointHealthSummary;
}

const TOOL: SubnetTool = {
  name: "axon_endpoint_health",
  description:
    "Read-only classification of observed axon endpoints (reachability, latency, protocol) as healthy, degraded " +
    "or down, with a summary. Never probes endpoints, signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_axon_endpoint_health`. */
export const AXON_ENDPOINT_HEALTH_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readObservation(raw: unknown, index: number): AxonEndpointObservation {
  if (!isObject(raw)) {
    throw new TypeError(`observation ${index} must be an object`);
  }
  const { endpoint, reachable, latency_ms, protocol } = raw;
  if (typeof endpoint !== "string" || endpoint.trim() === "") {
    throw new TypeError(`observation ${index} must have a non-empty string endpoint`);
  }
  if (typeof reachable !== "boolean") {
    throw new TypeError(`endpoint ${endpoint} must have a boolean reachable flag`);
  }
  if (latency_ms !== null && (typeof latency_ms !== "number" || !Number.isFinite(latency_ms) || latency_ms < 0)) {
    throw new RangeError(`endpoint ${endpoint} latency_ms must be a non-negative finite number or null`);
  }
  if (typeof protocol !== "string" || protocol.trim() === "") {
    throw new TypeError(`endpoint ${endpoint} must have a non-empty string protocol`);
  }
  return { endpoint, reachable, latency_ms, protocol: protocol.trim().toLowerCase() };
}

function classify(observation: AxonEndpointObservation): AxonEndpointHealth {
  const { endpoint, protocol, reachable, latency_ms } = observation;
  const base = { endpoint, protocol, reachable, latency_ms };
  if (!reachable) {
    return { ...base, health: "down", reason: "endpoint is unreachable" };
  }
  if (latency_ms === null) {
    return { ...base, health: "degraded", reason: "latency was not measured" };
  }
  if (latency_ms > DEGRADED_LATENCY_MS) {
    return { ...base, health: "degraded", reason: `latency ${latency_ms} ms exceeds ${DEGRADED_LATENCY_MS} ms` };
  }
  return { ...base, health: "healthy", reason: "" };
}

function summarize(endpoints: readonly AxonEndpointHealth[]): AxonEndpointHealthSummary {
  const count = (health: AxonEndpointHealthClass) => endpoints.filter((e) => e.health === health).length;
  const healthy = count("healthy");
  const degraded = count("degraded");
  const down = count("down");

  const protocols: Record<string, number> = {};
  for (const protocol of endpoints.map((e) => e.protocol).sort()) {
    protocols[protocol] = (protocols[protocol] ?? 0) + 1;
  }

  const latencies = endpoints.flatMap((e) => (e.reachable && e.latency_ms !== null ? [e.latency_ms] : []));
  const total = endpoints.length;
  const status = total === 0 ? "empty" : healthy === total ? "ok" : down === total ? "down" : "degraded";

  return {
    status,
    total,
    healthy,
    degraded,
    down,
    protocols,
    meanLatencyMs: latencies.length === 0 ? null : latencies.reduce((sum, l) => sum + l, 0) / latencies.length,
    maxLatencyMs: latencies.length === 0 ? null : Math.max(...latencies),
  };
}

/**
 * Classify axon endpoint observations. Pure and deterministic: nothing is
 * probed and the observations are not mutated.
 *
 * @throws TypeError or RangeError on malformed observations, and RangeError
 *   when an endpoint is observed more than once.
 */
export function inspectAxonEndpointHealth(observations: readonly AxonEndpointObservation[]): AxonEndpointHealthReport {
  const raw: unknown = observations;
  if (!Array.isArray(raw)) {
    throw new TypeError("observations must be an array");
  }
  const parsed = raw.map(readObservation);
  const seen = new Set<string>();
  for (const { endpoint } of parsed) {
    if (seen.has(endpoint)) {
      throw new RangeError(`duplicate observation for endpoint ${endpoint}`);
    }
    seen.add(endpoint);
  }
  const endpoints = parsed
    .sort((a, b) => (a.endpoint < b.endpoint ? -1 : a.endpoint > b.endpoint ? 1 : 0))
    .map(classify);
  return { endpoints, summary: summarize(endpoints) };
}

/**
 * Build the `sn0_axon_endpoint_health` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler accepts no arguments, asks the guard to approve a non-mutating
 * hub call, then classifies the reader's observations. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildAxonEndpointHealthTool(deps: AxonEndpointHealthToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);

  const handler: ToolHandler = (args) => {
    const [unknown] = Object.keys(args).sort();
    if (unknown !== undefined) {
      throw new TypeError(`unknown argument "${unknown}"; ${AXON_ENDPOINT_HEALTH_TOOL} is read-only`);
    }
    const decision = guard.check({
      toolName: AXON_ENDPOINT_HEALTH_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return inspectAxonEndpointHealth(reader.axonEndpointObservations());
  };

  return { definition, handlers: { [AXON_ENDPOINT_HEALTH_TOOL]: handler } };
}
