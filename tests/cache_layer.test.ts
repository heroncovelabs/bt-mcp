import { describe, expect, it } from "vitest";
import {
  RpcResponseCache,
  rpcCacheKey,
  type RpcResponseCacheOptions,
} from "../src/cache_layer.js";

interface FakeClock {
  clock: () => number;
  advance: (ms: number) => void;
}

function createClock(startMs = 0): FakeClock {
  let nowMs = startMs;
  return {
    clock: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

function rpcCache(
  overrides: Partial<RpcResponseCacheOptions> = {},
  clock: () => number = createClock().clock,
): RpcResponseCache {
  return new RpcResponseCache({ maxEntries: 3, defaultTtlMs: 1_000, clock, ...overrides });
}

/** A promise whose settlement is controlled by the test. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Fetcher returning `value` that records how often it was called. */
function countingFetcher<T>(value: T) {
  const fetcher = () => {
    fetcher.calls += 1;
    return Promise.resolve(value);
  };
  fetcher.calls = 0;
  return fetcher;
}

describe("rpcCacheKey", () => {
  it("is independent of object key order", () => {
    expect(rpcCacheKey("state_getStorage", { b: 2, a: 1 })).toBe(
      rpcCacheKey("state_getStorage", { a: 1, b: 2 }),
    );
  });

  it("distinguishes methods and params", () => {
    expect(rpcCacheKey("chain_getBlockHash", [1])).not.toBe(rpcCacheKey("chain_getBlockHash", [2]));
    expect(rpcCacheKey("chain_getHeader", [])).not.toBe(rpcCacheKey("chain_getBlock", []));
  });

  it("defaults params to an empty array", () => {
    expect(rpcCacheKey("system_health")).toBe(rpcCacheKey("system_health", []));
  });

  it("rejects an empty or non-string method", () => {
    expect(() => rpcCacheKey("")).toThrow(TypeError);
    expect(() => rpcCacheKey(42 as unknown as string)).toThrow(TypeError);
  });

  it("rejects params that cannot be serialized", () => {
    expect(() => rpcCacheKey("m", [Number.NaN])).toThrow(RangeError);
    expect(() => rpcCacheKey("m", [1n])).toThrow(TypeError);
  });
});

describe("RpcResponseCache", () => {
  it("validates construction options", () => {
    expect(() => rpcCache({ maxEntries: 0 })).toThrow(RangeError);
    expect(() => rpcCache({ defaultTtlMs: 0 })).toThrow(RangeError);
  });

  it("serves repeated calls from the cache", async () => {
    const cache = rpcCache();
    const fetcher = countingFetcher({ number: "0x10" });

    const first = await cache.getOrFetch("chain_getHeader", [], fetcher);
    const second = await cache.getOrFetch("chain_getHeader", [], fetcher);

    expect(first).toEqual({ number: "0x10" });
    expect(second).toBe(first);
    expect(fetcher.calls).toBe(1);
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 1, size: 1 });
  });

  it("shares entries across equivalent params objects", async () => {
    const cache = rpcCache();
    const fetcher = countingFetcher("ok");

    await cache.getOrFetch("m", { a: 1, b: 2 }, fetcher);
    await cache.getOrFetch("m", { b: 2, a: 1 }, fetcher);

    expect(fetcher.calls).toBe(1);
  });

  it("caches null and undefined responses", async () => {
    const cache = rpcCache();
    const nullFetcher = countingFetcher(null);
    const undefinedFetcher = countingFetcher(undefined);

    await cache.getOrFetch("a", [], nullFetcher);
    await cache.getOrFetch("b", [], undefinedFetcher);

    expect(await cache.getOrFetch("a", [], nullFetcher)).toBeNull();
    expect(await cache.getOrFetch("b", [], undefinedFetcher)).toBeUndefined();
    expect(nullFetcher.calls).toBe(1);
    expect(undefinedFetcher.calls).toBe(1);
  });

  it("accepts synchronous fetchers", async () => {
    const cache = rpcCache();
    expect(await cache.getOrFetch("m", [], () => 7)).toBe(7);
    expect(await cache.getOrFetch("m", [], () => 8)).toBe(7);
  });

  it("refetches once the default TTL elapses", async () => {
    const { clock, advance } = createClock();
    const cache = rpcCache({}, clock);
    const fetcher = countingFetcher("v");

    await cache.getOrFetch("m", [], fetcher);
    advance(999);
    await cache.getOrFetch("m", [], fetcher);
    expect(fetcher.calls).toBe(1);

    advance(1);
    await cache.getOrFetch("m", [], fetcher);
    expect(fetcher.calls).toBe(2);
  });

  it("honours a per-call TTL", async () => {
    const { clock, advance } = createClock();
    const cache = rpcCache({}, clock);
    const fetcher = countingFetcher("v");

    await cache.getOrFetch("m", [], fetcher, 100);
    advance(100);
    await cache.getOrFetch("m", [], fetcher, 100);

    expect(fetcher.calls).toBe(2);
  });

  it("rejects a non-positive per-call TTL without fetching", () => {
    const cache = rpcCache();
    const fetcher = countingFetcher("v");

    expect(() => cache.getOrFetch("m", [], fetcher, 0)).toThrow(RangeError);
    expect(() => cache.getOrFetch("m", [], fetcher, Number.NaN)).toThrow(RangeError);
    expect(fetcher.calls).toBe(0);
  });

  it("evicts the least recently used response at capacity", async () => {
    const cache = rpcCache({ maxEntries: 2 });
    const fetcher = countingFetcher("v");

    await cache.getOrFetch("a", [], fetcher);
    await cache.getOrFetch("b", [], fetcher);
    await cache.getOrFetch("a", [], fetcher); // a becomes most recently used
    await cache.getOrFetch("c", [], fetcher); // evicts b
    expect(fetcher.calls).toBe(3);

    await cache.getOrFetch("a", [], fetcher);
    expect(fetcher.calls).toBe(3);
    await cache.getOrFetch("b", [], fetcher);
    expect(fetcher.calls).toBe(4);
    expect(cache.stats()).toMatchObject({ evictions: 2, size: 2 });
  });

  it("deduplicates concurrent identical requests into one fetch", async () => {
    const cache = rpcCache();
    const pending = deferred<string>();
    let calls = 0;
    const fetcher = () => {
      calls += 1;
      return pending.promise;
    };

    const results = Promise.all([
      cache.getOrFetch("m", [1], fetcher),
      cache.getOrFetch("m", [1], fetcher),
      cache.getOrFetch("m", [1], fetcher),
    ]);
    expect(calls).toBe(1);
    expect(cache.stats()).toMatchObject({ inFlight: 1, deduplicated: 2 });

    pending.resolve("block");
    expect(await results).toEqual(["block", "block", "block"]);
    expect(cache.stats()).toMatchObject({ inFlight: 0, size: 1 });
  });

  it("does not deduplicate requests with different params", async () => {
    const cache = rpcCache();
    const fetcher = countingFetcher("v");

    await Promise.all([cache.getOrFetch("m", [1], fetcher), cache.getOrFetch("m", [2], fetcher)]);

    expect(fetcher.calls).toBe(2);
    expect(cache.stats().deduplicated).toBe(0);
  });

  it("shares a failure with joined callers and does not cache it", async () => {
    const cache = rpcCache();
    const pending = deferred<string>();

    const first = cache.getOrFetch("m", [], () => pending.promise);
    const second = cache.getOrFetch("m", [], () => Promise.resolve("unused"));
    pending.reject(new Error("rpc down"));

    await expect(first).rejects.toThrow("rpc down");
    await expect(second).rejects.toThrow("rpc down");
    expect(cache.stats()).toMatchObject({ inFlight: 0, size: 0 });
    expect(await cache.getOrFetch("m", [], () => "recovered")).toBe("recovered");
  });

  it("turns a synchronously throwing fetcher into a rejection", async () => {
    const cache = rpcCache();
    const result = cache.getOrFetch("m", [], () => {
      throw new Error("boom");
    });

    await expect(result).rejects.toThrow("boom");
    expect(cache.stats().inFlight).toBe(0);
  });

  it("invalidates a cached response", async () => {
    const cache = rpcCache();
    const fetcher = countingFetcher("v");

    await cache.getOrFetch("m", [1], fetcher);
    expect(cache.invalidate("m", [1])).toBe(true);
    expect(cache.invalidate("m", [1])).toBe(false);
    await cache.getOrFetch("m", [1], fetcher);

    expect(fetcher.calls).toBe(2);
  });

  it("does not cache a pending fetch that was invalidated", async () => {
    const cache = rpcCache();
    const stale = deferred<string>();

    const first = cache.getOrFetch("m", [], () => stale.promise);
    expect(cache.invalidate("m", [])).toBe(true);
    const second = cache.getOrFetch("m", [], () => Promise.resolve("fresh"));

    stale.resolve("stale");
    expect(await first).toBe("stale");
    expect(await second).toBe("fresh");
    expect(await cache.getOrFetch("m", [], () => "unused")).toBe("fresh");
  });

  it("clear drops cached and pending entries but keeps counters", async () => {
    const cache = rpcCache();
    const pending = deferred<string>();

    await cache.getOrFetch("a", [], () => "cached");
    await cache.getOrFetch("a", [], () => "unused");
    const flight = cache.getOrFetch("b", [], () => pending.promise);
    cache.clear();
    pending.resolve("late");

    expect(await flight).toBe("late");
    expect(cache.stats()).toMatchObject({ hits: 1, size: 0, inFlight: 0 });
  });

  it("is deterministic for identical call sequences", async () => {
    async function run() {
      const { clock, advance } = createClock(5_000);
      const cache = rpcCache({ maxEntries: 2, defaultTtlMs: 50 }, clock);
      const log: unknown[] = [];
      for (const [method, step] of [
        ["a", 10],
        ["b", 10],
        ["a", 40],
        ["c", 10],
        ["b", 60],
      ] as const) {
        log.push(await cache.getOrFetch(method, [], () => `${method}@${clock()}`));
        advance(step);
      }
      log.push(cache.stats());
      return log;
    }

    expect(await run()).toEqual(await run());
  });
});
