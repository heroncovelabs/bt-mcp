import { describe, expect, it } from "vitest";
import { renderToolsMarkdown, type ToolDocDefinition } from "../src/schema_docs.js";
import { listToolDefinitions } from "../src/tools.js";

const epochTool: ToolDocDefinition = {
  name: "sn0_epoch_window",
  description: "Compute the current epoch window of a subnet.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: 65535, description: "Subnet netuid" },
      verbose: { type: "boolean", description: "Include extra detail" },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};

describe("renderToolsMarkdown", () => {
  it("renders a full tool section", () => {
    expect(renderToolsMarkdown([epochTool])).toBe(
      [
        "# Tool reference",
        "",
        "## `sn0_epoch_window`",
        "",
        "`read-only`",
        "",
        "Compute the current epoch window of a subnet.",
        "",
        "### Parameters",
        "",
        "| Name | Type | Required | Description |",
        "| --- | --- | --- | --- |",
        "| `netuid` | integer | yes | Subnet netuid (min: 0; max: 65535) |",
        "| `verbose` | boolean | no | Include extra detail |",
        "",
        "### Example",
        "",
        "```json",
        "{",
        '  "netuid": 0,',
        '  "verbose": false',
        "}",
        "```",
        "",
      ].join("\n"),
    );
  });

  it("renders a placeholder for an empty tool list", () => {
    expect(renderToolsMarkdown([])).toBe("# Tool reference\n\n_No tools defined._\n");
  });

  it("omits the read-only badge unless readOnlyHint is true", () => {
    const writable = renderToolsMarkdown([{ ...epochTool, annotations: { readOnlyHint: false } }]);
    const unannotated = renderToolsMarkdown([{ ...epochTool, annotations: undefined }]);
    expect(writable).not.toContain("`read-only`");
    expect(unannotated).not.toContain("`read-only`");
  });

  it("sorts tools by name regardless of input order", () => {
    const tools: ToolDocDefinition[] = [
      { name: "b_tool", inputSchema: { type: "object" } },
      { name: "a_tool", inputSchema: { type: "object" } },
      { name: "C_tool", inputSchema: { type: "object" } },
    ];
    const markdown = renderToolsMarkdown(tools);
    const headings = markdown.split("\n").filter((line) => line.startsWith("## "));
    expect(headings).toEqual(["## `C_tool`", "## `a_tool`", "## `b_tool`"]);
    expect(renderToolsMarkdown([...tools].reverse())).toBe(markdown);
  });

  it("does not mutate the input array", () => {
    const tools: ToolDocDefinition[] = [{ name: "z" }, { name: "a" }];
    renderToolsMarkdown(tools);
    expect(tools.map((t) => t.name)).toEqual(["z", "a"]);
  });

  it("handles tools without parameters, description or schema", () => {
    const markdown = renderToolsMarkdown([
      { name: "status", inputSchema: { type: "object", properties: {} } },
      { name: "bare" },
    ]);
    expect(markdown).toContain("## `bare`\n\n### Parameters\n\n_No parameters._\n\n### Example\n\n```json\n{}\n```");
    expect(markdown).toContain("## `status`\n\n### Parameters\n\n_No parameters._");
  });

  it("documents enum, pattern, default and union types", () => {
    const markdown = renderToolsMarkdown([
      {
        name: "query",
        inputSchema: {
          type: "object",
          properties: {
            network: { type: "string", enum: ["finney", "test"], description: "Target network" },
            address: { type: "string", pattern: "^5[A-Za-z0-9]+$" },
            limit: { type: "integer", default: 10 },
            cursor: { type: ["string", "null"] },
            anything: {},
          },
        },
      },
    ]);
    expect(markdown).toContain('| `network` | string | no | Target network (one of: `"finney"`, `"test"`) |');
    expect(markdown).toContain("| `address` | string | no | (pattern: `^5[A-Za-z0-9]+$`) |");
    expect(markdown).toContain("| `limit` | integer | no | (default: `10`) |");
    expect(markdown).toContain("| `cursor` | string \\| null | no |  |");
    expect(markdown).toContain("| `anything` | any | no |  |");
    expect(markdown).toContain(
      ["{", '  "network": "finney",', '  "address": "string",', '  "limit": 10,', '  "cursor": "string",', '  "anything": null', "}"].join("\n"),
    );
  });

  it("derives example values from examples, bounds, arrays and nested objects", () => {
    const markdown = renderToolsMarkdown([
      {
        name: "complex",
        inputSchema: {
          type: "object",
          properties: {
            label: { type: "string", examples: ["hello"] },
            ratio: { type: "number", maximum: -1 },
            uids: { type: "array", items: { type: "integer", minimum: 3 } },
            tags: { type: "array" },
            filter: { type: "object", properties: { active: { type: "boolean" } } },
            nothing: { type: "null" },
          },
        },
      },
    ]);
    const json = markdown.split("```json\n")[1].split("\n```")[0];
    expect(JSON.parse(json)).toEqual({
      label: "hello",
      ratio: -1,
      uids: [3],
      tags: [],
      filter: { active: false },
      nothing: null,
    });
  });

  it("escapes pipes and newlines in table cells", () => {
    const markdown = renderToolsMarkdown([
      {
        name: "escape",
        inputSchema: {
          type: "object",
          properties: { mode: { type: "string", description: "a | b\nsecond line" } },
        },
      },
    ]);
    expect(markdown).toContain("| `mode` | string | no | a \\| b second line |");
  });

  it("is deterministic across repeated calls", () => {
    const tools = listToolDefinitions();
    expect(renderToolsMarkdown(tools)).toBe(renderToolsMarkdown(tools));
  });

  it("documents the hub's built-in read-only tools", () => {
    const markdown = renderToolsMarkdown(listToolDefinitions());
    for (const tool of listToolDefinitions()) {
      expect(markdown).toContain(`## \`${tool.name}\``);
    }
    expect(markdown).toContain("| `netuid` | integer | yes | Subnet netuid (min: 0; max: 65535) |");
  });

  it("rejects invalid input", () => {
    expect(() => renderToolsMarkdown(null as unknown as ToolDocDefinition[])).toThrow(TypeError);
    expect(() => renderToolsMarkdown([{ name: "  " }])).toThrow(/index 0 must have a non-empty name/);
    expect(() => renderToolsMarkdown([{ name: "ok" }, null as unknown as ToolDocDefinition])).toThrow(
      /index 1/,
    );
  });
});
