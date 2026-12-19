import { describe, expect, it } from "vitest";
import { createDemoChainReader } from "../src/demo_chain.js";
import { createMcpSessionHandler } from "../src/e2e_mcp_session.js";
import { CallGuard } from "../src/guard.js";
import { MCP_PROTOCOL_VERSION } from "../src/rpc.js";
import { runStdioHealthProbe, type StdioHealthProbeOptions } from "../src/stdio_health_probe.js";
import type { Framing, MessageHandler } from "../src/stdio_transport.js";

const TOOL = { name: "sn0_subnet_epoch_window", arguments: { netuid: 1 } };

function sessionHandler(): MessageHandler {
  return createMcpSessionHandler({
    chain: createDemoChainReader(),
    guard: new CallGuard({ readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 }),
    now: () => 0,
    probeNetuid: 1,
  });
}

/** Fake clock advanced by `costs[method]` ms whenever the handler sees that method. */
function timedHandler(costs: Record<string, number>, inner = sessionHandler()) {
  let now = 0;
  const handler: MessageHandler = (message) => {
    const method = (message as { method?: string }).method ?? "";
    now += costs[method] ?? 0;
    return inner(message);
  };
  return { handler, clock: () => now };
}

/** Handler that replaces the reply to `method` with `override(reply)`. */
function overriding(method: string, override: (reply: Record<string, unknown>) => unknown): MessageHandler {
  const inner = sessionHandler();
  return (message) => {
    const reply = inner(message) as Record<string, unknown> | undefined;
    return (message as { method?: string }).method === method && reply ? override(reply) : reply;
  };
}

function probe(options: Partial<StdioHealthProbeOptions> = {}) {
  return runStdioHealthProbe({ handler: sessionHandler(), tool: TOOL, clock: () => 0, timeoutMs: 50, ...options });
}

const FRAMINGS: Framing[] = ["content-length", "ndjson"];

describe.each(FRAMINGS)("runStdioHealthProbe over %s framing", (framing) => {
  it("passes against a healthy session server", async () => {
    const report = await probe({ framing });
    expect(report).toEqual({ framing, handshakeLatencyMs: 0, toolCallLatencyMs: 0, failures: [], ok: true });
  });

  it("measures handshake and tool call latency with the injected clock", async () => {
    const { handler, clock } = timedHandler({ initialize: 12, "tools/call": 34 });
    const report = await probe({ framing, handler, clock });
    expect(report.handshakeLatencyMs).toBe(12);
    expect(report.toolCallLatencyMs).toBe(34);
    expect(report.ok).toBe(true);
  });
});

describe("runStdioHealthProbe defaults", () => {
  it("uses content-length framing and the real clock by default", async () => {
    const report = await runStdioHealthProbe({ handler: sessionHandler(), tool: TOOL });
    expect(report.framing).toBe("content-length");
    expect(report.ok).toBe(true);
    expect(report.toolCallLatencyMs).toBeGreaterThanOrEqual(0);
  });

  it("supports async handlers", async () => {
    const inner = sessionHandler();
    const report = await probe({ handler: async (message) => inner(message) });
    expect(report.failures).toEqual([]);
  });
});

describe("runStdioHealthProbe latency budgets", () => {
  it("accepts latency exactly at the budget", async () => {
    const { handler, clock } = timedHandler({ initialize: 100, "tools/call": 200 });
    const report = await probe({ handler, clock, maxHandshakeMs: 100, maxToolCallMs: 200 });
    expect(report.ok).toBe(true);
  });

  it("flags a slow handshake and skips the tool call", async () => {
    const { handler, clock } = timedHandler({ initialize: 1500 });
    const report = await probe({ handler, clock });
    expect(report.failures).toEqual(["initialize: latency 1500 ms exceeds budget 1000 ms"]);
    expect(report.handshakeLatencyMs).toBe(1500);
    expect(report.toolCallLatencyMs).toBeNull();
  });

  it("flags a slow tool call", async () => {
    const { handler, clock } = timedHandler({ "tools/call": 75 });
    const report = await probe({ handler, clock, maxToolCallMs: 50 });
    expect(report.failures).toEqual(["tools/call: latency 75 ms exceeds budget 50 ms"]);
    expect(report.toolCallLatencyMs).toBe(75);
    expect(report.ok).toBe(false);
  });

  it.each([
    ["maxHandshakeMs", -1],
    ["maxToolCallMs", Number.NaN],
    ["timeoutMs", Number.POSITIVE_INFINITY],
  ])("rejects invalid %s", async (name, value) => {
    await expect(probe({ [name]: value })).rejects.toThrow(RangeError);
  });
});

