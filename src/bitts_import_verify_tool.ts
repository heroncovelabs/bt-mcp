/**
 * `bitts-import-verify`: validate structured subnet-import payloads against
 * pinned schemas before a Bitts Agent imports them.
 *
 * A schema names the import kind, lists the fields that must be present and
 * pins each field to a primitive type (`string`, `number` or `boolean`), with
 * optional inclusive range bounds for numbers and optional minimum lengths for
 * strings. Validation is pure and deterministic: errors are reported as
 * sorted `field: reason` strings, and valid values are returned normalized
 * (trimmed strings, finite numbers and booleans). The MCP-style tool
 * descriptor is read-only and its handler delegates to `validateImportPayload`.
 */

/** Names of the schemas a subnet import can be checked against. */
export type ImportSchemaName =
  | "subnet-registration"
  | "subnet-metadata"
  | "subnet-import"
  | (string & {});

/** Primitive field types supported by import schemas. */
export type ImportFieldType = "string" | "number" | "boolean";

/** Typed check and normalization rules for a single payload field. */
export interface ImportFieldCheck {
  type: ImportFieldType;
  /** Inclusive lower bound for `number` fields. */
  min?: number;
  /** Inclusive upper bound for `number` fields. */
  max?: number;
  /** Reject numbers that are not integers (defaults to `false`). */
  integer?: boolean;
  /** Minimum length of a trimmed `string` value. */
  minLength?: number;
  /** Maximum length of a trimmed `string` value. */
  maxLength?: number;
}

/** A pinned schema for one kind of subnet-import payload. */
export interface ImportSchema {
  /** Stable identifier of the import kind. */
  name: ImportSchemaName;
  /** Fields that must be present and non-null in the payload. */
  requiredFields: readonly string[];
  /** Typed checks keyed by field name. */
  fields: Readonly<Record<string, ImportFieldCheck>>;
}

/** Normalized payload returned when validation succeeds; `null` otherwise. */
export type NormalizedImport = Record<string, string | number | boolean>;

/** Outcome of validating a payload against a schema. */
export interface ImportVerifyResult {
  ok: boolean;
  toolName: string;
  /** Sorted `field: reason` strings; empty when `ok` is `true`. */
  errors: string[];
  /** Normalized values when `ok` is `true`, `null` otherwise. */
  normalized: NormalizedImport | null;
}

/** Parameters accepted by the `bitts-import-verify` tool. */
export interface BittsImportVerifyArgs {
  /** Schema to validate against; a schema name or a pinned schema object. */
  schema: ImportSchemaName | ImportSchema;
  /** Import payload to validate. */
  payload: unknown;
}

/** MCP-style read-only tool descriptor for `bitts-import-verify`. */
export interface BittsImportVerifyTool {
  name: "bitts-import-verify";
  description: string;
  readOnly: true;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
  inputSchema: Record<string, unknown>;
  handler: (args: BittsImportVerifyArgs) => ImportVerifyResult;
}

/** MCP tool name reported in every result. */
export const BITTS_IMPORT_VERIFY_TOOL_NAME = "bitts-import-verify" as const;

