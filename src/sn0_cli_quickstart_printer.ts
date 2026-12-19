/**
 * Zero-friction `npx` quickstart guides for supported MCP clients.
 *
 * `buildClientConfigJson` renders the JSON block a user pastes into Claude
 * Desktop, Cursor, GrokBuild or a Bitts Agent bridge to launch bt-mcp via
 * `npx`. `renderQuickstartGuide` wraps that block in a short Markdown guide.
 *
 * The endpoint is always the public read-only Finney entrypoint and no option
 * accepts environment variables, so the output never carries secrets or keys.
 * Output depends only on the options, so it is byte-for-byte stable.
 */

import { DEFAULT_COMMAND, DEFAULT_SERVER_NAME, generateHarnessConfig } from "./client_config.js";
import { FINNEY_ENDPOINT } from "./config.js";
import { SUPPORTED_CLIENTS, type McpClient } from "./sn0_mcp_server_manifest.js";

export const QUICKSTART_PACKAGE = "bt-mcp";

export interface QuickstartOptions {
  /** Key the server is registered under; letters, digits, `_` and `-` only. */
  serverName?: string;
  /** npm version or dist-tag to pin, e.g. `0.1.0` or `latest`; omitted means unpinned. */
  packageVersion?: string;
}

/** Thrown when a client or quickstart option is invalid. */
export class QuickstartError extends Error {
  constructor(message: string) {
    super(`Quickstart: ${message}`);
    this.name = "QuickstartError";
  }
}

interface LaunchEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

interface ClientGuide {
  label: string;
  path: (serverName: string) => string;
  activate: string;
}

const CLIENT_GUIDES: Record<McpClient, ClientGuide> = {
  "claude-desktop": {
    label: "Claude Desktop",
    path: () => "claude_desktop_config.json",
    activate: "Restart Claude Desktop so it launches the server.",
  },
  cursor: {
    label: "Cursor",
    path: () => ".cursor/mcp.json",
    activate: "Reload the Cursor window and enable the server under MCP settings.",
  },
  grokbuild: {
    label: "GrokBuild",
    path: () => ".grok/settings.json",
    activate: "Restart GrokBuild so it picks up the new server.",
  },
  bitts: {
    label: "Bitts",
    path: (serverName) => `.bitts/bridges/${serverName}.json`,
    activate: "Reload the Bitts Agent so it registers the bridge.",
  },
};

/** npm semver or dist-tag; rejects ranges, URLs and shell metacharacters. */
const PACKAGE_VERSION_PATTERN = /^(?:\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?|[a-z][a-z0-9-]*)$/;

function parseClient(client: unknown): McpClient {
  if (!SUPPORTED_CLIENTS.includes(client as McpClient)) {
    throw new QuickstartError(
      `unsupported client ${String(client)}; expected one of ${SUPPORTED_CLIENTS.join(", ")}`,
    );
  }
  return client as McpClient;
}

function packageSpec(version: unknown): string {
  if (version === undefined) return QUICKSTART_PACKAGE;
  if (typeof version !== "string" || !PACKAGE_VERSION_PATTERN.test(version)) {
    throw new QuickstartError(
      `packageVersion must match ${PACKAGE_VERSION_PATTERN.source}, got ${String(version)}`,
    );
  }
  return `${QUICKSTART_PACKAGE}@${version}`;
}

/** Validated launch entry, pinned to `npx` and the read-only Finney endpoint. */
function resolveLaunch(options: QuickstartOptions): { name: string; entry: LaunchEntry } {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new QuickstartError("options must be an object");
  }
  const name = options.serverName ?? DEFAULT_SERVER_NAME;
  const args = ["-y", packageSpec(options.packageVersion)];
  let rendered: string;
  try {
    rendered = generateHarnessConfig("cursor", {
      serverName: name,
      command: DEFAULT_COMMAND,
      args,
      endpoint: FINNEY_ENDPOINT,
    });
  } catch (error) {
    throw new QuickstartError((error as Error).message);
  }
  const entry = (JSON.parse(rendered) as { mcpServers: Record<string, LaunchEntry> }).mcpServers[name];
  return { name, entry };
}

function renderJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Render the JSON config block for `client`. Desktop and editor clients get an
 * `mcpServers` block; Bitts gets a read-only stdio bridge manifest.
 */
export function buildClientConfigJson(client: McpClient, options: QuickstartOptions = {}): string {
  const target = parseClient(client);
  const { name, entry } = resolveLaunch(options);
  if (target === "bitts") {
    return renderJson({
      schemaVersion: 1,
      kind: "mcp-bridge",
      name,
      transport: "stdio",
      ...entry,
      readOnly: true,
    });
  }
  return renderJson({ mcpServers: { [name]: entry } });
}

/** Render a Markdown quickstart guide for `client`, ending with a newline. */
export function renderQuickstartGuide(client: McpClient, options: QuickstartOptions = {}): string {
  const target = parseClient(client);
  const config = buildClientConfigJson(target, options);
  const { name, entry } = resolveLaunch(options);
  const guide = CLIENT_GUIDES[target];
  const lines = [
    `# ${name} quickstart for ${guide.label}`,
    "",
    "1. Check that the server starts (requires Node.js and npm):",
    "",
    "```sh",
    [entry.command, ...entry.args].join(" "),
    "```",
    "",
    `2. Add this block to \`${guide.path(name)}\`:`,
    "",
    "```json",
    config.trimEnd(),
    "```",
    "",
    `3. ${guide.activate}`,
    "",
    `The server only reads from Finney at ${FINNEY_ENDPOINT}. ` +
      "No wallet, private key, seed phrase or API key is needed.",
  ];
  return `${lines.join("\n")}\n`;
}
