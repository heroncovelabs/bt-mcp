import { describe, expect, it, vi } from "vitest";
import { DEFAULT_MAX_BATCH_SIZE, handleMcpBatch, type SingleRequestHandler } from "../src/batch.js";
import { handleMcpRequest, type JsonRpcResponse } from "../src/rpc.js";

const tools = [
  { qualifiedName: "sn1_echo", description: "Echo input", inputSchema: { type: "object" } },
] as const;

const handlers = { sn1_echo: (args: Record<string, unknown>) => args.text ?? null };

const rpcHandler: SingleRequestHandler = (req) => handleMcpRequest(req, tools, handlers);

/** Echoes the request id back as the result; treats missing ids as null. */
const echoIdHandler: SingleRequestHandler = (req) => {
  const id = (req as { id?: JsonRpcResponse["id"] }).id ?? null;
  return { jsonrpc: "2.0", id, result: id };
};

function request(id: string | number | null, method = "tools/list") {
  return { jsonrpc: "2.0", id, method };
}

function notification(method = "notifications/initialized") {
  return { jsonrpc: "2.0", method };
}

describe("handleMcpBatch: single payloads", () => {
  it("returns the handler response for a single request", async () => {
    const response = await handleMcpBatch(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn1_echo", arguments: { text: "hi" } },
      },
      rpcHandler,
    );
    expect(response).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "hi" }] },
    });
  });

  it("invokes the handler but returns null for a single notification", async () => {
    const handler = vi.fn(echoIdHandler);
    await expect(handleMcpBatch(notification(), handler)).resolves.toBeNull();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("passes malformed non-array payloads through to the handler", async () => {
    await expect(handleMcpBatch("garbage", rpcHandler)).resolves.toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: expect.stringMatching(/Invalid Request/) },
    });
  });

  it("awaits asynchronous handlers", async () => {
    const asyncHandler: SingleRequestHandler = async (req) => echoIdHandler(req);
    await expect(handleMcpBatch(request("a"), asyncHandler)).resolves.toEqual({
      jsonrpc: "2.0",
      id: "a",
      result: "a",
    });
  });
});

