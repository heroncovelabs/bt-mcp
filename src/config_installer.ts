/**
 * Safe installation of the bt-mcp server block into MCP client config files.
 *
 * `installServerConfig` takes the current text of a client's JSON config (or
 * nothing, for a fresh file) and returns the merged text plus a redacted
 * preview. It is pure: callers read and write the file themselves.
 *
 * Safety rules:
 * - Unrelated top-level keys and other `mcpServers` entries are preserved.
 * - An existing, different entry under the same server name is only replaced
 *   when `overwrite: true` is passed.
 * - The generated entry never carries secrets (validated by `client_config`).
 * - Errors never echo file contents, and `preview` masks secret-looking
 *   values from other servers so it is safe to print.
 */

import { generateHarnessConfig, type HarnessConfigOptions } from "./client_config.js";

export type InstallClient = "claude-desktop" | "cursor" | "grokbuild" | "bitts";

export const SUPPORTED_INSTALL_CLIENTS: readonly InstallClient[] = Object.freeze([
  "claude-desktop",
  "cursor",
  "grokbuild",
  "bitts",
]);

export interface InstallOptions extends HarnessConfigOptions {
  /** Replace an existing, different entry registered under the same name. */
  overwrite?: boolean;
}

export type InstallAction = "added" | "updated" | "unchanged";

export interface InstallResult {
  /** What happened to the bt-mcp entry. */
  action: InstallAction;
  /** Key the entry is registered under. */
  serverName: string;
  /** Full merged config to write back; ends with a newline. */
  text: string;
  /** Same config with secret-looking values masked, safe to display. */
  preview: string;
}

export const REDACTED = "[REDACTED]";

const SECRET_KEY_PATTERN = /(token|secret|password|passwd|api[_-]?key|auth|credential|private[_-]?key)/i;
const SECRET_MAP_KEYS: ReadonlySet<string> = new Set(["env", "headers"]);

/** Thrown when an existing config cannot be merged safely. */
export class ConfigInstallError extends Error {
  constructor(message: string) {
    super(`ConfigInstaller: ${message}`);
    this.name = "ConfigInstallError";
  }
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertClient(client: InstallClient): void {
  if (!SUPPORTED_INSTALL_CLIENTS.includes(client)) {
    throw new ConfigInstallError(
      `unsupported client ${String(client)}; expected one of ${SUPPORTED_INSTALL_CLIENTS.join(", ")}`,
    );
  }
}

/**
 * Build the validated `{ command, args, env }` entry for bt-mcp. All four
 * clients use the same stdio `mcpServers` entry shape.
 */
export function buildServerEntry(options: HarnessConfigOptions = {}): {
  serverName: string;
  entry: JsonObject;
} {
  const rendered = JSON.parse(generateHarnessConfig("cursor", options)) as {
    mcpServers: Record<string, JsonObject>;
  };
  const [serverName, entry] = Object.entries(rendered.mcpServers)[0];
  return { serverName, entry };
}

function parseExisting(existing: string | null | undefined): JsonObject {
  if (existing === undefined || existing === null || existing.trim() === "") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(existing);
  } catch {
    // The parser message can quote file contents, which may include secrets.
    throw new ConfigInstallError("existing config is not valid JSON");
  }
  if (!isObject(parsed)) {
    throw new ConfigInstallError("existing config must be a JSON object");
  }
  return parsed;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
    );
  }
  return false;
}

function redactUrlCredentials(value: string): string {
  return value.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, `$1${REDACTED}@`);
}

function redactValue(value: unknown, inSecretMap: boolean): unknown {
  if (typeof value === "string") {
    return redactUrlCredentials(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, false));
  }
  if (isObject(value)) {
    const result: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      const masked = inSecretMap && SECRET_KEY_PATTERN.test(key) && typeof item === "string";
      result[key] = masked ? REDACTED : redactValue(item, SECRET_MAP_KEYS.has(key));
    }
    return result;
  }
  return value;
}

/**
 * Mask secret-looking values in a parsed config: `env`/`headers` entries whose
 * key looks like a credential, and `user:pass@` segments embedded in URLs.
 */
export function redactConfig<T>(config: T): T {
  return redactValue(config, false) as T;
}

function render(config: JsonObject): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * Merge the bt-mcp server block for `client` into `existing` config text.
 *
 * Throws `ConfigInstallError` when the existing text is not a JSON object,
 * when `mcpServers` is not an object, or when a different entry already uses
 * the server name and `overwrite` is not set.
 */
export function installServerConfig(
  client: InstallClient,
  existing?: string | null,
  options: InstallOptions = {},
): InstallResult {
  assertClient(client);
  if (options === null || typeof options !== "object") {
    throw new ConfigInstallError("options must be an object");
  }
  const { overwrite = false, ...serverOptions } = options;
  const { serverName, entry } = buildServerEntry(serverOptions);
  const config = parseExisting(existing);

  const servers = Object.hasOwn(config, "mcpServers") ? config.mcpServers : {};
  if (!isObject(servers)) {
    throw new ConfigInstallError("existing mcpServers must be a JSON object");
  }

  let action: InstallAction = "added";
  if (Object.hasOwn(servers, serverName)) {
    if (deepEqual(servers[serverName], entry)) {
      action = "unchanged";
    } else if (overwrite) {
      action = "updated";
    } else {
      throw new ConfigInstallError(
        `server ${serverName} already exists with a different configuration; pass overwrite to replace it`,
      );
    }
  }

  const merged: JsonObject = { ...config, mcpServers: { ...servers, [serverName]: entry } };
  return {
    action,
    serverName,
    text: action === "unchanged" && existing ? existing : render(merged),
    preview: render(redactConfig(merged)),
  };
}
