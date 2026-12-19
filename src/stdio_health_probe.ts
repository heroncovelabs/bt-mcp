/**
 * Fast end-to-end stdio health probe.
 *
 * {@link runStdioHealthProbe} drives an MCP message handler through the real
 * stdio transport over an in-memory stdin/stdout pair: it performs the
 * `initialize` handshake, sends `notifications/initialized`, then invokes one
 * tool. Every reply is decoded from the raw output and checked for well-formed
 * JSON-RPC framing, a valid handshake result and a successful tool result, and
 * the handshake and tool call latencies are measured against budgets. Time is
 * read from an injectable millisecond clock. Uses only built-in globals and
 * in-repo modules.
 */

import { MCP_PROTOCOL_VERSION, type JsonRpcRequest } from "./rpc.js";
import {
  encodeFrame,
  FrameDecoder,
  runStdioTransport,
  type DecodedFrame,
  type Framing,
  type MessageHandler,
  type TransportInput,
} from "./stdio_transport.js";

/** The tool invoked by the probe. */
export interface ProbeToolCall {
  name: string;
  arguments?: Record<string, unknown>;
}

export interface StdioHealthProbeOptions {
  /** Server message handler, as passed to `runStdioTransport`. */
  handler: MessageHandler;
  tool: ProbeToolCall;
  /** Framing used for every request. Defaults to `content-length`. */
  framing?: Framing;
  /** Millisecond clock used to measure latency. Defaults to `performance.now`. */
  clock?: () => number;
  /** Latency budget (ms) for the `initialize` round trip. Defaults to 1000. */
  maxHandshakeMs?: number;
  /** Latency budget (ms) for the `tools/call` round trip. Defaults to 1000. */
  maxToolCallMs?: number;
  /** How long (real ms) to wait for each reply frame before giving up. Defaults to 5000. */
  timeoutMs?: number;
}

export interface StdioHealthProbeReport {
  framing: Framing;
  /** Round-trip latency of `initialize`, or `null` when no reply arrived. */
  handshakeLatencyMs: number | null;
  /** Round-trip latency of `tools/call`, or `null` when it did not complete. */
  toolCallLatencyMs: number | null;
  /** Human-readable description of every failed check. */
  failures: string[];
  /** True when every check passed. */
  ok: boolean;
}

export const DEFAULT_PROBE_LATENCY_BUDGET_MS = 1000;
export const DEFAULT_PROBE_TIMEOUT_MS = 5000;

