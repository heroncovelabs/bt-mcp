import { describe, expect, it } from "vitest";
import {
  buildOpenApiBridgeSchema,
  listBridgeTools,
  OPENAPI_VERSION,
  TOOL_PATH_PREFIX,
} from "../src/openapi_bridge_schema.js";
import type { RegisteredTool } from "../src/registry.js";
import { SUBNET_COMPARE_QUALIFIED_NAME } from "../src/subnet_compare_tool.js";
import { SUBNET_HEALTH_QUALIFIED_NAME } from "../src/subnet_health_tool.js";
import { listToolDefinitions } from "../src/tools.js";
import { VALIDATOR_WEIGHTS_AUDIT_TOOL } from "../src/validator_weights_tool.js";

type Doc = Record<string, any>;

function tool(overrides: Partial<RegisteredTool> = {}): RegisteredTool {
  return {
    subnetUid: 7,
    name: "echo",
    description: "Echo a value.",
    inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    qualifiedName: "sn7_echo",
    ...overrides,
  };
}

describe("listBridgeTools", () => {
  it("includes every bt-mcp tool sorted by qualified name", () => {
    const names = listBridgeTools().map((t) => t.qualifiedName);
    expect(names).toEqual([
      SUBNET_COMPARE_QUALIFIED_NAME,
      "sn0_finney_chain_status",
      "sn0_subnet_epoch_window",
      SUBNET_HEALTH_QUALIFIED_NAME,
      "sn0_subnet_metagraph_summary",
      VALIDATOR_WEIGHTS_AUDIT_TOOL,
      "sn0_wallet_balance_readonly",
    ]);
    expect(names).toEqual([...names].sort());
    for (const def of listToolDefinitions()) expect(names).toContain(def.qualifiedName);
  });
});

