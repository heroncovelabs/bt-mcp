/**
 * Deterministic UTF-8 byte limiting for JSON response payloads.
 *
 * Payloads whose JSON serialization already fits are returned by reference.
 * Oversized payloads are normalized through JSON and reduced to valid,
 * JSON-serializable data: strings keep a code-point prefix, arrays keep whole
 * leading elements, and objects keep as many leading keys as possible. All
 * size accounting uses the UTF-8 encoding of the emitted JSON text.
 */

/** Default maximum serialized response size in bytes. */
export const DEFAULT_MAX_BYTES = 65536;

/** Options accepted by {@link enforceResponseSizeLimit}. */
export interface ResponseSizeOptions {
  /** Maximum UTF-8 bytes of JSON; a positive safe integer. Defaults to 65536. */
  maxBytes?: number;
}

/** Result of applying a response size limit. */
export interface ResponseSizeResult {
  /** The original payload when it fits, otherwise a truncated JSON value. */
  data: unknown;
  /** Whether `data` was produced by truncating an oversized payload. */
  truncated: boolean;
  /** UTF-8 byte length of `JSON.stringify(data)`. */
  byteLength: number;
}

interface TruncatedJson {
  json: string;
  bytes: number;
}

interface ObjectEntry {
  keyJson: string;
  keyBytes: number;
  value: unknown;
  fullJson: string;
  fullBytes: number;
  minBytes: number;
}

const encoder = new TextEncoder();

function stringifyJson(value: unknown): string | undefined {
  return JSON.stringify(value) as string | undefined;
}

function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

/** Smallest JSON value that can stand in for `value` while truncating. */
function minimalValueBytes(value: unknown, fullBytes: number): number {
  if (
    typeof value === "string" ||
    Array.isArray(value) ||
    (typeof value === "object" && value !== null)
  ) {
    return 2;
  }
  return fullBytes;
}

/**
 * Minimal size of an object holding the first `count` entries.
 *
 * Each entry reserves its key, colon, and minimal value. Commas separate
 * entries but never trail the final one.
 */
function minimalObjectBytes(entries: readonly ObjectEntry[], count: number): number {
  let total = 2;
  for (let i = 0; i < count; i += 1) {
    if (i > 0) total += 1;
    const entry = entries[i];
    total += entry.keyBytes + 1 + entry.minBytes;
  }
  return total;
}

/** Longest code-point prefix of `value` whose JSON string fits `budget`. */
function truncateString(value: string, budget: number): TruncatedJson | undefined {
  if (budget < 2) return undefined;

  const codePoints = Array.from(value);
  let low = 0;
  let high = codePoints.length;
  let best = 0;

  while (low <= high) {
    const middle = low + Math.floor((high - low) / 2);
    const json = stringifyJson(codePoints.slice(0, middle).join(""));
    if (json !== undefined && utf8ByteLength(json) <= budget) {
      best = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  const json = stringifyJson(codePoints.slice(0, best).join(""));
  if (json === undefined) return undefined;
  return { json, bytes: utf8ByteLength(json) };
}

/** Longest whole-element prefix of `value` whose JSON array fits `budget`. */
function truncateArray(value: unknown[], budget: number): TruncatedJson | undefined {
  if (budget < 2) return undefined;

  const elements: string[] = [];
  let usedBytes = 2;

  for (const element of value) {
    const elementJson = stringifyJson(element) ?? "null";
    const elementBytes = utf8ByteLength(elementJson);
    const separatorBytes = elements.length > 0 ? 1 : 0;
    if (usedBytes + separatorBytes + elementBytes > budget) break;
    elements.push(elementJson);
    usedBytes += separatorBytes + elementBytes;
  }

  const json = `[${elements.join(",")}]`;
  return { json, bytes: utf8ByteLength(json) };
}

/**
 * Smallest JSON text that can stand in for `value` when it must be truncated.
 * Strings, arrays, and objects collapse to their empty form; other values are
 * not shrinkable and keep their full JSON.
 */
function minimalJson(value: unknown): string {
  if (typeof value === "string") return '""';
  if (Array.isArray(value)) return "[]";
  if (typeof value === "object" && value !== null) return "{}";
  return stringifyJson(value) ?? "null";
}

/**
 * Truncate an object while preserving as many keys as possible.
 *
 * Keys are kept in their original order. When every key cannot stay at its
 * full size, the largest shrinkable values are reduced first, so small sibling
 * fields survive intact. Only when the minimal forms of all keys cannot fit
 * are trailing keys dropped.
 */
function truncateObject(
  value: Record<string, unknown>,
  budget: number,
): TruncatedJson | undefined {
  if (budget < 2) return undefined;

  const entries: ObjectEntry[] = [];
  for (const key of Object.keys(value)) {
    const fullJson = stringifyJson(value[key]);
    if (fullJson === undefined) continue;
    const keyJson = stringifyJson(key);
    if (keyJson === undefined) continue;
    const fullBytes = utf8ByteLength(fullJson);
    entries.push({
      keyJson,
      keyBytes: utf8ByteLength(keyJson),
      value: value[key],
      fullJson,
      fullBytes,
      minBytes: minimalValueBytes(value[key], fullBytes),
    });
  }

  // Drop trailing keys until the minimal form of the object fits.
  let keep = entries.length;
  let minimalBytes = minimalObjectBytes(entries, keep);
  while (keep > 0 && minimalBytes > budget) {
    const removed = entries[keep - 1];
    minimalBytes -= removed.keyBytes + 1 + removed.minBytes;
    if (keep > 1) minimalBytes -= 1;
    keep -= 1;
  }
  if (minimalBytes > budget) return undefined;
  entries.length = keep;

  if (entries.length === 0) {
    return { json: "{}", bytes: 2 };
  }

  // Start every value at full size, then take bytes from the largest
  // shrinkable values until the object fits.
  const allocations = entries.map((entry) => entry.fullBytes);
  let excess = minimalBytes;
  for (const entry of entries) {
    excess += entry.fullBytes - entry.minBytes;
  }
  excess -= budget;

  if (excess > 0) {
    const shrinkable = entries
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => entry.fullBytes > entry.minBytes)
      .sort(
        (a, b) => b.entry.fullBytes - a.entry.fullBytes || a.index - b.index,
      );

    for (const { entry, index } of shrinkable) {
      if (excess <= 0) break;
      const reduction = Math.min(excess, entry.fullBytes - entry.minBytes);
      allocations[index] -= reduction;
      excess -= reduction;
    }
  }

  const members: string[] = [];
  let usedBytes = 2;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const valueBudget = allocations[i];

    let truncated: TruncatedJson | undefined;
    if (entry.fullBytes <= valueBudget) {
      truncated = { json: entry.fullJson, bytes: entry.fullBytes };
    } else {
      truncated = truncateValue(entry.value, valueBudget);
    }
    if (truncated === undefined) {
      const json = minimalJson(entry.value);
      truncated = { json, bytes: utf8ByteLength(json) };
    }

    if (i > 0) usedBytes += 1;
    if (usedBytes + entry.keyBytes + 1 + truncated.bytes > budget) {
      // The minimal-fit calculation above should make this unreachable; keep
      // the bound if a future change invalidates that invariant.
      break;
    }

    members.push(`${entry.keyJson}:${truncated.json}`);
    usedBytes += entry.keyBytes + 1 + truncated.bytes;
  }

  const json = `{${members.join(",")}}`;
  const bytes = utf8ByteLength(json);
  if (bytes > budget) return undefined;
  return { json, bytes };
}

