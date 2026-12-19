/**
 * Canonical read-only MCP server manifest and client setup snippets.
 *
 * `buildMcpServerManifest` turns the hub's tool definitions (or caller-provided
 * ones) into a deterministic manifest: tools sorted by name, input schemas
 * re-serialized with sorted keys, and every tool stamped with
 * `readOnlyHint: true` and `destructiveHint: false`. Tools that declare any
 * other hint values are rejected rather than silently overridden. The manifest
 * also carries a JSON-Schema capability catalog describing every valid
 * `tools/call` request.
 *
 * `renderClientSetupSnippets` renders the configuration a user pastes into
 * Claude Desktop, Cursor, GrokBuild or a Bitts Agent bridge to launch the
 * server. Launch options are validated by `generateHarnessConfig`, so snippets
 * stay pinned read-only and never carry credentials.
 */

import { DEFAULT_SERVER_NAME, generateHarnessConfig } from "./client_config.js";
import { canonicalStringify } from "./json_canonical.js";
import { listToolDefinitions } from "./tools.js";

export const MANIFEST_SCHEMA_VERSION = 1;
export const DEFAULT_SERVER_VERSION = "0.1.0";
export const JSON_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";

export type McpClient = "claude-desktop" | "cursor" | "grokbuild" | "bitts";

export const SUPPORTED_CLIENTS: readonly McpClient[] = Object.freeze([
  "claude-desktop",
  "cursor",
  "grokbuild",
  "bitts",
]);

/** A tool to publish; `name` is the final MCP tool name. */
export interface ManifestToolInput {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  /** Hints may be omitted, but if present must agree with the read-only policy. */
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export interface McpServerManifestOptions {
  /** Key the server is registered under; letters, digits, `_` and `-` only. */
  serverName?: string;
  /** Semantic version of the server. */
  version?: string;
  /** Tools to publish; defaults to the hub's read-only tool definitions. */
  tools?: readonly ManifestToolInput[];
}

export interface McpToolAnnotations {
  readOnlyHint: true;
  destructiveHint: false;
  idempotentHint: true;
  openWorldHint: true;
}

export interface McpManifestTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
}

/** JSON Schema (draft 2020-12) matching exactly the valid `tools/call` params. */
export interface CapabilityCatalog {
  $schema: typeof JSON_SCHEMA_DIALECT;
  $id: string;
  title: string;
  type: "object";
  oneOf: Record<string, unknown>[];
  $defs: Record<string, Record<string, unknown>>;
}

export interface McpServerManifest {
  schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  server: { name: string; version: string };
  capabilities: { tools: { listChanged: false } };
  tools: McpManifestTool[];
  catalog: CapabilityCatalog;
}

export interface ClientSetupOptions {
  /** Executable that launches the server. */
  command?: string;
  /** Arguments passed to `command`. */
  args?: readonly string[];
  /** Subtensor endpoint; must be an `https:` or `wss:` URL without credentials. */
  endpoint?: string;
}

export interface ClientSetupSnippet {
  client: McpClient;
  /** Conventional location of the configuration file. */
  path: string;
  content: string;
}

const SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

const READ_ONLY_ANNOTATIONS: McpToolAnnotations = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});

/** Thrown when manifest inputs or snippet options are invalid. */
export class McpManifestError extends Error {
  constructor(message: string) {
    super(`McpManifest: ${message}`);
    this.name = "McpManifestError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parsePattern(field: string, value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new McpManifestError(`${field} must match ${pattern.source}, got ${String(value)}`);
  }
  return value;
}

/** Deep copy of `schema` with recursively sorted keys. */
function canonicalSchema(where: string, schema: unknown): Record<string, unknown> {
  if (!isObject(schema)) {
    throw new McpManifestError(`${where} inputSchema must be a JSON Schema object`);
  }
  try {
    return JSON.parse(canonicalStringify(schema)) as Record<string, unknown>;
  } catch (error) {
    throw new McpManifestError(`${where} inputSchema is not valid JSON: ${(error as Error).message}`);
  }
}

function assertReadOnlyAnnotations(where: string, annotations: unknown): void {
  if (annotations === undefined) return;
  if (!isObject(annotations)) {
    throw new McpManifestError(`${where} annotations must be an object`);
  }
  if (annotations.readOnlyHint !== undefined && annotations.readOnlyHint !== true) {
    throw new McpManifestError(`${where} must be read-only (readOnlyHint=true)`);
  }
  if (annotations.destructiveHint !== undefined && annotations.destructiveHint !== false) {
    throw new McpManifestError(`${where} must not be destructive (destructiveHint=false)`);
  }
}

