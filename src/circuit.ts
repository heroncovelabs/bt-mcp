/**
 * Deterministic circuit breaker for guarding RPC calls.
 *
 * The breaker starts `closed` and counts consecutive failures. Reaching
 * `failureThreshold` trips it `open`, rejecting calls for `openDurationMs`.
 * After that cool-down it becomes `half_open` and admits a single probe call:
 * a success closes the circuit, a failure re-opens it for another full
 * cool-down. All time comes from an injectable millisecond clock, so identical
 * call sequences produce identical decisions when a fake clock is supplied.
 */

/** Observable circuit states. */
export type CircuitState = "closed" | "open" | "half_open";

/** Construction options for {@link RpcCircuitBreaker}. */
export interface RpcCircuitBreakerOptions {
  /** Consecutive failures that trip the circuit; a positive integer. */
  failureThreshold: number;
  /** Milliseconds the circuit stays open before probing; finite and >= 0. */
  openDurationMs: number;
  /** Millisecond clock used for cool-down accounting. Defaults to `Date.now`. */
  clock?: () => number;
}

/** Consecutive-failure circuit breaker with a single-probe half-open state. */
export class RpcCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly openDurationMs: number;
  private readonly clock: () => number;
  private current: CircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAtMs = 0;
  private probeInFlight = false;

  constructor(options: RpcCircuitBreakerOptions) {
    if (options === null || typeof options !== "object") {
      throw new TypeError("RpcCircuitBreaker: options must be an object");
    }
    const { failureThreshold, openDurationMs, clock = Date.now } = options;
    if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
      throw new RangeError(
        `RpcCircuitBreaker: failureThreshold must be a positive integer, got ${String(failureThreshold)}`,
      );
    }
    if (
      typeof openDurationMs !== "number" ||
      !Number.isFinite(openDurationMs) ||
      openDurationMs < 0
    ) {
      throw new RangeError(
        `RpcCircuitBreaker: openDurationMs must be a non-negative finite number, got ${String(openDurationMs)}`,
      );
    }
    if (typeof clock !== "function") {
      throw new TypeError("RpcCircuitBreaker: clock must be a function");
    }
    this.failureThreshold = failureThreshold;
    this.openDurationMs = openDurationMs;
    this.clock = clock;
  }

  /**
   * Whether a call may proceed now. In `half_open` only the first caller is
   * admitted as the probe; later callers are rejected until it is recorded.
   */
  canExecute(): boolean {
    switch (this.state()) {
      case "closed":
        return true;
      case "open":
        return false;
      case "half_open":
        if (this.probeInFlight) {
          return false;
        }
        this.probeInFlight = true;
        return true;
    }
  }

  /**
   * Record a successful call: closes the circuit and clears the failure count.
   * Late successes reported while open are ignored so the cool-down holds.
   */
  recordSuccess(): void {
    if (this.state() === "open") {
      return;
    }
    this.close();
  }

  /**
   * Record a failed call. Trips the circuit once the threshold is reached, and
   * re-opens it immediately when the half-open probe fails. Failures reported
   * while already open do not extend the cool-down.
   */
  recordFailure(): void {
    switch (this.state()) {
      case "closed":
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= this.failureThreshold) {
          this.open();
        }
        return;
      case "half_open":
        this.open();
        return;
      case "open":
        return;
    }
  }

  /** Current state, moving `open` to `half_open` once the cool-down elapses. */
  state(): CircuitState {
    if (
      this.current === "open" &&
      this.clock() - this.openedAtMs >= this.openDurationMs
    ) {
      this.current = "half_open";
      this.probeInFlight = false;
    }
    return this.current;
  }

  private open(): void {
    this.current = "open";
    this.openedAtMs = this.clock();
    this.probeInFlight = false;
  }

  private close(): void {
    this.current = "closed";
    this.consecutiveFailures = 0;
    this.probeInFlight = false;
  }
}