/**
 * Return a truncated JSON value no larger than `budget`.
 *
 * `undefined` means that not even the value's minimal JSON representation
 * fits. The caller supplies the deterministic root fallback.
 */
function truncateValue(value: unknown, budget: number): TruncatedJson | undefined {
  const fullJson = stringifyJson(value);
  if (fullJson === undefined) return undefined;

  const fullBytes = utf8ByteLength(fullJson);
  if (fullBytes <= budget) return { json: fullJson, bytes: fullBytes };

  if (typeof value === "string") {
    return truncateString(value, budget);
  }
  if (Array.isArray(value)) {
    return truncateArray(value, budget);
  }
  if (typeof value === "object" && value !== null) {
    return truncateObject(value as Record<string, unknown>, budget);
  }
  return undefined;
}

/** Last-resort JSON for a root value that could not be truncated directly. */
function fallbackJson(value: unknown, budget: number): string {
  let preferred: string | undefined;
  if (typeof value === "number") {
    preferred = "0";
  } else if (typeof value === "string") {
    preferred = '""';
  } else if (Array.isArray(value)) {
    preferred = "[]";
  } else if (typeof value === "object" && value !== null) {
    preferred = "{}";
  }

  if (preferred !== undefined && utf8ByteLength(preferred) <= budget) {
    return preferred;
  }
  if (budget >= 4) return "null";
  if (budget >= 2) return '""';
  return "0";
}

function parseAndMeasure(json: string): { data: unknown; byteLength: number } {
  const data = JSON.parse(json) as unknown;
  const serialized = stringifyJson(data);
  return {
    data,
    byteLength: serialized === undefined ? 0 : utf8ByteLength(serialized),
  };
}

/**
 * Enforce a UTF-8 byte limit on the JSON serialization of `payload`.
 *
 * A payload that fits is returned unchanged, preserving its reference. An
 * oversized payload is normalized with `JSON.parse(JSON.stringify(payload))`
 * and deterministically truncated. `maxBytes` defaults to
 * {@link DEFAULT_MAX_BYTES}.
 *
 * @throws RangeError if `maxBytes` is not a positive safe integer.
 */
export function enforceResponseSizeLimit(
  payload: unknown,
  options: ResponseSizeOptions = {},
): ResponseSizeResult {
  const maxBytes =
    options.maxBytes === undefined ? DEFAULT_MAX_BYTES : options.maxBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError(
      `response_size: maxBytes must be a positive safe integer, got ${String(maxBytes)}`,
    );
  }

  const serialized = stringifyJson(payload);
  if (serialized === undefined) {
    return { data: payload, truncated: false, byteLength: 0 };
  }

  const serializedBytes = utf8ByteLength(serialized);
  if (serializedBytes <= maxBytes) {
    return { data: payload, truncated: false, byteLength: serializedBytes };
  }

  const normalized = JSON.parse(serialized) as unknown;
  const truncated = truncateValue(normalized, maxBytes);
  let result = parseAndMeasure(
    truncated === undefined ? fallbackJson(normalized, maxBytes) : truncated.json,
  );

  // The helpers reserve every brace, comma, key, and minimal suffix before
  // emitting JSON. Keep the public size guarantee even if a future change
  // makes a reconstructed value serialize differently.
  if (result.byteLength > maxBytes) {
    result = parseAndMeasure(fallbackJson(normalized, maxBytes));
  }

  return { data: result.data, truncated: true, byteLength: result.byteLength };
}
