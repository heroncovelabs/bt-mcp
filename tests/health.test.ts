import { describe, expect, it } from "vitest";
import {
  DEFAULT_HEALTH_LIMITS,
  evaluateServerHealth,
  type HealthLimits,
  type ServerStats,
} from "../src/health.js";

const NOW_MS = 1_000_000;

function stats(overrides: Partial<ServerStats> = {}): ServerStats {
  return {
    startedAtMs: 0,
    rpcRequests: 100,
    rpcErrors: 0,
    cacheHits: 90,
    cacheMisses: 10,
    rateLimitChecks: 100,
    rateLimitRejections: 0,
    ...overrides,
  };
}

function evaluate(statOverrides: Partial<ServerStats> = {}, limits: Partial<HealthLimits> = {}) {
  return evaluateServerHealth(stats(statOverrides), { clock: () => NOW_MS, ...limits });
}

describe("evaluateServerHealth", () => {
  it("reports ok with computed ratios for a healthy server", () => {
    expect(evaluate({ rpcErrors: 1, cacheHits: 80, cacheMisses: 20, rateLimitRejections: 5 })).toEqual({
      status: "ok",
      checkedAtMs: NOW_MS,
      uptimeMs: NOW_MS,
      rpcErrorRate: 0.01,
      cacheHitRatio: 0.8,
      rateLimitRejectionRatio: 0.05,
      reasons: [],
    });
  });

  it("is deterministic for identical inputs", () => {
    const input = stats({ rpcErrors: 10, cacheHits: 30, cacheMisses: 70 });
    const limits = { clock: () => NOW_MS };
    expect(evaluateServerHealth(input, limits)).toEqual(evaluateServerHealth(input, limits));
  });

  it("does not mutate the stats or limits it is given", () => {
    const input = stats();
    const limits = { clock: () => NOW_MS, minUptimeMs: 10 };
    const before = JSON.stringify(input);
    evaluateServerHealth(input, limits);
    expect(JSON.stringify(input)).toBe(before);
    expect(limits.minUptimeMs).toBe(10);
  });

  it("reports null ratios and ok when there is no traffic", () => {
    const snapshot = evaluate({
      rpcRequests: 0,
      cacheHits: 0,
      cacheMisses: 0,
      rateLimitChecks: 0,
    });
    expect(snapshot.status).toBe("ok");
    expect(snapshot.rpcErrorRate).toBeNull();
    expect(snapshot.cacheHitRatio).toBeNull();
    expect(snapshot.rateLimitRejectionRatio).toBeNull();
    expect(snapshot.reasons).toEqual([]);
  });

  describe("rpc error rate", () => {
    it("stays ok just below the degraded threshold", () => {
      expect(evaluate({ rpcErrors: 4 }).status).toBe("ok");
    });

    it("degrades at the degraded threshold", () => {
      const snapshot = evaluate({ rpcErrors: 5 });
      expect(snapshot.status).toBe("degraded");
      expect(snapshot.reasons).toEqual(["degraded: rpc error rate 5.0%"]);
    });

    it("is unhealthy at the unhealthy threshold", () => {
      const snapshot = evaluate({ rpcErrors: 25 });
      expect(snapshot.status).toBe("unhealthy");
      expect(snapshot.reasons).toEqual(["unhealthy: rpc error rate 25.0%"]);
    });

    it("is unhealthy when every request fails", () => {
      expect(evaluate({ rpcErrors: 100 }).rpcErrorRate).toBe(1);
      expect(evaluate({ rpcErrors: 100 }).status).toBe("unhealthy");
    });
  });

  describe("cache hit ratio", () => {
    it("stays ok exactly at the degraded threshold", () => {
      expect(evaluate({ cacheHits: 50, cacheMisses: 50 }).status).toBe("ok");
    });

    it("degrades below the degraded threshold", () => {
      const snapshot = evaluate({ cacheHits: 49, cacheMisses: 51 });
      expect(snapshot.status).toBe("degraded");
      expect(snapshot.reasons).toEqual(["degraded: cache hit ratio 49.0%"]);
    });

    it("stays degraded exactly at the unhealthy threshold", () => {
      expect(evaluate({ cacheHits: 10, cacheMisses: 90 }).status).toBe("degraded");
    });

    it("is unhealthy below the unhealthy threshold", () => {
      const snapshot = evaluate({ cacheHits: 0, cacheMisses: 10 });
      expect(snapshot.cacheHitRatio).toBe(0);
      expect(snapshot.status).toBe("unhealthy");
      expect(snapshot.reasons).toEqual(["unhealthy: cache hit ratio 0.0%"]);
    });
  });

  describe("rate-limit rejection ratio", () => {
    it("degrades at the degraded threshold", () => {
      const snapshot = evaluate({ rateLimitRejections: 10 });
      expect(snapshot.status).toBe("degraded");
      expect(snapshot.reasons).toEqual(["degraded: rate-limit rejection ratio 10.0%"]);
    });

    it("is unhealthy at the unhealthy threshold", () => {
      expect(evaluate({ rateLimitRejections: 50 }).status).toBe("unhealthy");
    });

    it("stays ok just below the degraded threshold", () => {
      expect(evaluate({ rateLimitRejections: 9 }).status).toBe("ok");
    });
  });

  describe("uptime", () => {
    it("degrades while warming up", () => {
      const snapshot = evaluate({ startedAtMs: NOW_MS - 29_999 });
      expect(snapshot.uptimeMs).toBe(29_999);
      expect(snapshot.status).toBe("degraded");
      expect(snapshot.reasons).toEqual(["degraded: uptime 29999ms below warm-up of 30000ms"]);
    });

    it("is ok once the warm-up period has elapsed", () => {
      expect(evaluate({ startedAtMs: NOW_MS - 30_000 }).status).toBe("ok");
    });

    it("clamps uptime to zero when the clock is behind the start time", () => {
      const snapshot = evaluate({ startedAtMs: NOW_MS + 5_000 });
      expect(snapshot.uptimeMs).toBe(0);
      expect(snapshot.status).toBe("degraded");
    });

    it("never degrades for uptime when minUptimeMs is zero", () => {
      expect(evaluate({ startedAtMs: NOW_MS }, { minUptimeMs: 0 }).status).toBe("ok");
    });

    it("uses the injected clock on every call", () => {
      let nowMs = 10_000;
      const limits = { clock: () => nowMs };
      expect(evaluateServerHealth(stats(), limits).status).toBe("degraded");
      nowMs = 40_000;
      const snapshot = evaluateServerHealth(stats(), limits);
      expect(snapshot.status).toBe("ok");
      expect(snapshot.checkedAtMs).toBe(40_000);
    });
  });

  it("reports the worst status and lists every failing signal in a fixed order", () => {
    const snapshot = evaluate({
      startedAtMs: NOW_MS,
      rpcErrors: 5,
      cacheHits: 5,
      cacheMisses: 95,
      rateLimitRejections: 10,
    });
    expect(snapshot.status).toBe("unhealthy");
    expect(snapshot.reasons).toEqual([
      "degraded: rpc error rate 5.0%",
      "unhealthy: cache hit ratio 5.0%",
      "degraded: rate-limit rejection ratio 10.0%",
      "degraded: uptime 0ms below warm-up of 30000ms",
    ]);
  });

  it("honours custom thresholds", () => {
    const limits = { degradedErrorRate: 0.01, unhealthyErrorRate: 0.02 };
    expect(evaluate({ rpcErrors: 1 }, limits).status).toBe("degraded");
    expect(evaluate({ rpcErrors: 2 }, limits).status).toBe("unhealthy");
  });

  it("exposes frozen defaults", () => {
    expect(Object.isFrozen(DEFAULT_HEALTH_LIMITS)).toBe(true);
    expect(DEFAULT_HEALTH_LIMITS.minUptimeMs).toBe(30_000);
  });

  it("defaults the clock to Date.now", () => {
    const before = Date.now();
    const snapshot = evaluateServerHealth(stats({ startedAtMs: before }));
    expect(snapshot.checkedAtMs).toBeGreaterThanOrEqual(before);
    expect(snapshot.checkedAtMs).toBeLessThanOrEqual(Date.now());
  });

  describe("validation", () => {
    it("rejects non-object stats", () => {
      expect(() => evaluateServerHealth(null as unknown as ServerStats)).toThrow(TypeError);
    });

    it.each([
      ["rpcRequests", -1],
      ["rpcErrors", 1.5],
      ["cacheHits", Number.NaN],
      ["cacheMisses", Number.POSITIVE_INFINITY],
      ["rateLimitChecks", -3],
      ["rateLimitRejections", 0.1],
    ] as const)("rejects invalid counter %s = %s", (key, value) => {
      expect(() => evaluate({ [key]: value })).toThrow(RangeError);
    });

    it("rejects a non-finite start time", () => {
      expect(() => evaluate({ startedAtMs: Number.NaN })).toThrow(RangeError);
    });

    it("rejects more errors than requests", () => {
      expect(() => evaluate({ rpcRequests: 1, rpcErrors: 2 })).toThrow(/rpcErrors/);
    });

    it("rejects more rejections than checks", () => {
      expect(() => evaluate({ rateLimitChecks: 1, rateLimitRejections: 2 })).toThrow(
        /rateLimitRejections/,
      );
    });

    it.each([
      ["degradedErrorRate", -0.1],
      ["unhealthyErrorRate", 1.1],
      ["degradedCacheHitRatio", Number.NaN],
    ] as const)("rejects out-of-range limit %s = %s", (key, value) => {
      expect(() => evaluate({}, { [key]: value })).toThrow(RangeError);
    });

    it("rejects inverted thresholds", () => {
      expect(() => evaluate({}, { degradedErrorRate: 0.5, unhealthyErrorRate: 0.1 })).toThrow(RangeError);
      expect(() => evaluate({}, { degradedRejectionRatio: 0.6 })).toThrow(RangeError);
      expect(() => evaluate({}, { unhealthyCacheHitRatio: 0.6 })).toThrow(RangeError);
    });

    it("rejects a negative minUptimeMs", () => {
      expect(() => evaluate({}, { minUptimeMs: -1 })).toThrow(RangeError);
    });

    it("rejects a non-function clock and non-finite clock readings", () => {
      expect(() => evaluate({}, { clock: 5 as unknown as () => number })).toThrow(TypeError);
      expect(() => evaluate({}, { clock: () => Number.NaN })).toThrow(RangeError);
    });
  });
});
