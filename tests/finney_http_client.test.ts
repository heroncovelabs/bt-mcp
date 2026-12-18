import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_READ_METHODS,
  FinneyHttpClient,
  FinneyMethodNotAllowedError,
  FinneyRpcError,
  FinneyTransportError,
  isForbiddenMethod,
  type FetchLike,
} from "../src/finney_http_client.js";

const A = "https://a.example/rpc";
const B = "https://b.example/rpc";
const C = "http://c.example:9933";

type Init = Parameters<FetchLike>[1];
type Reply = (url: string, init: Init) => Promise<Awaited<ReturnType<FetchLike>>>;

function jsonReply(payload: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

/** Echoes the request id back with `result`, recording every call. */
function okFetch(result: unknown) {
  return vi.fn<FetchLike>(async (_url, init) => {
    const { id } = JSON.parse(init.body) as { id: number };
    return jsonReply({ jsonrpc: "2.0", id, result });
  });
}

/** Routes each endpoint to its own reply function. */
function routedFetch(routes: Record<string, Reply>) {
  return vi.fn<FetchLike>((url, init) => routes[url](url, init));
}

function idOf(init: Init): number {
  return (JSON.parse(init.body) as { id: number }).id;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("FinneyHttpClient construction", () => {
  it("rejects an empty endpoint list", () => {
    expect(() => new FinneyHttpClient({ endpoints: [], fetch: okFetch(1) })).toThrow(RangeError);
  });

  it("rejects malformed and non-http endpoints", () => {
    expect(() => new FinneyHttpClient({ endpoints: ["not a url"], fetch: okFetch(1) })).toThrow(
      /invalid endpoint URL/,
    );
    expect(
      () => new FinneyHttpClient({ endpoints: ["wss://entrypoint-finney.opentensor.ai"], fetch: okFetch(1) }),
    ).toThrow(/http or https/);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("rejects timeoutMs %s", (timeoutMs) => {
    expect(() => new FinneyHttpClient({ endpoints: [A], timeoutMs, fetch: okFetch(1) })).toThrow(
      /timeoutMs/,
    );
  });

  it("refuses to allowlist write-capable methods", () => {
    for (const method of ["author_submitExtrinsic", "author_rotateKeys", "submitAndWatch", "foo_extrinsicX"]) {
      expect(
        () => new FinneyHttpClient({ endpoints: [A], allowedMethods: ["system_chain", method], fetch: okFetch(1) }),
      ).toThrow(/write-capable/);
    }
  });

  it("ships a default allowlist free of forbidden methods", () => {
    expect(DEFAULT_READ_METHODS.length).toBeGreaterThan(0);
    expect(DEFAULT_READ_METHODS.filter(isForbiddenMethod)).toEqual([]);
  });
});

describe("method allowlist", () => {
  it.each([
    "author_submitExtrinsic",
    "author_submitAndWatchExtrinsic",
    "author_pendingExtrinsics",
    "AUTHOR_insertKey",
    "transaction_unstable_submitAndWatch",
    "system_dryRunExtrinsic",
    "unknown_method",
    "",
  ])("rejects %j before any network activity", async (method) => {
    const fetch = okFetch("x");
    const client = new FinneyHttpClient({ endpoints: [A], fetch });
    expect(client.isAllowed(method)).toBe(false);
    await expect(client.request(method)).rejects.toBeInstanceOf(FinneyMethodNotAllowedError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("only allows methods from a custom allowlist", async () => {
    const fetch = okFetch("Bittensor");
    const client = new FinneyHttpClient({ endpoints: [A], allowedMethods: ["system_chain"], fetch });
    await expect(client.request("system_chain")).resolves.toBe("Bittensor");
    await expect(client.request("chain_getHeader")).rejects.toThrow(/not allowed/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("treats an empty custom allowlist as deny-all", async () => {
    const fetch = okFetch(1);
    const client = new FinneyHttpClient({ endpoints: [A], allowedMethods: [], fetch });
    await expect(client.request("system_health")).rejects.toBeInstanceOf(FinneyMethodNotAllowedError);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("request happy path", () => {
  it("POSTs a JSON-RPC 2.0 body and returns the result", async () => {
    const fetch = okFetch({ peers: 8, isSyncing: false });
    const client = new FinneyHttpClient({ endpoints: [A, B], fetch });

    await expect(client.request("system_health")).resolves.toEqual({ peers: 8, isSyncing: false });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(A);
    expect(init.method).toBe("POST");
    expect(init.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({ jsonrpc: "2.0", id: 1, method: "system_health", params: [] });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("forwards params and uses increasing request ids", async () => {
    const fetch = okFetch("0xabc");
    const client = new FinneyHttpClient({ endpoints: [A], fetch });

    await client.request("chain_getBlockHash", [100]);
    await client.request("state_getStorage", ["0x01", "0xabc"]);
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies.map((b) => b.id)).toEqual([1, 2]);
    expect(bodies[0].params).toEqual([100]);
    expect(bodies[1].params).toEqual(["0x01", "0xabc"]);
  });

  it("returns a null result as-is", async () => {
    const client = new FinneyHttpClient({ endpoints: [A], fetch: okFetch(null) });
    await expect(client.request("state_getStorage", ["0x00"])).resolves.toBeNull();
  });

  it("uses globalThis.fetch when none is injected", async () => {
    const fetch = okFetch("Bittensor");
    vi.stubGlobal("fetch", fetch);
    try {
      const client = new FinneyHttpClient({ endpoints: [A] });
      await expect(client.request("system_chain")).resolves.toBe("Bittensor");
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("endpoint failover", () => {
  it("fails over on network errors, HTTP errors and malformed responses", async () => {
    const fetch = routedFetch({
      [A]: async () => {
        throw new Error("ECONNREFUSED");
      },
      [B]: async () => jsonReply({ error: "busy" }, 503),
      [C]: async (_url, init) => jsonReply({ jsonrpc: "2.0", id: idOf(init), result: "0x1" }),
    });
    const client = new FinneyHttpClient({ endpoints: [A, B, C], fetch });

    await expect(client.request("chain_getFinalizedHead")).resolves.toBe("0x1");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([A, B, C]);
  });

  it.each([
    ["non-object payload", () => jsonReply("hello")],
    ["wrong jsonrpc version", (init: Init) => jsonReply({ jsonrpc: "1.0", id: idOf(init), result: 1 })],
    ["mismatched id", (init: Init) => jsonReply({ jsonrpc: "2.0", id: idOf(init) + 1, result: 1 })],
    ["missing result and error", (init: Init) => jsonReply({ jsonrpc: "2.0", id: idOf(init) })],
    [
      "invalid JSON body",
      () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError("Unexpected token <");
        },
      }),
    ],
  ])("fails over on %s", async (_label, reply) => {
    const fetch = routedFetch({
      [A]: async (_url, init) => reply(init),
      [B]: async (_url, init) => jsonReply({ jsonrpc: "2.0", id: idOf(init), result: "ok" }),
    });
    const client = new FinneyHttpClient({ endpoints: [A, B], fetch });
    await expect(client.request("system_version")).resolves.toBe("ok");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("raises FinneyRpcError without failover on a JSON-RPC error", async () => {
    const fetch = routedFetch({
      [A]: async (_url, init) =>
        jsonReply({ jsonrpc: "2.0", id: idOf(init), error: { code: -32602, message: "Invalid params" } }),
      [B]: async (_url, init) => jsonReply({ jsonrpc: "2.0", id: idOf(init), result: "unused" }),
    });
    const client = new FinneyHttpClient({ endpoints: [A, B], fetch });

    const error = await client.request("chain_getBlockHash", ["bad"]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FinneyRpcError);
    expect(error).toMatchObject({ code: -32602, endpoint: A });
    expect((error as Error).message).toContain("Invalid params");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("normalises a JSON-RPC error with missing fields", async () => {
    const fetch = routedFetch({
      [A]: async (_url, init) => jsonReply({ jsonrpc: "2.0", id: idOf(init), error: {} }),
    });
    const client = new FinneyHttpClient({ endpoints: [A], fetch });
    await expect(client.request("system_chain")).rejects.toMatchObject({ code: 0, message: /unknown error/ });
  });

  it("aggregates every failure when all endpoints fail", async () => {
    const fetch = routedFetch({
      [A]: async () => {
        throw new Error("ECONNRESET");
      },
      [B]: async () => jsonReply(null, 502),
    });
    const client = new FinneyHttpClient({ endpoints: [A, B], fetch });

    const error = await client.request("system_chain").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FinneyTransportError);
    expect((error as FinneyTransportError).failures).toEqual([
      { endpoint: A, reason: "ECONNRESET" },
      { endpoint: B, reason: "HTTP 502" },
    ]);
    expect((error as Error).message).toContain("all 2 endpoint(s) failed");
  });

  it("restarts from the first endpoint on every request", async () => {
    let calls = 0;
    const fetch = routedFetch({
      [A]: async (_url, init) => {
        calls += 1;
        if (calls === 1) throw new Error("flaky");
        return jsonReply({ jsonrpc: "2.0", id: idOf(init), result: "from-a" });
      },
      [B]: async (_url, init) => jsonReply({ jsonrpc: "2.0", id: idOf(init), result: "from-b" }),
    });
    const client = new FinneyHttpClient({ endpoints: [A, B], fetch });

    await expect(client.request("system_chain")).resolves.toBe("from-b");
    await expect(client.request("system_chain")).resolves.toBe("from-a");
  });
});

describe("timeout enforcement", () => {
  it("aborts a hung endpoint after timeoutMs and fails over", async () => {
    vi.useFakeTimers();
    let signalA: AbortSignal | undefined;
    const fetch = routedFetch({
      [A]: (_url, init) => {
        signalA = init.signal;
        return new Promise(() => undefined);
      },
      [B]: async (_url, init) => jsonReply({ jsonrpc: "2.0", id: idOf(init), result: "fast" }),
    });
    const client = new FinneyHttpClient({ endpoints: [A, B], timeoutMs: 500, fetch });

    const pending = client.request("system_chain");
    await vi.advanceTimersByTimeAsync(499);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(signalA?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe("fast");
    expect(signalA?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("times out a slow response body as well", async () => {
    vi.useFakeTimers();
    const fetch = routedFetch({
      [A]: async () => ({ ok: true, status: 200, json: () => new Promise(() => undefined) }),
    });
    const client = new FinneyHttpClient({ endpoints: [A], timeoutMs: 100, fetch });

    const pending = client.request("system_chain").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(100);
    const error = await pending;
    expect(error).toBeInstanceOf(FinneyTransportError);
    expect((error as FinneyTransportError).failures).toEqual([{ endpoint: A, reason: "timed out after 100ms" }]);
  });

  it("ignores a late rejection from an abandoned attempt", async () => {
    vi.useFakeTimers();
    const fetch = routedFetch({
      [A]: () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error("late")), 1_000);
        }),
      [B]: async (_url, init) => jsonReply({ jsonrpc: "2.0", id: idOf(init), result: "ok" }),
    });
    const client = new FinneyHttpClient({ endpoints: [A, B], timeoutMs: 50, fetch });

    const pending = client.request("system_chain");
    await vi.advanceTimersByTimeAsync(50);
    await expect(pending).resolves.toBe("ok");
    await vi.advanceTimersByTimeAsync(1_000);
  });

  it("leaves no pending timers after a successful request", async () => {
    vi.useFakeTimers();
    const client = new FinneyHttpClient({ endpoints: [A], timeoutMs: 1_000, fetch: okFetch(1) });
    await client.request("system_chain");
    expect(vi.getTimerCount()).toBe(0);
  });
});
