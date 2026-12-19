/**
 * End-to-end MCP stdio session harness.
 *
 * {@link createMcpSessionHandler} routes the full read-only MCP surface
 * (`initialize`, `tools/*`, `prompts/*`, `resources/*`) for the stdio
 * transport. {@link runE2eMcpSession} plays a scripted client against it over
 * an in-memory stdin/stdout pair using Content-Length or NDJSON framing,
 * decodes every reply, and checks it against the expected outcome. Chain data,
 * guard and clock are injected, so a session is a deterministic plain value.
 * Uses only built-in globals and in-repo modules.
 */

import { handlePromptsGet, handlePromptsList } from "./prompt_templates.js";
import { listResources, readResource } from "./resource_providers.js";
import {
  handleMcpRequest,
  INVALID_PARAMS,
  MCP_PROTOCOL_VERSION,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./rpc.js";
import {
  encodeFrame,
  FrameDecoder,
  runStdioTransport,
  type Framing,
  type MessageHandler,
  type TransportInput,
} from "./stdio_transport.js";
import { buildReadOnlyToolHandlers, listToolDefinitions, type ReadOnlyToolDeps } from "./tools.js";

/** Dependencies of the session server plus the netuid the scripted client probes. */
export interface E2eSessionDeps extends ReadOnlyToolDeps {
  /** Netuid used by the scripted tool call, resource read and prompt. */
  probeNetuid: number;
}

/** A client message: a request (with `id`) or a notification (without). */
export type E2eClientMessage = JsonRpcRequest | Omit<JsonRpcRequest, "id">;

/** One scripted request and the reply decoded from the server output. */
export interface E2eExchange {
  request: JsonRpcRequest;
  /** Reply carrying the request id, or `undefined` when none arrived. */
  response: JsonRpcResponse | undefined;
}

export interface E2eSessionOptions {
  framing: Framing;
  deps: E2eSessionDeps;
  /** Split the client byte stream into chunks of this many bytes; defaults to one chunk per message. */
  chunkBytes?: number;
}

export interface E2eSessionTranscript {
  framing: Framing;
  /** Every scripted request with an id, in the order it was sent. */
  exchanges: E2eExchange[];
  /** Raw bytes the server wrote to stdout, decoded as UTF-8. */
  output: string;
  /** Human-readable description of every failed expectation. */
  failures: string[];
  /** True when no expectation failed. */
  ok: boolean;
}

/** Methods every session must answer successfully, in script order. */
export const E2E_SESSION_METHODS: readonly string[] = Object.freeze([
  "initialize",
  "tools/list",
  "prompts/list",
  "resources/list",
  "tools/call",
  "resources/read",
  "prompts/get",
]);

const SESSION_CAPABILITIES = { tools: {}, prompts: {}, resources: {} } as const;
const CLIENT_INFO = { name: "bt-mcp-e2e", version: "0.1.0" } as const;
const PROBE_TOOL = "sn0_subnet_epoch_window";
const PROBE_PROMPT = "check-epoch-window";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidId(value: unknown): value is JsonRpcRequest["id"] {
  return value === null || typeof value === "string" || typeof value === "number";
}

function invalidParams(id: JsonRpcRequest["id"], reason: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code: INVALID_PARAMS, message: `Invalid params: ${reason}` } };
}

function handleResourcesRead(
  deps: E2eSessionDeps,
  id: JsonRpcRequest["id"],
  params: unknown,
): JsonRpcResponse {
  const uri = isObject(params) ? params.uri : undefined;
  if (typeof uri !== "string") return invalidParams(id, "resources/read requires a string uri");
  try {
    return { jsonrpc: "2.0", id, result: readResource(deps.chain, uri) };
  } catch (error) {
    return invalidParams(id, error instanceof Error ? error.message : String(error));
  }
}

/**
 * Build the stdio message handler for a read-only MCP session.
 *
 * Notifications (well-formed messages without an `id`) get no reply. Malformed
 * envelopes, unknown methods and tool calls are answered by `handleMcpRequest`;
 * `resources/list` covers the chain status and the probed subnet, and
 * `initialize` additionally advertises the prompt and resource capabilities.
 */
export function createMcpSessionHandler(deps: E2eSessionDeps): MessageHandler {
  const definitions = listToolDefinitions();
  const handlers = buildReadOnlyToolHandlers(deps);

  return (message) => {
    if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return handleMcpRequest(message, definitions, handlers);
    }
    if (!("id" in message)) return undefined;
    const { id, method, params = {} } = message;
    if (!isValidId(id)) return handleMcpRequest(message, definitions, handlers);

    switch (method) {
      case "prompts/list":
        return handlePromptsList(id);
      case "prompts/get":
        return handlePromptsGet(id, params);
      case "resources/list":
        return { jsonrpc: "2.0", id, result: { resources: listResources([deps.probeNetuid]) } };
      case "resources/read":
        return handleResourcesRead(deps, id, params);
    }
    const response = handleMcpRequest(message, definitions, handlers);
    if (method === "initialize" && isObject(response.result)) {
      return { ...response, result: { ...response.result, capabilities: SESSION_CAPABILITIES } };
    }
    return response;
  };
}