describe("runStdioHealthProbe handshake validation", () => {
  it("reports a wrong protocol version", async () => {
    const handler = overriding("initialize", (reply) => ({
      ...reply,
      result: { ...(reply.result as object), protocolVersion: "1999-01-01" },
    }));
    const report = await probe({ handler });
    expect(report.failures).toEqual([`initialize: expected protocol ${MCP_PROTOCOL_VERSION}, got 1999-01-01`]);
    expect(report.toolCallLatencyMs).toBeNull();
  });

  it("reports missing serverInfo and tools capability", async () => {
    const handler = overriding("initialize", (reply) => ({
      ...reply,
      result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {} },
    }));
    const report = await probe({ handler });
    expect(report.failures).toEqual([
      "initialize: missing serverInfo.name",
      "initialize: server does not advertise the tools capability",
    ]);
  });

  it("reports a non-object result", async () => {
    const report = await probe({ handler: overriding("initialize", (reply) => ({ ...reply, result: "ok" })) });
    expect(report.failures).toEqual(["initialize: result is not an object"]);
  });

  it("reports an error reply", async () => {
    const handler = overriding("initialize", ({ id }) => ({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: "boom" },
    }));
    const report = await probe({ handler });
    expect(report.failures).toEqual(["initialize: boom"]);
    expect(report.handshakeLatencyMs).toBe(0);
  });

  it("reports a reply that is not JSON-RPC 2.0 and has no result", async () => {
    const report = await probe({ handler: overriding("initialize", ({ id }) => ({ id })) });
    expect(report.failures).toEqual([
      "initialize: reply is not JSON-RPC 2.0",
      "initialize: reply has neither result nor error",
    ]);
  });

  it("times out when the server never replies", async () => {
    const report = await probe({ handler: () => undefined, timeoutMs: 5 });
    expect(report.failures).toEqual(["initialize: no reply within 5 ms"]);
    expect(report).toMatchObject({ handshakeLatencyMs: null, toolCallLatencyMs: null, ok: false });
  });

  it("reports a throwing handler via its internal error reply", async () => {
    const report = await probe({
      handler: () => {
        throw new Error("crashed");
      },
    });
    expect(report.failures).toEqual(["initialize: Internal error: crashed"]);
  });
});

describe("runStdioHealthProbe tool invocation", () => {
  it("reports an unknown tool", async () => {
    const report = await probe({ tool: { name: "sn0_missing" } });
    expect(report.failures).toEqual(["tools/call: Tool not found: sn0_missing"]);
    expect(report.toolCallLatencyMs).toBe(0);
  });

  it("reports empty content", async () => {
    const report = await probe({ handler: overriding("tools/call", (r) => ({ ...r, result: { content: [] } })) });
    expect(report.failures).toEqual(["tools/call: expected a non-empty content list"]);
  });

  it("reports content items without a type", async () => {
    const handler = overriding("tools/call", (r) => ({ ...r, result: { content: [{ text: "x" }] } }));
    const report = await probe({ handler });
    expect(report.failures).toEqual(["tools/call: every content item needs a string type"]);
  });

  it("reports isError results", async () => {
    const handler = overriding("tools/call", (r) => ({
      ...r,
      result: { content: [{ type: "text", text: "down" }], isError: true },
    }));
    const report = await probe({ handler });
    expect(report.failures).toEqual(["tools/call: tool reported isError"]);
  });

  it("times out when the tool call never resolves", async () => {
    const inner = sessionHandler();
    const handler: MessageHandler = (message) =>
      (message as { method?: string }).method === "tools/call" ? new Promise(() => {}) : inner(message);
    const report = await probe({ handler, timeoutMs: 5 });
    expect(report.failures).toEqual(["tools/call: no reply within 5 ms"]);
    expect(report.handshakeLatencyMs).toBe(0);
    expect(report.toolCallLatencyMs).toBeNull();
  });

  it("sends an empty arguments object when none is given", async () => {
    const seen: unknown[] = [];
    const inner = sessionHandler();
    const handler: MessageHandler = (message) => {
      seen.push(message);
      return inner(message);
    };
    await probe({ handler, tool: { name: TOOL.name } });
    expect(seen.at(-1)).toMatchObject({ method: "tools/call", params: { name: TOOL.name, arguments: {} } });
  });
});

describe("runStdioHealthProbe framing validation", () => {
  it("sends the handshake, initialized notification and tool call in order", async () => {
    const methods: unknown[] = [];
    const inner = sessionHandler();
    const handler: MessageHandler = (message) => {
      methods.push((message as { method?: string }).method);
      return inner(message);
    };
    await probe({ handler });
    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/call"]);
  });

  it("reports a reply to the initialized notification", async () => {
    const inner = sessionHandler();
    const handler: MessageHandler = (message) => {
      const { method } = message as { method?: string };
      return method === "notifications/initialized" ? { jsonrpc: "2.0", id: 99, result: {} } : inner(message);
    };
    const report = await probe({ handler });
    expect(report.failures).toEqual(["tools/call: unexpected reply with id 99"]);
    expect(report.toolCallLatencyMs).toBe(0);
  });

  it("reports a reply with a mismatched id and keeps waiting for the right one", async () => {
    const inner = sessionHandler();
    let sentStray = false;
    const handler: MessageHandler = (message) => {
      const reply = inner(message);
      if (sentStray || (message as { method?: string }).method !== "initialize") return reply;
      sentStray = true;
      return { ...(reply as object), id: "wrong" };
    };
    const report = await probe({ handler, timeoutMs: 5 });
    expect(report.failures).toEqual(['initialize: unexpected reply with id "wrong"', "initialize: no reply within 5 ms"]);
  });

  it("reports replies that are not JSON objects", async () => {
    const handler = overriding("tools/call", () => [1, 2]);
    const report = await probe({ handler, timeoutMs: 5 });
    expect(report.failures).toEqual(["tools/call: unexpected reply with id none", "tools/call: no reply within 5 ms"]);
  });
});
