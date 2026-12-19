import { describe, expect, it } from "vitest";
import { FINNEY_ENDPOINT } from "../src/config.js";
import {
  buildMcpServerManifest,
  JSON_SCHEMA_DIALECT,
  McpManifestError,
  renderClientSetupSnippets,
  SUPPORTED_CLIENTS,
  type ManifestToolInput,
} from "../src/sn0_mcp_server_manifest.js";
import { listToolDefinitions } from "../src/tools.js";

const echoTool: ManifestToolInput = {
  name: "sn0_echo",
  description: "Echo a value.",
  inputSchema: { type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
};
const pingTool: ManifestToolInput = {
  name: "sn0_ping",
  inputSchema: { type: "object", properties: {} },
};

describe("buildMcpServerManifest", () => {
  it("publishes every hub tool sorted by name with read-only annotations", () => {
    const manifest = buildMcpServerManifest();
    const expected = listToolDefinitions()
      .map((tool) => tool.qualifiedName)
      .sort();

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.server).toEqual({ name: "bt-mcp", version: "0.1.0" });
    expect(manifest.capabilities).toEqual({ tools: { listChanged: false } });
    expect(manifest.tools.map((tool) => tool.name)).toEqual(expected);
    for (const tool of manifest.tools) {
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      });
    }
  });

  it("is deterministic across calls", () => {
    expect(JSON.stringify(buildMcpServerManifest())).toBe(JSON.stringify(buildMcpServerManifest()));
  });

  it("canonicalizes input schemas and does not alias caller objects", () => {
    const schema = { type: "object", properties: { z: { type: "string" }, a: { type: "number" } } };
    const manifest = buildMcpServerManifest({ tools: [{ name: "t", inputSchema: schema }] });
    const published = manifest.tools[0].inputSchema;

    expect(JSON.stringify(published)).toBe(
      '{"properties":{"a":{"type":"number"},"z":{"type":"string"}},"type":"object"}',
    );
    schema.type = "array";
    expect(published.type).toBe("object");
  });

  it("orders tools by name regardless of input order and defaults descriptions", () => {
    const manifest = buildMcpServerManifest({ tools: [pingTool, echoTool] });
    expect(manifest.tools.map((tool) => tool.name)).toEqual(["sn0_echo", "sn0_ping"]);
    expect(manifest.tools[1].description).toBe("");
  });

  it("accepts tools that already declare compatible hints", () => {
    const manifest = buildMcpServerManifest({
      tools: [{ ...echoTool, annotations: { readOnlyHint: true, destructiveHint: false } }],
    });
    expect(manifest.tools[0].annotations.readOnlyHint).toBe(true);
  });

  it("rejects tools hinting at writes or destruction", () => {
    expect(() =>
      buildMcpServerManifest({ tools: [{ ...echoTool, annotations: { readOnlyHint: false } }] }),
    ).toThrow(/readOnlyHint=true/);
    expect(() =>
      buildMcpServerManifest({ tools: [{ ...echoTool, annotations: { destructiveHint: true } }] }),
    ).toThrow(/destructiveHint=false/);
  });

  it("builds a JSON-Schema catalog with one call shape per tool", () => {
    const { catalog } = buildMcpServerManifest({ serverName: "hub", tools: [pingTool, echoTool] });

    expect(catalog.$schema).toBe(JSON_SCHEMA_DIALECT);
    expect(catalog.$id).toBe("urn:hub:capabilities");
    expect(Object.keys(catalog.$defs)).toEqual(["sn0_echo", "sn0_ping"]);
    expect(catalog.$defs.sn0_echo).toEqual(echoTool.inputSchema);
    expect(catalog.oneOf).toEqual([
      {
        type: "object",
        properties: { name: { const: "sn0_echo" }, arguments: { $ref: "#/$defs/sn0_echo" } },
        required: ["name"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { name: { const: "sn0_ping" }, arguments: { $ref: "#/$defs/sn0_ping" } },
        required: ["name"],
        additionalProperties: false,
      },
    ]);
  });

  it.each([
    [{ tools: [] }, /non-empty array/],
    [{ tools: [echoTool, { ...echoTool }] }, /duplicate tool name "sn0_echo"/],
    [{ tools: [{ ...echoTool, name: "bad name" }] }, /tools\[0\]\.name/],
    [{ tools: [{ ...echoTool, name: "x".repeat(65) }] }, /tools\[0\]\.name/],
    [{ tools: [{ ...echoTool, inputSchema: [] as unknown as Record<string, unknown> }] }, /JSON Schema object/],
    [{ tools: [{ ...echoTool, inputSchema: { max: Number.NaN } }] }, /not valid JSON/],
    [{ tools: [{ ...echoTool, description: 7 as unknown as string }] }, /description must be a string/],
    [{ tools: [{ ...echoTool, annotations: "ro" as never }] }, /annotations must be an object/],
    [{ tools: [null as unknown as ManifestToolInput] }, /tools\[0\] must be an object/],
    [{ serverName: "-bad" }, /serverName/],
    [{ version: "1.0" }, /version/],
  ])("rejects invalid options %#", (options, message) => {
    expect(() => buildMcpServerManifest(options)).toThrow(McpManifestError);
    expect(() => buildMcpServerManifest(options)).toThrow(message);
  });

  it("accepts prerelease versions", () => {
    expect(buildMcpServerManifest({ version: "1.2.3-rc.1" }).server.version).toBe("1.2.3-rc.1");
  });
});

