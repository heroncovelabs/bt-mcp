/**
 * Deterministic MCP JSON-RPC 2.0 request routing.
 *
 * Supports `initialize`, `tools/list`, and `tools/call`. Every outcome is a
 * plain JSON-RPC response object; this module never throws and has no
 * runtime dependencies.
 */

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

export type ToolHandler = (args: Record<string, unknown>) => unknown;

/** Tool metadata advertised via `tools/list`, as produced by the registry. */
interface ListedTool {
  qualifiedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

export const MCP_PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "bt-mcp", version: "0.1.0" } as const;

type JsonRpcId = JsonRpcRequest["id"];

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

function toText(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}

function callTool(
  id: JsonRpcId,
  params: Record<string, unknown>,
  tools: readonly ListedTool[],
  handlers: Record<string, ToolHandler>,
): JsonRpcResponse {
  const { name, arguments: args = {} } = params;
  if (typeof name !== "string") {
    return failure(id, INVALID_PARAMS, "Invalid params: tools/call requires a string name");
  }
  if (!isObject(args)) {
    return failure(id, INVALID_PARAMS, "Invalid params: tools/call arguments must be an object");
  }

  const handler = Object.hasOwn(handlers, name) ? handlers[name] : undefined;
  if (!tools.some((tool) => tool.qualifiedName === name) || typeof handler !== "function") {
    return failure(id, METHOD_NOT_FOUND, `Tool not found: ${name}`);
  }

  try {
    const text = toText(handler(args));
    return success(id, { content: [{ type: "text", text }] });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return failure(id, INTERNAL_ERROR, `Tool ${name} failed: ${reason}`);
  }
}

/**
 * Route a single MCP JSON-RPC 2.0 request.
 *
 * Error codes: -32600 malformed request, -32601 unknown method or tool,
 * -32602 invalid params, -32603 tool handler failure.
 */
export function handleMcpRequest(
  req: unknown,
  tools: readonly ListedTool[],
  handlers: Record<string, ToolHandler>,
): JsonRpcResponse {
  if (!isObject(req)) {
    return failure(null, INVALID_REQUEST, "Invalid Request: expected a JSON-RPC object");
  }

  const id = isValidId(req.id) ? req.id : null;
  if (req.jsonrpc !== "2.0" || !isValidId(req.id) || typeof req.method !== "string") {
    return failure(
      id,
      INVALID_REQUEST,
      'Invalid Request: requires jsonrpc "2.0", a string/number/null id, and a string method',
    );
  }

  const params = req.params ?? {};
  if (!isObject(params)) {
    return failure(id, INVALID_PARAMS, "Invalid params: params must be an object");
  }

  switch (req.method) {
    case "initialize":
      return success(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case "tools/list":
      return success(id, {
        tools: tools.map(({ qualifiedName, description, inputSchema }) => ({
          name: qualifiedName,
          description,
          inputSchema,
        })),
      });
    case "tools/call":
      return callTool(id, params, tools, handlers);
    default:
      return failure(id, METHOD_NOT_FOUND, `Method not found: ${req.method}`);
  }
}