describe("buildOpenApiBridgeSchema", () => {
  it("emits an OpenAPI 3.1 document with one POST operation per bt-mcp tool", () => {
    const doc: Doc = buildOpenApiBridgeSchema();
    expect(doc.openapi).toBe(OPENAPI_VERSION);
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info).toMatchObject({ title: "bt-mcp read-only tools", version: "0.1.0" });
    expect(doc.servers).toBeUndefined();
    expect(doc.tags).toEqual([{ name: "sn0" }]);

    const expectedPaths = listBridgeTools().map((t) => `${TOOL_PATH_PREFIX}${t.qualifiedName}`);
    expect(Object.keys(doc.paths)).toEqual(expectedPaths);
    for (const [path, item] of Object.entries<Doc>(doc.paths)) {
      expect(Object.keys(item)).toEqual(["post"]);
      expect(item.post["x-read-only"]).toBe(true);
      expect(path).toBe(`/tools/${item.post.operationId}`);
      expect(item.post["x-mcp-tool"]).toBe(item.post.operationId);
    }
  });

  it("reuses each tool's inputSchema as the JSON request body schema", () => {
    const doc: Doc = buildOpenApiBridgeSchema();
    for (const def of listBridgeTools()) {
      const op = doc.paths[`/tools/${def.qualifiedName}`].post;
      expect(op.requestBody.content["application/json"].schema).toEqual(def.inputSchema);
      expect(op.summary).toBe(def.description);
      expect(op.tags).toEqual(["sn0"]);
    }
  });

  it("only requires a request body when the tool has required arguments", () => {
    const doc: Doc = buildOpenApiBridgeSchema();
    expect(doc.paths["/tools/sn0_finney_chain_status"].post.requestBody.required).toBe(false);
    expect(doc.paths["/tools/sn0_subnet_epoch_window"].post.requestBody.required).toBe(true);
    const noRequired = buildOpenApiBridgeSchema([tool({ inputSchema: { type: "object" } })]) as Doc;
    expect(noRequired.paths["/tools/sn7_echo"].post.requestBody.required).toBe(false);
  });

  it("wires shared result and error responses through resolvable component refs", () => {
    const doc: Doc = buildOpenApiBridgeSchema();
    const op = doc.paths["/tools/sn0_wallet_balance_readonly"].post;
    expect(op.responses).toEqual({
      "200": { $ref: "#/components/responses/ToolResult" },
      "400": { $ref: "#/components/responses/ToolError" },
    });
    const resolve = (ref: string): unknown =>
      ref
        .replace(/^#\//, "")
        .split("/")
        .reduce<any>((node, key) => node?.[key], doc);
    for (const response of Object.values<Doc>(op.responses)) {
      const target = resolve(response.$ref) as Doc;
      expect(target).toBeDefined();
      expect(resolve(target.content["application/json"].schema.$ref)).toBeDefined();
    }
    expect(doc.components.schemas.ToolError.required).toEqual(["error"]);
    expect(doc.components.schemas.ToolResult.required).toEqual(["result"]);
  });

  it("is deterministic and JSON-serialisable", () => {
    const first = JSON.stringify(buildOpenApiBridgeSchema());
    expect(JSON.stringify(buildOpenApiBridgeSchema())).toBe(first);
    expect(JSON.parse(first)).toEqual(buildOpenApiBridgeSchema());
  });

  it("sorts custom tools and tags regardless of input order", () => {
    const tools = [
      tool({ subnetUid: 9, qualifiedName: "sn9_b" }),
      tool({ subnetUid: 2, qualifiedName: "sn2_a" }),
      tool({ subnetUid: 9, qualifiedName: "sn9_a" }),
    ];
    const doc: Doc = buildOpenApiBridgeSchema(tools);
    expect(Object.keys(doc.paths)).toEqual(["/tools/sn2_a", "/tools/sn9_a", "/tools/sn9_b"]);
    expect(doc.tags).toEqual([{ name: "sn2" }, { name: "sn9" }]);
    expect(tools.map((t) => t.qualifiedName)).toEqual(["sn9_b", "sn2_a", "sn9_a"]);
  });

  it("deep-copies input schemas so the document cannot mutate tool definitions", () => {
    const original = tool();
    const doc: Doc = buildOpenApiBridgeSchema([original]);
    const schema = doc.paths["/tools/sn7_echo"].post.requestBody.content["application/json"].schema;
    expect(schema).not.toBe(original.inputSchema);
    schema.properties.value.type = "number";
    expect((original.inputSchema.properties as Doc).value.type).toBe("string");
  });

  it("falls back to the qualified name when the description is blank", () => {
    const doc: Doc = buildOpenApiBridgeSchema([tool({ description: "   " })]);
    expect(doc.paths["/tools/sn7_echo"].post.summary).toBe("sn7_echo");
  });

  it("produces an empty paths object for an empty tool list", () => {
    const doc: Doc = buildOpenApiBridgeSchema([]);
    expect(doc.paths).toEqual({});
    expect(doc.tags).toEqual([]);
    expect(doc.openapi).toBe("3.1.0");
  });

  it("applies title, version and server options", () => {
    const doc: Doc = buildOpenApiBridgeSchema([], {
      title: "Bridge",
      version: "2.0.0",
      serverUrl: "http://localhost:8080",
    });
    expect(doc.info).toMatchObject({ title: "Bridge", version: "2.0.0" });
    expect(doc.servers).toEqual([{ url: "http://localhost:8080" }]);
  });

  it("rejects blank or non-string options", () => {
    expect(() => buildOpenApiBridgeSchema([], { title: "  " })).toThrow(/option "title"/);
    expect(() => buildOpenApiBridgeSchema([], { serverUrl: "" })).toThrow(/option "serverUrl"/);
    expect(() => buildOpenApiBridgeSchema([], { version: 1 as unknown as string })).toThrow(/option "version"/);
  });

  it("rejects non-array tool lists and malformed tools", () => {
    expect(() => buildOpenApiBridgeSchema({} as unknown as RegisteredTool[])).toThrow(/must be an array/);
    expect(() => buildOpenApiBridgeSchema([null as unknown as RegisteredTool])).toThrow(/index 0/);
    expect(() =>
      buildOpenApiBridgeSchema([tool({ qualifiedName: undefined as unknown as string })]),
    ).toThrow(/qualifiedName/);
    expect(() =>
      buildOpenApiBridgeSchema([tool({ inputSchema: [] as unknown as Record<string, unknown> })]),
    ).toThrow(/object inputSchema/);
  });

  it("rejects qualified names that are not path-safe", () => {
    for (const qualifiedName of ["", "sn7/../admin", "sn7 echo", "SN7_Echo", "sn7_{x}"]) {
      expect(() => buildOpenApiBridgeSchema([tool({ qualifiedName })])).toThrow(/not path-safe/);
    }
  });

  it("rejects duplicate qualified names", () => {
    expect(() => buildOpenApiBridgeSchema([tool(), tool()])).toThrow(/duplicate qualified tool name "sn7_echo"/);
  });
});
