/**
 * High-level read-only MCP tool `sn0_capability_map_query`.
 *
 * Lets coding agents (Claude, Cursor, GrokBuild, Bitts) search a map of
 * Bittensor capabilities, the callable interfaces that expose them, and open
 * Requests for Capabilities (RFCs). The map is injected as raw entries, which
 * are validated and normalized once; queries never mutate it and rank results
 * by relevance, then id, so the same query always returns the same JSON.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_capability_map_query`. */
export const CAPABILITY_MAP_TOOL_NAME = "capability_map_query";
export const CAPABILITY_MAP_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, CAPABILITY_MAP_TOOL_NAME);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
export const DEFAULT_CAPABILITY_LIMIT = 10;
export const MAX_CAPABILITY_LIMIT = 100;
/** Ids are lowercase dotted slugs such as `sn76.code_review`. */
const ID_PATTERN = /^[a-z0-9][a-z0-9_.-]*$/;

/**
 * `capability`: something a subnet can do; `interface`: a callable MCP tool
 * exposing a capability; `rfc`: a Request for Capability nobody serves yet.
 */
export const CAPABILITY_KINDS = ["capability", "interface", "rfc"] as const;
export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];
export const RFC_STATUSES = ["open", "closed"] as const;
export type RfcStatus = (typeof RFC_STATUSES)[number];

const QUERY_KEYS: readonly string[] = ["kind", "limit", "netuid", "query", "status", "tag"];

/** Relevance weight of a query term matching each field. */
const FIELD_WEIGHTS = { id: 4, title: 3, toolName: 3, tag: 2, description: 1 } as const;

/** A normalized entry of the capability map. */
export interface CapabilityEntry {
  /** Unique lowercase slug. */
  id: string;
  kind: CapabilityKind;
  /** Subnet serving the capability, or the subnet the RFC is addressed to. */
  netuid: number;
  title: string;
  description: string;
  /** Lowercased, deduplicated and sorted tags. */
  tags: string[];
  /** Qualified MCP tool name to call; present only on interfaces. */
  toolName?: string;
  /** Present only on RFCs. */
  status?: RfcStatus;
}

/** Filters and free-text search over the capability map. */
export interface CapabilityQuery {
  /** Whitespace-separated terms; every term must match some field. */
  query?: string;
  kind?: CapabilityKind;
  netuid?: number;
  /** Exact tag, case-insensitive. */
  tag?: string;
  /** RFC status; implies `kind: "rfc"`. */
  status?: RfcStatus;
  limit?: number;
}

export interface CapabilityMatch extends CapabilityEntry {
  /** Sum of field weights over all matched terms; 0 when no query is given. */
  score: number;
}

export interface CapabilityQueryResult {
  /** Number of entries matching before `limit` is applied. */
  total: number;
  /** Whether `limit` dropped some matches. */
  truncated: boolean;
  matches: CapabilityMatch[];
}

export interface CapabilityMapToolDeps {
  /** Raw capability map entries, validated by {@link buildCapabilityMap}. */
  entries: readonly unknown[];
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNetuid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_NETUID;
}

function readText(value: unknown, field: string, required: boolean): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string" || (required && value.trim() === "")) {
    throw new TypeError(`${field} must be a ${required ? "non-empty " : ""}string`);
  }
  return value.trim();
}

function readEnum<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new TypeError(`${field} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function readTags(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((tag) => typeof tag !== "string")) {
    throw new TypeError(`${field} must be an array of strings`);
  }
  const tags = new Set((value as string[]).map((tag) => tag.trim().toLowerCase()).filter((tag) => tag !== ""));
  return [...tags].sort();
}

function normalizeEntry(raw: unknown, index: number): CapabilityEntry {
  const where = `capability map entry at index ${index}`;
  if (!isObject(raw)) {
    throw new TypeError(`${where} must be an object`);
  }
  const id = readText(raw.id, `${where}: id`, true).toLowerCase();
  if (!ID_PATTERN.test(id)) {
    throw new TypeError(`${where}: id "${id}" must be a lowercase slug`);
  }
  if (!isNetuid(raw.netuid)) {
    throw new RangeError(`${where} (${id}): netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  const entry: CapabilityEntry = {
    id,
    kind: readEnum(raw.kind, `${where} (${id}): kind`, CAPABILITY_KINDS),
    netuid: raw.netuid,
    title: readText(raw.title, `${where} (${id}): title`, true),
    description: readText(raw.description, `${where} (${id}): description`, false),
    tags: readTags(raw.tags, `${where} (${id}): tags`),
  };
  if (entry.kind === "interface") {
    entry.toolName = readText(raw.toolName, `${where} (${id}): toolName`, true);
  } else if (raw.toolName !== undefined) {
    throw new TypeError(`${where} (${id}): toolName is only allowed on interfaces`);
  }
  if (entry.kind === "rfc") {
    entry.status = raw.status === undefined ? "open" : readEnum(raw.status, `${where} (${id}): status`, RFC_STATUSES);
  } else if (raw.status !== undefined) {
    throw new TypeError(`${where} (${id}): status is only allowed on rfcs`);
  }
  return entry;
}

/**
 * Validate and normalize raw entries into a capability map sorted by id.
 *
 * Throws on malformed entries and duplicate ids (compared case-insensitively).
 */
