import { describe, expect, it } from "vitest";
import {
  TokenBucketLimiter,
  type RateLimitDecision,
  type TokenBucketLimiterOptions,
} from "../src/ratelimit.js";

interface FakeClock {
  clock: () => number;
  advance: (ms: number) => void;
  set: (ms: number) => void;
}

function createClock(startMs = 0): FakeClock {
  let nowMs = startMs;
  return {
    clock: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
    set: (ms: number) => {
      nowMs = ms;
    },
  };
}

function limiter(
  overrides: Partial<TokenBucketLimiterOptions> = {},
  clock?: () => number,
): TokenBucketLimiter {
  return new TokenBucketLimiter({
    capacity: 3,
    refillPerSecond: 1,
    clock,
    ...overrides,
  });
}

describe("TokenBucketLimiter construction", () => {
  it("accepts valid options and starts every bucket full", () => {
    const fake = createClock(5_000);
    const bucket = limiter({ capacity: 2, refillPerSecond: 0.5 }, fake.clock);

    expect(bucket.allow("fresh")).toEqual({
      allowed: true,
      remaining: 1,
      retryAfterMs: 0,
    });
  });

  it("accepts zero capacity and zero refill", () => {
    const bucket = limiter({ capacity: 0, refillPerSecond: 0 }, createClock().clock);

    expect(bucket.allow("a")).toEqual({
      allowed: false,
      remaining: 0,
      retryAfterMs: Number.POSITIVE_INFINITY,
    });
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid capacity %s",
    (capacity) => {
      expect(() => limiter({ capacity })).toThrow(/capacity/);
    },
  );

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid refillPerSecond %s",
    (refillPerSecond) => {
      expect(() => limiter({ refillPerSecond })).toThrow(/refillPerSecond/);
    },
  );

  it("rejects a non-function clock", () => {
    expect(
      () =>
        new TokenBucketLimiter({
          capacity: 1,
          refillPerSecond: 1,
          clock: 42 as unknown as () => number,
        }),
    ).toThrow(/clock/);
  });
});

describe("TokenBucketLimiter allow happy path", () => {
  it("starts full and counts remaining down to zero", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 3, refillPerSecond: 1 }, fake.clock);

    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 2, retryAfterMs: 0 });
    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
  });

  it("defaults cost to one token", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 2, refillPerSecond: 1 }, fake.clock);

    expect(bucket.allow("a").remaining).toBe(1);
    expect(bucket.allow("a", undefined).remaining).toBe(0);
  });

  it("consumes a custom cost in one call", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 10, refillPerSecond: 1 }, fake.clock);

    expect(bucket.allow("a", 4)).toEqual({ allowed: true, remaining: 6, retryAfterMs: 0 });
    expect(bucket.allow("a", 5)).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
  });

  it("treats cost 0 as a free peek that consumes nothing", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 1, refillPerSecond: 0 }, fake.clock);

    expect(bucket.allow("a", 0)).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
    expect(bucket.allow("a", 1)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    expect(bucket.allow("a", 0)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
  });
});

describe("TokenBucketLimiter exhaustion", () => {
  it("denies once the bucket is empty and reports retryAfterMs", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 3, refillPerSecond: 1 }, fake.clock);

    bucket.allow("a");
    bucket.allow("a");
    bucket.allow("a");

    expect(bucket.allow("a")).toEqual({
      allowed: false,
      remaining: 0,
      retryAfterMs: 1_000,
    });
  });

  it("does not consume tokens on denied requests", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 1, refillPerSecond: 1 }, fake.clock);

    expect(bucket.allow("a").allowed).toBe(true);
    expect(bucket.allow("a").allowed).toBe(false);
    expect(bucket.allow("a").allowed).toBe(false);

    fake.advance(1_000);

    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
  });

  it("scales retryAfterMs with the missing tokens", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 10, refillPerSecond: 2 }, fake.clock);

    bucket.allow("a", 10);

    expect(bucket.allow("a", 1).retryAfterMs).toBe(500);
    expect(bucket.allow("a", 4).retryAfterMs).toBe(2_000);
  });

  it("reports Infinity when the cost can never be satisfied", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 2, refillPerSecond: 1 }, fake.clock);

    expect(bucket.allow("a", 3)).toEqual({
      allowed: false,
      remaining: 2,
      retryAfterMs: Number.POSITIVE_INFINITY,
    });
  });

  it("reports Infinity when refill is disabled", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 1, refillPerSecond: 0 }, fake.clock);

    bucket.allow("a");

    expect(bucket.allow("a")).toEqual({
      allowed: false,
      remaining: 0,
      retryAfterMs: Number.POSITIVE_INFINITY,
    });
  });
});

