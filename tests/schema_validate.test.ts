import { describe, expect, it } from "vitest";
import { type ToolArgsSchema, validateToolArgs } from "../src/schema_validate.js";

const transferSchema: ToolArgsSchema = {
  type: "object",
  required: ["netuid", "dest"],
  properties: {
    netuid: { type: "integer", minimum: 0, maximum: 1024 },
    dest: { type: "string", pattern: "^5[A-Za-z0-9]{3,}$" },
    amount: { type: "number", minimum: 0 },
    mode: { enum: ["fast", "safe"] },
    memo: { type: ["string", "null"] },
  },
  additionalProperties: false,
};

describe("validateToolArgs happy paths", () => {
  it("accepts arguments satisfying every keyword", () => {
    expect(
      validateToolArgs(
        { netuid: 76, dest: "5Abc123", amount: 1.5, mode: "safe", memo: null },
        transferSchema,
      ),
    ).toEqual({ valid: true, errors: [] });
  });

  it("accepts arguments with only the required properties", () => {
    expect(validateToolArgs({ netuid: 0, dest: "5xyz" }, transferSchema).valid).toBe(true);
  });

  it("accepts anything against an empty schema", () => {
    for (const value of [{}, { a: 1 }, [], "x", 0, null, true]) {
      expect(validateToolArgs(value, {})).toEqual({ valid: true, errors: [] });
    }
  });

  it("allows undeclared properties when additionalProperties is omitted or true", () => {
    const args = { known: 1, extra: "x" };
    const properties = { known: { type: "integer" as const } };

    expect(validateToolArgs(args, { type: "object", properties }).valid).toBe(true);
    expect(
      validateToolArgs(args, { type: "object", properties, additionalProperties: true }).valid,
    ).toBe(true);
  });
});

describe("validateToolArgs type", () => {
  it.each([
    ["object", {}],
    ["array", []],
    ["string", ""],
    ["number", 1.5],
    ["number", 3],
    ["integer", 3],
    ["integer", -0],
    ["boolean", false],
    ["null", null],
  ] as const)("accepts type %s for %j", (type, value) => {
    expect(validateToolArgs(value, { type }).valid).toBe(true);
  });

  it.each([
    ["object", [], "array"],
    ["object", null, "null"],
    ["array", {}, "object"],
    ["string", 1, "integer"],
    ["number", "1", "string"],
    ["number", Number.NaN, "non-finite number"],
    ["number", Number.POSITIVE_INFINITY, "non-finite number"],
    ["integer", 1.5, "number"],
    ["boolean", 0, "integer"],
    ["null", undefined, "undefined"],
  ] as const)("rejects type %s for %j", (type, value, got) => {
    expect(validateToolArgs(value, { type })).toEqual({
      valid: false,
      errors: [`$: expected type ${type}, got ${got}`],
    });
  });

  it("accepts a union of types and lists them on mismatch", () => {
    const schema: ToolArgsSchema = { type: ["string", "null"] };

    expect(validateToolArgs("x", schema).valid).toBe(true);
    expect(validateToolArgs(null, schema).valid).toBe(true);
    expect(validateToolArgs(1, schema).errors).toEqual([
      "$: expected type string | null, got integer",
    ]);
  });

  it("skips other keywords once the type does not match", () => {
    expect(validateToolArgs("abc", { type: "number", minimum: 5, enum: [1] }).errors).toEqual([
      "$: expected type number, got string",
    ]);
  });

  it("rejects non-object arguments for an object schema", () => {
    expect(validateToolArgs(undefined, transferSchema).errors).toEqual([
      "$: expected type object, got undefined",
    ]);
  });
});

describe("validateToolArgs required", () => {
  it("reports every missing required property in schema order", () => {
    expect(validateToolArgs({}, transferSchema)).toEqual({
      valid: false,
      errors: ["$.netuid: required property is missing", "$.dest: required property is missing"],
    });
  });

  it("treats a present property with value undefined as present", () => {
    const schema: ToolArgsSchema = { required: ["a"] };

    expect(validateToolArgs({ a: undefined }, schema).valid).toBe(true);
  });

  it("does not consider inherited properties", () => {
    const args = Object.create({ a: 1 }) as Record<string, unknown>;

    expect(validateToolArgs(args, { required: ["a"] }).errors).toEqual([
      "$.a: required property is missing",
    ]);
  });
});

describe("validateToolArgs additionalProperties", () => {
  it("rejects undeclared properties in sorted order when false", () => {
    expect(
      validateToolArgs({ netuid: 1, dest: "5abc", zeta: 1, alpha: 2 }, transferSchema).errors,
    ).toEqual([
      "$.alpha: additional property is not allowed",
      "$.zeta: additional property is not allowed",
    ]);
  });

  it("validates undeclared properties against a schema", () => {
    const schema: ToolArgsSchema = {
      type: "object",
      properties: { id: { type: "string" } },
      additionalProperties: { type: "integer", minimum: 0 },
    };

    expect(validateToolArgs({ id: "x", a: 1, b: 2 }, schema).valid).toBe(true);
    expect(validateToolArgs({ id: "x", b: -1, a: "1" }, schema).errors).toEqual([
      "$.a: expected type integer, got string",
      "$.b: value -1 is less than minimum 0",
    ]);
  });

  it("quotes property names that are not plain identifiers", () => {
    expect(
      validateToolArgs({ "my key": 1 }, { type: "object", additionalProperties: false }).errors,
    ).toEqual(['$["my key"]: additional property is not allowed']);
  });
});