/** The scripted client messages: the handshake, every list call, then one call/read/get. */
export function buildSessionScript(probeNetuid: number): E2eClientMessage[] {
  const request = (id: number, method: string, params: Record<string, unknown>): JsonRpcRequest => ({
    jsonrpc: "2.0",
    id,
    method,
    params,
  });
  return [
    request(1, "initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }),
    { jsonrpc: "2.0", method: "notifications/initialized" },
    request(2, "tools/list", {}),
    request(3, "prompts/list", {}),
    request(4, "resources/list", {}),
    request(5, "tools/call", { name: PROBE_TOOL, arguments: { netuid: probeNetuid } }),
    request(6, "resources/read", { uri: `bittensor://subnet/${probeNetuid}/epoch` }),
    request(7, "prompts/get", { name: PROBE_PROMPT, arguments: { netuid: String(probeNetuid) } }),
  ];
}

/** In-memory stdin that replays pre-encoded chunks on demand. */
class ScriptedInput implements TransportInput {
  private readonly dataListeners = new Set<(chunk: string | Uint8Array) => void>();
  private readonly endListeners = new Set<() => void>();

  on(event: "data" | "end", listener: never): void {
    (event === "data" ? this.dataListeners : this.endListeners).add(listener);
  }

  off(event: "data" | "end", listener: never): void {
    (event === "data" ? this.dataListeners : this.endListeners).delete(listener);
  }

  replay(chunks: readonly Uint8Array[]): void {
    for (const chunk of chunks) {
      for (const listener of [...this.dataListeners]) listener(chunk);
    }
    for (const listener of [...this.endListeners]) listener();
  }
}

function splitChunks(messages: readonly E2eClientMessage[], framing: Framing, chunkBytes?: number): Uint8Array[] {
  const encoder = new TextEncoder();
  const frames = messages.map((message) => encoder.encode(encodeFrame(message, framing)));
  if (chunkBytes === undefined) return frames;
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1) {
    throw new RangeError(`chunkBytes must be a positive integer, got ${String(chunkBytes)}`);
  }
  const stream = new Uint8Array(frames.reduce((sum, frame) => sum + frame.length, 0));
  let offset = 0;
  for (const frame of frames) {
    stream.set(frame, offset);
    offset += frame.length;
  }
  const chunks: Uint8Array[] = [];
  for (let start = 0; start < stream.length; start += chunkBytes) {
    chunks.push(stream.subarray(start, start + chunkBytes));
  }
  return chunks;
}

function expectResult(method: string, result: unknown, failures: string[]): void {
  const expectList = (key: string): void => {
    const list = isObject(result) ? result[key] : undefined;
    if (!Array.isArray(list) || list.length === 0) failures.push(`${method}: expected a non-empty ${key} list`);
  };
  switch (method) {
    case "initialize": {
      const version = isObject(result) ? result.protocolVersion : undefined;
      if (version !== MCP_PROTOCOL_VERSION) {
        failures.push(`initialize: expected protocol ${MCP_PROTOCOL_VERSION}, got ${String(version)}`);
      }
      return;
    }
    case "tools/list":
      return expectList("tools");
    case "prompts/list":
      return expectList("prompts");
    case "resources/list":
      return expectList("resources");
    case "tools/call":
      return expectList("content");
    case "resources/read":
      return expectList("contents");
    case "prompts/get":
      return expectList("messages");
  }
}

/**
 * Run the scripted session over the given framing and verify every reply.
 *
 * Expects exactly one reply per request id, written with the request's framing
 * and in request order, a successful result for each of
 * {@link E2E_SESSION_METHODS}, and no reply to the notification. Never throws
 * for server misbehaviour; it is reported in `failures` instead.
 */
export async function runE2eMcpSession(options: E2eSessionOptions): Promise<E2eSessionTranscript> {
  const { framing, deps, chunkBytes } = options;
  const script = buildSessionScript(deps.probeNetuid);
  const chunks = splitChunks(script, framing, chunkBytes);

  const input = new ScriptedInput();
  let output = "";
  const transport = runStdioTransport(input, { write: (chunk) => (output += chunk) }, createMcpSessionHandler(deps));
  input.replay(chunks);
  await transport.done;

  const failures: string[] = [];
  const decoder = new FrameDecoder();
  const replies: JsonRpcResponse[] = [];
  for (const frame of [...decoder.push(output), ...decoder.end()]) {
    if (frame.kind === "error") {
      failures.push(`output: undecodable frame (${frame.error.message})`);
    } else if (frame.framing !== framing) {
      failures.push(`output: reply framed as ${frame.framing}, expected ${framing}`);
    } else {
      replies.push(frame.message as JsonRpcResponse);
    }
  }

  const requests = script.filter((message): message is JsonRpcRequest => "id" in message);
  const exchanges = requests.map((request): E2eExchange => {
    const matching = replies.filter((reply) => isObject(reply) && reply.id === request.id);
    if (matching.length > 1) failures.push(`${request.method}: ${matching.length} replies for id ${request.id}`);
    return { request, response: matching[0] };
  });

  if (replies.length !== requests.length) {
    failures.push(`session: expected ${requests.length} replies, got ${replies.length}`);
  }
  const replyOrder = replies.map((reply) => (isObject(reply) ? reply.id : undefined));
  if (replyOrder.join(",") !== requests.map((request) => request.id).join(",")) {
    failures.push(`session: replies out of order [${replyOrder.join(", ")}]`);
  }

  for (const { request, response } of exchanges) {
    if (response === undefined) {
      failures.push(`${request.method}: no reply`);
    } else if (response.error !== undefined) {
      failures.push(`${request.method}: ${response.error.message}`);
    } else {
      expectResult(request.method, response.result, failures);
    }
  }

  return { framing, exchanges, output, failures, ok: failures.length === 0 };
}
