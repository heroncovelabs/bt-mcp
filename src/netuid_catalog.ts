/**
 * Deterministic, read-only discovery over Bittensor subnet metadata.
 *
 * Raw metadata (for example decoded chain identity or a static catalog file) is
 * normalized into a stable shape, then searched by netuid or free text. Search
 * never mutates the catalog and orders results by relevance, then netuid.
 */

/** Largest netuid representable by the chain's u16 subnet index. */
const MAX_NETUID = 65535;
/** Matches "76", "sn76", "SN 76" and "netuid:76" style netuid queries. */
const NETUID_QUERY_PATTERN = /^(?:sn|netuid)?\s*[:#]?\s*(\d+)$/i;

/** Normalized metadata for a single subnet. */
export interface SubnetMetadata {
  netuid: number;
  name: string;
  symbol: string;
  description: string;
  /** Lowercased, deduplicated and sorted tags. */
  tags: string[];
}

/** Coerce an optional raw field into a trimmed string, defaulting to "". */
function readString(value: unknown, field: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new TypeError(`${field} must be a string`);
  }
  return value.trim();
}

/** Parse a netuid given as an integer or a decimal string. */
function readNetuid(value: unknown): number {
  const netuid =
    typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  if (typeof netuid !== "number" || !Number.isInteger(netuid)) {
    throw new TypeError("netuid must be an integer");
  }
  if (netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid ${netuid} is outside 0-${MAX_NETUID}`);
  }
  return netuid;
}

/** Accept tags as an array of strings or a comma-separated string. */
function readTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  const parts = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(parts) || parts.some((tag) => typeof tag !== "string")) {
    throw new TypeError("tags must be a string or an array of strings");
  }
  const tags = new Set(
    (parts as string[]).map((tag) => tag.trim().toLowerCase()).filter((tag) => tag !== ""),
  );
  return [...tags].sort();
}

/**
 * Normalize raw subnet metadata into a {@link SubnetMetadata}.
 *
 * Strings are trimmed, a missing name falls back to `sn<netuid>`, and tags are
 * lowercased, deduplicated and sorted. Throws when `raw` is not an object, the
 * netuid is missing or out of range, or a field has the wrong type.
 */
export function normalizeSubnetMetadata(raw: unknown): SubnetMetadata {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError("subnet metadata must be an object");
  }
  const record = raw as Record<string, unknown>;
  const netuid = readNetuid(record.netuid);
  return {
    netuid,
    name: readString(record.name, "name") || `sn${netuid}`,
    symbol: readString(record.symbol, "symbol"),
    description: readString(record.description, "description"),
    tags: readTags(record.tags),
  };
}

/** Relevance of a subnet for a set of lowercase terms; 0 means no match. */
function scoreSubnet(subnet: SubnetMetadata, phrase: string, terms: string[]): number {
  const name = subnet.name.toLowerCase();
  const symbol = subnet.symbol.toLowerCase();
  const description = subnet.description.toLowerCase();

  let score = 0;
  for (const term of terms) {
    let termScore = 0;
    if (name.includes(term)) termScore = Math.max(termScore, 3);
    if (symbol === term || subnet.tags.includes(term)) termScore = Math.max(termScore, 2);
    if (description.includes(term)) termScore = Math.max(termScore, 1);
    if (termScore === 0) return 0;
    score += termScore;
  }
  if (name === phrase) score += 100;
  else if (name.startsWith(phrase)) score += 10;
  return score;
}

/**
 * Search a catalog of normalized subnets.
 *
 * An empty query returns every subnet. A netuid query ("76", "sn76",
 * "netuid:76") returns the exact netuid match. Otherwise every whitespace
 * separated term must appear case-insensitively in the name, symbol, tags or
 * description; results are ordered by relevance, then ascending netuid.
 */
export function searchSubnets(catalog: readonly SubnetMetadata[], query: string): SubnetMetadata[] {
  const phrase = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (phrase === "") {
    return [...catalog].sort((a, b) => a.netuid - b.netuid);
  }

  const netuidMatch = NETUID_QUERY_PATTERN.exec(phrase);
  if (netuidMatch) {
    const netuid = Number(netuidMatch[1]);
    return catalog.filter((subnet) => subnet.netuid === netuid);
  }

  const terms = phrase.split(" ");
  return catalog
    .map((subnet) => ({ subnet, score: scoreSubnet(subnet, phrase, terms) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.subnet.netuid - b.subnet.netuid)
    .map(({ subnet }) => subnet);
}
