import { describe, expect, it } from "vitest";
import {
  BITTS_IMPORT_VERIFY_TOOL_NAME,
  buildBittsImportVerifyTool,
  IMPORT_SCHEMAS,
  validateImportPayload,
  type ImportSchema,
} from "../src/bitts_import_verify_tool.js";

const SUBNET_SCHEMA: ImportSchema = {
  name: "subnet-import-test",
  requiredFields: ["netuid", "subnetName", "ownerHotkey", "registrationCostTao"],
  fields: {
    netuid: { type: "number", min: 0, max: 65_535 },
    subnetName: { type: "string", minLength: 1, maxLength: 32 },
    ownerHotkey: { type: "string", minLength: 1 },
    registrationCostTao: { type: "number", min: 0, max: 1_000_000 },
    active: { type: "boolean" },
  },
};

const VALID_PAYLOAD = {
  netuid: 76,
  subnetName: "  templar  ",
  ownerHotkey: " 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY ",
  registrationCostTao: 0.5,
  active: true,
};

describe("validateImportPayload", () => {
  it("accepts a valid payload and returns normalized values", () => {
    const result = validateImportPayload(VALID_PAYLOAD, SUBNET_SCHEMA);
    expect(result).toEqual({
      ok: true,
      toolName: "bitts-import-verify",
      errors: [],
      normalized: {
        active: true,
        netuid: 76,
        ownerHotkey: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
        registrationCostTao: 0.5,
        subnetName: "templar",
      },
    });
  });

  it("reports missing required fields", () => {
    const result = validateImportPayload({ netuid: 1, subnetName: "sn1" }, SUBNET_SCHEMA);
    expect(result.ok).toBe(false);
    expect(result.normalized).toBeNull();
    expect(result.errors).toEqual(["ownerHotkey: missing", "registrationCostTao: missing"]);
  });

  it("treats blank required strings and null values as missing", () => {
    const result = validateImportPayload(
      { netuid: 1, subnetName: "   ", ownerHotkey: null, registrationCostTao: 1 },
      SUBNET_SCHEMA,
    );
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(["ownerHotkey: missing", "subnetName: missing"]);
  });

  it("reports wrong types for string, number and boolean fields", () => {
    const result = validateImportPayload(
      { netuid: "76", subnetName: 12, ownerHotkey: "5Hk", registrationCostTao: true, active: "yes" },
      SUBNET_SCHEMA,
    );
    expect(result.ok).toBe(false);
    expect(result.normalized).toBeNull();
    expect(result.errors).toEqual([
      "active: wrong type: expected boolean, got string",
      "netuid: wrong type: expected number, got string",
      "registrationCostTao: wrong type: expected number, got boolean",
      "subnetName: wrong type: expected string, got number",
    ]);
  });

  it("rejects non-finite numbers and fractions for integer fields", () => {
    const nonFinite = validateImportPayload({ ...VALID_PAYLOAD, registrationCostTao: Number.NaN }, SUBNET_SCHEMA);
    expect(nonFinite.errors).toEqual(["registrationCostTao: wrong type: expected number, got non-finite number"]);

    const fractional = validateImportPayload(
      { ...VALID_PAYLOAD, netuid: 1.5 },
      { ...SUBNET_SCHEMA, fields: { ...SUBNET_SCHEMA.fields, netuid: { type: "number", integer: true } } },
    );
    expect(fractional.errors).toEqual(["netuid: wrong type: expected integer"]);

    const decimal = validateImportPayload({ ...VALID_PAYLOAD, registrationCostTao: 0.5 }, SUBNET_SCHEMA);
    expect(decimal.ok).toBe(true);
  });

  it("reports out-of-range numbers using inclusive bounds", () => {
    const low = validateImportPayload({ ...VALID_PAYLOAD, registrationCostTao: -1 }, SUBNET_SCHEMA);
    expect(low.errors).toEqual(["registrationCostTao: out of range: -1 is outside [0, 1000000]"]);

    const high = validateImportPayload({ ...VALID_PAYLOAD, netuid: 65_536 }, SUBNET_SCHEMA);
    expect(high.errors).toEqual(["netuid: out of range: 65536 is outside [0, 65535]"]);

    const edges = validateImportPayload({ ...VALID_PAYLOAD, netuid: 0, registrationCostTao: 1_000_000 }, SUBNET_SCHEMA);
    expect(edges.ok).toBe(true);
    expect(edges.normalized?.netuid).toBe(0);
    expect(edges.normalized?.registrationCostTao).toBe(1_000_000);
  });

  it("enforces string length bounds after trimming", () => {
    const tooLong = validateImportPayload({ ...VALID_PAYLOAD, subnetName: "x".repeat(33) }, SUBNET_SCHEMA);
    expect(tooLong.errors).toEqual(["subnetName: out of range: length must be at most 32"]);

    const tooShort = validateImportPayload(
      { ...VALID_PAYLOAD, ownerHotkey: "   ", subnetName: " x " },
      {
        ...SUBNET_SCHEMA,
        fields: { ...SUBNET_SCHEMA.fields, subnetName: { type: "string", minLength: 2 } },
      },
    );
    expect(tooShort.ok).toBe(false);
    expect(tooShort.errors).toEqual([
      "ownerHotkey: missing",
      "subnetName: out of range: length must be at least 2",
    ]);
  });

  it("returns sorted errors when several error kinds occur together", () => {
    const result = validateImportPayload(
      { subnetName: "  sn  ", active: 1, netuid: -5, ownerHotkey: 7 },
      SUBNET_SCHEMA,
    );
    expect(result.ok).toBe(false);
    expect(result.normalized).toBeNull();
    expect(result.errors).toEqual([
      "active: wrong type: expected boolean, got number",
      "netuid: out of range: -5 is outside [0, 65535]",
      "ownerHotkey: wrong type: expected string, got number",
      "registrationCostTao: missing",
    ]);
    expect([...result.errors].sort()).toEqual(result.errors);
  });

  it("rejects non-object payloads and reports every required field", () => {
    const result = validateImportPayload("not-an-object", SUBNET_SCHEMA);
    expect(result.ok).toBe(false);
    expect(result.normalized).toBeNull();
    expect(result.errors).toEqual([
      "netuid: missing",
      "ownerHotkey: missing",
      "payload: wrong type: expected object",
      "registrationCostTao: missing",
      "subnetName: missing",
    ]);
  });

  it("omits optional fields that are absent or null", () => {
    const result = validateImportPayload({ ...VALID_PAYLOAD, active: null }, SUBNET_SCHEMA);
    expect(result.ok).toBe(true);
    expect(result.normalized).not.toHaveProperty("active");
    expect(Object.keys(result.normalized ?? {})).toEqual([
      "netuid",
      "ownerHotkey",
      "registrationCostTao",
      "subnetName",
    ]);
  });

  it("is deterministic across repeated runs", () => {
    const payload = { netuid: "x", subnetName: 3 };
    expect(validateImportPayload(payload, SUBNET_SCHEMA)).toEqual(validateImportPayload(payload, SUBNET_SCHEMA));
  });

  it("validates against the pinned subnet-registration schema", () => {
    const result = validateImportPayload(
      { netuid: 64, subnetName: " unit ", ownerHotkey: "5Hk", registrationCostTao: 2 },
      IMPORT_SCHEMAS["subnet-registration"],
    );
    expect(result.ok).toBe(true);
    expect(result.normalized).toEqual({
      netuid: 64,
      ownerHotkey: "5Hk",
      registrationCostTao: 2,
      subnetName: "unit",
    });
  });
});

