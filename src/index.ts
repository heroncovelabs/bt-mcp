export interface SubnetToolDefinition {
  subnetUid: number;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function qualifyToolName(subnetUid: number, rawName: string): string {
  const clean = rawName.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return `sn${subnetUid}_${clean || "tool"}`;
}

export { buildToolRegistry } from "./registry.js";
export type { RegisteredTool, SubnetManifest, SubnetTool } from "./registry.js";
export { CallGuard } from "./guard.js";
export type { GuardDecision, GuardPolicy, ToolCallRequest } from "./guard.js";
export {
  handleMcpRequest,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  MCP_PROTOCOL_VERSION,
  METHOD_NOT_FOUND,
} from "./rpc.js";
export type { JsonRpcRequest, JsonRpcResponse, ToolHandler } from "./rpc.js";
export { buildReadOnlyToolHandlers, formatTao, HUB_NETUID, listToolDefinitions } from "./tools.js";
export type { ChainReader, ChainStatus, NeuronInfo, ReadOnlyToolDeps } from "./tools.js";
export {
  createStdioServer,
  handleMcpRequest as handleStdioMcpRequest,
  TOOL_ERROR,
} from "./server.js";
export type { ServerHandlers, ServerTool, StdioInput, StdioOutput, StdioServer } from "./server.js";