export function buildCapabilityMap(entries: readonly unknown[]): CapabilityEntry[] {
  if (!Array.isArray(entries)) {
    throw new TypeError("capability map entries must be an array");
  }
  const map = entries.map(normalizeEntry);
  const seen = new Set<string>();
  for (const { id } of map) {
    if (seen.has(id)) throw new Error(`duplicate capability map id "${id}"`);
    seen.add(id);
  }
  return map.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Validate untrusted query arguments, rejecting unknown keys. */
export function parseCapabilityQuery(args: Record<string, unknown>): CapabilityQuery {
  for (const key of Object.keys(args).sort()) {
    if (!QUERY_KEYS.includes(key)) {
      throw new TypeError(`unknown argument "${key}"; ${CAPABILITY_MAP_QUALIFIED_NAME} is read-only`);
    }
  }
  const query: CapabilityQuery = {};
  if (args.query !== undefined) query.query = readText(args.query, "query", false);
  if (args.kind !== undefined) query.kind = readEnum(args.kind, "kind", CAPABILITY_KINDS);
  if (args.netuid !== undefined) {
    if (!isNetuid(args.netuid)) {
      throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
    }
    query.netuid = args.netuid;
  }
  if (args.tag !== undefined) query.tag = readText(args.tag, "tag", true).toLowerCase();
  if (args.status !== undefined) query.status = readEnum(args.status, "status", RFC_STATUSES);
  if (args.limit !== undefined) {
    const { limit } = args;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_CAPABILITY_LIMIT) {
      throw new RangeError(`limit must be an integer between 1 and ${MAX_CAPABILITY_LIMIT}`);
    }
    query.limit = limit;
  }
  return query;
}

/** Relevance of `entry` for `terms`, or `null` when some term matches nothing. */
function scoreEntry(entry: CapabilityEntry, terms: readonly string[]): number | null {
  const id = entry.id;
  const title = entry.title.toLowerCase();
  const toolName = entry.toolName?.toLowerCase() ?? "";
  const description = entry.description.toLowerCase();
  let score = 0;
  for (const term of terms) {
    const termScore =
      (id.includes(term) ? FIELD_WEIGHTS.id : 0) +
      (title.includes(term) ? FIELD_WEIGHTS.title : 0) +
      (toolName.includes(term) ? FIELD_WEIGHTS.toolName : 0) +
      (entry.tags.includes(term) ? FIELD_WEIGHTS.tag : 0) +
      (description.includes(term) ? FIELD_WEIGHTS.description : 0);
    if (termScore === 0) return null;
    score += termScore;
  }
  return score;
}

/**
 * Search a capability map built by {@link buildCapabilityMap}.
 *
 * Filters are combined with AND; free-text terms must each match the id,
 * title, tool name, an exact tag or the description. Matches are ordered by
 * score (descending), then id, and cut to `limit`.
 */
export function queryCapabilityMap(
  map: readonly CapabilityEntry[],
  query: CapabilityQuery = {},
): CapabilityQueryResult {
  const terms = [...new Set((query.query ?? "").toLowerCase().split(/\s+/).filter((t) => t !== ""))];
  const limit = query.limit ?? DEFAULT_CAPABILITY_LIMIT;
  const kind = query.status !== undefined ? "rfc" : query.kind;

  const matches: CapabilityMatch[] = [];
  for (const entry of map) {
    if (kind !== undefined && entry.kind !== kind) continue;
    if (query.status !== undefined && entry.status !== query.status) continue;
    if (query.netuid !== undefined && entry.netuid !== query.netuid) continue;
    if (query.tag !== undefined && !entry.tags.includes(query.tag)) continue;
    const score = scoreEntry(entry, terms);
    if (score === null) continue;
    matches.push({ ...entry, tags: [...entry.tags], score });
  }
  matches.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    total: matches.length,
    truncated: matches.length > limit,
    matches: matches.slice(0, limit),
  };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function capabilityMapToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: CAPABILITY_MAP_TOOL_NAME,
          description:
            "Read-only search over Bittensor capabilities, the callable MCP interfaces " +
            "that expose them, and Requests for Capabilities (RFCs).",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Free-text terms; every term must match" },
              kind: { type: "string", enum: [...CAPABILITY_KINDS], description: "Entry kind" },
              netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
              tag: { type: "string", description: "Exact tag, case-insensitive" },
              status: { type: "string", enum: [...RFC_STATUSES], description: "RFC status" },
              limit: {
                type: "integer",
                minimum: 1,
                maximum: MAX_CAPABILITY_LIMIT,
                default: DEFAULT_CAPABILITY_LIMIT,
                description: "Maximum number of matches",
              },
            },
            required: [],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `tools/call` handler for `sn0_capability_map_query`.
 *
 * The map is validated once, up front. Each call validates its arguments, asks
 * the guard to approve a non-mutating call, then searches the map. Failures
 * are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildCapabilityMapToolHandler(deps: CapabilityMapToolDeps): Record<string, ToolHandler> {
  const { guard, now } = deps;
  const map = buildCapabilityMap(deps.entries);
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    const query = parseCapabilityQuery(args);
    const decision = guard.check({
      toolName: CAPABILITY_MAP_QUALIFIED_NAME,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return queryCapabilityMap(map, query);
  };

  return { [CAPABILITY_MAP_QUALIFIED_NAME]: handler };
}
