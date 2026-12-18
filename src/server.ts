export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const TOOL_ERROR = -32001;
export const MCP_PROTOCOL_VERSION = "2024-11-05";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export type ToolHandler = (args: Record<string, unknown>) => unknown | Promise<unknown>;

export interface ServerTool {
  description: string;
  inputSchema: Record<string, unknown>;
  mutatesState?: boolean;
  handler: ToolHandler;
}

export type ServerHandlers = Record<string, ServerTool>;

export interface StdioInput {
  on(event: "data", listener: (chunk: string | Uint8Array) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  off(event: "data", listener: (chunk: string | Uint8Array) => void): unknown;
  off(event: "end", listener: () => void): unknown;
}

export interface StdioOutput {
  write(chunk: string): unknown;
}

export interface StdioServer {
  close(): void;
  done: Promise<void>;
}

type JsonRpcId = JsonRpcRequest["id"];

const SERVER_INFO = { name: "bt-mcp", version: "0.1.0" } as const;

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isEnumerableOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.propertyIsEnumerable.call(value, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function isValidId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || typeof value === "number";
}

function success(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function failure(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function describeError(error: unknown): string {
  try {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    return String(error);
  } catch {
    return "unknown error";
  }
}

function toText(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value) ?? "";
}

async function callTool(
  id: JsonRpcId,
  params: Record<string, unknown>,
  handlers: ServerHandlers,
): Promise<JsonRpcResponse> {
  const { name } = params;
  if (typeof name !== "string") {
    return failure(id, INVALID_PARAMS, "Invalid params: tools/call requires a string name");
  }

  const args = hasOwn(params, "arguments") ? params.arguments : {};
  if (!isPlainObject(args)) {
    return failure(id, INVALID_PARAMS, "Invalid params: tools/call arguments must be an object");
  }

  if (!isEnumerableOwn(handlers, name)) {
    return failure(id, METHOD_NOT_FOUND, `Tool not found: ${name}`);
  }

  try {
    const tool = handlers[name];
    if (typeof tool?.handler !== "function") {
      return failure(id, METHOD_NOT_FOUND, `Tool not found: ${name}`);
    }
    if (tool.mutatesState === true) {
      return failure(
        id,
        TOOL_ERROR,
        `Tool ${name} mutates state and is blocked by the read-only guard`,
      );
    }

    let result: unknown;
    try {
      result = await tool.handler(args);
    } catch (error) {
      return failure(id, TOOL_ERROR, `Tool ${name} failed: ${describeError(error)}`);
    }

    let text: string;
    try {
      text = toText(result);
    } catch {
      return failure(
        id,
        TOOL_ERROR,
        `Tool ${name} failed: result is not JSON-serializable`,
      );
    }
    return success(id, { content: [{ type: "text", text }] });
  } catch (error) {
    return failure(id, TOOL_ERROR, `Tool ${name} failed: ${describeError(error)}`);
  }
}

export async function handleMcpRequest(
  request: unknown,
  handlers: ServerHandlers,
): Promise<JsonRpcResponse> {
  let id: JsonRpcId = null;
  try {
    if (!isPlainObject(request)) {
      return failure(null, INVALID_REQUEST, "Invalid Request: expected a JSON-RPC object");
    }

    const hasId = hasOwn(request, "id");
    const rawId = hasId ? request.id : undefined;
    let validId = false;
    if (hasId && isValidId(rawId)) {
      id = rawId;
      validId = true;
    }

    if (request.jsonrpc !== "2.0" || !validId || typeof request.method !== "string") {
      return failure(
        id,
        INVALID_REQUEST,
        'Invalid Request: requires jsonrpc "2.0", a string/number/null id, and a string method',
      );
    }

    const params = hasOwn(request, "params") ? request.params : {};
    if (!isPlainObject(params)) {
      return failure(id, INVALID_PARAMS, "Invalid params: params must be an object");
    }

    switch (request.method) {
      case "initialize":
        return success(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
      case "tools/list":
        return success(id, {
          tools: Object.keys(handlers).map((name) => {
            const tool = handlers[name];
            return { name, description: tool.description, inputSchema: tool.inputSchema };
          }),
        });
      case "tools/call":
        return await callTool(id, params, handlers);
      default:
        return failure(id, METHOD_NOT_FOUND, `Method not found: ${request.method}`);
    }
  } catch {
    return failure(id, INVALID_REQUEST, "Invalid Request: unable to process request");
  }
}

function serializeResponse(response: JsonRpcResponse): string {
  try {
    return (JSON.stringify(response) ?? "null") + "\n";
  } catch {
    const fallback = failure(
      isValidId(response.id) ? response.id : null,
      TOOL_ERROR,
      "Response serialization failed",
    );
    return (JSON.stringify(fallback) ?? "null") + "\n";
  }
}

export function createStdioServer(
  input: StdioInput,
  output: StdioOutput,
  handlers: ServerHandlers,
): StdioServer {
  const decoder = new TextDecoder();
  let buffer = "";
  let work: Promise<void> = Promise.resolve();
  let accepting = true;
  let ended = false;
  let closed = false;
  let settleRequested = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  function removeListeners(): void {
    try {
      input.off("data", onData);
    } catch {
      // Stream teardown may already have removed the listener.
    }
    try {
      input.off("end", onEnd);
    } catch {
      // Stream teardown may already have removed the listener.
    }
  }

  function writeResponse(response: JsonRpcResponse): void {
    const frame = serializeResponse(response);
    try {
      output.write(frame);
    } catch {
      // Output failures must not break framing or leave rejections behind.
    }
  }

  async function processFrame(line: string): Promise<void> {
    let request: unknown;
    try {
      request = JSON.parse(line);
    } catch {
      writeResponse(failure(null, INVALID_REQUEST, "Invalid Request: malformed JSON"));
      return;
    }

    let response: JsonRpcResponse;
    try {
      response = await handleMcpRequest(request, handlers);
    } catch {
      response = failure(null, INVALID_REQUEST, "Invalid Request: unable to process request");
    }
    writeResponse(response);
  }

  function enqueueLine(rawLine: string): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length === 0) return;
    work = work.then(() => processFrame(line)).catch(() => {
      // Keep later frames and done settlement alive after unexpected errors.
    });
  }

  function drainCompleteLines(): void {
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      enqueueLine(line);
      newline = buffer.indexOf("\n");
    }
  }

  function settleWhenIdle(): void {
    if (settleRequested) return;
    settleRequested = true;
    void work.then(
      () => resolveDone(),
      () => resolveDone(),
    );
  }

  function onData(chunk: string | Uint8Array): void {
    if (!accepting) return;
    let text: string;
    if (typeof chunk === "string") {
      text = decoder.decode();
      text += chunk;
    } else {
      text = decoder.decode(chunk, { stream: true });
    }
    buffer += text;
    drainCompleteLines();
  }

  function onEnd(): void {
    if (ended || closed) return;
    ended = true;
    accepting = false;
    removeListeners();
    buffer += decoder.decode();
    drainCompleteLines();
    if (buffer.length > 0) {
      const finalFrame = buffer;
      buffer = "";
      enqueueLine(finalFrame);
    }
    settleWhenIdle();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    accepting = false;
    buffer = "";
    removeListeners();
    settleWhenIdle();
  }

  input.on("data", onData);
  input.on("end", onEnd);
  return { close, done };
}