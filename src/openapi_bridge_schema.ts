/**
 * OpenAPI 3.1 bridge schema for the hub's read-only tools.
 *
 * Non-MCP agents and plain HTTP clients can call every bt-mcp tool through
 * `POST /tools/{qualifiedName}` with the tool arguments as the JSON body. Each
 * operation reuses the tool's `inputSchema` verbatim (OpenAPI 3.1 schemas are
 * JSON Schema), is marked `x-read-only`, and shares common result/error
 * envelopes. Output is deterministic: operations are sorted by qualified name
 * and schemas are deep copies, so mutating the document never touches the
 * registered tool definitions.
 */

import type { RegisteredTool } from "./registry.js";
import { subnetCompareToolDefinition } from "./subnet_compare_tool.js";
import { subnetHealthToolDefinition } from "./subnet_health_tool.js";
import { listToolDefinitions } from "./tools.js";
import { listValidatorWeightsToolDefinitions } from "./validator_weights_tool.js";

export const OPENAPI_VERSION = "3.1.0";
export const TOOL_PATH_PREFIX = "/tools/";

const DEFAULT_TITLE = "bt-mcp read-only tools";
const DEFAULT_API_VERSION = "0.1.0";
const QUALIFIED_NAME_PATTERN = /^[a-z0-9_]+$/;
const JSON_MEDIA_TYPE = "application/json";

export interface OpenApiBridgeOptions {
  /** `info.title` of the document. */
  title?: string;
  /** `info.version` of the document. */
  version?: string;
  /** Base URL listed under `servers`; omitted when not provided. */
  serverUrl?: string;
}

type Schema = Record<string, unknown>;

function isPlainObject(value: unknown): value is Schema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareByQualifiedName(a: RegisteredTool, b: RegisteredTool): number {
  if (a.qualifiedName < b.qualifiedName) return -1;
  if (a.qualifiedName > b.qualifiedName) return 1;
  return 0;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function readOption(options: OpenApiBridgeOptions, key: keyof OpenApiBridgeOptions): string | undefined {
  const value = options[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`buildOpenApiBridgeSchema: option "${key}" must be a non-empty string`);
  }
  return value;
}

/** Every bt-mcp tool, sorted by qualified name. */
export function listBridgeTools(): RegisteredTool[] {
  return [
    ...listToolDefinitions(),
    subnetHealthToolDefinition(),
    subnetCompareToolDefinition(),
    ...listValidatorWeightsToolDefinitions(),
  ].sort(compareByQualifiedName);
}

function buildOperation(tool: RegisteredTool): Schema {
  const inputSchema = cloneJson(tool.inputSchema);
  const required = Array.isArray(inputSchema.required) ? inputSchema.required : [];
  const description = tool.description.trim();

  return {
    operationId: tool.qualifiedName,
    summary: description || tool.qualifiedName,
    tags: [`sn${tool.subnetUid}`],
    "x-mcp-tool": tool.qualifiedName,
    "x-read-only": true,
    requestBody: {
      // Tools without required arguments may be called with an empty body.
      required: required.length > 0,
      content: { [JSON_MEDIA_TYPE]: { schema: inputSchema } },
    },
    responses: {
      "200": { $ref: "#/components/responses/ToolResult" },
      "400": { $ref: "#/components/responses/ToolError" },
    },
  };
}

function buildComponents(): Schema {
  return {
    schemas: {
      ToolResult: {
        type: "object",
        properties: { result: { description: "Plain JSON value returned by the tool" } },
        required: ["result"],
        additionalProperties: false,
      },
      ToolError: {
        type: "object",
        properties: { error: { type: "string", description: "Why the call was rejected or failed" } },
        required: ["error"],
        additionalProperties: false,
      },
    },
    responses: {
      ToolResult: {
        description: "Tool result",
        content: { [JSON_MEDIA_TYPE]: { schema: { $ref: "#/components/schemas/ToolResult" } } },
      },
      ToolError: {
        description: "Invalid arguments, mutating call refused, or guard rejection",
        content: { [JSON_MEDIA_TYPE]: { schema: { $ref: "#/components/schemas/ToolError" } } },
      },
    },
  };
}

/**
 * Build an OpenAPI 3.1 document exposing each tool as a read-only
 * `POST /tools/{qualifiedName}` operation.
 *
 * Rejects tools whose qualified name is not path-safe (`[a-z0-9_]+`), tools
 * without an object `inputSchema`, duplicate qualified names, and blank
 * option strings.
 */
export function buildOpenApiBridgeSchema(
  tools: readonly RegisteredTool[] = listBridgeTools(),
  options: OpenApiBridgeOptions = {},
): Schema {
  if (!Array.isArray(tools)) {
    throw new TypeError("buildOpenApiBridgeSchema: tools must be an array");
  }

  const title = readOption(options, "title") ?? DEFAULT_TITLE;
  const version = readOption(options, "version") ?? DEFAULT_API_VERSION;
  const serverUrl = readOption(options, "serverUrl");

  const seen = new Set<string>();
  tools.forEach((tool, index) => {
    if (!isPlainObject(tool) || typeof tool.qualifiedName !== "string") {
      throw new TypeError(`buildOpenApiBridgeSchema: tool at index ${index} must have a qualifiedName`);
    }
    if (!QUALIFIED_NAME_PATTERN.test(tool.qualifiedName)) {
      throw new TypeError(
        `buildOpenApiBridgeSchema: tool "${tool.qualifiedName}" has a qualifiedName that is not path-safe`,
      );
    }
    if (!isPlainObject(tool.inputSchema)) {
      throw new TypeError(`buildOpenApiBridgeSchema: tool "${tool.qualifiedName}" must have an object inputSchema`);
    }
    if (seen.has(tool.qualifiedName)) {
      throw new Error(`buildOpenApiBridgeSchema: duplicate qualified tool name "${tool.qualifiedName}"`);
    }
    seen.add(tool.qualifiedName);
  });

  const sorted = [...tools].sort(compareByQualifiedName);
  const paths: Schema = {};
  for (const tool of sorted) {
    paths[`${TOOL_PATH_PREFIX}${tool.qualifiedName}`] = { post: buildOperation(tool) };
  }
  const tags = [...new Set(sorted.map((tool) => `sn${tool.subnetUid}`))]
    .sort()
    .map((name) => ({ name }));

  return {
    openapi: OPENAPI_VERSION,
    info: {
      title,
      version,
      description: "Read-only HTTP bridge to bt-mcp tools. Operations never sign or submit extrinsics.",
    },
    ...(serverUrl === undefined ? {} : { servers: [{ url: serverUrl }] }),
    tags,
    paths,
    components: buildComponents(),
  };
}
