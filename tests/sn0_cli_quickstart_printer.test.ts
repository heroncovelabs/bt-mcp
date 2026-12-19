import { describe, expect, it } from "vitest";
import { FINNEY_ENDPOINT } from "../src/config.js";
import {
  buildClientConfigJson,
  QuickstartError,
  renderQuickstartGuide,
} from "../src/sn0_cli_quickstart_printer.js";
import { SUPPORTED_CLIENTS, type McpClient } from "../src/sn0_mcp_server_manifest.js";

const READ_ONLY_ENV = {
  BT_MCP_ENDPOINT: FINNEY_ENDPOINT,
  BT_MCP_READ_ONLY: "true",
  BT_MCP_ALLOW_MUTATIONS: "false",
};

const SECRET_PATTERN = /private|secret|mnemonic|seed|password|token|api[_-]?key/i;

describe("buildClientConfigJson", () => {
  it.each(["claude-desktop", "cursor", "grokbuild"] as const)("renders an mcpServers block for %s", (client) => {
    expect(JSON.parse(buildClientConfigJson(client))).toEqual({
      mcpServers: {
        "bt-mcp": { command: "npx", args: ["-y", "bt-mcp"], env: READ_ONLY_ENV },
      },
    });
  });

  it("renders a read-only stdio bridge for bitts", () => {
    expect(JSON.parse(buildClientConfigJson("bitts"))).toEqual({
      schemaVersion: 1,
      kind: "mcp-bridge",
      name: "bt-mcp",
      transport: "stdio",
      command: "npx",
      args: ["-y", "bt-mcp"],
      env: READ_ONLY_ENV,
      readOnly: true,
    });
  });

  it("emits pretty-printed JSON with a trailing newline", () => {
    const json = buildClientConfigJson("cursor");
    expect(json.endsWith("}\n")).toBe(true);
    expect(json).toBe(`${JSON.stringify(JSON.parse(json), null, 2)}\n`);
  });

  it("is deterministic across calls", () => {
    for (const client of SUPPORTED_CLIENTS) {
      expect(buildClientConfigJson(client, { packageVersion: "0.1.0" })).toBe(
        buildClientConfigJson(client, { packageVersion: "0.1.0" }),
      );
    }
  });

  it("honours serverName and pins packageVersion", () => {
    const parsed = JSON.parse(buildClientConfigJson("grokbuild", { serverName: "bt_finney", packageVersion: "0.1.0" }));
    expect(Object.keys(parsed.mcpServers)).toEqual(["bt_finney"]);
    expect(parsed.mcpServers.bt_finney.args).toEqual(["-y", "bt-mcp@0.1.0"]);

    const bridge = JSON.parse(buildClientConfigJson("bitts", { serverName: "bt_finney", packageVersion: "latest" }));
    expect(bridge.name).toBe("bt_finney");
    expect(bridge.args).toEqual(["-y", "bt-mcp@latest"]);
  });

  it("accepts prerelease versions", () => {
    const parsed = JSON.parse(buildClientConfigJson("cursor", { packageVersion: "1.2.3-beta.1" }));
    expect(parsed.mcpServers["bt-mcp"].args).toEqual(["-y", "bt-mcp@1.2.3-beta.1"]);
  });

  it("always targets Finney read-only and never carries secrets", () => {
    for (const client of SUPPORTED_CLIENTS) {
      const json = buildClientConfigJson(client);
      expect(json).toContain(FINNEY_ENDPOINT);
      expect(json).not.toMatch(SECRET_PATTERN);
    }
  });

  it("ignores attempts to smuggle extra options", () => {
    const options = { endpoint: "wss://user:hunter2@example.com", env: { WALLET_KEY: "hunter2" } };
    const json = buildClientConfigJson("cursor", options as never);
    expect(json).not.toContain("hunter2");
    expect(json).not.toContain("example.com");
    expect(JSON.parse(json).mcpServers["bt-mcp"].env).toEqual(READ_ONLY_ENV);
  });

  it("rejects unsupported clients", () => {
    expect(() => buildClientConfigJson("vscode" as McpClient)).toThrow(QuickstartError);
    expect(() => buildClientConfigJson(undefined as unknown as McpClient)).toThrow(/unsupported client/);
  });

  it("rejects invalid server names", () => {
    for (const serverName of ["", "-bt", "bt mcp", "bt/mcp", 42]) {
      expect(() => buildClientConfigJson("cursor", { serverName } as never)).toThrow(QuickstartError);
    }
  });

  it("rejects package versions that are ranges, URLs or shell fragments", () => {
    for (const packageVersion of ["", "^1.0.0", "1.x", "1.0", "git+https://x", "1.0.0; rm -rf /", "Latest", 1]) {
      expect(() => buildClientConfigJson("cursor", { packageVersion } as never)).toThrow(/packageVersion/);
    }
  });

  it("rejects non-object options", () => {
    for (const options of [null, "bt-mcp", ["bt-mcp"]]) {
      expect(() => buildClientConfigJson("cursor", options as never)).toThrow(/options must be an object/);
    }
  });
});

describe("renderQuickstartGuide", () => {
  it("renders the full Claude Desktop guide", () => {
    expect(renderQuickstartGuide("claude-desktop")).toBe(
      [
        "# bt-mcp quickstart for Claude Desktop",
        "",
        "1. Check that the server starts (requires Node.js and npm):",
        "",
        "```sh",
        "npx -y bt-mcp",
        "```",
        "",
        "2. Add this block to `claude_desktop_config.json`:",
        "",
        "```json",
        buildClientConfigJson("claude-desktop").trimEnd(),
        "```",
        "",
        "3. Restart Claude Desktop so it launches the server.",
        "",
        `The server only reads from Finney at ${FINNEY_ENDPOINT}. ` +
          "No wallet, private key, seed phrase or API key is needed.",
        "",
      ].join("\n"),
    );
  });

  it.each([
    ["cursor", "Cursor", "`.cursor/mcp.json`"],
    ["grokbuild", "GrokBuild", "`.grok/settings.json`"],
    ["bitts", "Bitts", "`.bitts/bridges/bt-mcp.json`"],
  ] as const)("names the client and config path for %s", (client, label, path) => {
    const guide = renderQuickstartGuide(client);
    expect(guide.startsWith(`# bt-mcp quickstart for ${label}\n`)).toBe(true);
    expect(guide).toContain(`2. Add this block to ${path}:`);
    expect(guide).toContain(`\`\`\`json\n${buildClientConfigJson(client)}\`\`\``);
  });

  it("uses the server name and pinned version throughout", () => {
    const guide = renderQuickstartGuide("bitts", { serverName: "finney-ro", packageVersion: "0.1.0" });
    expect(guide).toContain("# finney-ro quickstart for Bitts");
    expect(guide).toContain("```sh\nnpx -y bt-mcp@0.1.0\n```");
    expect(guide).toContain("`.bitts/bridges/finney-ro.json`");
  });

  it("is deterministic and newline-terminated for every client", () => {
    for (const client of SUPPORTED_CLIENTS) {
      const guide = renderQuickstartGuide(client);
      expect(guide).toBe(renderQuickstartGuide(client));
      expect(guide.endsWith("needed.\n")).toBe(true);
    }
  });

  it("propagates validation errors", () => {
    expect(() => renderQuickstartGuide("zed" as McpClient)).toThrow(QuickstartError);
    expect(() => renderQuickstartGuide("cursor", { serverName: "bad name" })).toThrow(/serverName/);
    expect(() => renderQuickstartGuide("cursor", { packageVersion: "~1.0.0" })).toThrow(/packageVersion/);
  });
});
