/**
 * Deterministic JSON serialization with recursively sorted object keys.
 *
 * Output follows `JSON.stringify` semantics (no whitespace, `toJSON` honoured,
 * boxed primitives unwrapped, `undefined`/functions/symbols omitted from
 * objects and written as `null` in arrays) with two differences: object keys
 * are emitted in ascending UTF-16 code unit order, and values that plain JSON
 * would silently corrupt are rejected instead. Non-finite numbers throw a
 * `RangeError`; circular references, BigInts, and an unserializable top-level
 * value throw a `TypeError`. Shared (non-circular) references are allowed.
 */

/** Serialize `value` to canonical JSON with recursively key-sorted objects. */
export function canonicalStringify(value: unknown): string {
  const result = serialize(value, "", "$", new Set<object>());
  if (result === undefined) {
    throw new TypeError(`value of type ${typeof value} cannot be serialized to JSON`);
  }
  return result;
}

/**
 * Serialize one value, returning `undefined` when JSON would omit it.
 * `ancestors` holds the objects currently being serialized above this value.
 */
function serialize(
  value: unknown,
  key: string,
  path: string,
  ancestors: Set<object>,
): string | undefined {
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { toJSON?: unknown }).toJSON === "function"
  ) {
    value = (value as { toJSON: (key: string) => unknown }).toJSON(key);
  }
  if (value instanceof Number || value instanceof String || value instanceof Boolean) {
    value = value.valueOf();
  }

  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new RangeError(`non-finite number ${value} at ${path}`);
      }
      return JSON.stringify(value);
    case "bigint":
      throw new TypeError(`BigInt value at ${path} cannot be serialized to JSON`);
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
  }
  if (value === null) return "null";

  const object = value as object;
  if (ancestors.has(object)) {
    throw new TypeError(`circular reference at ${path}`);
  }
  ancestors.add(object);
  try {
    if (Array.isArray(object)) {
      const items: string[] = [];
      for (let i = 0; i < object.length; i++) {
        items.push(serialize(object[i], String(i), `${path}[${i}]`, ancestors) ?? "null");
      }
      return `[${items.join(",")}]`;
    }

    const record = object as Record<string, unknown>;
    const members: string[] = [];
    for (const name of Object.keys(record).sort()) {
      const child = serialize(record[name], name, `${path}.${name}`, ancestors);
      if (child !== undefined) members.push(`${JSON.stringify(name)}:${child}`);
    }
    return `{${members.join(",")}}`;
  } finally {
    ancestors.delete(object);
  }
}
