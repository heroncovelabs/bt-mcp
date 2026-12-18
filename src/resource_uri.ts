/**
 * Parsing and formatting of read-only MCP resource URIs for Bittensor subnets.
 *
 * Accepted URIs have the exact shape `bittensor://finney/subnet/<netuid>[/<segment>...]`.
 * Validation is strict so a URI can be mapped to a resource without further
 * sanitising: unknown schemes and networks, query strings, fragments, percent
 * escapes, empty segments and `.`/`..` traversal segments are all rejected.
 */

const SCHEME = "bittensor";
const NETWORK = "finney";
const PREFIX = `${SCHEME}://${NETWORK}/subnet/`;
const MAX_NETUID = 65535;

/** Decimal netuid without leading zeros. */
const NETUID_PATTERN = /^(0|[1-9][0-9]*)$/;
/** Characters allowed in a path segment after the netuid. */
const SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

/** Components of a validated `bittensor://` resource URI. */
export interface ParsedBtUri {
  network: typeof NETWORK;
  netuid: number;
  /** Path segments after the netuid; empty for the subnet root. */
  path: string[];
}

/** Input accepted by {@link formatBittensorUri}. */
export interface BtUriParts {
  /** Defaults to `finney`, the only supported network. */
  network?: string;
  netuid: number;
  path?: readonly string[];
}

function assertNetuid(netuid: number): void {
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}, got ${String(netuid)}`);
  }
}

function assertSegment(segment: string): void {
  if (typeof segment !== "string" || !SEGMENT_PATTERN.test(segment)) {
    throw new TypeError(`invalid path segment ${JSON.stringify(segment)}`);
  }
  if (segment === "." || segment === "..") {
    throw new TypeError(`path traversal segment ${JSON.stringify(segment)} is not allowed`);
  }
}

/**
 * Parse and validate a `bittensor://finney/subnet/<netuid>/...` resource URI.
 *
 * @throws TypeError if the URI is not a string or is malformed.
 * @throws RangeError if the netuid is outside `0..65535`.
 */
export function parseBittensorUri(uri: string): ParsedBtUri {
  if (typeof uri !== "string") {
    throw new TypeError("uri must be a string");
  }
  const schemeEnd = uri.indexOf("://");
  if (schemeEnd === -1 || uri.slice(0, schemeEnd) !== SCHEME) {
    throw new TypeError(`unsupported URI scheme in ${JSON.stringify(uri)}; expected ${SCHEME}://`);
  }
  const authorityEnd = uri.indexOf("/", schemeEnd + 3);
  const authority = uri.slice(schemeEnd + 3, authorityEnd === -1 ? undefined : authorityEnd);
  if (authority !== NETWORK) {
    throw new TypeError(`unsupported network ${JSON.stringify(authority)}; expected ${NETWORK}`);
  }
  if (!uri.startsWith(PREFIX)) {
    throw new TypeError(`URI must start with ${PREFIX}`);
  }

  const [netuidText, ...path] = uri.slice(PREFIX.length).split("/");
  if (!NETUID_PATTERN.test(netuidText)) {
    throw new TypeError(`netuid ${JSON.stringify(netuidText)} is not a decimal integer`);
  }
  const netuid = Number(netuidText);
  assertNetuid(netuid);
  path.forEach(assertSegment);

  return { network: NETWORK, netuid, path };
}

/**
 * Build a `bittensor://finney/subnet/<netuid>/...` resource URI from its parts.
 *
 * The result always round-trips through {@link parseBittensorUri}.
 *
 * @throws TypeError if the network or a path segment is invalid.
 * @throws RangeError if the netuid is outside `0..65535`.
 */
export function formatBittensorUri(parts: BtUriParts): string {
  const { network = NETWORK, netuid, path = [] } = parts;
  if (network !== NETWORK) {
    throw new TypeError(`unsupported network ${JSON.stringify(network)}; expected ${NETWORK}`);
  }
  assertNetuid(netuid);
  if (!Array.isArray(path)) {
    throw new TypeError("path must be an array of segments");
  }
  path.forEach(assertSegment);
  return [`${PREFIX}${netuid}`, ...path].join("/");
}
