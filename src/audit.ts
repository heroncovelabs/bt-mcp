/**
 * Structured, secret-free audit records for tool calls.
 *
 * `createAuditEntry` snapshots a tool call into a plain JSON value: arguments
 * are deep-copied with sensitive fields redacted, and any raw private key that
 * would otherwise reach the log is rejected with an error. `formatAuditJsonl`
 * serialises entries as JSON Lines with a fixed field order. Inputs are never
 * mutated, and identical inputs always produce identical output.
 */

/** Placeholder written in place of a sensitive value. */
export const REDACTED = "[REDACTED]";

/** Words that mark an argument name as sensitive (matched per word, case-insensitively). */
const SENSITIVE_WORDS: ReadonlySet<string> = new Set([
  "authorization",
  "key",
  "mnemonic",
  "password",
  "secret",
  "seed",
  "token",
]);

/** Hex-encoded 32-byte seed or 64-byte secret key, with optional `0x` prefix. */
const RAW_PRIVATE_KEY_PATTERN = /^(?:0x)?(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{128})$/;

/** JSON-compatible value produced by argument sanitisation. */
export type AuditValue =
  | string
  | number
  | boolean
  | null
  | AuditValue[]
  | { [key: string]: AuditValue };

/** Input describing one tool call. */
export interface AuditEntryInput {
  /** Call start time in epoch milliseconds. */
  timestamp: number;
  toolName: string;
  args: unknown;
  allowed: boolean;
  durationMs: number;
  errorCode?: number | string;
}

/** One redacted audit record. */
export interface AuditEntry {
  /** Call start time as an ISO-8601 UTC string. */
  timestamp: string;
  toolName: string;
  args: AuditValue;
  allowed: boolean;
  durationMs: number;
  errorCode?: number | string;
}

/**
 * Whether an argument name is sensitive. Names are split into words on
 * camelCase, `_`, `-` and other separators, so `privateKey`, `API_TOKEN` and
 * `x-api-key` are sensitive while `hotkey` (a public SS58 address) is not.
 */
export function isSensitiveKey(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return words.some(
    (word) => SENSITIVE_WORDS.has(word) || SENSITIVE_WORDS.has(word.replace(/s$/, "")),
  );
}

/** Whether a string looks like a raw hex-encoded private key. */
export function isRawPrivateKey(value: string): boolean {
  return RAW_PRIVATE_KEY_PATTERN.test(value.trim());
}

function sanitize(value: unknown, path: string, ancestors: object[]): AuditValue | undefined {
  switch (typeof value) {
    case "string":
      if (isRawPrivateKey(value)) {
        throw new Error(`audit: raw private key in ${path}; refusing to log it`);
      }
      return value;
    case "number":
      return Number.isFinite(value) ? value : null;
    case "boolean":
      return value;
    case "bigint":
      return value.toString();
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
  }
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString();

  const obj = value as object;
  if (ancestors.includes(obj)) {
    throw new TypeError(`audit: circular reference at ${path}`);
  }
  ancestors.push(obj);
  try {
    if (Array.isArray(obj)) {
      return obj.map((item, index) => sanitize(item, `${path}[${index}]`, ancestors) ?? null);
    }
    const out: { [key: string]: AuditValue } = {};
    for (const [key, child] of Object.entries(obj)) {
      if (isSensitiveKey(key)) {
        out[key] = REDACTED;
        continue;
      }
      const clean = sanitize(child, `${path}.${key}`, ancestors);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  } finally {
    ancestors.pop();
  }
}

/**
 * Deep-copies `args` into a JSON value with sensitive fields replaced by
 * {@link REDACTED}. Throws when an unredacted string is a raw private key or
 * when `args` contains a circular reference. The input is never mutated.
 */
export function redactArgs(args: unknown): AuditValue {
  return sanitize(args, "args", []) ?? null;
}

/** Builds a redacted audit entry; throws on invalid fields or raw private keys. */
export function createAuditEntry(input: AuditEntryInput): AuditEntry {
  const { timestamp, toolName, args, allowed, durationMs, errorCode } = input;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
    throw new RangeError(
      `audit: timestamp must be finite epoch milliseconds, got ${String(timestamp)}`,
    );
  }
  if (typeof toolName !== "string" || toolName.length === 0) {
    throw new TypeError("audit: toolName must be a non-empty string");
  }
  if (typeof allowed !== "boolean") {
    throw new TypeError("audit: allowed must be a boolean");
  }
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    throw new RangeError(
      `audit: durationMs must be a non-negative finite number, got ${String(durationMs)}`,
    );
  }
  if (errorCode !== undefined && typeof errorCode !== "number" && typeof errorCode !== "string") {
    throw new TypeError("audit: errorCode must be a number or string when present");
  }

  const entry: AuditEntry = {
    timestamp: new Date(timestamp).toISOString(),
    toolName,
    args: redactArgs(args),
    allowed,
    durationMs,
  };
  if (errorCode !== undefined) entry.errorCode = errorCode;
  return entry;
}

/**
 * Serialises entries as JSON Lines, one entry per `\n`-terminated line, with a
 * fixed field order. Arguments are redacted again so hand-built entries cannot
 * leak secrets. Returns `""` for no entries.
 */
export function formatAuditJsonl(entries: readonly AuditEntry[]): string {
  return entries
    .map((entry) => {
      const record: Record<string, unknown> = {
        timestamp: entry.timestamp,
        toolName: entry.toolName,
        args: redactArgs(entry.args),
        allowed: entry.allowed,
        durationMs: entry.durationMs,
      };
      if (entry.errorCode !== undefined) record.errorCode = entry.errorCode;
      return `${JSON.stringify(record)}\n`;
    })
    .join("");
}
