/**
 * Offset-based pagination with opaque, tamper-evident cursors.
 *
 * A cursor is the base64url encoding of `v1.<offset>.<checksum>`, where the
 * checksum is a 32-bit FNV-1a hash of `v1.<offset>`. Decoding is strict: the
 * cursor must be canonical base64url, match the exact payload grammar, carry a
 * matching checksum and hold a non-negative safe-integer offset. The checksum
 * is not a secret signature; it rejects hand-edited or corrupted cursors, not
 * deliberately forged ones.
 */

const CURSOR_VERSION = "v1";
const PAYLOAD_PATTERN = /^v1\.(0|[1-9][0-9]*)\.([0-9a-f]{8})$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Options accepted by {@link paginateItems}. */
export interface PaginateOptions {
  /** Cursor returned as `nextCursor` by a previous call; omit for the first page. */
  cursor?: string;
  /** Items per page; a positive integer no larger than `maxPageSize`. Defaults to 50. */
  pageSize?: number;
  /** Upper bound for `pageSize`; a positive integer. Defaults to 200. */
  maxPageSize?: number;
}

/** One page of results produced by {@link paginateItems}. */
export interface Page<T> {
  /** Items on this page, in source order. */
  items: T[];
  /** Cursor for the following page; absent on the last page. */
  nextCursor?: string;
  /** Number of items in the whole source collection. */
  total: number;
}

/** Thrown when a cursor is malformed, tampered with or out of range. */
export class InvalidCursorError extends Error {
  constructor(message: string) {
    super(`pagination: invalid cursor: ${message}`);
    this.name = "InvalidCursorError";
  }
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(
      `pagination: ${name} must be a positive integer, got ${String(value)}`,
    );
  }
}

/** 32-bit FNV-1a hash of an ASCII string, as 8 lowercase hex digits. */
function checksum(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function toBase64Url(ascii: string): string {
  return btoa(ascii).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(encoded: string): string | undefined {
  if (!BASE64URL_PATTERN.test(encoded) || encoded.length % 4 === 1) {
    return undefined;
  }
  try {
    return atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return undefined;
  }
}

/** Encode a non-negative safe-integer offset as an opaque cursor string. */
export function encodeCursor(offset: number): string {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError(
      `pagination: offset must be a non-negative integer, got ${String(offset)}`,
    );
  }
  const body = `${CURSOR_VERSION}.${offset}`;
  return toBase64Url(`${body}.${checksum(body)}`);
}

/**
 * Decode a cursor produced by {@link encodeCursor} back to its offset.
 *
 * @throws InvalidCursorError if the cursor is not exactly what `encodeCursor`
 *   would produce for some non-negative safe-integer offset.
 */
export function decodeCursor(cursor: string): number {
  if (typeof cursor !== "string" || cursor.length === 0) {
    throw new InvalidCursorError("must be a non-empty string");
  }
  const payload = fromBase64Url(cursor);
  const match = payload === undefined ? null : PAYLOAD_PATTERN.exec(payload);
  if (match === null) {
    throw new InvalidCursorError("malformed");
  }
  const [, digits, hash] = match;
  const offset = Number(digits);
  if (!Number.isSafeInteger(offset)) {
    throw new InvalidCursorError("offset out of range");
  }
  if (hash !== checksum(`${CURSOR_VERSION}.${digits}`)) {
    throw new InvalidCursorError("checksum mismatch");
  }
  if (encodeCursor(offset) !== cursor) {
    throw new InvalidCursorError("non-canonical encoding");
  }
  return offset;
}

/**
 * Return the page of `items` starting at `cursor` (or the beginning).
 *
 * A cursor past the end of `items` (e.g. after the collection shrank) yields an
 * empty last page rather than an error.
 *
 * @throws InvalidCursorError for a malformed or tampered cursor.
 * @throws RangeError for invalid `pageSize`/`maxPageSize`, or when `pageSize`
 *   exceeds `maxPageSize`.
 */
export function paginateItems<T>(
  items: readonly T[],
  options: PaginateOptions = {},
): Page<T> {
  if (!Array.isArray(items)) {
    throw new TypeError("pagination: items must be an array");
  }
  const { cursor, pageSize = 50, maxPageSize = 200 } = options;
  assertPositiveInteger("maxPageSize", maxPageSize);
  assertPositiveInteger("pageSize", pageSize);
  if (pageSize > maxPageSize) {
    throw new RangeError(
      `pagination: pageSize ${pageSize} exceeds maxPageSize ${maxPageSize}`,
    );
  }

  const total = items.length;
  const offset = cursor === undefined ? 0 : decodeCursor(cursor);
  const end = offset + pageSize;
  const page: Page<T> = { items: items.slice(offset, end), total };
  if (end < total) {
    page.nextCursor = encodeCursor(end);
  }
  return page;
}
