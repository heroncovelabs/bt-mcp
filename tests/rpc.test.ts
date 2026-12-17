import { describe, expect, it } from "vitest";
import {
  handleMcpRequest,
  MCP_PROTOCOL_VERSION,
  type JsonRpcResponse,
  type ToolHandler,
} from "../src/rpc.js";

const echoSchema = { type: "object", properties: { text: { type: "string" } } };

const tools = [
  { qualifiedName: "sn1_echo", description: "Echo input", inputSchema: echoSchema },
  { qualifiedName: "sn2_boom", description: "Always fails", inputSchema: { type: "object" } },
  { qualifiedName: "sn3_unwired", description: "No handler", inputSchema: { type: "object" } },
] as const;

const handlers: Record<string, ToolHandler> = {
  sn1_echo: (args) => ({ echoed: args.text ?? null }),
  sn2_boom: () => {
    throw new Error("kaboom");
  },
  sn9_hidden: () => "not listed",
};

function call(req: unknown): JsonRpcResponse {
  return handleMcpRequest(req, tools, handlers);
}

function errorCode(response: JsonRpcResponse): number | undefined {
  return response.error?.code;
}

describe("handleMcpRequest: valid requests", () => {
  it("answers initialize with protocol version, tool capability, and server info", () => {
    expect(call({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "bt-mcp", version: "0.1.0" },
      },
    });
  });

  it("lists tools under their qualified names in input order", () => {
    expect(call({ jsonrpc: "2.0", id: "list", method: "tools/list" })).toEqual({
      jsonrpc: "2.0",
      id: "list",
      result: {
        tools: [
          { name: "sn1_echo", description: "Echo input", inputSchema: echoSchema },
          { name: "sn2_boom", description: "Always fails", inputSchema: { type: "object" } },
          { name: "sn3_unwired", description: "No handler", inputSchema: { type: "object" } },
        ],
      },
    });
  });

  it("calls a tool and wraps its result as MCP text content", () => {
    const request = {
      jsonrpc: "2.0",
      id: null,
      method: "tools/call",
      params: { name: "sn1_echo", arguments: { text: "hi" } },
    };

    const response = call(request);

    expect(response).toEqual({
      jsonrpc: "2.0",
      id: null,
      result: { content: [{ type: "text", text: '{"echoed":"hi"}' }] },
    });
    expect(call(request)).toEqual(response);
  });

  it("defaults missing tool arguments to an empty object", () => {
    expect(
      call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sn1_echo" } }),
    ).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { content: [{ type: "text", text: '{"echoed":null}' }] },
    });
  });
});

describe("handleMcpRequest: -32600 invalid request", () => {
  it.each([
    ["null", null],
    ["a string", "initialize"],
    ["an array", [{ jsonrpc: "2.0", id: 1, method: "initialize" }]],
  ])("rejects %s with a null id", (_label, req) => {
    expect(call(req)).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: expect.stringMatching(/Invalid Request/) },
    });
  });

  it("rejects a wrong jsonrpc version but echoes a valid id", () => {
    const response = call({ jsonrpc: "1.0", id: 7, method: "initialize" });
    expect(response.id).toBe(7);
    expect(errorCode(response)).toBe(-32600);
  });

  it("rejects a missing or non-string method", () => {
    expect(errorCode(call({ jsonrpc: "2.0", id: 1 }))).toBe(-32600);
    expect(errorCode(call({ jsonrpc: "2.0", id: 1, method: 42 }))).toBe(-32600);
  });

  it("rejects a missing or invalid id", () => {
    expect(errorCode(call({ jsonrpc: "2.0", method: "initialize" }))).toBe(-32600);
    const response = call({ jsonrpc: "2.0", id: { bad: true }, method: "initialize" });
    expect(response.id).toBeNull();
    expect(errorCode(response)).toBe(-32600);
  });
});

describe("handleMcpRequest: -32601 method or tool not found", () => {
  it("rejects an unknown method", () => {
    expect(call({ jsonrpc: "2.0", id: 3, method: "resources/list" })).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32601, message: "Method not found: resources/list" },
    });
  });

  it.each(["sn404_missing", "sn3_unwired", "sn9_hidden", "toString"])(
    "rejects tool %s that is not both listed and handled",
    (name) => {
      expect(
        call({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name } }),
      ).toEqual({
        jsonrpc: "2.0",
        id: 4,
        error: { code: -32601, message: `Tool not found: ${name}` },
      });
    },
  );
});

describe("handleMcpRequest: -32602 invalid params", () => {
  it("rejects non-object params", () => {
    expect(errorCode(call({ jsonrpc: "2.0", id: 5, method: "tools/list", params: [] }))).toBe(
      -32602,
    );
  });

  it("rejects tools/call without a string name", () => {
    expect(errorCode(call({ jsonrpc: "2.0", id: 5, method: "tools/call" }))).toBe(-32602);
    expect(
      errorCode(call({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: 1 } })),
    ).toBe(-32602);
  });

  it("rejects tools/call with non-object arguments", () => {
    const response = call({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "sn1_echo", arguments: ["hi"] },
    });
    expect(response.id).toBe(5);
    expect(errorCode(response)).toBe(-32602);
  });
});

describe("handleMcpRequest: -32603 handler error", () => {
  it("reports a throwing handler as an internal error", () => {
    expect(
      call({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "sn2_boom" } }),
    ).toEqual({
      jsonrpc: "2.0",
      id: 6,
      error: { code: -32603, message: "Tool sn2_boom failed: kaboom" },
    });
  });

  it("reports an unserializable handler result as an internal error", () => {
    const response = handleMcpRequest(
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "sn1_echo" } },
      tools,
      { sn1_echo: () => 1n },
    );
    expect(errorCode(response)).toBe(-32603);
  });
});
