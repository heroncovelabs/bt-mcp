/**
 * Deterministic bounded exponential backoff for read-only calls.
 *
 * Only transient RPC/network failures are retried. Permission, guard and
 * validation failures are surfaced immediately. Sleeping and randomness are
 * injectable, so identical inputs produce identical schedules in tests.
 */

/** Backoff schedule options shared by {@link computeBackoffDelayMs} and {@link withReadOnlyRetry}. */
export interface BackoffOptions {
  /** Delay before the first retry in milliseconds. Defaults to 100. */
  baseDelayMs?: number;
  /** Upper bound for any single delay in milliseconds. Defaults to 5_000. */
  maxDelayMs?: number;
  /** Growth factor applied per retry; must be >= 1. Defaults to 2. */
  factor?: number;
  /** Fraction of the delay that may be randomly removed, in [0, 1]. Defaults to 0. */
  jitter?: number;
  /** Random source returning values in [0, 1). Defaults to `Math.random`. */
  rng?: () => number;
}

/** Options for {@link withReadOnlyRetry}. */
export interface RetryOptions extends BackoffOptions {
  /** Total attempts including the first call; must be >= 1. Defaults to 3. */
  maxAttempts?: number;
  /** Waits the given number of milliseconds. Defaults to a `setTimeout` sleep. */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_BASE_DELAY_MS = 100;
const DEFAULT_MAX_DELAY_MS = 5_000;
const DEFAULT_FACTOR = 2;
const DEFAULT_JITTER = 0;
const DEFAULT_MAX_ATTEMPTS = 3;

/** Node/undici error codes for connection-level failures worth retrying. */
const TRANSIENT_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** HTTP statuses indicating a temporary upstream condition. */
const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);

/** Error names that must never be retried. */
const PERMANENT_ERROR_NAMES: ReadonlySet<string> = new Set([
  "PermissionError",
  "GuardError",
  "ValidationError",
  "ConfigError",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "AbortError",
]);

/** JSON-RPC codes for malformed or invalid requests (parse, request, method, params). */
const PERMANENT_RPC_CODES: ReadonlySet<number> = new Set([-32700, -32600, -32601, -32602]);

/** JSON-RPC implementation-defined server error range, used for upstream unavailability. */
const RPC_SERVER_ERROR_MIN = -32099;
const RPC_SERVER_ERROR_MAX = -32000;

function assertFiniteAtLeast(name: string, value: number, min: number): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new RangeError(`retry: ${name} must be a finite number >= ${min}, got ${String(value)}`);
  }
}

function assertIntegerAtLeast(name: string, value: number, min: number): void {
  if (!Number.isInteger(value) || value < min) {
    throw new RangeError(`retry: ${name} must be an integer >= ${min}, got ${String(value)}`);
  }
}

function readProperty(error: unknown, key: string): unknown {
  return error !== null && typeof error === "object" ? (error as Record<string, unknown>)[key] : undefined;
}

function httpStatusOf(error: unknown): number | undefined {
  const status = readProperty(error, "status") ?? readProperty(error, "statusCode");
  return typeof status === "number" ? status : undefined;
}

/**
 * Whether `error` is a transient RPC/network failure that is safe to retry.
 *
 * Permission, guard and validation failures (by error name, HTTP 4xx other
 * than 408/429, or JSON-RPC request/params codes) are never transient. Errors
 * that match no known transient signal are treated as permanent.
 */
export function isTransientError(error: unknown): boolean {
  const name = readProperty(error, "name");
  if (typeof name === "string" && PERMANENT_ERROR_NAMES.has(name)) {
    return false;
  }
  if (readProperty(error, "transient") === true) {
    return true;
  }

  const code = readProperty(error, "code");
  if (typeof code === "string" && TRANSIENT_ERROR_CODES.has(code)) {
    return true;
  }
  if (typeof code === "number") {
    if (PERMANENT_RPC_CODES.has(code)) {
      return false;
    }
    if (code >= RPC_SERVER_ERROR_MIN && code <= RPC_SERVER_ERROR_MAX) {
      return true;
    }
  }

  const status = httpStatusOf(error);
  if (status !== undefined) {
    return TRANSIENT_HTTP_STATUSES.has(status);
  }
  return name === "TimeoutError";
}

/**
 * Delay in milliseconds before retry number `attempt` (1-based).
 *
 * The un-jittered delay is `baseDelayMs * factor ** (attempt - 1)`, capped at
 * `maxDelayMs`. Jitter then removes up to `jitter` of that delay using `rng`,
 * so the result is always an integer in `[capped * (1 - jitter), capped]`.
 */
export function computeBackoffDelayMs(attempt: number, options: BackoffOptions = {}): number {
  const {
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    factor = DEFAULT_FACTOR,
    jitter = DEFAULT_JITTER,
    rng = Math.random,
  } = options;
  assertIntegerAtLeast("attempt", attempt, 1);
  assertFiniteAtLeast("baseDelayMs", baseDelayMs, 0);
  assertFiniteAtLeast("maxDelayMs", maxDelayMs, 0);
  assertFiniteAtLeast("factor", factor, 1);
  if (typeof jitter !== "number" || !(jitter >= 0 && jitter <= 1)) {
    throw new RangeError(`retry: jitter must be a number in [0, 1], got ${String(jitter)}`);
  }

  const capped = Math.min(maxDelayMs, baseDelayMs * factor ** (attempt - 1));
  if (jitter === 0) {
    return Math.floor(capped);
  }
  const sample = Math.min(Math.max(rng(), 0), 1);
  return Math.floor(capped * (1 - jitter * sample));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run a read-only operation, retrying transient failures with bounded backoff.
 *
 * `fn` is invoked at most `maxAttempts` times. Non-transient errors and the
 * error from the final attempt are rethrown unchanged.
 */
export async function withReadOnlyRetry<T>(
  fn: () => Promise<T> | T,
  options: RetryOptions = {},
): Promise<T> {
  const { maxAttempts = DEFAULT_MAX_ATTEMPTS, sleep = defaultSleep, ...backoff } = options;
  assertIntegerAtLeast("maxAttempts", maxAttempts, 1);
  // Validate the schedule up front so bad options fail before the first call.
  computeBackoffDelayMs(1, { ...backoff, rng: () => 0 });

  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxAttempts || !isTransientError(error)) {
        throw error;
      }
      await sleep(computeBackoffDelayMs(attempt, backoff));
    }
  }
}
