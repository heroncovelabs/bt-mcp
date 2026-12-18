import { describe, expect, it } from "vitest";
import {
  ClientConfigError,
  generateHarnessConfig,
  SUPPORTED_HARNESSES,
  type Harness,
} from "../src/client_config.js";
import { FINNEY_ENDPOINT } from "../src/config.js";

const READ_ONLY_ENV = {
  BT_MCP_ENDPOINT: FINNEY_ENDPOINT,
  BT_MCP_READ_ONLY: "true",
  BT_MCP_ALLOW_MUTATIONS: "false",
};

describe("generateHarnessConfig JSON harnesses", () => {
  it("renders a Claude Code .mcp.json entry with stdio transport", () => {
    const snippet = generateHarnessConfig("claude-code");
    expect(snippet.endsWith("\n")).toBe(true);
    expect(JSON.parse(snippet)).toEqual({
      mcpServers: {
        "bt-mcp": { type: "stdio", command: "npx", args: ["-y", "bt-mcp"], env: READ_ONLY_ENV },
      },
    });
  });

  it.each(["cursor", "grokbuild"] as const)("renders a %s mcpServers entry", (harness) => {
    expect(JSON.parse(generateHarnessConfig(harness))).toEqual({
      mcpServers: { "bt-mcp": { command: "npx", args: ["-y", "bt-mcp"], env: READ_ONLY_ENV } },
    });
  });

  it("applies custom server name, command, args and endpoint", () => {
    const snippet = generateHarnessConfig("cursor", {
      serverName: "bittensor_ro",
      command: "node",
      args: ["dist/server.js", "--stdio"],
      endpoint: "https://lite.example.org/rpc",
    });
    expect(JSON.parse(snippet)).toEqual({
      mcpServers: {
        bittensor_ro: {
          command: "node",
          args: ["dist/server.js", "--stdio"],
          env: { ...READ_ONLY_ENV, BT_MCP_ENDPOINT: "https://lite.example.org/rpc" },
        },
      },
    });
  });

  it("accepts an empty args list", () => {
    const entry = JSON.parse(generateHarnessConfig("grokbuild", { args: [] })).mcpServers["bt-mcp"];
    expect(entry.args).toEqual([]);
  });
});

describe("generateHarnessConfig codex", () => {
  it("renders a config.toml table with an env sub-table", () => {
    expect(generateHarnessConfig("codex")).toBe(
      [
        "[mcp_servers.bt-mcp]",
        'command = "npx"',
        'args = ["-y", "bt-mcp"]',
        "",
        "[mcp_servers.bt-mcp.env]",
        `BT_MCP_ENDPOINT = "${FINNEY_ENDPOINT}"`,
        'BT_MCP_READ_ONLY = "true"',
        'BT_MCP_ALLOW_MUTATIONS = "false"',
        "",
      ].join("\n"),
    );
  });

  it("escapes quotes and backslashes in TOML strings", () => {
    const snippet = generateHarnessConfig("codex", {
      command: "C:\\tools\\node.exe",
      args: ['say "hi"'],
    });
    expect(snippet).toContain('command = "C:\\\\tools\\\\node.exe"');
    expect(snippet).toContain('args = ["say \\"hi\\""]');
  });
});

describe("generateHarnessConfig invariants", () => {
  it("is deterministic and pins read-only flags for every harness", () => {
    for (const harness of SUPPORTED_HARNESSES) {
      const snippet = generateHarnessConfig(harness);
      expect(generateHarnessConfig(harness)).toBe(snippet);
      expect(snippet).toContain("BT_MCP_READ_ONLY");
      expect(snippet).toContain("BT_MCP_ALLOW_MUTATIONS");
      expect(snippet).not.toMatch(/"BT_MCP_READ_ONLY"?\s*[:=]\s*"false"/);
      expect(snippet).not.toMatch(/key|token|secret|password|mnemonic/i);
    }
  });

  it("does not mutate the provided args array", () => {
    const args = ["-y", "bt-mcp"];
    generateHarnessConfig("cursor", { args });
    expect(args).toEqual(["-y", "bt-mcp"]);
  });
});

describe("generateHarnessConfig validation", () => {
  it("rejects unsupported harnesses", () => {
    expect(() => generateHarnessConfig("vscode" as Harness)).toThrow(ClientConfigError);
    expect(() => generateHarnessConfig("vscode" as Harness)).toThrow(/unsupported harness vscode/);
  });

  it("rejects endpoints that embed credentials", () => {
    expect(() =>
      generateHarnessConfig("cursor", { endpoint: "wss://user:hunter2@node.example.org" }),
    ).toThrow(/must not embed credentials/);
  });

  it("rejects endpoints with query strings or fragments", () => {
    expect(() =>
      generateHarnessConfig("codex", { endpoint: "https://node.example.org/?apikey=hunter2" }),
    ).toThrow(/query string or fragment/);
    expect(() => generateHarnessConfig("codex", { endpoint: "https://node.example.org/#x" })).toThrow(
      /query string or fragment/,
    );
  });

  it("rejects insecure or malformed endpoints", () => {
    expect(() => generateHarnessConfig("cursor", { endpoint: "http://node.example.org" })).toThrow(
      /must use https: or wss:/,
    );
    expect(() => generateHarnessConfig("cursor", { endpoint: "not a url" })).toThrow(
      /not a valid URL/,
    );
  });

  it.each(["", "bad name", "-leading", "a.b", "x]y"])("rejects server name %j", (serverName) => {
    expect(() => generateHarnessConfig("codex", { serverName })).toThrow(/serverName must match/);
  });

  it("rejects empty commands and control characters", () => {
    expect(() => generateHarnessConfig("cursor", { command: "  " })).toThrow(/command must be/);
    expect(() => generateHarnessConfig("cursor", { command: "npx\nrm" })).toThrow(/command must be/);
    expect(() => generateHarnessConfig("cursor", { args: ["ok", "a\nb"] })).toThrow(/args\[1\]/);
  });

  it("rejects non-array args and non-object options", () => {
    expect(() =>
      generateHarnessConfig("cursor", { args: "-y bt-mcp" as unknown as string[] }),
    ).toThrow(/args must be an array/);
    expect(() => generateHarnessConfig("cursor", null as never)).toThrow(/options must be an object/);
  });
});
