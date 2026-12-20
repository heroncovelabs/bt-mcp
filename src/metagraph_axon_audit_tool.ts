/**
 * Read-only `sn0_metagraph_axon_audit` tool.
 *
 * Audits injected metagraph axon records and flags two kinds of problems:
 * - `missing_address`: the neuron serves no usable axon address (absent or
 *   unspecified ip such as "0.0.0.0", "::" or empty, or an absent/zero port);
 * - `unresponsive`: the neuron serves an address, but its endpoint did not
 *   respond when it was last probed.
 * Findings are always sorted by ascending uid, so the output does not depend on
 * record order.
 *
 * Records come from the injected deps and time from an injected clock, so
 * outputs are deterministic plain JSON values. The tool never probes endpoints
 * itself, and calls pass the `CallGuard` as non-mutating requests that never
 * sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Uids are stored on chain as u16. */
const MAX_UID = 65_535;

/** Axon ports are stored on chain as u16. */
const MAX_PORT = 65_535;

/** Addresses an unserved axon reports instead of a real endpoint. */
const UNSERVED_IPS: readonly string[] = ["", "0.0.0.0", "::"];

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "sign",
  "signature",
  "submit",
];

/**
 * One metagraph axon record. Only the fields below are read; additional
 * metagraph fields may be present and are ignored.
 */
export interface MetagraphAxonRecord {
  uid: number;
  hotkey: string;
  /** Served axon ip, or `null`/absent when the neuron never served one. */
  ip?: string | null;
  /** Served axon port, or `null`/absent when the neuron never served one. */
  port?: number | null;
  /** Whether the endpoint answered its last probe. */
  responsive: boolean;
}

export interface MetagraphAxonAuditToolDeps {
  /** Injected axon records every call audits; never fetched over the network. */
  records: readonly MetagraphAxonRecord[];
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export type MetagraphAxonIssue = "missing_address" | "unresponsive";

export interface MetagraphAxonFinding {
  uid: number;
  hotkey: string;
  /** `ip:port` (IPv6 bracketed), or `null` when the address is missing. */
  endpoint: string | null;
  issue: MetagraphAxonIssue;
  reason: string;
}

export interface MetagraphAxonAuditReport {
  /** `empty` without records, `ok` when no record has an issue, `issues` otherwise. */
  status: "empty" | "ok" | "issues";
  total: number;
  /** Records serving an address that responded. */
  healthy: number;
  missingAddress: number;
  unresponsive: number;
  /** Findings by ascending uid. */
  findings: MetagraphAxonFinding[];
}

export interface MetagraphAxonAuditTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

const TOOL: SubnetTool = {
  name: "metagraph_axon_audit",
  description:
    "Audit metagraph axon records for missing addresses and unresponsive endpoints, sorted by ascending uid. " +
    "Read-only: never probes endpoints, signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_metagraph_axon_audit`. */
export const METAGRAPH_AXON_AUDIT_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readUid(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_UID) {
    throw new RangeError(`${field} must be an integer between 0 and ${MAX_UID}`);
  }
  // Normalize -0 to 0 so outputs are stable JSON without negative zero.
  return value === 0 ? 0 : value;
}

function readHotkey(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

/** Validate an ip, returning `null` when it is absent or unspecified. */
function readIp(value: unknown, field: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new TypeError(`${field} must be a string or null`);
  }
  const ip = value.trim();
  return UNSERVED_IPS.includes(ip) ? null : ip;
}

/** Validate a port, returning `null` when it is absent or zero. */
function readPort(value: unknown, field: string): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_PORT) {
    throw new RangeError(`${field} must be an integer between 0 and ${MAX_PORT} or null`);
  }
  return value === 0 ? null : value;
}

function readResponsive(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${field} must be a boolean`);
  }
  return value;
}

function formatEndpoint(ip: string, port: number): string {
  return ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`;
}

/** Validate and audit one record, returning its finding or `null` when healthy. */
function auditRecord(raw: unknown, index: number): { uid: number; finding: MetagraphAxonFinding | null } {
  const field = `records[${index}]`;
  if (!isObject(raw)) {
    throw new TypeError(`${field} must be an object`);
  }
  const uid = readUid(raw.uid, `${field}.uid`);
  const hotkey = readHotkey(raw.hotkey, `${field}.hotkey`);
  const ip = readIp(raw.ip, `${field}.ip`);
  const port = readPort(raw.port, `${field}.port`);
  const responsive = readResponsive(raw.responsive, `${field}.responsive`);

  if (ip === null || port === null) {
    const missing = ip === null && port === null ? "ip and port" : ip === null ? "ip" : "port";
    const reason = `axon ${missing} not set`;
    return { uid, finding: { uid, hotkey, endpoint: null, issue: "missing_address", reason } };
  }
  const endpoint = formatEndpoint(ip, port);
  if (!responsive) {
    return { uid, finding: { uid, hotkey, endpoint, issue: "unresponsive", reason: `${endpoint} did not respond` } };
  }
  return { uid, finding: null };
}

/**
 * Audit metagraph axon records for missing addresses and unresponsive
 * endpoints. Pure and deterministic: nothing is probed, the records are not
 * mutated and the result does not depend on record order. A record whose
 * address is missing is reported only as `missing_address`, since there is no
 * endpoint whose responsiveness could be judged.
 *
 * @throws TypeError when the records are not an array, or a record is not an
 *   object or has an empty/non-string hotkey, a non-string ip or a non-boolean
 *   `responsive` flag.
 * @throws RangeError when a uid is not an integer between 0 and 65535, a port
 *   is not an integer between 0 and 65535, or a uid is duplicated.
 */
export function computeMetagraphAxonAudit(records: readonly MetagraphAxonRecord[]): MetagraphAxonAuditReport {
  const raw: unknown = records;
  if (!Array.isArray(raw)) {
    throw new TypeError("records must be an array");
  }

  const seen = new Set<number>();
  const findings: MetagraphAxonFinding[] = [];
  raw.forEach((record, index) => {
    const { uid, finding } = auditRecord(record, index);
    if (seen.has(uid)) {
      throw new RangeError(`duplicate record uid ${uid}`);
    }
    seen.add(uid);
    if (finding !== null) {
      findings.push(finding);
    }
  });

  findings.sort((a, b) => a.uid - b.uid);
  const missingAddress = findings.filter((f) => f.issue === "missing_address").length;
  const unresponsive = findings.length - missingAddress;
  const total = raw.length;
  return {
    status: total === 0 ? "empty" : findings.length === 0 ? "ok" : "issues",
    total,
    healthy: total - findings.length,
    missingAddress,
    unresponsive,
    findings,
  };
}

function assertReadOnlyArgs(args: Record<string, unknown>): void {
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${METAGRAPH_AXON_AUDIT_TOOL}" is read-only (argument "${key}")`,
      );
    }
    throw new TypeError(`unknown argument "${key}"`);
  }
}

/**
 * Build the tool definition and its `tools/call` handler.
 *
 * The handler accepts no arguments (extrinsic-style ones are refused as
 * mutating), asks the guard to approve a non-mutating hub call, then audits the
 * injected records. Failures are thrown so `handleMcpRequest` reports them as
 * tool errors.
 */
export function buildMetagraphAxonAuditTool(deps: MetagraphAxonAuditToolDeps): MetagraphAxonAuditTool {
  const { records, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): MetagraphAxonAuditReport => {
    assertReadOnlyArgs(args);
    const decision = guard.check({
      toolName: METAGRAPH_AXON_AUDIT_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return computeMetagraphAxonAudit(records);
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [METAGRAPH_AXON_AUDIT_TOOL]: handler } };
}