/** Pinned schemas available to `bitts-import-verify`, keyed by schema name. */
export const IMPORT_SCHEMAS: Readonly<Record<string, ImportSchema>> = Object.freeze({
  "subnet-registration": {
    name: "subnet-registration",
    requiredFields: ["netuid", "subnetName", "ownerHotkey", "registrationCostTao"],
    fields: {
      netuid: { type: "number", min: 0, max: 65_535 },
      subnetName: { type: "string", minLength: 1, maxLength: 64 },
      ownerHotkey: { type: "string", minLength: 1 },
      registrationCostTao: { type: "number", min: 0 },
      active: { type: "boolean" },
    },
  },
  "subnet-metadata": {
    name: "subnet-metadata",
    requiredFields: ["netuid", "notes"],
    fields: {
      netuid: { type: "number", min: 0, max: 65_535 },
      notes: { type: "string", maxLength: 512 },
      verified: { type: "boolean" },
      version: { type: "number", min: 1, integer: true },
    },
  },
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolve an `ImportSchema` from a schema object or a pinned schema name. */
function resolveSchema(schema: ImportSchema | ImportSchemaName): ImportSchema {
  if (typeof schema === "string") {
    const resolved = IMPORT_SCHEMAS[schema];
    if (resolved === undefined) {
      throw new Error(`Unknown import schema: ${schema}`);
    }
    return resolved;
  }
  if (!isPlainObject(schema) || typeof schema.name !== "string" || !Array.isArray(schema.requiredFields)) {
    throw new Error("Invalid import schema: expected a name and a requiredFields list");
  }
  return schema;
}

/** Validate one present, non-null value; returns `[error, normalized]`. */
function checkField(
  field: string,
  value: unknown,
  check: ImportFieldCheck,
): [string | undefined, string | number | boolean | undefined] {
  if (check.type === "string") {
    if (typeof value !== "string") return [`wrong type: expected string, got ${typeof value}`, undefined];
    const trimmed = value.trim();
    if (check.minLength !== undefined && trimmed.length < check.minLength) {
      return [`out of range: length must be at least ${check.minLength}`, undefined];
    }
    if (check.maxLength !== undefined && trimmed.length > check.maxLength) {
      return [`out of range: length must be at most ${check.maxLength}`, undefined];
    }
    return [undefined, trimmed];
  }

  if (check.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return [`wrong type: expected number, got ${typeof value === "number" ? "non-finite number" : typeof value}`, undefined];
    }
    if (check.integer === true && !Number.isInteger(value)) {
      return ["wrong type: expected integer", undefined];
    }
    if ((check.min !== undefined && value < check.min) || (check.max !== undefined && value > check.max)) {
      const bound =
        check.min !== undefined && check.max !== undefined
          ? `[${check.min}, ${check.max}]`
          : check.min !== undefined
            ? `>= ${check.min}`
            : `<= ${check.max}`;
      return [`out of range: ${value} is outside ${bound}`, undefined];
    }
    if (Object.is(value, -0)) return [undefined, 0];
    return [undefined, value];
  }

  if (typeof value !== "boolean") return [`wrong type: expected boolean, got ${typeof value}`, undefined];
  return [undefined, value];
}

/**
 * Validate `payload` against `schema`.
 *
 * Fields listed in `schema.requiredFields` are reported as `missing` when they
 * are absent, null, undefined or blank strings. Schema fields are checked in
 * sorted name order, and the returned errors are sorted lexicographically.
 * When every check passes, `normalized` holds the trimmed strings, numbers and
 * booleans keyed by sorted field name.
 */
export function validateImportPayload(payload: unknown, schema: ImportSchema): ImportVerifyResult {
  const resolved = resolveSchema(schema);
  const errors: string[] = [];
  const normalized: NormalizedImport = {};
  const source = isPlainObject(payload) ? payload : {};
  const fields = isPlainObject(resolved.fields) ? resolved.fields : {};
  const required = new Set(resolved.requiredFields);

  if (!isPlainObject(payload)) {
    errors.push("payload: wrong type: expected object");
  }

  for (const field of [...required].sort()) {
    const value = source[field];
    if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
      errors.push(`${field}: missing`);
    }
  }

  for (const field of Object.keys(fields).sort()) {
    const check = fields[field];
    const value = source[field];
    const isMissing =
      value === undefined || value === null || (typeof value === "string" && value.trim() === "" && required.has(field));
    if (isMissing) continue; // already reported as `missing` above
    // Optional fields set to null are treated as absent and omitted from the normalized output.
    if (value === null || value === undefined) continue;
    if (!isPlainObject(check) || (check.type !== "string" && check.type !== "number" && check.type !== "boolean")) {
      errors.push(`${field}: invalid schema check`);
      continue;
    }
    const [reason, normalizedValue] = checkField(field, value, check);
    if (reason !== undefined) {
      errors.push(`${field}: ${reason}`);
    } else if (normalizedValue !== undefined) {
      normalized[field] = normalizedValue;
    }
  }

  errors.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const ok = errors.length === 0;
  const sortedNormalized: NormalizedImport = {};
  if (ok) {
    for (const field of Object.keys(normalized).sort()) {
      sortedNormalized[field] = normalized[field];
    }
  }
  return {
    ok,
    toolName: BITTS_IMPORT_VERIFY_TOOL_NAME,
    errors,
    normalized: ok ? sortedNormalized : null,
  };
}

/** Build the read-only MCP-style descriptor for the `bitts-import-verify` tool. */
export function buildBittsImportVerifyTool(): BittsImportVerifyTool {
  return {
    name: BITTS_IMPORT_VERIFY_TOOL_NAME,
    description:
      "Validate a structured subnet-import payload against a pinned schema and return sorted field errors and normalized values.",
    readOnly: true,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["schema", "payload"],
      additionalProperties: false,
      properties: {
        schema: {
          description: "Schema name (see schemaNames) or a pinned ImportSchema object.",
          oneOf: [
            { type: "string", enum: Object.keys(IMPORT_SCHEMAS).sort() },
            {
              type: "object",
              required: ["name", "requiredFields", "fields"],
              additionalProperties: false,
              properties: {
                name: { type: "string", minLength: 1 },
                requiredFields: { type: "array", items: { type: "string" } },
                fields: {
                  type: "object",
                  additionalProperties: {
                    type: "object",
                    required: ["type"],
                    properties: {
                      type: { type: "string", enum: ["string", "number", "boolean"] },
                      min: { type: "number" },
                      max: { type: "number" },
                      integer: { type: "boolean" },
                      minLength: { type: "number", minimum: 0 },
                      maxLength: { type: "number", minimum: 0 },
                    },
                  },
                },
              },
            },
          ],
        },
        payload: { type: "object", description: "Subnet-import payload to validate." },
      },
    },
    handler: (args: BittsImportVerifyArgs): ImportVerifyResult => {
      const input = isPlainObject(args) ? args : ({} as Partial<BittsImportVerifyArgs>);
      const schema = resolveSchema(input.schema as ImportSchema | ImportSchemaName);
      return validateImportPayload(input.payload, schema);
    },
  };
}
