/**
 * Server configuration parsing with strict read-only defaults.
 *
 * `parseServerConfig` accepts a JSON string or a plain object, fills omitted
 * fields from `DEFAULT_READ_ONLY_CONFIG`, and throws `ConfigError` on anything
 * invalid. Mutations can never be enabled: `allowMutations: true` is rejected.
 */

/** Validated, immutable server configuration. */
export interface ServerConfig {
  /** Subtensor (Finney) endpoint; must be an `https:` or `wss:` URL. */
  readonly endpoint: string;
  /** Always `false`; this server is strictly read-only. */
  readonly allowMutations: false;
  /** Maximum tool calls per minute, an integer within the configured bounds. */
  readonly maxCallsPerMinute: number;
  /** Per-request timeout in milliseconds, an integer within the configured bounds. */
  readonly timeoutMs: number;
}

/** Public Finney entrypoint operated by the Opentensor Foundation. */
export const FINNEY_ENDPOINT = "wss://entrypoint-finney.opentensor.ai:443";

export const MIN_CALLS_PER_MINUTE = 1;
export const MAX_CALLS_PER_MINUTE = 600;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 60_000;

const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(["https:", "wss:"]);
const KNOWN_KEYS: ReadonlySet<string> = new Set([
  "endpoint",
  "allowMutations",
  "maxCallsPerMinute",
  "timeoutMs",
]);

export const DEFAULT_READ_ONLY_CONFIG: ServerConfig = Object.freeze({
  endpoint: FINNEY_ENDPOINT,
  allowMutations: false,
  maxCallsPerMinute: 60,
  timeoutMs: 10_000,
});

/** Thrown when a server configuration is malformed or violates a rule. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(`ServerConfig: ${message}`);
    this.name = "ConfigError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseEndpoint(value: unknown): string {
  if (typeof value !== "string") {
    throw new ConfigError("endpoint must be a string");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`endpoint is not a valid URL: ${value}`);
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new ConfigError(`endpoint must use https: or wss:, got ${url.protocol}`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new ConfigError("endpoint must not embed credentials");
  }
  return value;
}

function parseBoundedInteger(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer in [${min}, ${max}], got ${String(value)}`);
  }
  return value;
}

/**
 * Parse and validate a server configuration from a JSON string or object.
 * Omitted fields take their values from `DEFAULT_READ_ONLY_CONFIG`.
 */
export function parseServerConfig(rawJsonOrObj: unknown): ServerConfig {
  let raw = rawJsonOrObj;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new ConfigError("input is not valid JSON");
    }
  }
  if (!isObject(raw)) {
    throw new ConfigError("config must be a JSON object");
  }

  const unknownKeys = Object.keys(raw).filter((key) => !KNOWN_KEYS.has(key));
  if (unknownKeys.length > 0) {
    throw new ConfigError(`unknown keys: ${unknownKeys.join(", ")}`);
  }

  const {
    endpoint = DEFAULT_READ_ONLY_CONFIG.endpoint,
    allowMutations = false,
    maxCallsPerMinute = DEFAULT_READ_ONLY_CONFIG.maxCallsPerMinute,
    timeoutMs = DEFAULT_READ_ONLY_CONFIG.timeoutMs,
  } = raw;

  if (allowMutations !== false) {
    throw new ConfigError("allowMutations must be false; this server is read-only");
  }

  return Object.freeze({
    endpoint: parseEndpoint(endpoint),
    allowMutations: false,
    maxCallsPerMinute: parseBoundedInteger(
      "maxCallsPerMinute",
      maxCallsPerMinute,
      MIN_CALLS_PER_MINUTE,
      MAX_CALLS_PER_MINUTE,
    ),
    timeoutMs: parseBoundedInteger("timeoutMs", timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
  });
}
