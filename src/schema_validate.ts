/**
 * Validation of MCP tool call arguments against a subset of JSON Schema.
 *
 * Supported keywords: `type`, `required`, `properties`, `additionalProperties`,
 * `minimum`, `maximum`, `enum` and `pattern`. Unknown keywords are ignored.
 *
 * Errors are reported with a JSONPath-like location (`$` is the arguments
 * object itself) in a deterministic order: schema keywords in a fixed order,
 * declared properties in schema order, then undeclared properties sorted by name.
 */

/** JSON value types understood by the `type` keyword. */
export type SchemaType =
  | "object"
  | "array"
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "null";

/** The supported JSON Schema subset. */
export interface ToolArgsSchema {
  type?: SchemaType | SchemaType[];
  required?: string[];
  properties?: Record<string, ToolArgsSchema>;
  additionalProperties?: boolean | ToolArgsSchema;
  minimum?: number;
  maximum?: number;
  enum?: unknown[];
  pattern?: string;
}

/** Outcome of validating tool arguments. */
export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "non-finite number";
    return Number.isInteger(value) ? "integer" : "number";
  }
  return typeof value;
}

function matchesType(value: unknown, type: SchemaType): boolean {
  switch (type) {
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

function childPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

function validateValue(
  value: unknown,
  schema: ToolArgsSchema,
  path: string,
  errors: string[],
): void {
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) {
      errors.push(`${path}: expected type ${types.join(" | ")}, got ${describeType(value)}`);
      // Further keywords would only produce noise for a value of the wrong type.
      return;
    }
  }

  if (schema.enum !== undefined && !schema.enum.some((option) => deepEqual(option, value))) {
    errors.push(
      `${path}: value ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`,
    );
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: value ${value} is less than minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: value ${value} is greater than maximum ${schema.maximum}`);
    }
  }

  if (typeof value === "string" && schema.pattern !== undefined) {
    let regex: RegExp;
    try {
      regex = new RegExp(schema.pattern, "u");
    } catch {
      errors.push(`${path}: schema pattern ${JSON.stringify(schema.pattern)} is invalid`);
      return;
    }
    if (!regex.test(value)) {
      errors.push(
        `${path}: string ${JSON.stringify(value)} does not match pattern ` +
          JSON.stringify(schema.pattern),
      );
    }
  }

  if (isPlainObject(value)) {
    validateObject(value, schema, path, errors);
  }
}

function validateObject(
  value: Record<string, unknown>,
  schema: ToolArgsSchema,
  path: string,
  errors: string[],
): void {
  const properties = schema.properties ?? {};

  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(value, key)) {
      errors.push(`${childPath(path, key)}: required property is missing`);
    }
  }

  for (const [key, propertySchema] of Object.entries(properties)) {
    if (Object.hasOwn(value, key)) {
      validateValue(value[key], propertySchema, childPath(path, key), errors);
    }
  }

  const additional = schema.additionalProperties;
  if (additional === undefined || additional === true) return;

  const extraKeys = Object.keys(value)
    .filter((key) => !Object.hasOwn(properties, key))
    .sort();
  for (const key of extraKeys) {
    if (additional === false) {
      errors.push(`${childPath(path, key)}: additional property is not allowed`);
    } else {
      validateValue(value[key], additional, childPath(path, key), errors);
    }
  }
}

/**
 * Validate MCP tool call arguments against `schema`.
 *
 * Never throws for malformed input; every problem is reported in `errors`.
 */
export function validateToolArgs(args: unknown, schema: ToolArgsSchema): ValidationResult {
  const errors: string[] = [];
  validateValue(args, schema, "$", errors);
  return { valid: errors.length === 0, errors };
}
