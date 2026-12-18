/**
 * Bounded TTL cache for read-only Finney RPC responses with single-flight
 * request deduplication.
 *
 * Responses are keyed by method name plus the canonical JSON of their params,
 * so `{a, b}` and `{b, a}` share an entry. Storage is a {@link TtlLruCache},
 * which bounds memory and expires entries against an injectable clock. While a
 * fetch for a key is pending, concurrent callers for the same key join that
 * fetch instead of issuing another request. Failed fetches are never cached,
 * and a fetch that settles after its key was invalidated or the cache cleared
 * does not repopulate the cache.
 */

import { TtlLruCache, type TtlLruCacheStats } from "./cache.js";
import { canonicalStringify } from "./json_canonical.js";

/** Construction options for {@link RpcResponseCache}. */
export interface RpcResponseCacheOptions {
  /** Maximum number of cached responses; must be a positive integer. */
  maxEntries: number;
  /** TTL applied when a call does not supply one; positive, may be Infinity. */
  defaultTtlMs: number;
  /** Millisecond clock used for expiry. Defaults to `Date.now`. */
  clock?: () => number;
}

/** Counters reported by {@link RpcResponseCache.stats}. */
export interface RpcResponseCacheStats extends TtlLruCacheStats {
  /** Calls that joined an already pending fetch instead of starting one. */
  deduplicated: number;
  /** Fetches currently pending. */
  inFlight: number;
}

/** Fetches a fresh RPC response when the cache cannot answer. */
export type RpcFetcher<T> = () => T | Promise<T>;

/** Build the cache key for `method` called with `params`. */
export function rpcCacheKey(method: string, params: unknown = []): string {
  if (typeof method !== "string" || method.length === 0) {
    throw new TypeError("RpcResponseCache: method must be a non-empty string");
  }
  return `${method}:${canonicalStringify(params)}`;
}

/** TTL + LRU response cache that collapses concurrent identical requests. */
export class RpcResponseCache {
  // Values are boxed so that a cached `undefined` is distinguishable from a miss.
  private readonly cache: TtlLruCache<{ value: unknown }>;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private deduplicated = 0;

  constructor(options: RpcResponseCacheOptions) {
    this.cache = new TtlLruCache(options);
  }

  /**
   * Return the cached response for `method`/`params`, joining a pending fetch
   * for the same key if there is one, and otherwise calling `fetcher` and
   * caching its result for `ttlMs` (default `defaultTtlMs`). Invalid arguments
   * throw synchronously; fetcher failures reject the returned promise.
   */
  getOrFetch<T>(
    method: string,
    params: unknown,
    fetcher: RpcFetcher<T>,
    ttlMs?: number,
  ): Promise<T> {
    const key = rpcCacheKey(method, params);
    if (ttlMs !== undefined && !(ttlMs > 0)) {
      throw new RangeError(
        `RpcResponseCache: ttlMs must be a positive number of milliseconds, got ${String(ttlMs)}`,
      );
    }
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      return Promise.resolve(cached.value as T);
    }
    const pending = this.inFlight.get(key);
    if (pending !== undefined) {
      this.deduplicated += 1;
      return pending as Promise<T>;
    }

    let response: Promise<T>;
    try {
      response = Promise.resolve(fetcher());
    } catch (error) {
      response = Promise.reject(error);
    }
    // The callbacks below always run asynchronously, after `flight` is assigned.
    const flight: Promise<T> = response
      .then((value) => {
        if (this.inFlight.get(key) === flight) {
          this.cache.set(key, { value }, ttlMs);
        }
        return value;
      })
      .finally(() => {
        if (this.inFlight.get(key) === flight) {
          this.inFlight.delete(key);
        }
      });
    this.inFlight.set(key, flight);
    return flight;
  }

  /**
   * Drop the cached response for `method`/`params` and detach any pending
   * fetch so its result is not cached. Returns whether anything was removed.
   */
  invalidate(method: string, params: unknown = []): boolean {
    const key = rpcCacheKey(method, params);
    const removedPending = this.inFlight.delete(key);
    const removedCached = this.cache.delete(key);
    return removedCached || removedPending;
  }

  /** Drop every cached response and detach every pending fetch. */
  clear(): void {
    this.inFlight.clear();
    this.cache.clear();
  }

  /** Report cache counters plus deduplication and pending-fetch counts. */
  stats(): RpcResponseCacheStats {
    return {
      ...this.cache.stats(),
      deduplicated: this.deduplicated,
      inFlight: this.inFlight.size,
    };
  }
}
