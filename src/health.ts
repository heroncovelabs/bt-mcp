/**
 * Deterministic server health evaluation.
 *
 * {@link evaluateServerHealth} turns raw server counters into a
 * {@link HealthSnapshot} with an `ok`, `degraded` or `unhealthy` status. The
 * status is the worst outcome across four signals: RPC error rate, cache hit
 * ratio, rate-limit rejection ratio and uptime. Time comes from an injectable
 * millisecond clock, so identical inputs always produce identical snapshots.
 */

/** Overall health classification, ordered from best to worst. */
export type HealthStatus = "ok" | "degraded" | "unhealthy";

/** Raw counters collected by the server since it started. */
export interface ServerStats {
  /** Clock time (ms) at which the server started. */
  startedAtMs: number;
  /** Total JSON-RPC requests handled. */
  rpcRequests: number;
  /** JSON-RPC requests that ended in an error response; <= `rpcRequests`. */
  rpcErrors: number;
  /** Cache lookups that were served from the cache. */
  cacheHits: number;
  /** Cache lookups that missed. */
  cacheMisses: number;
  /** Total rate-limit checks performed. */
  rateLimitChecks: number;
  /** Rate-limit checks that were rejected; <= `rateLimitChecks`. */
  rateLimitRejections: number;
}

/** Thresholds and clock used by {@link evaluateServerHealth}. */
export interface HealthLimits {
  /** Error rate at or above which the server is degraded. */
  degradedErrorRate: number;
  /** Error rate at or above which the server is unhealthy. */
  unhealthyErrorRate: number;
  /** Cache hit ratio below which the server is degraded. */
  degradedCacheHitRatio: number;
  /** Cache hit ratio below which the server is unhealthy. */
  unhealthyCacheHitRatio: number;
  /** Rate-limit rejection ratio at or above which the server is degraded. */
  degradedRejectionRatio: number;
  /** Rate-limit rejection ratio at or above which the server is unhealthy. */
  unhealthyRejectionRatio: number;
  /** Uptime (ms) below which the server is still warming up and degraded. */
  minUptimeMs: number;
  /** Millisecond clock used to compute uptime. Defaults to `Date.now`. */
  clock: () => number;
}

/** Point-in-time health evaluation. */
export interface HealthSnapshot {
  status: HealthStatus;
  /** Clock time (ms) at which the snapshot was taken. */
  checkedAtMs: number;
  /** Milliseconds since start; clamped to 0 if the clock is behind start. */
  uptimeMs: number;
  /** `rpcErrors / rpcRequests`, or `null` when no requests were handled. */
  rpcErrorRate: number | null;
  /** `cacheHits / (cacheHits + cacheMisses)`, or `null` without lookups. */
  cacheHitRatio: number | null;
  /** `rateLimitRejections / rateLimitChecks`, or `null` without checks. */
  rateLimitRejectionRatio: number | null;
  /** Human-readable explanation for every non-ok signal, in a fixed order. */
  reasons: string[];
}

/** Defaults applied for any limit not supplied by the caller. */
export const DEFAULT_HEALTH_LIMITS: Readonly<Omit<HealthLimits, "clock">> = Object.freeze({
  degradedErrorRate: 0.05,
  unhealthyErrorRate: 0.25,
  degradedCacheHitRatio: 0.5,
  unhealthyCacheHitRatio: 0.1,
  degradedRejectionRatio: 0.1,
  unhealthyRejectionRatio: 0.5,
  minUptimeMs: 30_000,
});

const SEVERITY: Record<HealthStatus, number> = { ok: 0, degraded: 1, unhealthy: 2 };

const COUNTER_KEYS = [
  "rpcRequests",
  "rpcErrors",
  "cacheHits",
  "cacheMisses",
  "rateLimitChecks",
  "rateLimitRejections",
] as const;

const RATIO_KEYS = [
  "degradedErrorRate",
  "unhealthyErrorRate",
  "degradedCacheHitRatio",
  "unhealthyCacheHitRatio",
  "degradedRejectionRatio",
  "unhealthyRejectionRatio",
] as const;

function assertFinite(name: string, value: number): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(`evaluateServerHealth: ${name} must be a finite number, got ${String(value)}`);
  }
}

function validateStats(stats: ServerStats): void {
  if (stats === null || typeof stats !== "object") {
    throw new TypeError("evaluateServerHealth: stats must be an object");
  }
  assertFinite("startedAtMs", stats.startedAtMs);
  for (const key of COUNTER_KEYS) {
    const value = stats[key];
    if (!Number.isInteger(value) || value < 0) {
      throw new RangeError(
        `evaluateServerHealth: ${key} must be a non-negative integer, got ${String(value)}`,
      );
    }
  }
  if (stats.rpcErrors > stats.rpcRequests) {
    throw new RangeError("evaluateServerHealth: rpcErrors must not exceed rpcRequests");
  }
  if (stats.rateLimitRejections > stats.rateLimitChecks) {
    throw new RangeError(
      "evaluateServerHealth: rateLimitRejections must not exceed rateLimitChecks",
    );
  }
}

