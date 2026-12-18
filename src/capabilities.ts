/**
 * MCP initialization negotiation helpers.
 *
 * {@link buildServerCapabilities} derives the `capabilities` object a server
 * advertises in its `initialize` result, and {@link negotiateProtocolVersion}
 * picks the protocol version to answer with. Both are pure functions, so the
 * same inputs always produce the same result.
 */

import { MCP_PROTOCOL_VERSION } from "./rpc.js";

/** Capabilities advertised by the server in the `initialize` result. */
export interface McpCapabilities {
  /** Present only when the server exposes at least one tool. */
  tools?: {
    /** Whether the server emits `notifications/tools/list_changed`. */
    listChanged: boolean;
  };
}

/** Tools as either a list of definitions or a map of handlers keyed by name. */
export type ToolCollection = readonly unknown[] | Readonly<Record<string, unknown>>;

/** Result of negotiating the protocol version requested by a client. */
export interface ProtocolNegotiation {
  /** Whether the server supports the exact version the client requested. */
  supported: boolean;
  /** Version the server answers with: the client's if supported, else the server's latest. */
  negotiatedVersion: string;
}

/** Protocol versions implemented by this server, newest first. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = Object.freeze([MCP_PROTOCOL_VERSION]);

/** MCP protocol versions are calendar dates, so they also sort chronologically. */
const VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function countTools(tools: ToolCollection): number {
  if (Array.isArray(tools)) return tools.length;
  if (tools !== null && typeof tools === "object") return Object.keys(tools).length;
  throw new TypeError("buildServerCapabilities: tools must be an array or an object");
}

/**
 * Build the server capabilities for the given tools.
 *
 * The `tools` capability is declared only when at least one tool is exposed.
 * The tool set is fixed for the lifetime of the server, so `listChanged` is
 * always `false`.
 */
export function buildServerCapabilities(tools: ToolCollection): McpCapabilities {
  return countTools(tools) > 0 ? { tools: { listChanged: false } } : {};
}

function latestVersion(supportedVersions: readonly string[]): string {
  if (!Array.isArray(supportedVersions) || supportedVersions.length === 0) {
    throw new RangeError("negotiateProtocolVersion: supportedVersions must be a non-empty array");
  }
  let latest = "";
  for (const version of supportedVersions) {
    if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
      throw new RangeError(
        `negotiateProtocolVersion: invalid supported version ${JSON.stringify(version)}; ` +
          "expected YYYY-MM-DD",
      );
    }
    if (version > latest) latest = version;
  }
  return latest;
}

/**
 * Negotiate the protocol version for an `initialize` request.
 *
 * Following the MCP lifecycle rules, a supported client version is echoed
 * back; otherwise the server answers with its latest supported version and the
 * client decides whether to continue. Non-string client versions are treated
 * as unsupported. Throws when `supportedVersions` is empty or malformed.
 */
export function negotiateProtocolVersion(
  clientVersion: unknown,
  supportedVersions: readonly string[] = SUPPORTED_PROTOCOL_VERSIONS,
): ProtocolNegotiation {
  const latest = latestVersion(supportedVersions);
  if (typeof clientVersion === "string" && supportedVersions.includes(clientVersion)) {
    return { supported: true, negotiatedVersion: clientVersion };
  }
  return { supported: false, negotiatedVersion: latest };
}