describe("handleMcpBatch: batch arrays", () => {
  it("returns one response per request in input order", async () => {
    const responses = await handleMcpBatch(
      [request(1, "initialize"), request("two", "tools/list"), request(3, "nope")],
      rpcHandler,
    );
    expect(Array.isArray(responses)).toBe(true);
    const list = responses as JsonRpcResponse[];
    expect(list.map((r) => r.id)).toEqual([1, "two", 3]);
    expect(list[0].result).toMatchObject({ serverInfo: { name: "bt-mcp" } });
    expect(list[1].result).toEqual({
      tools: [{ name: "sn1_echo", description: "Echo input", inputSchema: { type: "object" } }],
    });
    expect(list[2].error).toEqual({ code: -32601, message: "Method not found: nope" });
  });

  it("preserves input order even when handlers resolve out of order", async () => {
    const delayed: SingleRequestHandler = async (req) => {
      const id = (req as { id: number }).id;
      for (let i = 0; i < 3 - id; i += 1) await Promise.resolve();
      return echoIdHandler(req);
    };
    const responses = await handleMcpBatch([request(0), request(1), request(2)], delayed);
    expect((responses as JsonRpcResponse[]).map((r) => r.id)).toEqual([0, 1, 2]);
  });

  it("omits notification responses but still dispatches them", async () => {
    const handler = vi.fn(echoIdHandler);
    const responses = await handleMcpBatch(
      [notification(), request(1), notification("notifications/cancelled"), request(2)],
      handler,
    );
    expect(responses).toEqual([
      { jsonrpc: "2.0", id: 1, result: 1 },
      { jsonrpc: "2.0", id: 2, result: 2 },
    ]);
    expect(handler).toHaveBeenCalledTimes(4);
  });

  it("returns null when every batch entry is a notification", async () => {
    await expect(handleMcpBatch([notification(), notification()], echoIdHandler)).resolves.toBeNull();
  });

  it("treats an explicit null id as a request, not a notification", async () => {
    await expect(handleMcpBatch([request(null)], echoIdHandler)).resolves.toEqual([
      { jsonrpc: "2.0", id: null, result: null },
    ]);
  });

  it("answers invalid entries individually without failing the batch", async () => {
    const responses = (await handleMcpBatch([1, request(5), [], null], rpcHandler)) as JsonRpcResponse[];
    expect(responses).toHaveLength(4);
    expect(responses.map((r) => r.error?.code)).toEqual([-32600, undefined, -32600, -32600]);
    expect(responses[1].id).toBe(5);
  });

  it("maps a throwing handler to a -32603 error for that entry only", async () => {
    const flaky: SingleRequestHandler = (req) => {
      if ((req as { id: unknown }).id === "bad") throw new Error("boom");
      return echoIdHandler(req);
    };
    await expect(handleMcpBatch([request("ok"), request("bad")], flaky)).resolves.toEqual([
      { jsonrpc: "2.0", id: "ok", result: "ok" },
      { jsonrpc: "2.0", id: "bad", error: { code: -32603, message: "Internal error: boom" } },
    ]);
  });

  it("maps a rejecting async handler and non-Error throws to -32603", async () => {
    const rejecting: SingleRequestHandler = async () => {
      throw "nope";
    };
    await expect(handleMcpBatch([request(9)], rejecting)).resolves.toEqual([
      { jsonrpc: "2.0", id: 9, error: { code: -32603, message: "Internal error: nope" } },
    ]);
    await expect(handleMcpBatch(request(10), rejecting)).resolves.toEqual({
      jsonrpc: "2.0",
      id: 10,
      error: { code: -32603, message: "Internal error: nope" },
    });
  });

  it("swallows handler failures for notifications", async () => {
    const throwing: SingleRequestHandler = () => {
      throw new Error("ignored");
    };
    await expect(handleMcpBatch([notification()], throwing)).resolves.toBeNull();
  });
});

describe("handleMcpBatch: batch size limits", () => {
  it("rejects an empty batch with a single invalid-request error", async () => {
    const handler = vi.fn(echoIdHandler);
    await expect(handleMcpBatch([], handler)).resolves.toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: batch must not be empty" },
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("defaults maxBatchSize to 20", async () => {
    expect(DEFAULT_MAX_BATCH_SIZE).toBe(20);
    const atLimit = Array.from({ length: 20 }, (_, i) => request(i));
    expect(await handleMcpBatch(atLimit, echoIdHandler)).toHaveLength(20);

    const handler = vi.fn(echoIdHandler);
    await expect(handleMcpBatch([...atLimit, request(20)], handler)).resolves.toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: batch of 21 exceeds maximum size 20" },
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("counts notifications toward the batch size", async () => {
    const response = await handleMcpBatch([notification(), notification(), request(1)], echoIdHandler, {
      maxBatchSize: 2,
    });
    expect((response as JsonRpcResponse).error?.code).toBe(-32600);
  });

  it("honours a custom maxBatchSize", async () => {
    const batch = [request(1), request(2), request(3)];
    expect(await handleMcpBatch(batch, echoIdHandler, { maxBatchSize: 3 })).toHaveLength(3);
    await expect(handleMcpBatch(batch, echoIdHandler, { maxBatchSize: 2 })).resolves.toMatchObject({
      id: null,
      error: { code: -32600 },
    });
    const large = Array.from({ length: 50 }, (_, i) => request(i));
    expect(await handleMcpBatch(large, echoIdHandler, { maxBatchSize: 50 })).toHaveLength(50);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid maxBatchSize %s",
    async (maxBatchSize) => {
      await expect(handleMcpBatch([request(1)], echoIdHandler, { maxBatchSize })).rejects.toThrow(
        RangeError,
      );
    },
  );
});