function resolveLimits(overrides: Partial<HealthLimits>): HealthLimits {
  const limits: HealthLimits = { ...DEFAULT_HEALTH_LIMITS, clock: Date.now, ...overrides };
  for (const key of RATIO_KEYS) {
    const value = limits[key];
    if (typeof value !== "number" || !(value >= 0 && value <= 1)) {
      throw new RangeError(
        `evaluateServerHealth: ${key} must be between 0 and 1, got ${String(value)}`,
      );
    }
  }
  if (limits.degradedErrorRate > limits.unhealthyErrorRate) {
    throw new RangeError("evaluateServerHealth: degradedErrorRate must not exceed unhealthyErrorRate");
  }
  if (limits.degradedRejectionRatio > limits.unhealthyRejectionRatio) {
    throw new RangeError(
      "evaluateServerHealth: degradedRejectionRatio must not exceed unhealthyRejectionRatio",
    );
  }
  if (limits.unhealthyCacheHitRatio > limits.degradedCacheHitRatio) {
    throw new RangeError(
      "evaluateServerHealth: unhealthyCacheHitRatio must not exceed degradedCacheHitRatio",
    );
  }
  assertFinite("minUptimeMs", limits.minUptimeMs);
  if (limits.minUptimeMs < 0) {
    throw new RangeError("evaluateServerHealth: minUptimeMs must be non-negative");
  }
  if (typeof limits.clock !== "function") {
    throw new TypeError("evaluateServerHealth: clock must be a function");
  }
  return limits;
}

function ratio(part: number, total: number): number | null {
  return total === 0 ? null : part / total;
}

/** Classify a ratio where higher values are worse (error/rejection rates). */
function classifyHigherIsWorse(value: number | null, degraded: number, unhealthy: number): HealthStatus {
  if (value === null) return "ok";
  if (value >= unhealthy) return "unhealthy";
  if (value >= degraded) return "degraded";
  return "ok";
}

/** Classify a ratio where lower values are worse (cache hit ratio). */
function classifyLowerIsWorse(value: number | null, degraded: number, unhealthy: number): HealthStatus {
  if (value === null) return "ok";
  if (value < unhealthy) return "unhealthy";
  if (value < degraded) return "degraded";
  return "ok";
}

function formatRatio(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/**
 * Evaluate server health from raw counters.
 *
 * Signals without data (zero requests, lookups or checks) are treated as ok
 * so a quiet server is not penalised. Uptime below `minUptimeMs` reports
 * `degraded` while the server warms up. Invalid stats or limits throw.
 */
export function evaluateServerHealth(
  stats: ServerStats,
  limits: Partial<HealthLimits> = {},
): HealthSnapshot {
  validateStats(stats);
  const resolved = resolveLimits(limits);

  const checkedAtMs = resolved.clock();
  assertFinite("clock()", checkedAtMs);
  const uptimeMs = Math.max(0, checkedAtMs - stats.startedAtMs);

  const rpcErrorRate = ratio(stats.rpcErrors, stats.rpcRequests);
  const cacheHitRatio = ratio(stats.cacheHits, stats.cacheHits + stats.cacheMisses);
  const rateLimitRejectionRatio = ratio(stats.rateLimitRejections, stats.rateLimitChecks);

  const checks: Array<[HealthStatus, string]> = [
    [
      classifyHigherIsWorse(rpcErrorRate, resolved.degradedErrorRate, resolved.unhealthyErrorRate),
      `rpc error rate ${formatRatio(rpcErrorRate ?? 0)}`,
    ],
    [
      classifyLowerIsWorse(cacheHitRatio, resolved.degradedCacheHitRatio, resolved.unhealthyCacheHitRatio),
      `cache hit ratio ${formatRatio(cacheHitRatio ?? 0)}`,
    ],
    [
      classifyHigherIsWorse(
        rateLimitRejectionRatio,
        resolved.degradedRejectionRatio,
        resolved.unhealthyRejectionRatio,
      ),
      `rate-limit rejection ratio ${formatRatio(rateLimitRejectionRatio ?? 0)}`,
    ],
    [
      uptimeMs < resolved.minUptimeMs ? "degraded" : "ok",
      `uptime ${uptimeMs}ms below warm-up of ${resolved.minUptimeMs}ms`,
    ],
  ];

  let status: HealthStatus = "ok";
  const reasons: string[] = [];
  for (const [checkStatus, message] of checks) {
    if (checkStatus === "ok") continue;
    reasons.push(`${checkStatus}: ${message}`);
    if (SEVERITY[checkStatus] > SEVERITY[status]) status = checkStatus;
  }

  return {
    status,
    checkedAtMs,
    uptimeMs,
    rpcErrorRate,
    cacheHitRatio,
    rateLimitRejectionRatio,
    reasons,
  };
}
