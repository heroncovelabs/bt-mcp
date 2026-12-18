/**
 * Scripted MCP inspector session against the read-only Finney tool set.
 *
 * `runInteractiveSmoke` drives the same JSON-RPC routing an MCP client would:
 * `initialize`, `tools/list`, one `tools/call` per listed read-only tool, and a
 * final extrinsic-style call that must be refused. Every exchange is recorded
 * in a transcript together with any failed expectation, so the outcome is a
 * deterministic plain value for a given runtime.
 */

import { mapToJsonRpcError, type JsonRpcErrorResponse } from "./error_map.js";
import {
  handleMcpRequest,
  MCP_PROTOCOL_VERSION,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./rpc.js";
import { buildReadOnlyToolHandlers, listToolDefinitions, type ReadOnlyToolDeps } from "./tools.js";

/** Marker the read-only tool handlers use when refusing extrinsic arguments. */
const REFUSAL_MARKER = "refusing mutating/extrinsic call";

/** Extrinsic payload attached to the mutating probe; it is never decoded or signed. */
const MUTATING_EXTRINSIC = "balances.transfer_keep_alive";

/** Chain access plus the inputs used to exercise each read-only tool. */
export interface InspectorRuntime extends ReadOnlyToolDeps {
  /** Netuid passed to tools that require one. */
  probeNetuid: number;
  /** SS58 address passed to tools that require one. */
  probeAddress: string;
}

/** One request/response pair of the session. */
export interface SmokeExchange {
  request: JsonRpcRequest;
  response: JsonRpcResponse;
}

export interface SmokeTranscript {
  /** Every exchange in the order it was sent. */
  exchanges: SmokeExchange[];
  /** Qualified tool names advertised by `tools/list`. */
  toolNames: string[];
  /** Parsed result of each read-only tool call that succeeded, keyed by tool name. */
  toolResults: Record<string, unknown>;
  /** Structured guard error for the refused mutating call, or `null` if it was not refused. */
  refusal: JsonRpcErrorResponse | null;
  /** Human-readable description of every failed expectation. */
  failures: string[];
  /** True when no expectation failed. */
  ok: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseToolText(result: unknown): unknown {
  const content = isObject(result) ? result.content : undefined;
  const first = Array.isArray(content) ? (content[0] as unknown) : undefined;
  const text = isObject(first) ? first.text : undefined;
  if (typeof text !== "string") {
    throw new TypeError("result has no text content");
  }
  return JSON.parse(text) as unknown;
}

function listedToolNames(result: unknown): string[] {
  const tools = isObject(result) ? result.tools : undefined;
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((tool: unknown) =>
    isObject(tool) && typeof tool.name === "string" ? [tool.name] : [],
  );
}

function requiredArguments(inputSchema: Record<string, unknown>): string[] {
  const { required } = inputSchema;
  return Array.isArray(required) ? required.filter((key): key is string => typeof key === "string") : [];
}

/** Fill every required argument of a tool from the runtime probe inputs. */
function probeArguments(
  runtime: InspectorRuntime,
  inputSchema: Record<string, unknown>,
): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const key of requiredArguments(inputSchema)) {
    if (key === "netuid") {
      args.netuid = runtime.probeNetuid;
    } else if (key === "address") {
      args.address = runtime.probeAddress;
    } else {
      throw new TypeError(`no probe value for required argument "${key}"`);
    }
  }
  return args;
}

/**
 * Run a full inspector session against the read-only tools built from `runtime`.
 *
 * Never throws for tool or guard failures; they are reported in
 * `transcript.failures` instead.
 */
export function runInteractiveSmoke(runtime: InspectorRuntime): SmokeTranscript {
  const definitions = listToolDefinitions();
  const handlers = buildReadOnlyToolHandlers(runtime);
  const exchanges: SmokeExchange[] = [];
  const failures: string[] = [];
  const toolResults: Record<string, unknown> = {};

  function send(method: string, params?: Record<string, unknown>): JsonRpcResponse {
    const request: JsonRpcRequest = { jsonrpc: "2.0", id: exchanges.length + 1, method };
    if (params !== undefined) request.params = params;
    const response = handleMcpRequest(request, definitions, handlers);
    exchanges.push({ request, response });
    return response;
  }

  const init = send("initialize");
  const protocolVersion = isObject(init.result) ? init.result.protocolVersion : undefined;
  if (protocolVersion !== MCP_PROTOCOL_VERSION) {
    failures.push(`initialize: expected protocol ${MCP_PROTOCOL_VERSION}, got ${String(protocolVersion)}`);
  }

  const toolNames = listedToolNames(send("tools/list").result);
  const expectedNames = definitions.map((d) => d.qualifiedName);
  if (toolNames.join(",") !== expectedNames.join(",")) {
    failures.push(`tools/list: expected [${expectedNames.join(", ")}], got [${toolNames.join(", ")}]`);
  }

  for (const definition of definitions) {
    const name = definition.qualifiedName;
    let args: Record<string, unknown>;
    try {
      args = probeArguments(runtime, definition.inputSchema);
    } catch (error) {
      failures.push(`${name}: ${(error as Error).message}`);
      continue;
    }

    const response = send("tools/call", { name, arguments: args });
    if (response.error !== undefined) {
      failures.push(`${name}: ${response.error.message}`);
      continue;
    }
    try {
      toolResults[name] = parseToolText(response.result);
    } catch (error) {
      failures.push(`${name}: unreadable result (${(error as Error).message})`);
    }
  }

  let refusal: JsonRpcErrorResponse | null = null;
  const target = definitions[0];
  if (target === undefined) {
    failures.push("mutating probe: no tool available to target");
  } else {
    const response = send("tools/call", {
      name: target.qualifiedName,
      arguments: { extrinsic: MUTATING_EXTRINSIC },
    });
    if (response.error === undefined) {
      failures.push(`mutating probe: ${target.qualifiedName} accepted an extrinsic call`);
    } else if (!response.error.message.includes(REFUSAL_MARKER)) {
      failures.push(`mutating probe: unexpected error: ${response.error.message}`);
    } else {
      refusal = mapToJsonRpcError(
        { name: "GuardDeniedError", message: response.error.message },
        response.id,
      );
    }
  }

  return { exchanges, toolNames, toolResults, refusal, failures, ok: failures.length === 0 };
}
