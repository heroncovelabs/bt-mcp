/**
 * Copy-pasteable MCP client configuration snippets for supported harnesses.
 *
 * `generateHarnessConfig` renders the configuration block a user pastes into
 * their coding agent to launch bt-mcp over stdio. Every snippet pins the
 * read-only flags and never carries secrets: the endpoint is validated through
 * `parseServerConfig` and must not embed credentials, query strings or
 * fragments, and no option accepts arbitrary environment variables.
 */

import { FINNEY_ENDPOINT, parseServerConfig } from "./config.js";

export type Harness = "claude-code" | "cursor" | "codex" | "grokbuild";

export interface HarnessConfigOptions {
  /** Key the server is registered under; letters, digits, `_` and `-` only. */
  serverName?: string;
  /** Executable that launches the server. */
  command?: string;
  /** Arguments passed to `command`. */
  args?: readonly string[];
  /** Subtensor endpoint; must be an `https:` or `wss:` URL without credentials. */
  endpoint?: string;
}

export const SUPPORTED_HARNESSES: readonly Harness[] = Object.freeze([
  "claude-code",
  "cursor",
  "codex",
  "grokbuild",
]);

export const DEFAULT_SERVER_NAME = "bt-mcp";
export const DEFAULT_COMMAND = "npx";
export const DEFAULT_ARGS: readonly string[] = Object.freeze(["-y", "bt-mcp"]);

const SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Thrown when a harness or its options are invalid. */
export class ClientConfigError extends Error {
  constructor(message: string) {
    super(`ClientConfig: ${message}`);
    this.name = "ClientConfigError";
  }
}

interface ResolvedServer {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

function parseServerName(value: unknown): string {
  if (typeof value !== "string" || !SERVER_NAME_PATTERN.test(value)) {
    throw new ClientConfigError(
      `serverName must match ${SERVER_NAME_PATTERN.source}, got ${String(value)}`,
    );
  }
  return value;
}

function parseCommand(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || CONTROL_CHARS.test(value)) {
    throw new ClientConfigError("command must be a non-empty string without control characters");
  }
  return value;
}

function parseArgs(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new ClientConfigError("args must be an array of strings");
  }
  return value.map((arg, index) => {
    if (typeof arg !== "string" || CONTROL_CHARS.test(arg)) {
      throw new ClientConfigError(`args[${index}] must be a string without control characters`);
    }
    return arg;
  });
}

function parseEndpoint(value: unknown): string {
  let endpoint: string;
  try {
    endpoint = parseServerConfig({ endpoint: value }).endpoint;
  } catch (error) {
    throw new ClientConfigError((error as Error).message);
  }
  const url = new URL(endpoint);
  if (url.search !== "" || url.hash !== "") {
    throw new ClientConfigError("endpoint must not carry a query string or fragment");
  }
  return endpoint;
}

function resolveServer(options: HarnessConfigOptions): ResolvedServer {
  return {
    name: parseServerName(options.serverName ?? DEFAULT_SERVER_NAME),
    command: parseCommand(options.command ?? DEFAULT_COMMAND),
    args: parseArgs(options.args ?? DEFAULT_ARGS),
    env: {
      BT_MCP_ENDPOINT: parseEndpoint(options.endpoint ?? FINNEY_ENDPOINT),
      BT_MCP_READ_ONLY: "true",
      BT_MCP_ALLOW_MUTATIONS: "false",
    },
  };
}

function renderJson(server: ResolvedServer, extra: Record<string, unknown> = {}): string {
  const entry = { ...extra, command: server.command, args: server.args, env: server.env };
  return `${JSON.stringify({ mcpServers: { [server.name]: entry } }, null, 2)}\n`;
}

/** TOML basic strings accept the escapes `JSON.stringify` emits. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

function renderCodexToml(server: ResolvedServer): string {
  const lines = [
    `[mcp_servers.${server.name}]`,
    `command = ${tomlString(server.command)}`,
    `args = [${server.args.map(tomlString).join(", ")}]`,
    "",
    `[mcp_servers.${server.name}.env]`,
    ...Object.entries(server.env).map(([key, value]) => `${key} = ${tomlString(value)}`),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Render a copy-pasteable MCP client configuration for `harness`.
 *
 * - `claude-code`: `.mcp.json` project config (stdio transport).
 * - `cursor`: `.cursor/mcp.json`.
 * - `codex`: `~/.codex/config.toml` table.
 * - `grokbuild`: `.grok/settings.json`.
 */
export function generateHarnessConfig(harness: Harness, options: HarnessConfigOptions = {}): string {
  if (!SUPPORTED_HARNESSES.includes(harness)) {
    throw new ClientConfigError(
      `unsupported harness ${String(harness)}; expected one of ${SUPPORTED_HARNESSES.join(", ")}`,
    );
  }
  if (options === null || typeof options !== "object") {
    throw new ClientConfigError("options must be an object");
  }
  const server = resolveServer(options);
  switch (harness) {
    case "claude-code":
      return renderJson(server, { type: "stdio" });
    case "cursor":
    case "grokbuild":
      return renderJson(server);
    case "codex":
      return renderCodexToml(server);
  }
}
