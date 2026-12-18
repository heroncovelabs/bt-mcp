/**
 * Ordered pool of read-only Finney RPC endpoints with health tracking.
 *
 * Endpoints are kept in the order supplied; `select` returns the first one
 * that is not quarantined, so the primary is always preferred and later
 * entries serve as failovers. Reaching `failureThreshold` consecutive failures
 * quarantines an endpoint for `cooldownMs`, after which it becomes selectable
 * again with a fresh failure count. All time comes from an injectable
 * millisecond clock, so identical call sequences produce identical selections
 * when a fake clock is supplied.
 */

/** Construction options for {@link ReadOnlyEndpointPool}. */
export interface ReadOnlyEndpointPoolOptions {
  /** Ordered, unique `https:` or `wss:` endpoint URLs; at least one. */
  endpoints: readonly string[];
  /** Consecutive failures that quarantine an endpoint; a positive integer. */
  failureThreshold: number;
  /** Milliseconds an endpoint stays quarantined; finite and >= 0. */
  cooldownMs: number;
  /** Millisecond clock used for quarantine accounting. Defaults to `Date.now`. */
  clock?: () => number;
}

/** Point-in-time health of a single endpoint. */
export interface EndpointStatus {
  readonly endpoint: string;
  /** `false` while the endpoint is quarantined. */
  readonly healthy: boolean;
  /** Failures recorded since the last success or quarantine. */
  readonly consecutiveFailures: number;
  /** Clock time at which quarantine ends, or `null` when not quarantined. */
  readonly quarantinedUntilMs: number | null;
}

interface EndpointState {
  readonly endpoint: string;
  consecutiveFailures: number;
  quarantinedUntilMs: number | null;
}

const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(["https:", "wss:"]);

function validateEndpoint(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("ReadOnlyEndpointPool: endpoint must be a string");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`ReadOnlyEndpointPool: endpoint is not a valid URL: ${value}`);
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new TypeError(
      `ReadOnlyEndpointPool: endpoint must use https: or wss:, got ${url.protocol}`,
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new TypeError("ReadOnlyEndpointPool: endpoint must not embed credentials");
  }
  return value;
}

/** Ordered endpoint pool with cooldown quarantine and deterministic failover. */
export class ReadOnlyEndpointPool {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly clock: () => number;
  private readonly states: readonly EndpointState[];
  private readonly byEndpoint: ReadonlyMap<string, EndpointState>;

  constructor(options: ReadOnlyEndpointPoolOptions) {
    if (options === null || typeof options !== "object") {
      throw new TypeError("ReadOnlyEndpointPool: options must be an object");
    }
    const { endpoints, failureThreshold, cooldownMs, clock = Date.now } = options;
    if (!Array.isArray(endpoints) || endpoints.length === 0) {
      throw new RangeError("ReadOnlyEndpointPool: endpoints must be a non-empty array");
    }
    if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
      throw new RangeError(
        `ReadOnlyEndpointPool: failureThreshold must be a positive integer, got ${String(failureThreshold)}`,
      );
    }
    if (typeof cooldownMs !== "number" || !Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new RangeError(
        `ReadOnlyEndpointPool: cooldownMs must be a non-negative finite number, got ${String(cooldownMs)}`,
      );
    }
    if (typeof clock !== "function") {
      throw new TypeError("ReadOnlyEndpointPool: clock must be a function");
    }

    const byEndpoint = new Map<string, EndpointState>();
    const states = endpoints.map((raw: unknown) => {
      const endpoint = validateEndpoint(raw);
      if (byEndpoint.has(endpoint)) {
        throw new RangeError(`ReadOnlyEndpointPool: duplicate endpoint: ${endpoint}`);
      }
      const state: EndpointState = { endpoint, consecutiveFailures: 0, quarantinedUntilMs: null };
      byEndpoint.set(endpoint, state);
      return state;
    });

    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.clock = clock;
    this.states = states;
    this.byEndpoint = byEndpoint;
  }

  /** The first endpoint in configured order that is not quarantined, or `null`. */
  select(): string | null {
    const now = this.clock();
    const available = this.states.find((state) => !this.isQuarantined(state, now));
    return available === undefined ? null : available.endpoint;
  }

  /**
   * Record a successful call: clears the failure count. Late successes
   * reported while quarantined are ignored so the cooldown holds.
   */
  recordSuccess(endpoint: string): void {
    const state = this.lookup(endpoint);
    if (this.isQuarantined(state, this.clock())) {
      return;
    }
    state.consecutiveFailures = 0;
  }

  /**
   * Record a failed call. Quarantines the endpoint for `cooldownMs` once the
   * threshold is reached. Failures reported while quarantined do not extend
   * the cooldown.
   */
  recordFailure(endpoint: string): void {
    const state = this.lookup(endpoint);
    const now = this.clock();
    if (this.isQuarantined(state, now)) {
      return;
    }
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= this.failureThreshold) {
      state.consecutiveFailures = 0;
      state.quarantinedUntilMs = now + this.cooldownMs;
    }
  }

  /** Health snapshot of every endpoint in configured order. */
  status(): EndpointStatus[] {
    const now = this.clock();
    return this.states.map((state) => {
      const quarantined = this.isQuarantined(state, now);
      return {
        endpoint: state.endpoint,
        healthy: !quarantined,
        consecutiveFailures: state.consecutiveFailures,
        quarantinedUntilMs: quarantined ? state.quarantinedUntilMs : null,
      };
    });
  }

  private isQuarantined(state: EndpointState, now: number): boolean {
    if (state.quarantinedUntilMs === null) {
      return false;
    }
    if (now >= state.quarantinedUntilMs) {
      state.quarantinedUntilMs = null;
      return false;
    }
    return true;
  }

  private lookup(endpoint: string): EndpointState {
    const state = this.byEndpoint.get(endpoint);
    if (state === undefined) {
      throw new RangeError(`ReadOnlyEndpointPool: unknown endpoint: ${endpoint}`);
    }
    return state;
  }
}