function parseTool(tool: unknown, index: number): McpManifestTool {
  if (!isObject(tool)) {
    throw new McpManifestError(`tools[${index}] must be an object`);
  }
  const name = parsePattern(`tools[${index}].name`, tool.name, TOOL_NAME_PATTERN);
  const where = `tool "${name}"`;
  if (tool.description !== undefined && typeof tool.description !== "string") {
    throw new McpManifestError(`${where} description must be a string`);
  }
  assertReadOnlyAnnotations(where, tool.annotations);
  return {
    name,
    description: tool.description ?? "",
    inputSchema: canonicalSchema(where, tool.inputSchema),
    annotations: { ...READ_ONLY_ANNOTATIONS },
  };
}

function hubTools(): ManifestToolInput[] {
  return listToolDefinitions().map((tool) => ({
    name: tool.qualifiedName,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
}

function buildCatalog(serverName: string, tools: readonly McpManifestTool[]): CapabilityCatalog {
  const $defs: Record<string, Record<string, unknown>> = {};
  for (const tool of tools) {
    $defs[tool.name] = tool.inputSchema;
  }
  return {
    $schema: JSON_SCHEMA_DIALECT,
    $id: `urn:${serverName}:capabilities`,
    title: `${serverName} read-only tool calls`,
    type: "object",
    oneOf: tools.map((tool) => ({
      type: "object",
      properties: {
        name: { const: tool.name },
        arguments: { $ref: `#/$defs/${tool.name}` },
      },
      required: ["name"],
      additionalProperties: false,
    })),
    $defs,
  };
}

/**
 * Build the canonical read-only manifest. Tools are sorted by name; empty tool
 * lists, duplicate names and tools hinting at writes are rejected.
 */
export function buildMcpServerManifest(options: McpServerManifestOptions = {}): McpServerManifest {
  if (!isObject(options)) {
    throw new McpManifestError("options must be an object");
  }
  const name = parsePattern("serverName", options.serverName ?? DEFAULT_SERVER_NAME, SERVER_NAME_PATTERN);
  const version = parsePattern("version", options.version ?? DEFAULT_SERVER_VERSION, VERSION_PATTERN);
  const inputs = options.tools ?? hubTools();
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new McpManifestError("tools must be a non-empty array");
  }

  const tools = inputs.map(parseTool).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (let i = 1; i < tools.length; i++) {
    if (tools[i].name === tools[i - 1].name) {
      throw new McpManifestError(`duplicate tool name "${tools[i].name}"`);
    }
  }

  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    server: { name, version },
    capabilities: { tools: { listChanged: false } },
    tools,
    catalog: buildCatalog(name, tools),
  };
}

interface LaunchEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Validated launch entry, resolved through the shared harness config rules. */
function resolveLaunchEntry(serverName: string, options: ClientSetupOptions): LaunchEntry {
  let rendered: string;
  try {
    rendered = generateHarnessConfig("cursor", { ...options, serverName });
  } catch (error) {
    throw new McpManifestError((error as Error).message);
  }
  return (JSON.parse(rendered) as { mcpServers: Record<string, LaunchEntry> }).mcpServers[serverName];
}

function renderJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Render setup snippets for every supported client, in `SUPPORTED_CLIENTS`
 * order. The Bitts bridge allow-lists exactly the manifest's tools.
 */
export function renderClientSetupSnippets(
  manifest: McpServerManifest,
  options: ClientSetupOptions = {},
): ClientSetupSnippet[] {
  if (!isObject(manifest) || !isObject(manifest.server) || !Array.isArray(manifest.tools)) {
    throw new McpManifestError("manifest must come from buildMcpServerManifest");
  }
  if (!isObject(options)) {
    throw new McpManifestError("options must be an object");
  }
  const name = parsePattern("manifest.server.name", manifest.server.name, SERVER_NAME_PATTERN);
  const entry = resolveLaunchEntry(name, options);
  const mcpServers = renderJson({ mcpServers: { [name]: entry } });
  const bridge = renderJson({
    schemaVersion: 1,
    kind: "mcp-bridge",
    name,
    transport: "stdio",
    ...entry,
    readOnly: true,
    allowedTools: manifest.tools.map((tool) => tool.name),
  });

  const contents: Record<McpClient, { path: string; content: string }> = {
    "claude-desktop": { path: "claude_desktop_config.json", content: mcpServers },
    cursor: { path: ".cursor/mcp.json", content: mcpServers },
    grokbuild: { path: ".grok/settings.json", content: mcpServers },
    bitts: { path: `.bitts/bridges/${name}.json`, content: bridge },
  };
  return SUPPORTED_CLIENTS.map((client) => ({ client, ...contents[client] }));
}
