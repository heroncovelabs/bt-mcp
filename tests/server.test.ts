import { describe, expect, it, vi } from "vitest";
import {
  createStdioServer,
  handleMcpRequest,
  MCP_PROTOCOL_VERSION,
  type JsonRpcResponse,
  type ServerHandlers,
} from "../src/server.js";

const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const READ_ONLY_OR_FAILURE = -32001;

const echoSchema = { type: "object", properties: { text: { type: "string" } } };

type ToolDef = ServerHandlers[string];

function tool(
  description: string,
  handler: ToolDef["handler"],
  overrides: Partial<ToolDef> = {},
): ToolDef {
  return { description, inputSchema: echoSchema, handler, ...overrides };
}

function makeHandlers(): ServerHandlers {
  return {
    sn1_echo: tool("Echo arguments", (args) => args),
    sn2_mutate: tool("Mutating tool", () => "should never run", { mutatesState: true }),
    sn3_async: tool("Async tool", async (args) => `async:${String(args.value)}`),
    sn4_false: tool("Explicitly read-only", () => "safe", { mutatesState: false }),
  };
}

function init(id: unknown = 1) {
  return { jsonrpc: "2.0" as const, id, method: "initialize", params: {} };
}

async function call(req: unknown, handlers: ServerHandlers = makeHandlers()) {
  return handleMcpRequest(req, handlers);
}

function errorOf(response: JsonRpcResponse) {
  expect(response.jsonrpc).toBe("2.0");
  expect(response).not.toHaveProperty("result");
  expect(response.error).toBeDefined();
  return response.error as { code: number; message: string };
}

async function expectCode(req: unknown, code: number, id: unknown = null, handlers?: ServerHandlers) {
  const response = await call(req, handlers);
  expect(response.id).toBe(id);
  expect(errorOf(response).code).toBe(code);
  return response;
}

function toolsCall(id: unknown, name: unknown, args?: unknown) {
  const req: Record<string, unknown> = { jsonrpc: "2.0", id, method: "tools/call", params: { name } };
  if (args !== undefined) (req.params as Record<string, unknown>).arguments = args;
  return req;
}

function textOf(response: JsonRpcResponse): string {
  expect(response.error).toBeUndefined();
  expect(response.result).toEqual({
    content: [{ type: "text", text: expect.any(String) }],
  });
  return (response.result as { content: { type: string; text: string }[] }).content[0]!.text;
}

const initializeResult = {
  protocolVersion: MCP_PROTOCOL_VERSION,
  capabilities: { tools: {} },
  serverInfo: { name: "bt-mcp", version: "0.1.0" },
};

const bytes = (text: string) => new TextEncoder().encode(text);

type StreamEvent = "data" | "end";
type StreamListener = (chunk: string | Uint8Array) => void;

/** Structural stand-in for a readable stream: ordered listeners, no node:events. */
class FakeInput {
  readonly listeners = new Map<StreamEvent, StreamListener[]>();

  on(event: StreamEvent, listener: StreamListener): this {
    const existing = this.listeners.get(event) ?? [];
    existing.push(listener);
    this.listeners.set(event, existing);
    return this;
  }

  off(event: StreamEvent, listener: StreamListener): this {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((entry) => entry !== listener));
    return this;
  }

  listenerCount(event: StreamEvent): number {
    return (this.listeners.get(event) ?? []).length;
  }

  emit(event: StreamEvent, chunk?: string | Uint8Array): void {
    // End listeners ignore the runtime argument, so undefined is safe here.
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(chunk as string | Uint8Array);
  }
}

/** Fake stdio: FakeInput plus a capture-only output sink. */
function fakeIo() {
  const input = new FakeInput();
  const writes: string[] = [];
  const output = {
    write: (chunk: string) => {
      writes.push(chunk);
      return true;
    },
  };
  const joined = () => writes.join("");
  const lines = () => joined().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line));
  return { input, output, writes, joined, lines };
}

