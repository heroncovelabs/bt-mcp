import { describe, expect, it } from "vitest";
import { createDemoChainReader } from "../src/demo_chain.js";
import {
  buildSessionScript,
  createMcpSessionHandler,
  E2E_SESSION_METHODS,
  runE2eMcpSession,
  type E2eSessionDeps,
} from "../src/e2e_mcp_session.js";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { listReadOnlyPrompts } from "../src/prompt_templates.js";
import { FINNEY_STATUS_URI } from "../src/resource_providers.js";
import {
  INVALID_PARAMS,
  INVALID_REQUEST,
  MCP_PROTOCOL_VERSION,
  METHOD_NOT_FOUND,
  type JsonRpcResponse,
} from "../src/rpc.js";
import type { Framing } from "../src/stdio_transport.js";
import { listToolDefinitions } from "../src/tools.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function makeDeps(overrides: Partial<E2eSessionDeps> & { policy?: Partial<GuardPolicy> } = {}): E2eSessionDeps {
  const { policy, ...rest } = overrides;
  return {
    chain: createDemoChainReader(),
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
    probeNetuid: 1,
    ...rest,
  };
}

function call(message: unknown, deps = makeDeps()): JsonRpcResponse | undefined {
  return createMcpSessionHandler(deps)(message) as JsonRpcResponse | undefined;
}

function request(method: string, params?: unknown): Record<string, unknown> {
  return params === undefined ? { jsonrpc: "2.0", id: 9, method } : { jsonrpc: "2.0", id: 9, method, params };
}

const FRAMINGS: Framing[] = ["content-length", "ndjson"];

