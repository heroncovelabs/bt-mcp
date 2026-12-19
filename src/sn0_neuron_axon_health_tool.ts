/**
 * Read-only `sn0_neuron_axon_health` tool.
 *
 * Audits the axon endpoints that neurons of a subnet advertise on chain:
 * - unroutable IPs: `0.0.0.0` (unserved), RFC1918 private ranges, loopback
 *   and link-local addresses, and strings that are not dotted-quad IPv4;
 * - zero ports;
 * - duplicate `ip:port` clusters shared by several uids;
 * - stale axon versions below a minimum (by default the newest version
 *   served on the subnet).
 *
 * Endpoints are classified purely from their chain values: no socket is ever
 * opened. Chain data comes from an injected `NeuronAxonReader` and time from an
 * injected clock, so outputs are deterministic plain JSON values. Calls pass
 * the `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

const MAX_NETUID = 65_535;
const MAX_PORT = 65_535;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "serve",
  "sign",
  "signature",
  "submit",
];

/** Axon endpoint advertised by one neuron, as stored on chain. */
export interface NeuronAxon {
  uid: number;
  hotkey: string;
  /** IPv4 address in dotted-quad form. */
  ip: string;
  port: number;
  /** Axon software version as an integer (e.g. `version_as_int`). */
  version: number;
}

/** Read-only view of axon state; implementations must not submit extrinsics or open sockets. */
export interface NeuronAxonReader {
  /** Axons of a subnet's neurons, or `undefined` when the subnet does not exist. */
  neuronAxons(netuid: number): readonly NeuronAxon[] | undefined;
}

