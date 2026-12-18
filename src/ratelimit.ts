/**
 * Deterministic per-key token-bucket rate limiting.
 *
 * Each key owns an independent bucket that starts full (`capacity` tokens) and
 * refills continuously at `refillPerSecond` tokens per second. All time comes
 * from an injectable clock expressed in milliseconds, so identical call
 * sequences produce identical decisions when a fake clock is supplied.
 */

/** Construction options for {@link TokenBucketLimiter}. */
export interface TokenBucketLimiterOptions {
  /** Maximum tokens a bucket can hold; buckets start full. */
  capacity: number;
  /** Tokens added per second; may be fractional, must be finite and >= 0. */
  refillPerSecond: number;
  /** Millisecond clock used for refill accounting. Defaults to `Date.now`. */
  clock?: () => number;
}

/** Outcome of a token-bucket rate-limit check. */
export interface RateLimitDecision {
  /** Whether the requested cost was consumed from the bucket. */
  allowed: boolean;
  /** Whole tokens left in the bucket after this decision. */
  remaining: number;
  /** Milliseconds until the request could succeed; 0 when allowed. */
  retryAfterMs: number;
}

interface BucketState {
  tokens: number;
  updatedAtMs: number;
}

/** Guards against floating-point dust when refill math lands on a boundary. */
const EPSILON = 1e-9;

function assertNonNegativeInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(
      `TokenBucketLimiter: ${name} must be a non-negative integer, got ${String(value)}`,
    );
  }
}

function assertNonNegativeFinite(name: string, value: number): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(
      `TokenBucketLimiter: ${name} must be a non-negative finite number, got ${String(value)}`,
    );
  }
}

/**
 * Per-key token-bucket limiter.
 *
 * `allow` consumes `cost` tokens when available and reports how many whole
 * tokens remain. When the bucket is short, `retryAfterMs` is the time until the
 * requested cost could be satisfied, rounded up to the next millisecond. A
 * request that can never be satisfied (cost above `capacity`, or no refill)
 * reports `Number.POSITIVE_INFINITY`.
 */
export class TokenBucketLimiter {
  private readonly capacity: number;
  private readonly refillPerSecond: number;
  private readonly clock: () => number;
  private readonly buckets = new Map<string, BucketState>();

  constructor(options: TokenBucketLimiterOptions) {
    if (options === null || typeof options !== "object") {
      throw new TypeError("TokenBucketLimiter: options must be an object");
    }
    const { capacity, refillPerSecond, clock = Date.now } = options;
    assertNonNegativeInteger("capacity", capacity);
    assertNonNegativeFinite("refillPerSecond", refillPerSecond);
    if (typeof clock !== "function") {
      throw new TypeError("TokenBucketLimiter: clock must be a function");
    }
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
    this.clock = clock;
  }

  /**
   * Attempt to consume `cost` tokens from the bucket for `key`.
   *
   * The bucket is refilled for elapsed time before the decision. Denied
   * requests consume nothing.
   */
  allow(key: string, cost = 1): RateLimitDecision {
    assertNonNegativeInteger("cost", cost);

    const bucket = this.refill(key, this.clock());

    if (bucket.tokens + EPSILON >= cost) {
      bucket.tokens = Math.max(0, bucket.tokens - cost);
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens + EPSILON),
        retryAfterMs: 0,
      };
    }

    const missing = cost - bucket.tokens;
    const retryAfterMs =
      cost > this.capacity || this.refillPerSecond === 0
        ? Number.POSITIVE_INFINITY
        : Math.ceil((missing / this.refillPerSecond) * 1000);

    return {
      allowed: false,
      remaining: Math.floor(bucket.tokens + EPSILON),
      retryAfterMs,
    };
  }

  /**
   * Restore buckets to full capacity. With `key`, only that bucket is reset;
   * without it, every bucket is cleared.
   */
  reset(key?: string): void {
    if (key === undefined) {
      this.buckets.clear();
      return;
    }
    this.buckets.delete(key);
  }

  /** Refill the bucket for `key` up to `nowMs` and return its live state. */
  private refill(key: string, nowMs: number): BucketState {
    const existing = this.buckets.get(key);
    if (existing === undefined) {
      const created: BucketState = { tokens: this.capacity, updatedAtMs: nowMs };
      this.buckets.set(key, created);
      return created;
    }

    const elapsedMs = nowMs - existing.updatedAtMs;
    if (elapsedMs > 0) {
      const refilled =
        existing.tokens + (elapsedMs / 1000) * this.refillPerSecond;
      existing.tokens =
        refilled >= this.capacity - EPSILON
          ? this.capacity
          : Math.min(this.capacity, refilled);
      existing.updatedAtMs = nowMs;
    }
    return existing;
  }
}