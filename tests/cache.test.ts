import { describe, expect, it } from "vitest";
import { TtlLruCache, type TtlLruCacheOptions } from "../src/cache.js";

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

function cache<V = string>(
  overrides: Partial<TtlLruCacheOptions> = {},
  clock: () => number = createClock().clock,
): TtlLruCache<V> {
  return new TtlLruCache<V>({
    maxEntries: 3,
    defaultTtlMs: 1_000,
    clock,
    ...overrides,
  });
}

describe("TtlLruCache construction", () => {
  it("starts empty with zeroed stats", () => {
    expect(cache().stats()).toEqual({ hits: 0, misses: 0, evictions: 0, size: 0 });
  });

  it("defaults the clock to Date.now", () => {
    const real = new TtlLruCache<number>({ maxEntries: 1, defaultTtlMs: 60_000 });
    real.set("a", 1);

    expect(real.get("a")).toBe(1);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid maxEntries %s",
    (maxEntries) => {
      expect(() => cache({ maxEntries })).toThrow(/maxEntries/);
    },
  );

  it.each([0, -1, Number.NaN])("rejects invalid defaultTtlMs %s", (defaultTtlMs) => {
    expect(() => cache({ defaultTtlMs })).toThrow(/defaultTtlMs/);
  });

  it("rejects non-object options", () => {
    expect(
      () => new TtlLruCache(null as unknown as TtlLruCacheOptions),
    ).toThrow(/options/);
  });

  it("rejects a non-function clock", () => {
    expect(() => cache({ clock: 42 as unknown as () => number })).toThrow(/clock/);
  });
});

describe("TtlLruCache get/set happy path", () => {
  it("returns stored values and counts hits", () => {
    const c = cache<number>();
    c.set("a", 1);
    c.set("b", 2);

    expect(c.get("a")).toBe(1);
    expect(c.get("b")).toBe(2);
    expect(c.stats()).toEqual({ hits: 2, misses: 0, evictions: 0, size: 2 });
  });

  it("counts misses for unknown keys", () => {
    const c = cache();

    expect(c.get("missing")).toBeUndefined();
    expect(c.stats()).toEqual({ hits: 0, misses: 1, evictions: 0, size: 0 });
  });

  it("overwrites an existing key without growing or evicting", () => {
    const c = cache({ maxEntries: 2 });
    c.set("a", "one");
    c.set("b", "two");
    c.set("a", "uno");

    expect(c.get("a")).toBe("uno");
    expect(c.get("b")).toBe("two");
    expect(c.stats()).toEqual({ hits: 2, misses: 0, evictions: 0, size: 2 });
  });

  it("stores falsy values as hits", () => {
    const c = cache<unknown>({ maxEntries: 4 });
    c.set("zero", 0);
    c.set("empty", "");
    c.set("null", null);
    c.set("false", false);

    expect(c.get("zero")).toBe(0);
    expect(c.get("empty")).toBe("");
    expect(c.get("null")).toBeNull();
    expect(c.get("false")).toBe(false);
    expect(c.stats().hits).toBe(4);
  });
});

describe("TtlLruCache TTL expiry", () => {
  it("expires entries exactly at the default TTL", () => {
    const fake = createClock();
    const c = cache({ defaultTtlMs: 100 }, fake.clock);
    c.set("a", "x");

    fake.advance(99);
    expect(c.get("a")).toBe("x");

    fake.advance(1);
    expect(c.get("a")).toBeUndefined();
    expect(c.stats()).toEqual({ hits: 1, misses: 1, evictions: 0, size: 0 });
  });

  it("honours a per-entry ttlMs override", () => {
    const fake = createClock();
    const c = cache({ defaultTtlMs: 1_000 }, fake.clock);
    c.set("short", "s", 10);
    c.set("long", "l", 5_000);
    c.set("default", "d");

    fake.advance(10);
    expect(c.get("short")).toBeUndefined();
    expect(c.get("default")).toBe("d");

    fake.advance(990);
    expect(c.get("default")).toBeUndefined();
    expect(c.get("long")).toBe("l");
  });

  it("supports Infinity as a never-expiring TTL", () => {
    const fake = createClock();
    const c = cache({ defaultTtlMs: Number.POSITIVE_INFINITY }, fake.clock);
    c.set("a", "x");

    fake.advance(Number.MAX_SAFE_INTEGER);
    expect(c.get("a")).toBe("x");
  });

  it("restarts the TTL when a key is overwritten", () => {
    const fake = createClock();
    const c = cache({ defaultTtlMs: 100 }, fake.clock);
    c.set("a", "first");
    fake.advance(80);
    c.set("a", "second");
    fake.advance(80);

    expect(c.get("a")).toBe("second");
  });

  it("does not extend the TTL on read", () => {
    const fake = createClock();
    const c = cache({ defaultTtlMs: 100 }, fake.clock);
    c.set("a", "x");
    fake.advance(60);
    expect(c.get("a")).toBe("x");
    fake.advance(40);

    expect(c.get("a")).toBeUndefined();
  });

  it("excludes expired entries from stats size", () => {
    const fake = createClock();
    const c = cache({ defaultTtlMs: 100 }, fake.clock);
    c.set("a", "x");
    c.set("b", "y", 500);
    fake.advance(100);

    expect(c.stats()).toEqual({ hits: 0, misses: 0, evictions: 0, size: 1 });
  });

  it.each([0, -1, Number.NaN])("rejects invalid ttlMs %s", (ttlMs) => {
    const c = cache();

    expect(() => c.set("a", "x", ttlMs)).toThrow(/ttlMs/);
    expect(c.stats().size).toBe(0);
  });
});

describe("TtlLruCache LRU eviction", () => {
  it("evicts the least recently inserted key at capacity", () => {
    const c = cache({ maxEntries: 2 });
    c.set("a", "1");
    c.set("b", "2");
    c.set("c", "3");

    expect(c.get("a")).toBeUndefined();
    expect(c.get("b")).toBe("2");
    expect(c.get("c")).toBe("3");
    expect(c.stats()).toEqual({ hits: 2, misses: 1, evictions: 1, size: 2 });
  });

  it("treats a get as a use that protects the key", () => {
    const c = cache({ maxEntries: 2 });
    c.set("a", "1");
    c.set("b", "2");
    c.get("a");
    c.set("c", "3");

    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")).toBe("1");
    expect(c.get("c")).toBe("3");
  });

  it("treats an overwrite as a use that protects the key", () => {
    const c = cache({ maxEntries: 2 });
    c.set("a", "1");
    c.set("b", "2");
    c.set("a", "1b");
    c.set("c", "3");

    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")).toBe("1b");
  });

  it("does not promote a key on a miss", () => {
    const c = cache({ maxEntries: 2 });
    c.set("a", "1");
    c.set("b", "2");
    c.get("missing");
    c.set("c", "3");

    expect(c.get("a")).toBeUndefined();
  });

  it("evicts one entry per insertion in strict LRU order", () => {
    const c = cache<number>({ maxEntries: 3 });
    for (const [i, key] of ["a", "b", "c", "d", "e"].entries()) {
      c.set(key, i);
    }

    expect(c.get("a")).toBeUndefined();
    expect(c.get("b")).toBeUndefined();
    expect(c.get("c")).toBe(2);
    expect(c.get("d")).toBe(3);
    expect(c.get("e")).toBe(4);
    expect(c.stats().evictions).toBe(2);
  });

  it("works with a single-entry capacity", () => {
    const c = cache({ maxEntries: 1 });
    c.set("a", "1");
    c.set("b", "2");

    expect(c.get("a")).toBeUndefined();
    expect(c.get("b")).toBe("2");
    expect(c.stats()).toEqual({ hits: 1, misses: 1, evictions: 1, size: 1 });
  });

  it("does not evict when the full cache's space was freed by expiry on access", () => {
    const fake = createClock();
    const c = cache({ maxEntries: 2, defaultTtlMs: 100 }, fake.clock);
    c.set("a", "1");
    c.set("b", "2", 1_000);
    fake.advance(100);
    expect(c.get("a")).toBeUndefined();

    c.set("c", "3");

    expect(c.get("b")).toBe("2");
    expect(c.get("c")).toBe("3");
    expect(c.stats().evictions).toBe(0);
  });

  it("reclaims expired entries before evicting a live one at capacity", () => {
    const fake = createClock();
    const c = cache({ maxEntries: 2, defaultTtlMs: 1_000 }, fake.clock);
    c.set("a", "1");
    c.set("b", "2", 100);
    fake.advance(100);

    c.set("c", "3");

    expect(c.get("a")).toBe("1");
    expect(c.get("c")).toBe("3");
    expect(c.stats()).toEqual({ hits: 2, misses: 0, evictions: 0, size: 2 });
  });
});

describe("TtlLruCache delete and clear", () => {
  it("deletes a live key and reports true", () => {
    const c = cache();
    c.set("a", "1");
    c.set("b", "2");

    expect(c.delete("a")).toBe(true);
    expect(c.get("a")).toBeUndefined();
    expect(c.get("b")).toBe("2");
    expect(c.stats().size).toBe(1);
  });

  it("reports false for unknown keys", () => {
    expect(cache().delete("missing")).toBe(false);
  });

  it("reports false for expired keys and removes them", () => {
    const fake = createClock();
    const c = cache({ defaultTtlMs: 100 }, fake.clock);
    c.set("a", "1");
    fake.advance(100);

    expect(c.delete("a")).toBe(false);
    expect(c.stats().size).toBe(0);
  });

  it("frees capacity so later inserts do not evict", () => {
    const c = cache({ maxEntries: 2 });
    c.set("a", "1");
    c.set("b", "2");
    c.delete("a");
    c.set("c", "3");

    expect(c.get("b")).toBe("2");
    expect(c.stats().evictions).toBe(0);
  });

  it("clears every entry but keeps counters", () => {
    const c = cache({ maxEntries: 1 });
    c.set("a", "1");
    c.set("b", "2");
    c.get("b");
    c.get("a");

    c.clear();

    expect(c.get("b")).toBeUndefined();
    expect(c.stats()).toEqual({ hits: 1, misses: 2, evictions: 1, size: 0 });
  });

  it("is usable after clear", () => {
    const c = cache();
    c.set("a", "1");
    c.clear();
    c.set("a", "2");

    expect(c.get("a")).toBe("2");
  });
});

describe("TtlLruCache determinism", () => {
  it("does not change recency when reading stats", () => {
    const c = cache({ maxEntries: 2 });
    c.set("a", "1");
    c.set("b", "2");
    c.stats();
    c.set("c", "3");

    expect(c.get("a")).toBeUndefined();
    expect(c.stats()).toEqual(c.stats());
  });

  it("produces identical results for identical call sequences", () => {
    type Op =
      | { advanceMs: number; op: "set"; key: string; ttlMs?: number }
      | { advanceMs: number; op: "get" | "delete"; key: string };
    const script: Op[] = [
      { advanceMs: 0, op: "set", key: "a" },
      { advanceMs: 10, op: "set", key: "b", ttlMs: 50 },
      { advanceMs: 10, op: "get", key: "a" },
      { advanceMs: 10, op: "set", key: "c" },
      { advanceMs: 40, op: "get", key: "b" },
      { advanceMs: 0, op: "set", key: "d" },
      { advanceMs: 0, op: "set", key: "e" },
      { advanceMs: 5, op: "delete", key: "c" },
      { advanceMs: 200, op: "get", key: "a" },
    ];

    const run = (): unknown[] => {
      const fake = createClock();
      const c = cache<string>({ maxEntries: 3, defaultTtlMs: 100 }, fake.clock);
      const results: unknown[] = script.map((step) => {
        fake.advance(step.advanceMs);
        if (step.op === "set") {
          c.set(step.key, step.key.toUpperCase(), step.ttlMs);
          return undefined;
        }
        return step.op === "get" ? c.get(step.key) : c.delete(step.key);
      });
      results.push(c.stats());
      return results;
    };

    const first = run();
    expect(first).toEqual(run());
    expect(first.at(-1)).toEqual({ hits: 1, misses: 2, evictions: 1, size: 0 });
  });
});