describe("handleMcpRequest: initialize", () => {
  it("reports the protocol version, tool capability, and server info", async () => {
    expect(await call(init(1))).toEqual({ jsonrpc: "2.0", id: 1, result: initializeResult });
    expect(MCP_PROTOCOL_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it.each([0, "abc", null] as const)("echoes id %j", async (id) => {
    const response = await call(init(id));
    expect(response.id).toBe(id);
    expect(response.result).toMatchObject({ protocolVersion: MCP_PROTOCOL_VERSION });
  });
});

describe("handleMcpRequest: tools/list", () => {
  it("lists own handler keys in insertion order with name, description, and schema", async () => {
    const first = { type: "object", properties: { a: { type: "number" } } };
    const handlers: ServerHandlers = {
      sn9_b: { description: "B tool", inputSchema: first, handler: () => "b" },
      sn2_a: {
        description: "A tool",
        inputSchema: { type: "object" },
        mutatesState: true,
        handler: () => "a",
      },
    };
    expect(await call({ jsonrpc: "2.0", id: 2, method: "tools/list" }, handlers)).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {
        tools: [
          { name: "sn9_b", description: "B tool", inputSchema: first },
          { name: "sn2_a", description: "A tool", inputSchema: { type: "object" } },
        ],
      },
    });
  });

  it("returns an empty list for no handlers", async () => {
    expect(await call({ jsonrpc: "2.0", id: 3, method: "tools/list" }, {})).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: { tools: [] },
    });
  });
});

describe("handleMcpRequest: tools/call results", () => {
  it("passes arguments through and JSON-stringifies object results", async () => {
    const response = await call(toolsCall(4, "sn1_echo", { text: "hi" }));
    expect(response).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: { content: [{ type: "text", text: '{"text":"hi"}' }] },
    });
  });

  it("defaults omitted arguments to an empty object", async () => {
    const handler = vi.fn((_args: Record<string, unknown>) => "ok");
    const handlers: ServerHandlers = { sn1_echo: tool("Echo", handler) };
    expect(await call(toolsCall(5, "sn1_echo"), handlers)).toEqual({
      jsonrpc: "2.0",
      id: 5,
      result: { content: [{ type: "text", text: "ok" }] },
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]![0]).toEqual({});
  });

  it("returns a string result as raw text", async () => {
    const handlers: ServerHandlers = { sn1_echo: tool("Echo", () => "plain text") };
    expect(textOf(await call(toolsCall("s", "sn1_echo"), handlers))).toBe("plain text");
  });

  it("maps an undefined result to an empty string", async () => {
    const handlers: ServerHandlers = { sn1_echo: tool("Echo", () => undefined) };
    expect(textOf(await call(toolsCall(6, "sn1_echo"), handlers))).toBe("");
  });

  it("awaits async handlers", async () => {
    const response = await call(toolsCall(7, "sn3_async", { value: 3 }));
    expect(response).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { content: [{ type: "text", text: "async:3" }] },
    });
  });

  it.each([0, "str-id", null] as const)("echoes id %j on success", async (id) => {
    const response = await call(toolsCall(id, "sn3_async", {}));
    expect(response.id).toBe(id);
    expect(textOf(response)).toBe("async:undefined");
  });

  it("allows mutatesState false and omitted", async () => {
    expect(textOf(await call(toolsCall(8, "sn4_false")))).toBe("safe");
    expect(textOf(await call(toolsCall(9, "sn1_echo", { k: 1 })))).toBe('{"k":1}');
  });
});

describe("handleMcpRequest: -32600 invalid request", () => {
  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a string", "initialize"],
    ["a number", 42],
    ["an array", [{ jsonrpc: "2.0", id: 1, method: "initialize" }]],
  ])("rejects %s with a null id", async (_label, req) => {
    const response = await expectCode(req, INVALID_REQUEST, null);
    expect(errorOf(response).message).toMatch(/invalid request/i);
  });

  it.each([
    ["wrong version", { jsonrpc: "1.0", id: 7, method: "initialize" }, 7],
    ["missing version", { id: 7, method: "initialize" }, 7],
    ["missing id", { jsonrpc: "2.0", method: "initialize" }, null],
    ["object id", { jsonrpc: "2.0", id: { bad: true }, method: "initialize" }, null],
    ["boolean id", { jsonrpc: "2.0", id: false, method: "initialize" }, null],
    ["missing method", { jsonrpc: "2.0", id: 7 }, 7],
    ["non-string method", { jsonrpc: "2.0", id: 7, method: 42 }, 7],
  ])("rejects %s", async (_label, req, id) => {
    await expectCode(req, INVALID_REQUEST, id);
  });
});