describe("TokenBucketLimiter refill", () => {
  it("refills proportionally to elapsed time", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 2, refillPerSecond: 2 }, fake.clock);

    bucket.allow("a");
    bucket.allow("a");
    expect(bucket.allow("a").retryAfterMs).toBe(500);

    fake.advance(500);

    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
  });

  it("caps refilled tokens at capacity", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 2, refillPerSecond: 5 }, fake.clock);

    bucket.allow("a", 2);
    fake.advance(10_000);

    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
  });

  it("supports fractional refill rates", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 5, refillPerSecond: 0.5 }, fake.clock);

    expect(bucket.allow("a", 5)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });

    fake.advance(1_000);
    expect(bucket.allow("a")).toEqual({
      allowed: false,
      remaining: 0,
      retryAfterMs: 1_000,
    });

    fake.advance(1_000);
    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
  });

  it("does not refill when refillPerSecond is zero", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 1, refillPerSecond: 0 }, fake.clock);

    bucket.allow("a");
    fake.advance(60_000);

    expect(bucket.allow("a").allowed).toBe(false);
  });

  it("restores a full bucket after a long idle gap", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 2, refillPerSecond: 1 }, fake.clock);

    bucket.allow("a", 2);
    fake.advance(60 * 60 * 1_000);

    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
  });

  it("rounds retryAfterMs up to the next whole millisecond", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 1, refillPerSecond: 3 }, fake.clock);

    bucket.allow("a");

    // One token at 3 tokens/second takes 333.333...ms.
    expect(bucket.allow("a").retryAfterMs).toBe(334);
  });
});

describe("TokenBucketLimiter key isolation", () => {
  it("keeps an independent bucket per key", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 2, refillPerSecond: 1 }, fake.clock);

    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
    expect(bucket.allow("b")).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    expect(bucket.allow("b")).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    expect(bucket.allow("a").allowed).toBe(false);
    expect(bucket.allow("b").allowed).toBe(false);
  });

  it("refills keys independently based on their own last update", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 1, refillPerSecond: 1 }, fake.clock);

    bucket.allow("a");
    fake.advance(1_000);
    bucket.allow("b");

    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    expect(bucket.allow("b").allowed).toBe(false);
  });
});

describe("TokenBucketLimiter reset", () => {
  it("restores a single key without touching others", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 1, refillPerSecond: 0 }, fake.clock);

    bucket.allow("a");
    bucket.allow("b");
    expect(bucket.allow("a").allowed).toBe(false);
    expect(bucket.allow("b").allowed).toBe(false);

    bucket.reset("a");

    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    expect(bucket.allow("b").allowed).toBe(false);
  });

  it("restores every key when called without a key", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 1, refillPerSecond: 0 }, fake.clock);

    bucket.allow("a");
    bucket.allow("b");

    bucket.reset();

    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    expect(bucket.allow("b")).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
  });

  it("ignores unknown keys", () => {
    const fake = createClock();
    const bucket = limiter({ capacity: 1, refillPerSecond: 0 }, fake.clock);

    expect(() => bucket.reset("missing")).not.toThrow();
    expect(bucket.allow("a").allowed).toBe(true);
  });
});

describe("TokenBucketLimiter clock behavior", () => {
  it("never refills when the clock moves backwards", () => {
    const fake = createClock(1_000);
    const bucket = limiter({ capacity: 2, refillPerSecond: 1 }, fake.clock);

    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });

    fake.set(500);
    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });

    fake.set(2_500);
    expect(bucket.allow("a")).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    expect(bucket.allow("a")).toEqual({
      allowed: false,
      remaining: 0,
      retryAfterMs: 500,
    });
  });

  it("is deterministic for identical call sequences", () => {
    const script: Array<{ advanceMs: number; key: string; cost: number }> = [
      { advanceMs: 0, key: "a", cost: 1 },
      { advanceMs: 100, key: "b", cost: 2 },
      { advanceMs: 900, key: "a", cost: 1 },
      { advanceMs: 0, key: "a", cost: 1 },
      { advanceMs: 2_500, key: "b", cost: 1 },
      { advanceMs: 10, key: "a", cost: 5 },
    ];

    const run = (): RateLimitDecision[] => {
      const fake = createClock();
      const bucket = limiter({ capacity: 4, refillPerSecond: 2 }, fake.clock);
      return script.map(({ advanceMs, key, cost }) => {
        fake.advance(advanceMs);
        return bucket.allow(key, cost);
      });
    };

    expect(run()).toEqual(run());
  });
});

describe("TokenBucketLimiter cost validation", () => {
  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid cost %s",
    (cost) => {
      const bucket = limiter({}, createClock().clock);

      expect(() => bucket.allow("a", cost)).toThrow(/cost/);
    },
  );
});