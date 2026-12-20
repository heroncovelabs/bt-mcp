/**
 * Read-only `sn0_metagraph_active_axons` tool.
 *
 * Reports the served axon endpoints of the active neurons in a subnet
 * metagraph snapshot. A neuron is listed when it is flagged `active` and its
 * axon has a non-zero ip and port; records are always sorted by ascending uid,
 * so the output does not depend on snapshot order.
 *
 * Metagraph data comes from an injected `MetagraphAxonSnapshot` and time from
 * an injected clock, so outputs are deterministic plain JSON values. Calls pass
 * the `CallGuard` as non-mutating requests and never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Uids are stored on chain as u16. */
const MAX_UID = 65_535;

/** Axon ports are stored on chain as u16. */
const MAX_PORT = 65_535;

/** Number of axons returned when the caller configures no `limit`. */
export const DEFAULT_ACTIVE_AXONS_LIMIT = 256;

/** Upper bound accepted for `limit`. */
export const MAX_ACTIVE_AXONS_LIMIT = 4_096;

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

/** Axon endpoint a neuron serves; `ip` "0.0.0.0" or port 0 mean not served. */
export interface MetagraphAxon {
  ip: string;
  port: number;
}

/**
 * One neuron of a metagraph snapshot, as relevant to the axon listing. Only
 * `uid`, `hotkey`, `active` and `axon` are read; additional metagraph fields
 * may be present and are ignored.
 */
export interface MetagraphAxonNeuron {
  uid: number;
  hotkey: string;
  active: boolean;
  /** Served axon, or `null`/absent when the neuron never served one. */
  axon?: MetagraphAxon | null;
}

/** Neurons of one subnet metagraph at a given block. */
export interface MetagraphAxonSnapshot {
  block: number;
  neurons: readonly MetagraphAxonNeuron[];
}

export interface MetagraphActiveAxonsToolDeps {
  /** Injected metagraph snapshot every call reads; never fetched over the network. */
  snapshot: MetagraphAxonSnapshot;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** One active neuron with a served axon. */
export interface ActiveAxon {
  uid: number;
  hotkey: string;
  ip: string;
  port: number;
  /** `ip:port`, with IPv6 addresses bracketed as `[ip]:port`. */
  endpoint: string;
}

export interface ActiveAxonsListing {
  /** Number of neurons in the snapshot. */
  neuronCount: number;
  /** Number of active neurons with a served axon, before the `limit` cut. */
  activeAxonCount: number;
  /** Effective number of axons returned at most. */
  limit: number;
  /** Active axons by ascending uid, at most `limit` entries. */
  axons: ActiveAxon[];
}

export interface MetagraphActiveAxonsReport extends ActiveAxonsListing {
  block: number;
}

export interface MetagraphActiveAxonsTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "metagraph_active_axons",
  description:
    "List the served axon endpoints of a subnet metagraph's active neurons, sorted by ascending uid " +
    "and capped at `limit`. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_ACTIVE_AXONS_LIMIT,
        default: DEFAULT_ACTIVE_AXONS_LIMIT,
        description: `Maximum number of axons to return (default ${DEFAULT_ACTIVE_AXONS_LIMIT})`,
      },
    },
    required: [],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_metagraph_active_axons`. */
export const METAGRAPH_ACTIVE_AXONS_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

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

function readActive(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${field} must be a boolean`);
  }
  return value;
}

/** Validate an axon, returning `null` when the neuron serves no endpoint. */
function readAxon(value: unknown, field: string): MetagraphAxon | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isObject(value)) {
    throw new TypeError(`${field} must be an object or null`);
  }
  if (typeof value.ip !== "string") {
    throw new TypeError(`${field}.ip must be a string`);
  }
  const { port } = value;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > MAX_PORT) {
    throw new RangeError(`${field}.port must be an integer between 0 and ${MAX_PORT}`);
  }
  const ip = value.ip.trim();
  if (UNSERVED_IPS.includes(ip) || port === 0) {
    return null;
  }
  return { ip, port };
}

/** Validate a standalone `limit` value (used by `listActiveAxons`). */
function readLimitValue(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_ACTIVE_AXONS_LIMIT) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_ACTIVE_AXONS_LIMIT}`);
  }
  return value;
}

/** Validate the optional `limit` argument, applying the default when absent. */
function readLimit(args: Args): number {
  const { limit = DEFAULT_ACTIVE_AXONS_LIMIT } = args;
  return readLimitValue(limit);
}

function formatEndpoint(ip: string, port: number): string {
  return ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`;
}

/**
 * List the served axons of active neurons, sorted by ascending uid, and
 * return the first `limit` of them. Pure and deterministic: the input list is
 * not mutated and the result does not depend on input order. Inactive
 * neurons and neurons whose axon is absent, has an unspecified ip
 * ("0.0.0.0", "::" or empty) or port 0 are skipped.
 *
 * @throws TypeError when a neuron is not an object, has an empty or
 *   non-string hotkey, a non-boolean `active` flag, or a malformed axon.
 * @throws RangeError when a uid is not an integer between 0 and 65535, an axon
 *   port is not an integer between 0 and 65535, a uid is duplicated, or
 *   `limit` is not an integer between 1 and `MAX_ACTIVE_AXONS_LIMIT`.
 */
export function listActiveAxons(
  neurons: readonly MetagraphAxonNeuron[],
  limit: number = DEFAULT_ACTIVE_AXONS_LIMIT,
): ActiveAxonsListing {
  if (!Array.isArray(neurons)) {
    throw new TypeError("neurons must be an array");
  }
  const effectiveLimit = readLimitValue(limit);

  const seen = new Set<number>();
  const active: ActiveAxon[] = [];
  neurons.forEach((raw, index) => {
    const field = `neurons[${index}]`;
    if (!isObject(raw)) {
      throw new TypeError(`${field} must be an object`);
    }
    const uid = readUid(raw.uid, `${field}.uid`);
    if (seen.has(uid)) {
      throw new RangeError(`duplicate neuron uid ${uid}`);
    }
    seen.add(uid);
    const hotkey = readHotkey(raw.hotkey, `${field}.hotkey`);
    const isActive = readActive(raw.active, `${field}.active`);
    const axon = readAxon(raw.axon, `${field}.axon`);
    if (isActive && axon !== null) {
      active.push({ uid, hotkey, ip: axon.ip, port: axon.port, endpoint: formatEndpoint(axon.ip, axon.port) });
    }
  });

  active.sort((a, b) => a.uid - b.uid);
  return {
    neuronCount: neurons.length,
    activeAxonCount: active.length,
    limit: effectiveLimit,
    axons: active.slice(0, effectiveLimit),
  };
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${METAGRAPH_ACTIVE_AXONS_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the tool definition and its `tools/call` handler.
 *
 * The handler rejects extrinsic-style and unknown arguments, asks the guard to
 * approve a non-mutating hub call, then lists the active axons of the injected
 * metagraph snapshot. Failures are thrown so `handleMcpRequest` reports them
 * as tool errors.
 */
export function buildMetagraphActiveAxonsTool(deps: MetagraphActiveAxonsToolDeps): MetagraphActiveAxonsTool {
  const { snapshot, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): MetagraphActiveAxonsReport => {
    assertReadOnlyArgs(args);
    const limit = readLimit(args);
    const decision = guard.check({
      toolName: METAGRAPH_ACTIVE_AXONS_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const listing = listActiveAxons(snapshot.neurons, limit);
    return { block: snapshot.block, ...listing };
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [METAGRAPH_ACTIVE_AXONS_TOOL]: handler } };
}