describe("handleMcpRequest: -32601 method or tool not found", () => {
  it("rejects an unknown method", async () => {
    expect(await call({ jsonrpc: "2.0", id: 3, method: "resources/list" })).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: expect.objectContaining({ code: METHOD_NOT_FOUND }),
    });
    expect(errorOf(await call({ jsonrpc: "2.0", id: 3, method: "resources/list" })).message).toContain(
      "resources/list",
    );
  });

  it.each(["sn404_missing", "constructor", "toString", "hasOwnProperty", "__proto__"])(
    "rejects non-own tool name %s",
    async (name) => {
      const handler = vi.fn(() => "ran");
      const handlers = Object.assign(Object.create({ [name]: tool("Inherited", handler) }), {
        sn1_echo: tool("Echo", () => "ran"),
      }) as unknown as ServerHandlers;
      expect(errorOf(await expectCode(toolsCall(4, name), METHOD_NOT_FOUND, 4, handlers)).message).toContain(name);
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it("rejects an own handler that is not callable", async () => {
    const handlers = { sn1_broken: { description: "no handler" } } as unknown as ServerHandlers;
    await expectCode(toolsCall(5, "sn1_broken"), METHOD_NOT_FOUND, 5, handlers);
  });
});

describe("handleMcpRequest: -32602 invalid params", () => {
  it.each([
    ["array params", { jsonrpc: "2.0", id: 1, method: "tools/list", params: [] }],
    ["string params", { jsonrpc: "2.0", id: 1, method: "tools/list", params: "x" }],
    ["null params", { jsonrpc: "2.0", id: 1, method: "initialize", params: null }],
  ])("rejects %s", async (_label, req) => {
    await expectCode(req, INVALID_PARAMS, 1);
  });

  it.each([
    ["missing name", { name: undefined }],
    ["number name", { name: 1 }],
    ["null name", { name: null }],
  ])("rejects tools/call with %s", async (_label, params) => {
    await expectCode({ jsonrpc: "2.0", id: 2, method: "tools/call", params }, INVALID_PARAMS, 2);
  });

  it.each([
    ["array arguments", ["hi"]],
    ["string arguments", "hi"],
    ["null arguments", null],
  ])("rejects tools/call with %s", async (_label, args) => {
    const handler = vi.fn(() => "ok");
    const handlers: ServerHandlers = { sn1_echo: tool("Echo", handler) };
    await expectCode(toolsCall(3, "sn1_echo", args), INVALID_PARAMS, 3, handlers);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("handleMcpRequest: -32001 read-only guard and handler failures", () => {
  it("never executes a mutatesState tool and names it in the message", async () => {
    const handler = vi.fn(() => "should never run");
    const handlers: ServerHandlers = { sn2_mutate: tool("Mutating", handler, { mutatesState: true }) };
    const response = await expectCode(toolsCall(6, "sn2_mutate", {}), READ_ONLY_OR_FAILURE, 6, handlers);
    expect(handler).not.toHaveBeenCalled();
    const message = errorOf(response).message;
    expect(message).toMatch(/read-only/i);
    expect(message).toContain("sn2_mutate");
  });

  it("reports a throwing handler as -32001 with its message", async () => {
    const handlers: ServerHandlers = {
      sn1_boom: tool("Boom", () => {
        throw new Error("kaboom");
      }),
    };
    expect(errorOf(await expectCode(toolsCall(7, "sn1_boom"), READ_ONLY_OR_FAILURE, 7, handlers)).message).toContain(
      "kaboom",
    );
  });

  it("reports a non-Error throw as -32001 carrying its string value", async () => {
    const throwValue = () => {
      throw "plain-reason";
    };
    const handlers: ServerHandlers = { sn1_odd: tool("Odd", throwValue) };
    expect(errorOf(await expectCode(toolsCall(8, "sn1_odd"), READ_ONLY_OR_FAILURE, 8, handlers)).message).toContain(
      "plain-reason",
    );
  });

  it.each([
    ["Error rejection", () => Promise.reject(new Error("async-boom")), "async-boom"],
    ["non-Error rejection", () => Promise.reject(17), "17"],
  ])("reports %s as -32001", async (_label, rejectWith, fragment) => {
    const handlers: ServerHandlers = { sn1_async: tool("Async", rejectWith) };
    const message = errorOf(await expectCode(toolsCall(9, "sn1_async"), READ_ONLY_OR_FAILURE, 9, handlers)).message;
    expect(message).toContain(fragment);
  });

  it.each([
    ["BigInt result", () => 1n],
    ["cyclic result", () => {
      const node: Record<string, unknown> = {};
      node.self = node;
      return node;
    }],
  ])("reports an unserializable %s as -32001", async (_label, handler) => {
    const handlers: ServerHandlers = { sn1_echo: tool("Echo", handler) };
    await expectCode(toolsCall(10, "sn1_echo"), READ_ONLY_OR_FAILURE, 10, handlers);
  });
});

describe("createStdioServer: framing", () => {
  it("answers a request and terminates it with exactly one newline", async () => {
    const io = fakeIo();
    const { done } = createStdioServer(io.input, io.output, makeHandlers());
    io.input.emit("data", bytes(`${JSON.stringify(init(1))}\n`));
    io.input.emit("end");
    await done;
    expect(io.writes).toEqual([`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: initializeResult })}\n`]);
    expect(io.joined()).not.toMatch(/\n\n/);
  });

  it("splits coalesced chunks and skips CRLF blank lines", async () => {
    const io = fakeIo();
    const { done } = createStdioServer(io.input, io.output, makeHandlers());
    const list = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    io.input.emit("data", bytes(`${list}\r\n\r\n${JSON.stringify(toolsCall(2, "sn3_async", { value: "x" }))}\r\n`));
    io.input.emit("end");
    await done;
    expect(io.lines()).toEqual([
      { jsonrpc: "2.0", id: 1, result: { tools: [
        { name: "sn1_echo", description: "Echo arguments", inputSchema: echoSchema },
        { name: "sn2_mutate", description: "Mutating tool", inputSchema: echoSchema },
        { name: "sn3_async", description: "Async tool", inputSchema: echoSchema },
        { name: "sn4_false", description: "Explicitly read-only", inputSchema: echoSchema },
      ] } },
      { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "async:x" }] } },
    ]);
  });

  it("buffers a request split across chunks in the middle of a line", async () => {
    const io = fakeIo();
    const { done } = createStdioServer(io.input, io.output, makeHandlers());
    const line = JSON.stringify(toolsCall(0, "sn1_echo", { text: "split" }));
    io.input.emit("data", bytes(line.slice(0, 10)));
    io.input.emit("data", bytes(line.slice(10, 20)));
    expect(io.writes).toEqual([]);
    io.input.emit("data", bytes(`${line.slice(20)}\n`));
    io.input.emit("end");
    await done;
    expect(io.lines()).toEqual([
      { jsonrpc: "2.0", id: 0, result: { content: [{ type: "text", text: '{"text":"split"}' }] } },
    ]);
  });

  it("reassembles a UTF-8 character split across byte chunks", async () => {
    const io = fakeIo();
    const { done } = createStdioServer(io.input, io.output, makeHandlers());
    const full = bytes(`${JSON.stringify(toolsCall("u", "sn1_echo", { text: "héllo ☃" }))}\n`);
    // Split inside the two UTF-8 bytes of "é" (0xc3 0xa9).
    const cut = full.findIndex((byte, index) => byte === 0xc3 && full[index + 1] === 0xa9) + 1;
    io.input.emit("data", full.slice(0, cut));
    io.input.emit("data", full.slice(cut));
    io.input.emit("end");
    await done;
    expect(io.lines()).toEqual([
      { jsonrpc: "2.0", id: "u", result: { content: [{ type: "text", text: '{"text":"héllo ☃"}' }] } },
    ]);
  });

  it("answers a final unterminated line on end", async () => {
    const io = fakeIo();
    const { done } = createStdioServer(io.input, io.output, makeHandlers());
    io.input.emit("data", bytes(JSON.stringify(toolsCall(null, "sn4_false"))));
    io.input.emit("end");
    await done;
    expect(io.lines()).toEqual([
      { jsonrpc: "2.0", id: null, result: { content: [{ type: "text", text: "safe" }] } },
    ]);
    expect(io.writes).toHaveLength(1);
    expect(io.writes[0]!.endsWith("\n")).toBe(true);
    expect(io.joined().split("\n")).toHaveLength(2);
  });

  it("reports malformed JSON as -32600 and keeps processing", async () => {
    const io = fakeIo();
    const { done } = createStdioServer(io.input, io.output, makeHandlers());
    io.input.emit("data", bytes(`{not json}\n${JSON.stringify(init(3))}\n`));
    io.input.emit("end");
    await done;
    const responses = io.lines();
    expect(responses).toHaveLength(2);
    expect(responses[0]).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST } });
    expect(responses[1]).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "bt-mcp", version: "0.1.0" },
      },
    });
  });

  it("preserves request order when earlier handlers resolve later", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const handlers: ServerHandlers = {
      sn1_slow: tool("Slow", async () => {
        await gate;
        return "slow";
      }),
      sn1_fast: tool("Fast", () => "fast"),
    };
    const io = fakeIo();
    const { done } = createStdioServer(io.input, io.output, handlers);
    io.input.emit(
      "data",
      bytes(`${JSON.stringify(toolsCall(1, "sn1_slow"))}\n${JSON.stringify(toolsCall(2, "sn1_fast"))}\n`),
    );
    io.input.emit("end");
    // Deterministic flush: the first response is still pending behind the gate.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(io.writes).toEqual([]);
    release();
    await done;
    expect(io.lines()).toEqual([
      { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "slow" }] } },
      { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "fast" }] } },
    ]);
  });
});