const CLIENT_INFO = { name: "bt-mcp-health-probe", version: "0.1.0" } as const;
const INITIALIZE_ID = 1;
const TOOL_CALL_ID = 2;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertBudget(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative finite number, got ${String(value)}`);
  }
}

/** In-memory stdin that forwards client frames to the transport. */
class ProbeInput implements TransportInput {
  private readonly dataListeners = new Set<(chunk: string | Uint8Array) => void>();
  private readonly endListeners = new Set<() => void>();

  on(event: "data" | "end", listener: never): void {
    (event === "data" ? this.dataListeners : this.endListeners).add(listener);
  }

  off(event: "data" | "end", listener: never): void {
    (event === "data" ? this.dataListeners : this.endListeners).delete(listener);
  }

  send(chunk: string): void {
    for (const listener of [...this.dataListeners]) listener(chunk);
  }

  end(): void {
    for (const listener of [...this.endListeners]) listener();
  }
}

/** Decoded server output frames, handed out in arrival order. */
class ReplyQueue {
  private readonly frames: DecodedFrame[] = [];
  private waiter: ((frame: DecodedFrame) => void) | undefined;

  push(frames: readonly DecodedFrame[]): void {
    for (const frame of frames) {
      if (this.waiter) this.waiter(frame);
      else this.frames.push(frame);
    }
  }

  /** Remove and return every frame not yet handed out. */
  drain(): DecodedFrame[] {
    return this.frames.splice(0);
  }

  /** Next frame, or `undefined` if none arrives within `timeoutMs`. */
  next(timeoutMs: number): Promise<DecodedFrame | undefined> {
    const ready = this.frames.shift();
    if (ready !== undefined) return Promise.resolve(ready);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiter = undefined;
        resolve(undefined);
      }, timeoutMs);
      this.waiter = (frame) => {
        clearTimeout(timer);
        this.waiter = undefined;
        resolve(frame);
      };
    });
  }
}

/** Record framing problems of a reply frame; returns its message, or `undefined` if undecodable. */
function checkFrame(frame: DecodedFrame, framing: Framing, failures: string[]): unknown {
  if (frame.kind === "error") {
    failures.push(`framing: undecodable reply (${frame.error.message})`);
    return undefined;
  }
  if (frame.framing !== framing) {
    failures.push(`framing: reply framed as ${frame.framing}, expected ${framing}`);
  }
  return frame.message;
}

function checkInitializeResult(result: unknown, failures: string[]): void {
  if (!isObject(result)) {
    failures.push("initialize: result is not an object");
    return;
  }
  if (result.protocolVersion !== MCP_PROTOCOL_VERSION) {
    failures.push(`initialize: expected protocol ${MCP_PROTOCOL_VERSION}, got ${String(result.protocolVersion)}`);
  }
  if (!isObject(result.serverInfo) || typeof result.serverInfo.name !== "string") {
    failures.push("initialize: missing serverInfo.name");
  }
  if (!isObject(result.capabilities) || !isObject(result.capabilities.tools)) {
    failures.push("initialize: server does not advertise the tools capability");
  }
}

function checkToolResult(result: unknown, failures: string[]): void {
  const content = isObject(result) ? result.content : undefined;
  if (!Array.isArray(content) || content.length === 0) {
    failures.push("tools/call: expected a non-empty content list");
  } else if (!content.every((item) => isObject(item) && typeof item.type === "string")) {
    failures.push("tools/call: every content item needs a string type");
  }
  if (isObject(result) && result.isError === true) {
    failures.push("tools/call: tool reported isError");
  }
}

/**
 * Run the probe against `handler` and report every failed check.
 *
 * Never throws for server misbehaviour (malformed frames, error replies,
 * unexpected or missing replies, blown latency budgets); those are reported
 * in `failures`. The tool call is skipped when any handshake check fails.
 * Throws `RangeError` for invalid budgets or timeout.
 */
export async function runStdioHealthProbe(options: StdioHealthProbeOptions): Promise<StdioHealthProbeReport> {
  const {
    handler,
    tool,
    framing = "content-length",
    clock = () => performance.now(),
    maxHandshakeMs = DEFAULT_PROBE_LATENCY_BUDGET_MS,
    maxToolCallMs = DEFAULT_PROBE_LATENCY_BUDGET_MS,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  } = options;
  assertBudget("maxHandshakeMs", maxHandshakeMs);
  assertBudget("maxToolCallMs", maxToolCallMs);
  assertBudget("timeoutMs", timeoutMs);

  const failures: string[] = [];
  const input = new ProbeInput();
  const decoder = new FrameDecoder();
  const replies = new ReplyQueue();
  const transport = runStdioTransport(input, { write: (chunk) => replies.push(decoder.push(chunk)) }, handler);

  /**
   * Send one request and wait for its reply. Resolves to `undefined` when no
   * reply arrived; `result` is absent when the reply carried no result.
   */
  async function roundTrip(
    request: JsonRpcRequest,
    budgetMs: number,
  ): Promise<{ latencyMs: number; result?: unknown } | undefined> {
    const startedAt = clock();
    input.send(encodeFrame(request, framing));
    for (;;) {
      const frame = await replies.next(timeoutMs);
      if (frame === undefined) {
        failures.push(`${request.method}: no reply within ${timeoutMs} ms`);
        return undefined;
      }
      const reply = checkFrame(frame, framing, failures);
      if (reply === undefined) continue;
      if (!isObject(reply) || reply.id !== request.id) {
        const id = isObject(reply) ? JSON.stringify(reply.id) : "none";
        failures.push(`${request.method}: unexpected reply with id ${id}`);
        continue;
      }
      const latencyMs = clock() - startedAt;
      if (latencyMs > budgetMs) {
        failures.push(`${request.method}: latency ${latencyMs} ms exceeds budget ${budgetMs} ms`);
      }
      if (reply.jsonrpc !== "2.0") failures.push(`${request.method}: reply is not JSON-RPC 2.0`);
      if (isObject(reply.error)) {
        failures.push(`${request.method}: ${String(reply.error.message)}`);
        return { latencyMs };
      }
      if (!("result" in reply)) {
        failures.push(`${request.method}: reply has neither result nor error`);
        return { latencyMs };
      }
      return { latencyMs, result: reply.result };
    }
  }

  const report = (handshakeLatencyMs: number | null, toolCallLatencyMs: number | null): StdioHealthProbeReport => ({
    framing,
    handshakeLatencyMs,
    toolCallLatencyMs,
    failures,
    ok: failures.length === 0,
  });

  const handshake = await roundTrip(
    {
      jsonrpc: "2.0",
      id: INITIALIZE_ID,
      method: "initialize",
      params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
    },
    maxHandshakeMs,
  );
  if (handshake === undefined) return report(null, null);
  if ("result" in handshake) checkInitializeResult(handshake.result, failures);
  if (failures.length > 0) return report(handshake.latencyMs, null);

  input.send(encodeFrame({ jsonrpc: "2.0", method: "notifications/initialized" }, framing));
  const toolCall = await roundTrip(
    {
      jsonrpc: "2.0",
      id: TOOL_CALL_ID,
      method: "tools/call",
      params: { name: tool.name, arguments: tool.arguments ?? {} },
    },
    maxToolCallMs,
  );
  if (toolCall === undefined) return report(handshake.latencyMs, null);
  if ("result" in toolCall) checkToolResult(toolCall.result, failures);

  input.end();
  await transport.done;
  replies.push(decoder.end());
  for (const frame of replies.drain()) {
    const reply = checkFrame(frame, framing, failures);
    if (reply !== undefined) failures.push("session: unexpected reply after the tool call");
  }
  return report(handshake.latencyMs, toolCall.latencyMs);
}
