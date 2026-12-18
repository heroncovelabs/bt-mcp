/**
 * Read-only JSON-RPC HTTP client for the Bittensor Finney chain.
 *
 * Every call is checked against an explicit method allowlist before any network
 * activity; anything not listed, and anything that looks like a submit, author
 * or extrinsic method, is rejected fail-closed. Requests try each endpoint in
 * order with a per-attempt timeout and fail over on transport-level errors.
 * `fetch` is injectable so the client has no runtime dependencies and can be
 * tested deterministically.
 */

/** Minimal subset of the WHATWG `fetch` API used by the client. */
export type FetchLike = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Read-only Substrate/Subtensor RPC methods permitted by default. */
export const DEFAULT_READ_METHODS: readonly string[] = Object.freeze([
  "chain_getBlock",
  "chain_getBlockHash",
  "chain_getFinalizedHead",
  "chain_getHeader",
  "rpc_methods",
  "state_call",
  "state_getKeysPaged",
  "state_getMetadata",
  "state_getRuntimeVersion",
  "state_getStorage",
  "system_chain",
  "system_health",
  "system_properties",
  "system_version",
]);

/** Write-capable method shapes that may never be allowlisted. */
const FORBIDDEN_METHOD_PATTERN = /^author_|submit|extrinsic/i;

export const DEFAULT_TIMEOUT_MS = 10_000;

export interface FinneyHttpClientOptions {
  /** HTTP(S) JSON-RPC endpoints, tried in order. */
  endpoints: readonly string[];
  /** Per-endpoint attempt deadline in milliseconds. */
  timeoutMs?: number;
  /** Allowed methods; defaults to {@link DEFAULT_READ_METHODS}. */
  allowedMethods?: readonly string[];
  /** Fetch implementation; defaults to `globalThis.fetch`. */
  fetch?: FetchLike;
}

/** Raised before any network activity when a method is not allowlisted. */
export class FinneyMethodNotAllowedError extends Error {
  readonly method: string;

  constructor(method: string) {
    super(`finney: method "${method}" is not allowed by the read-only client`);
    this.name = "FinneyMethodNotAllowedError";
    this.method = method;
  }
}

/** Raised when a node answers with a JSON-RPC error object. */
export class FinneyRpcError extends Error {
  readonly code: number;
  readonly endpoint: string;

  constructor(endpoint: string, code: number, message: string) {
    super(`finney: ${endpoint} returned RPC error ${code}: ${message}`);
    this.name = "FinneyRpcError";
    this.code = code;
    this.endpoint = endpoint;
  }
}

/** One failed transport attempt against a single endpoint. */
export interface EndpointFailure {
  endpoint: string;
  reason: string;
}

/** Raised when every endpoint failed at the transport level. */
export class FinneyTransportError extends Error {
  readonly failures: readonly EndpointFailure[];

  constructor(failures: readonly EndpointFailure[]) {
    const detail = failures.map((f) => `${f.endpoint}: ${f.reason}`).join("; ");
    super(`finney: all ${failures.length} endpoint(s) failed (${detail})`);
    this.name = "FinneyTransportError";
    this.failures = failures;
  }
}

/** Returns true when `method` is a write-capable shape that is never allowed. */
export function isForbiddenMethod(method: string): boolean {
  return FORBIDDEN_METHOD_PATTERN.test(method);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validateEndpoint(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new TypeError(`finney: invalid endpoint URL "${endpoint}"`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError(`finney: endpoint must use http or https, got "${endpoint}"`);
  }
  return endpoint;
}

export class FinneyHttpClient {
  private readonly endpoints: readonly string[];
  private readonly timeoutMs: number;
  private readonly allowedMethods: ReadonlySet<string>;
  private readonly fetchImpl: FetchLike;
  private nextId = 1;

  constructor(options: FinneyHttpClientOptions) {
    if (!Array.isArray(options.endpoints) || options.endpoints.length === 0) {
      throw new RangeError("finney: at least one endpoint is required");
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(`finney: timeoutMs must be a finite number > 0, got ${String(timeoutMs)}`);
    }
    const allowed = options.allowedMethods ?? DEFAULT_READ_METHODS;
    const forbidden = allowed.filter(isForbiddenMethod);
    if (forbidden.length > 0) {
      throw new RangeError(`finney: write-capable methods cannot be allowed: ${forbidden.join(", ")}`);
    }
    const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike | undefined);
    if (typeof fetchImpl !== "function") {
      throw new TypeError("finney: no fetch implementation available");
    }

    this.endpoints = options.endpoints.map(validateEndpoint);
    this.timeoutMs = timeoutMs;
    this.allowedMethods = new Set(allowed);
    this.fetchImpl = fetchImpl;
  }

  /** Whether `method` would be accepted by {@link request}. */
  isAllowed(method: string): boolean {
    return this.allowedMethods.has(method) && !isForbiddenMethod(method);
  }

  /**
   * Call a read-only JSON-RPC method and resolve with its `result`.
   *
   * Transport failures (network errors, timeouts, non-2xx statuses, malformed
   * responses) fail over to the next endpoint. A JSON-RPC error object is a
   * definitive answer and is raised as {@link FinneyRpcError} without failover.
   */
  async request<T = unknown>(method: string, params: readonly unknown[] = []): Promise<T> {
    if (!this.isAllowed(method)) {
      throw new FinneyMethodNotAllowedError(method);
    }

    const id = this.nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const failures: EndpointFailure[] = [];

    for (const endpoint of this.endpoints) {
      let payload: unknown;
      try {
        payload = await this.post(endpoint, body);
      } catch (error) {
        failures.push({ endpoint, reason: errorMessage(error) });
        continue;
      }

      if (!isObject(payload) || payload.jsonrpc !== "2.0" || payload.id !== id) {
        failures.push({ endpoint, reason: "malformed JSON-RPC response" });
        continue;
      }
      if (isObject(payload.error)) {
        const { code, message } = payload.error;
        throw new FinneyRpcError(
          endpoint,
          typeof code === "number" ? code : 0,
          typeof message === "string" ? message : "unknown error",
        );
      }
      if (!("result" in payload)) {
        failures.push({ endpoint, reason: "response has neither result nor error" });
        continue;
      }
      return payload.result as T;
    }

    throw new FinneyTransportError(failures);
  }

  private async post(endpoint: string, body: string): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
    });

    try {
      const attempt = (async () => {
        const response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body,
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        return response.json();
      })();
      // Late rejections from an abandoned attempt must not surface as unhandled.
      attempt.catch(() => undefined);
      return await Promise.race([attempt, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}