describe("renderClientSetupSnippets", () => {
  const manifest = buildMcpServerManifest({ tools: [pingTool, echoTool] });

  it("renders one snippet per supported client in a fixed order", () => {
    const snippets = renderClientSetupSnippets(manifest);
    expect(snippets.map((snippet) => snippet.client)).toEqual([...SUPPORTED_CLIENTS]);
    expect(snippets.map((snippet) => snippet.path)).toEqual([
      "claude_desktop_config.json",
      ".cursor/mcp.json",
      ".grok/settings.json",
      ".bitts/bridges/bt-mcp.json",
    ]);
    for (const snippet of snippets) {
      expect(snippet.content.endsWith("}\n")).toBe(true);
    }
  });

  it("pins the read-only launch entry for mcpServers-style clients", () => {
    const [claude, cursor, grok] = renderClientSetupSnippets(manifest);
    expect(JSON.parse(claude.content)).toEqual({
      mcpServers: {
        "bt-mcp": {
          command: "npx",
          args: ["-y", "bt-mcp"],
          env: {
            BT_MCP_ENDPOINT: FINNEY_ENDPOINT,
            BT_MCP_READ_ONLY: "true",
            BT_MCP_ALLOW_MUTATIONS: "false",
          },
        },
      },
    });
    expect(cursor.content).toBe(claude.content);
    expect(grok.content).toBe(claude.content);
  });

  it("allow-lists exactly the manifest tools in the Bitts bridge", () => {
    const bitts = renderClientSetupSnippets(manifest, {
      command: "node",
      args: ["dist/bin.js"],
      endpoint: "wss://example.org:443",
    })[3];
    expect(JSON.parse(bitts.content)).toEqual({
      schemaVersion: 1,
      kind: "mcp-bridge",
      name: "bt-mcp",
      transport: "stdio",
      command: "node",
      args: ["dist/bin.js"],
      env: {
        BT_MCP_ENDPOINT: "wss://example.org:443",
        BT_MCP_READ_ONLY: "true",
        BT_MCP_ALLOW_MUTATIONS: "false",
      },
      readOnly: true,
      allowedTools: ["sn0_echo", "sn0_ping"],
    });
  });

  it("uses the manifest server name for keys and paths", () => {
    const named = buildMcpServerManifest({ serverName: "tao_hub", tools: [echoTool] });
    const [claude, , , bitts] = renderClientSetupSnippets(named);
    expect(Object.keys(JSON.parse(claude.content).mcpServers)).toEqual(["tao_hub"]);
    expect(bitts.path).toBe(".bitts/bridges/tao_hub.json");
  });

  it("is deterministic", () => {
    expect(renderClientSetupSnippets(manifest)).toEqual(renderClientSetupSnippets(manifest));
  });

  it.each([
    [{ endpoint: "http://example.org" }],
    [{ endpoint: "wss://user:hunter2@example.org" }],
    [{ endpoint: "wss://example.org/?token=x" }],
    [{ command: "" }],
    [{ args: ["ok", "bad\nline"] }],
  ])("rejects unsafe launch options %#", (options) => {
    expect(() => renderClientSetupSnippets(manifest, options)).toThrow(McpManifestError);
  });

  it("rejects malformed manifests and options", () => {
    expect(() => renderClientSetupSnippets(null as never)).toThrow(McpManifestError);
    expect(() =>
      renderClientSetupSnippets({ ...manifest, server: { name: "bad name", version: "0.1.0" } }),
    ).toThrow(/manifest\.server\.name/);
    expect(() => renderClientSetupSnippets(manifest, null as never)).toThrow(/options must be an object/);
  });
});