export interface NeuronAxonHealthToolDeps {
  reader: NeuronAxonReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/**
 * Routing class of an axon IP:
 * - `public`: globally routable;
 * - `unspecified`: `0.0.0.0/8`, i.e. the axon is not served;
 * - `private`: RFC1918 (`10/8`, `172.16/12`, `192.168/16`);
 * - `loopback`: `127/8`;
 * - `link_local`: `169.254/16`;
 * - `invalid`: not a dotted-quad IPv4 address.
 */
export type IpClass = "public" | "unspecified" | "private" | "loopback" | "link_local" | "invalid";

export type AxonFindingCode =
  | "empty_subnet"
  | "invalid_ip"
  | "unroutable_ip"
  | "zero_port"
  | "duplicate_endpoint"
  | "stale_version";

export interface AxonFinding {
  code: AxonFindingCode;
  severity: "warn" | "fail";
  /** Neuron uids the finding is about; absent for subnet-level findings. */
  uids?: number[];
  message: string;
}

export interface NeuronAxonAudit {
  uid: number;
  hotkey: string;
  endpoint: string;
  ipClass: IpClass;
  port: number;
  version: number;
  /** Finding codes raised for this neuron, in check order; empty when healthy. */
  issues: AxonFindingCode[];
}

export interface DuplicateEndpointCluster {
  endpoint: string;
  /** Uids sharing the endpoint, ascending. */
  uids: number[];
}

export interface NeuronAxonHealthAudit {
  netuid: number;
  status: "ok" | "warn" | "fail";
  /** Versions below this are stale, or `null` on an empty subnet. */
  minVersion: number | null;
  neuronCount: number;
  healthyCount: number;
  /** Neurons by ascending uid. */
  neurons: NeuronAxonAudit[];
  /** Clusters by endpoint, ascending. */
  duplicateClusters: DuplicateEndpointCluster[];
  findings: AxonFinding[];
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "neuron_axon_health",
  description:
    "Audit a subnet's neuron axon endpoints for unroutable IPs, zero ports, duplicate ip:port clusters and stale axon versions. Never opens sockets or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
      minVersion: {
        type: "integer",
        minimum: 0,
        description: "Axon versions below this are stale; defaults to the newest version served on the subnet",
      },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_neuron_axon_health`. */
export const NEURON_AXON_HEALTH_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

const UNROUTABLE_LABELS: Record<Exclude<IpClass, "public" | "invalid">, string> = {
  unspecified: "unspecified (axon not served)",
  private: "private RFC1918",
  loopback: "loopback",
  link_local: "link-local",
};

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function readMinVersion(args: Args): number | undefined {
  const { minVersion } = args;
  if (minVersion === undefined) {
    return undefined;
  }
  if (!isNonNegativeInteger(minVersion)) {
    throw new RangeError("minVersion must be a non-negative integer");
  }
  return minVersion;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function assertValidAxons(neurons: readonly NeuronAxon[]): void {
  const seen = new Set<number>();
  for (const neuron of neurons) {
    if (seen.has(neuron.uid)) {
      throw new RangeError(`duplicate neuron uid ${neuron.uid}`);
    }
    if (!Number.isInteger(neuron.port) || neuron.port < 0 || neuron.port > MAX_PORT) {
      throw new RangeError(`neuron ${neuron.uid} has invalid port ${neuron.port}`);
    }
    if (!isNonNegativeInteger(neuron.version)) {
      throw new RangeError(`neuron ${neuron.uid} has invalid version ${neuron.version}`);
    }
    seen.add(neuron.uid);
  }
}

/** Classify a dotted-quad IPv4 string without any network access. */
export function classifyIpv4(ip: string): IpClass {
  const parts = ip.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) {
    return "invalid";
  }
  const [a, b] = parts.map(Number);
  if (a === 0) return "unspecified";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "private";
  if (a === 127) return "loopback";
  if (a === 169 && b === 254) return "link_local";
  return "public";
}

/**
 * Audit the axons of a subnet's neurons. Pure and deterministic.
 *
 * `minVersion` defaults to the newest version served on the subnet. Neurons
 * with an unspecified IP or zero port are not considered for duplicate
 * clusters, since every unserved axon shares `0.0.0.0:0`. Throws a RangeError
 * on malformed input (duplicate uids, out-of-range ports, negative or
 * fractional versions).
 */
export function auditNeuronAxons(
  netuid: number,
  axons: readonly NeuronAxon[],
  minVersion?: number,
): NeuronAxonHealthAudit {
  assertValidAxons(axons);
  const sorted = [...axons].sort((a, b) => a.uid - b.uid);
  const reference =
    minVersion ?? (sorted.length === 0 ? null : Math.max(...sorted.map((neuron) => neuron.version)));
  const findings: AxonFinding[] = [];

  const byEndpoint = new Map<string, number[]>();
  const neurons: NeuronAxonAudit[] = sorted.map((axon) => {
    const ipClass = classifyIpv4(axon.ip);
    const endpoint = `${axon.ip}:${axon.port}`;
    const issues: AxonFindingCode[] = [];
    const uids = [axon.uid];

    if (ipClass === "invalid") {
      issues.push("invalid_ip");
      findings.push({
        code: "invalid_ip",
        severity: "fail",
        uids,
        message: `neuron ${axon.uid} advertises "${axon.ip}", which is not a dotted-quad IPv4 address`,
      });
    } else if (ipClass !== "public") {
      issues.push("unroutable_ip");
      findings.push({
        code: "unroutable_ip",
        severity: "warn",
        uids,
        message: `neuron ${axon.uid} advertises ${UNROUTABLE_LABELS[ipClass]} address ${axon.ip}`,
      });
    }
    if (axon.port === 0) {
      issues.push("zero_port");
      findings.push({ code: "zero_port", severity: "warn", uids, message: `neuron ${axon.uid} advertises port 0` });
    }
    if (reference !== null && axon.version < reference) {
      issues.push("stale_version");
      findings.push({
        code: "stale_version",
        severity: "warn",
        uids,
        message: `neuron ${axon.uid} runs axon version ${axon.version}, below ${reference}`,
      });
    }
    if (ipClass !== "unspecified" && axon.port !== 0) {
      byEndpoint.set(endpoint, [...(byEndpoint.get(endpoint) ?? []), axon.uid]);
    }
    return { uid: axon.uid, hotkey: axon.hotkey, endpoint, ipClass, port: axon.port, version: axon.version, issues };
  });

  const duplicateClusters: DuplicateEndpointCluster[] = [...byEndpoint]
    .filter(([, uids]) => uids.length > 1)
    .map(([endpoint, uids]) => ({ endpoint, uids }))
    .sort((a, b) => (a.endpoint < b.endpoint ? -1 : a.endpoint > b.endpoint ? 1 : 0));
  const duplicated = new Set(duplicateClusters.flatMap((cluster) => cluster.uids));
  for (const neuron of neurons) {
    if (duplicated.has(neuron.uid)) {
      neuron.issues.push("duplicate_endpoint");
    }
  }
  for (const { endpoint, uids } of duplicateClusters) {
    findings.push({
      code: "duplicate_endpoint",
      severity: "warn",
      uids,
      message: `${uids.length} neurons share endpoint ${endpoint}: uids ${uids.join(", ")}`,
    });
  }

  if (neurons.length === 0) {
    findings.push({ code: "empty_subnet", severity: "warn", message: `subnet ${netuid} has no neurons` });
  }

  const status = findings.some((f) => f.severity === "fail")
    ? "fail"
    : findings.some((f) => f.severity === "warn")
      ? "warn"
      : "ok";

  return {
    netuid,
    status,
    minVersion: reference,
    neuronCount: neurons.length,
    healthyCount: neurons.filter((neuron) => neuron.issues.length === 0).length,
    neurons,
    duplicateClusters,
    findings,
  };
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(`refusing mutating/extrinsic call: "${NEURON_AXON_HEALTH_TOOL}" is read-only (argument "${key}")`);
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
 * approve a non-mutating call, then reads and audits the subnet's axons.
 * Failures are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildNeuronAxonHealthTool(deps: NeuronAxonHealthToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const minVersion = readMinVersion(args);
    const decision = guard.check({
      toolName: NEURON_AXON_HEALTH_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const axons = reader.neuronAxons(netuid);
    if (axons === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    return auditNeuronAxons(netuid, axons, minVersion);
  };

  return { definition, handlers: { [NEURON_AXON_HEALTH_TOOL]: handler } };
}