describe("buildBittsImportVerifyTool", () => {
  it("returns a read-only descriptor named bitts-import-verify", () => {
    const tool = buildBittsImportVerifyTool();
    const again = buildBittsImportVerifyTool();
    expect({ ...tool, handler: undefined }).toEqual({ ...again, handler: undefined });
    expect(tool.name).toBe("bitts-import-verify");
    expect(tool.name).toBe(BITTS_IMPORT_VERIFY_TOOL_NAME);
    expect(tool.readOnly).toBe(true);
    expect(tool.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(tool.inputSchema.type).toBe("object");
    expect(tool.inputSchema.required).toEqual(["schema", "payload"]);
    expect(typeof tool.handler).toBe("function");
  });

  it("handler delegates to validateImportPayload for schema objects", () => {
    const tool = buildBittsImportVerifyTool();
    expect(tool.handler({ schema: SUBNET_SCHEMA, payload: VALID_PAYLOAD })).toEqual(
      validateImportPayload(VALID_PAYLOAD, SUBNET_SCHEMA),
    );
  });

  it("handler resolves pinned schema names", () => {
    const tool = buildBittsImportVerifyTool();
    const result = tool.handler({
      schema: "subnet-registration",
      payload: { netuid: -1, subnetName: "", ownerHotkey: "5Hk", registrationCostTao: 1 },
    });
    expect(result.ok).toBe(false);
    expect(result.toolName).toBe("bitts-import-verify");
    expect(result.errors).toEqual([
      "netuid: out of range: -1 is outside [0, 65535]",
      "subnetName: missing",
    ]);
  });

  it("handler throws for an unknown schema name", () => {
    const tool = buildBittsImportVerifyTool();
    expect(() => tool.handler({ schema: "does-not-exist", payload: {} })).toThrow(/Unknown import schema/);
  });
});