describe("validateToolArgs minimum and maximum", () => {
  const schema: ToolArgsSchema = { type: "number", minimum: -1, maximum: 10 };

  it("treats bounds as inclusive", () => {
    expect(validateToolArgs(-1, schema).valid).toBe(true);
    expect(validateToolArgs(10, schema).valid).toBe(true);
  });

  it("rejects values outside the bounds", () => {
    expect(validateToolArgs(-1.5, schema).errors).toEqual([
      "$: value -1.5 is less than minimum -1",
    ]);
    expect(validateToolArgs(10.01, schema).errors).toEqual([
      "$: value 10.01 is greater than maximum 10",
    ]);
  });

  it("ignores bounds for non-numeric values when no type is given", () => {
    expect(validateToolArgs("100", { minimum: 0, maximum: 1 }).valid).toBe(true);
  });
});

describe("validateToolArgs enum", () => {
  it("accepts any listed value including null and structured values", () => {
    const schema: ToolArgsSchema = { enum: ["a", 1, null, [1, 2], { k: "v" }] };

    for (const value of ["a", 1, null, [1, 2], { k: "v" }]) {
      expect(validateToolArgs(value, schema).valid).toBe(true);
    }
  });

  it("rejects values not listed, comparing structurally and strictly", () => {
    const schema: ToolArgsSchema = { enum: ["1", [1, 2], { k: "v" }] };

    for (const value of [1, [2, 1], [1, 2, 3], { k: "w" }, { k: "v", x: 1 }]) {
      expect(validateToolArgs(value, schema).valid).toBe(false);
    }
    expect(validateToolArgs(1, schema).errors).toEqual([
      '$: value 1 is not one of ["1",[1,2],{"k":"v"}]',
    ]);
  });

  it("rejects everything for an empty enum", () => {
    expect(validateToolArgs("x", { enum: [] }).valid).toBe(false);
  });
});

describe("validateToolArgs pattern", () => {
  it("matches unanchored patterns anywhere in the string", () => {
    expect(validateToolArgs("abc123", { type: "string", pattern: "\\d+" }).valid).toBe(true);
  });

  it("rejects strings that do not match", () => {
    expect(validateToolArgs("abc", { type: "string", pattern: "^\\d+$" }).errors).toEqual([
      '$: string "abc" does not match pattern "^\\\\d+$"',
    ]);
  });

  it("supports unicode patterns", () => {
    expect(validateToolArgs("τ", { pattern: "^\\p{L}$" }).valid).toBe(true);
  });

  it("reports an invalid pattern instead of throwing", () => {
    expect(validateToolArgs("abc", { pattern: "(" }).errors).toEqual([
      '$: schema pattern "(" is invalid',
    ]);
  });

  it("ignores pattern for non-string values", () => {
    expect(validateToolArgs(5, { pattern: "^x$" }).valid).toBe(true);
  });
});

describe("validateToolArgs nesting and determinism", () => {
  const nestedSchema: ToolArgsSchema = {
    type: "object",
    required: ["filter"],
    properties: {
      filter: {
        type: "object",
        required: ["netuid"],
        properties: {
          netuid: { type: "integer", minimum: 0 },
          name: { type: "string", pattern: "^[a-z]+$" },
        },
        additionalProperties: false,
      },
    },
  };

  it("reports nested errors with full paths", () => {
    expect(
      validateToolArgs({ filter: { name: "Bad", extra: true } }, nestedSchema).errors,
    ).toEqual([
      "$.filter.netuid: required property is missing",
      '$.filter.name: string "Bad" does not match pattern "^[a-z]+$"',
      "$.filter.extra: additional property is not allowed",
    ]);
  });

  it("orders errors by schema, not by argument key order", () => {
    const a = validateToolArgs({ dest: 1, netuid: -1, z: 0, y: 0 }, transferSchema);
    const b = validateToolArgs({ y: 0, z: 0, netuid: -1, dest: 1 }, transferSchema);

    expect(a).toEqual(b);
    expect(a.errors).toEqual([
      "$.netuid: value -1 is less than minimum 0",
      "$.dest: expected type string, got integer",
      "$.y: additional property is not allowed",
      "$.z: additional property is not allowed",
    ]);
  });

  it("returns identical results for repeated calls and does not mutate inputs", () => {
    const args = { netuid: 2000, dest: "x", mode: "slow" };
    const argsCopy = structuredClone(args);
    const schemaCopy = structuredClone(transferSchema);

    const first = validateToolArgs(args, transferSchema);

    expect(validateToolArgs(args, transferSchema)).toEqual(first);
    expect(args).toEqual(argsCopy);
    expect(transferSchema).toEqual(schemaCopy);
  });
});