describe("createStdioServer: lifecycle", () => {
  it("close stops processing and resolves done; later data is ignored", async () => {
    const io = fakeIo();
    const handler = vi.fn(() => "ran");
    const server = createStdioServer(io.input, io.output, { sn1_echo: tool("Echo", handler) });
    io.input.emit("data", bytes(`${JSON.stringify(toolsCall(1, "sn1_echo"))}\n`));
    server.close();
    await server.done;
    expect(io.lines()).toHaveLength(1);
    expect(io.input.listenerCount("data")).toBe(0);
    expect(io.input.listenerCount("end")).toBe(0);
    io.input.emit("data", bytes(`${JSON.stringify(toolsCall(2, "sn1_echo"))}\n`));
    io.input.emit("end");
    expect(io.lines()).toHaveLength(1);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("resolves done on end even without input and detaches listeners", async () => {
    const io = fakeIo();
    const server = createStdioServer(io.input, io.output, makeHandlers());
    io.input.emit("end");
    await server.done;
    expect(io.writes).toEqual([]);
    expect(io.input.listenerCount("data")).toBe(0);
    expect(io.input.listenerCount("end")).toBe(0);
  });

  it("accepts a minimal structural input without EventEmitter extras", async () => {
    type MinimalListener = StreamListener | (() => void);
    const listeners = new Map<string, MinimalListener>();
    const input = {
      on(event: "data" | "end", listener: MinimalListener) {
        listeners.set(event, listener);
      },
      off(event: "data" | "end", _listener: MinimalListener) {
        listeners.delete(event);
      },
    };
    const written: string[] = [];
    const output = { write: (chunk: string) => written.push(chunk) > 0 };
    const { done } = createStdioServer(input, output, makeHandlers());
    (listeners.get("data") as StreamListener)(new TextEncoder().encode(`${JSON.stringify(init(5))}\n`));
    (listeners.get("end") as () => void)();
    await done;
    expect(written).toEqual([`${JSON.stringify({ jsonrpc: "2.0", id: 5, result: initializeResult })}\n`]);
    expect(listeners.size).toBe(0);
  });
});
