/**
 * Deterministic in-memory cache combining per-entry TTL expiry with strict
 * least-recently-used eviction.
 *
 * Recency is tracked by `Map` insertion order: every successful `get` and every
 * `set` moves the key to the most-recently-used end, and capacity eviction
 * always removes the key at the least-recently-used end. All time comes from an
 * injectable millisecond clock, so identical call sequences produce identical
 * results when a fake clock is supplied.
 */

/** Construction options for {@link TtlLruCache}. */
export interface TtlLruCacheOptions {
  /** Maximum number of entries held at once; must be a positive integer. */
  maxEntries: number;
  /** TTL applied when `set` is called without one; positive, may be Infinity. */
  defaultTtlMs: number;
  /** Millisecond clock used for expiry. Defaults to `Date.now`. */
  clock?: () => number;
}

/** Counters and current size reported by {@link TtlLruCache.stats}. */
export interface TtlLruCacheStats {
  /** `get` calls that returned a live entry. */
  hits: number;
  /** `get` calls for absent or expired keys. */
  misses: number;
  /** Entries removed to make room for a new key at capacity. */
  evictions: number;
  /** Live (unexpired) entries currently held. */
  size: number;
}

interface CacheEntry<V> {
  value: V;
  expiresAtMs: number;
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(
      `TtlLruCache: ${name} must be a positive integer, got ${String(value)}`,
    );
  }
}

function assertPositiveTtl(name: string, value: number): void {
  if (typeof value !== "number" || Number.isNaN(value) || value <= 0) {
    throw new RangeError(
      `TtlLruCache: ${name} must be a positive number of milliseconds, got ${String(value)}`,
    );
  }
}

/**
 * TTL-aware LRU cache keyed by string.
 *
 * An entry expires once the clock reaches `setTime + ttlMs`; expired entries
 * are dropped lazily on access and never count as hits or evictions. Counters
 * persist across `clear()`.
 */
export class TtlLruCache<V> {
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;
  private readonly clock: () => number;
  private readonly entries = new Map<string, CacheEntry<V>>();
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(options: TtlLruCacheOptions) {
    if (options === null || typeof options !== "object") {
      throw new TypeError("TtlLruCache: options must be an object");
    }
    const { maxEntries, defaultTtlMs, clock = Date.now } = options;
    assertPositiveInteger("maxEntries", maxEntries);
    assertPositiveTtl("defaultTtlMs", defaultTtlMs);
    if (typeof clock !== "function") {
      throw new TypeError("TtlLruCache: clock must be a function");
    }
    this.maxEntries = maxEntries;
    this.defaultTtlMs = defaultTtlMs;
    this.clock = clock;
  }

  /** Return the live value for `key` and mark it most recently used. */
  get(key: string): V | undefined {
    const entry = this.liveEntry(key, this.clock());
    if (entry === undefined) {
      this.misses += 1;
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  /**
   * Store `value` under `key` for `ttlMs` (default `defaultTtlMs`) and mark it
   * most recently used. Inserting a new key at capacity first drops expired
   * entries and, if still full, evicts the least recently used live entry.
   */
  set(key: string, value: V, ttlMs: number = this.defaultTtlMs): void {
    assertPositiveTtl("ttlMs", ttlMs);
    const nowMs = this.clock();

    if (!this.entries.delete(key) && this.entries.size >= this.maxEntries) {
      this.pruneExpired(nowMs);
      if (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value as string;
        this.entries.delete(oldestKey);
        this.evictions += 1;
      }
    }
    this.entries.set(key, { value, expiresAtMs: nowMs + ttlMs });
  }

  /** Remove `key`; returns whether a live entry was removed. */
  delete(key: string): boolean {
    const live = this.liveEntry(key, this.clock()) !== undefined;
    this.entries.delete(key);
    return live;
  }

  /** Remove every entry. Hit, miss and eviction counters are preserved. */
  clear(): void {
    this.entries.clear();
  }

  /** Report counters and the number of live entries, dropping expired ones. */
  stats(): TtlLruCacheStats {
    this.pruneExpired(this.clock());
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      size: this.entries.size,
    };
  }

  /** Return the entry for `key` if unexpired at `nowMs`, dropping it otherwise. */
  private liveEntry(key: string, nowMs: number): CacheEntry<V> | undefined {
    const entry = this.entries.get(key);
    if (entry !== undefined && nowMs >= entry.expiresAtMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  /** Drop every entry that has expired at `nowMs`. */
  private pruneExpired(nowMs: number): void {
    for (const [key, entry] of this.entries) {
      if (nowMs >= entry.expiresAtMs) {
        this.entries.delete(key);
      }
    }
  }
}