describe.each(FRAMINGS)("runE2eMcpSession over %s framing", (framing) => {
  it("completes the full session with no failures", async () => {
    const transcript = await runE2eMcpSession({ framing, deps: makeDeps() });
    expect(transcript.failures).toEqual([]);
    expect(transcript.ok).toBe(true);
    expect(transcript.framing).toBe(framing);
  });

  it("exercises every MCP method once, in order, with matching reply ids", async () => {
    const { exchanges } = await runE2eMcpSession({ framing, deps: makeDeps() });
    expect(exchanges.map((e) => e.request.method)).toEqual([...E2E_SESSION_METHODS]);
    for (const { request: sent, response } of exchanges) {
      expect(response?.id).toBe(sent.id);
      expect(response?.error).toBeUndefined();
    }
  });

  it("writes replies using the request framing", async () => {
    const { output } = await runE2eMcpSession({ framing, deps: makeDeps() });
    if (framing === "content-length") {
      expect(output.startsWith("Content-Length: ")).toBe(true);
      expect(output.match(/Content-Length: /g)).toHaveLength(E2E_SESSION_METHODS.length);
    } else {
      const lines = output.split("\n");
      expect(lines.pop()).toBe("");
      expect(lines).toHaveLength(E2E_SESSION_METHODS.length);
      for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it("produces byte-identical output however the input is chunked", async () => {
    const whole = await runE2eMcpSession({ framing, deps: makeDeps() });
    for (const chunkBytes of [1, 7, 64, 1_000_000]) {
      const chunked = await runE2eMcpSession({ framing, deps: makeDeps(), chunkBytes });
      expect(chunked.failures).toEqual([]);
      expect(chunked.output).toBe(whole.output);
    }
  });
});

describe("runE2eMcpSession results", () => {
  it("returns the advertised capabilities and real payloads", async () => {
    const { exchanges } = await runE2eMcpSession({ framing: "ndjson", deps: makeDeps() });
    const result = (method: string) =>
      exchanges.find((e) => e.request.method === method)?.response?.result as Record<string, unknown>;

    expect(result("initialize")).toMatchObject({
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: {}, prompts: {}, resources: {} },
    });
    expect((result("tools/list").tools as { name: string }[]).map((t) => t.name)).toEqual(
      listToolDefinitions().map((d) => d.qualifiedName),
    );
    expect(result("prompts/list").prompts).toEqual(listReadOnlyPrompts());
    expect((result("resources/list").resources as { uri: string }[]).map((r) => r.uri)).toEqual([
      FINNEY_STATUS_URI,
      "bittensor://subnet/1/epoch",
      "bittensor://subnet/1/metagraph",
    ]);

    const toolText = (result("tools/call").content as { text: string }[])[0].text;
    expect(JSON.parse(toolText)).toMatchObject({ netuid: 1 });
    const contents = result("resources/read").contents as { uri: string; text: string }[];
    expect(contents[0].uri).toBe("bittensor://subnet/1/epoch");
    expect(JSON.parse(contents[0].text)).toMatchObject({ netuid: 1 });
    const messages = result("prompts/get").messages as { content: { text: string } }[];
    expect(messages[0].content.text).toContain("1");
  });

  it("is deterministic across runs", async () => {
    const a = await runE2eMcpSession({ framing: "content-length", deps: makeDeps() });
    const b = await runE2eMcpSession({ framing: "content-length", deps: makeDeps() });
    expect(b).toEqual(a);
  });

  it("reports failures for a subnet the chain does not have", async () => {
    const transcript = await runE2eMcpSession({ framing: "ndjson", deps: makeDeps({ probeNetuid: 999 }) });
    expect(transcript.ok).toBe(false);
    expect(transcript.failures).toHaveLength(2);
    expect(transcript.failures[0]).toMatch(/^tools\/call: /);
    expect(transcript.failures[1]).toMatch(/^resources\/read: .*does not exist/);
  });

  it("reports a guard rejection of the tool call", async () => {
    const transcript = await runE2eMcpSession({
      framing: "content-length",
      deps: makeDeps({ policy: { allowedNetuids: [] } }),
    });
    expect(transcript.failures).toEqual([expect.stringMatching(/^tools\/call: .*guard rejected call/)]);
  });

  it("rejects an invalid chunk size", async () => {
    for (const chunkBytes of [0, -1, 1.5]) {
      await expect(runE2eMcpSession({ framing: "ndjson", deps: makeDeps(), chunkBytes })).rejects.toThrow(
        RangeError,
      );
    }
  });
});

describe("buildSessionScript", () => {
  it("sends the initialized notification without an id after initialize", () => {
    const script = buildSessionScript(19);
    expect(script[1]).toEqual({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(script.filter((m) => "id" in m).map((m) => m.method)).toEqual([...E2E_SESSION_METHODS]);
    expect(script.at(-1)?.params).toEqual({ name: "check-epoch-window", arguments: { netuid: "19" } });
  });
});

describe("createMcpSessionHandler", () => {
  it("does not reply to notifications", () => {
    expect(call({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
  });

  it("answers malformed envelopes with Invalid Request", () => {
    expect(call("nope")?.error?.code).toBe(INVALID_REQUEST);
    expect(call({ jsonrpc: "1.0", id: 1, method: "tools/list" })?.error?.code).toBe(INVALID_REQUEST);
    expect(call({ jsonrpc: "2.0", id: {}, method: "prompts/list" })?.error?.code).toBe(INVALID_REQUEST);
  });

  it("answers unknown methods with Method not found", () => {
    expect(call(request("sampling/createMessage"))).toEqual({
      jsonrpc: "2.0",
      id: 9,
      error: { code: METHOD_NOT_FOUND, message: "Method not found: sampling/createMessage" },
    });
  });

  it("reads the finney status resource", () => {
    const response = call(request("resources/read", { uri: FINNEY_STATUS_URI }));
    const contents = (response?.result as { contents: { text: string }[] }).contents;
    expect(JSON.parse(contents[0].text)).toMatchObject({ network: "finney" });
  });

  it("rejects resources/read without a valid uri", () => {
    for (const params of [undefined, {}, { uri: 5 }, { uri: "bittensor://subnet/01/epoch" }]) {
      expect(call(request("resources/read", params))?.error?.code).toBe(INVALID_PARAMS);
    }
  });

  it("rejects prompts/get for unknown prompts or bad arguments", () => {
    expect(call(request("prompts/get", { name: "nope" }))?.error?.code).toBe(INVALID_PARAMS);
    expect(call(request("prompts/get", { name: "check-epoch-window" }))?.error?.code).toBe(INVALID_PARAMS);
    expect(call(request("prompts/get", []))?.error?.code).toBe(INVALID_PARAMS);
  });

  it("refuses extrinsic-style tool arguments", () => {
    const response = call(
      request("tools/call", { name: "sn0_finney_chain_status", arguments: { extrinsic: "0x00" } }),
    );
    expect(response?.error?.message).toContain("refusing mutating/extrinsic call");
  });
});
