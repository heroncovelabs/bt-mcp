/**
 * Map arbitrary failures to canonical JSON-RPC 2.0 error responses.
 *
 * Timeouts, rate limits, guard denials, validation failures, and upstream RPC
 * errors each get a stable error code. Every message is scrubbed of URL
 * credentials and secret-looking values before it leaves the process. This
 * module never throws and has no runtime dependencies.
 */

import { INTERNAL_ERROR, INVALID_PARAMS } from "./rpc.js";

/** Server-defined codes, taken from the JSON-RPC -32000..-32099 range. */
export const TIMEOUT_ERROR = -32001;
export const UPSTREAM_ERROR = -32002;
export const GUARD_DENIED = -32003;
export const RATE_LIMITED = -32005;
export const VALIDATION_ERROR = INVALID_PARAMS;

export type ErrorKind =
  | "timeout"
  | "rate_limited"
  | "guard_denied"
  | "validation"
  | "upstream"
  | "internal";

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data: { kind: ErrorKind; retryAfterMs?: number };
  };
}

const LABELS: Record<ErrorKind, string> = {
  timeout: "Request timed out",
  rate_limited: "Rate limit exceeded",
  guard_denied: "Request denied by guard",
  validation: "Invalid params",
  upstream: "Upstream error",
  internal: "Internal error",
};

const TIMEOUT_NAMES = new Set(["TimeoutError"]);
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"]);
const TIMEOUT_HTTP_STATUSES = new Set([408, 504]);
const VALIDATION_NAMES = new Set(["ValidationError", "InvalidCursorError"]);

const SECRET_KEYS =
  "api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|pwd|auth|authorization|key|signature|sig";

const REDACTED = "[REDACTED]";

const REDACTIONS: ReadonlyArray<[RegExp, string]> = [
  // scheme://user:pass@host -> scheme://[REDACTED]@host
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${REDACTED}@`],
  // Authorization: Bearer abc / Basic abc
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`],
  // ?api_key=abc, token: abc, "password": "abc"
  [
    new RegExp(`(["']?\\b(?:${SECRET_KEYS})\\b["']?\\s*[=:]\\s*["']?)[^\\s&"',;}]+`, "gi"),
    `$1${REDACTED}`,
  ],
];

type Classified = { kind: ErrorKind; code: number; retryAfterMs?: number };

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function readProperty(value: unknown, key: string): unknown {
  return isObject(value) ? value[key] : undefined;
}

function isValidId(value: unknown): value is JsonRpcErrorResponse["id"] {
  return value === null || typeof value === "string" || typeof value === "number";
}

function httpStatusOf(err: unknown): number | undefined {
  const status = readProperty(err, "status") ?? readProperty(err, "statusCode");
  return typeof status === "number" && Number.isInteger(status) ? status : undefined;
}

/** The JSON-RPC error object carried by `err`, either directly or as `err.error`. */
function rpcErrorOf(err: unknown): { code: number; message: unknown } | undefined {
  for (const candidate of [err, readProperty(err, "error")]) {
    const code = readProperty(candidate, "code");
    if (typeof code === "number" && Number.isInteger(code)) {
      return { code, message: readProperty(candidate, "message") };
    }
  }
  return undefined;
}

/** True for a denied `GuardDecision` or `RateLimitDecision`. */
function isDeniedDecision(err: unknown): boolean {
  return readProperty(err, "allowed") === false;
}

function isRateLimit(err: unknown, name: unknown, status: number | undefined): boolean {
  if (name === "RateLimitError" || status === 429) {
    return true;
  }
  // RateLimitDecision carries retryAfterMs; CallGuard reports remainingCalls: 0 only for rate limits.
  return (
    isDeniedDecision(err) &&
    (typeof readProperty(err, "retryAfterMs") === "number" ||
      readProperty(err, "remainingCalls") === 0)
  );
}

function isTimeout(name: unknown, code: unknown, status: number | undefined): boolean {
  return (
    (typeof name === "string" && TIMEOUT_NAMES.has(name)) ||
    (typeof code === "string" && TIMEOUT_CODES.has(code)) ||
    (status !== undefined && TIMEOUT_HTTP_STATUSES.has(status))
  );
}

function classify(err: unknown): Classified {
  const name = readProperty(err, "name");
  const status = httpStatusOf(err);

  if (isRateLimit(err, name, status)) {
    const retryAfterMs = readProperty(err, "retryAfterMs");
    return typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
      ? { kind: "rate_limited", code: RATE_LIMITED, retryAfterMs: Math.ceil(retryAfterMs) }
      : { kind: "rate_limited", code: RATE_LIMITED };
  }
  if (isTimeout(name, readProperty(err, "code"), status)) {
    return { kind: "timeout", code: TIMEOUT_ERROR };
  }
  if (name === "GuardDeniedError" || isDeniedDecision(err)) {
    return { kind: "guard_denied", code: GUARD_DENIED };
  }
  if (typeof name === "string" && VALIDATION_NAMES.has(name)) {
    return { kind: "validation", code: VALIDATION_ERROR };
  }
  const rpcError = rpcErrorOf(err);
  if (rpcError !== undefined) {
    return { kind: "upstream", code: rpcError.code };
  }
  if (status !== undefined && status >= 500) {
    return { kind: "upstream", code: UPSTREAM_ERROR };
  }
  return { kind: "internal", code: INTERNAL_ERROR };
}

/** Human-readable detail from an error, rejection reason, or thrown string. */
function detailOf(err: unknown): string {
  if (typeof err === "string") {
    return err;
  }
  for (const value of [
    readProperty(err, "message"),
    readProperty(err, "reason"),
    readProperty(readProperty(err, "error"), "message"),
  ]) {
    if (typeof value === "string" && value.trim() !== "") {
      return value;
    }
  }
  return "";
}

/** Remove URL credentials, auth headers, and secret-looking key/value pairs. */
export function redactSecrets(text: string): string {
  return REDACTIONS.reduce((acc, [pattern, replacement]) => acc.replace(pattern, replacement), text);
}

/**
 * Convert any thrown value or denial into a JSON-RPC 2.0 error response.
 *
 * Codes: -32001 timeout, -32005 rate limited, -32003 guard denied, -32602
 * validation, upstream JSON-RPC codes passed through (-32002 for upstream HTTP
 * 5xx without one), and -32603 for anything else. An invalid or missing
 * `requestId` becomes `null`.
 */
export function mapToJsonRpcError(err: unknown, requestId?: unknown): JsonRpcErrorResponse {
  const { kind, code, retryAfterMs } = classify(err);
  const detail = redactSecrets(detailOf(err).trim());
  const message = detail === "" ? LABELS[kind] : `${LABELS[kind]}: ${detail}`;

  return {
    jsonrpc: "2.0",
    id: isValidId(requestId) ? requestId : null,
    error: {
      code,
      message,
      data: retryAfterMs === undefined ? { kind } : { kind, retryAfterMs },
    },
  };
}
