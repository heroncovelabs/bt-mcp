import { describe, expect, it } from "vitest";
import { ClientConfigError } from "../src/client_config.js";
import { FINNEY_ENDPOINT } from "../src/config.js";
import {
  buildServerEntry,
  ConfigInstallError,
  installServerConfig,
  REDACTED,
  redactConfig,
  SUPPORTED_INSTALL_CLIENTS,
  type InstallClient,
} from "../src/config_installer.js";

const ENTRY = {
  command: "npx",
  args: ["-y", "bt-mcp"],
  env: {
    BT_MCP_ENDPOINT: FINNEY_ENDPOINT,
    BT_MCP_READ_ONLY: "true",
    BT_MCP_ALLOW_MUTATIONS: "false",
  },
};

const OTHER_SERVER = {
  command: "node",
  args: ["github-server.js"],
  env: { GITHUB_TOKEN: "hunter2", LOG_LEVEL: "debug" },
};

function existingConfig(extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ theme: "dark", mcpServers: { github: OTHER_SERVER }, ...extra }, null, 2)}\n`;
}

describe("buildServerEntry", () => {
  it("builds the default read-only stdio entry", () => {
    expect(buildServerEntry()).toEqual({ serverName: "bt-mcp", entry: ENTRY });
  });

  it("applies custom options and validates them", () => {
    const { serverName, entry } = buildServerEntry({
      serverName: "bt_ro",
      endpoint: "https://lite.example.org/rpc",
    });
    expect(serverName).toBe("bt_ro");
    expect(entry.env).toEqual({ ...ENTRY.env, BT_MCP_ENDPOINT: "https://lite.example.org/rpc" });
    expect(() => buildServerEntry({ serverName: "bad name" })).toThrow(ClientConfigError);
  });
});

describe("installServerConfig happy paths", () => {
  it.each(SUPPORTED_INSTALL_CLIENTS)("creates a fresh %s config", (client) => {
    const result = installServerConfig(client);
    expect(result.action).toBe("added");
    expect(result.serverName).toBe("bt-mcp");
    expect(result.text.endsWith("\n")).toBe(true);
    expect(JSON.parse(result.text)).toEqual({ mcpServers: { "bt-mcp": ENTRY } });
  });

  it.each([undefined, null, "", "  \n"])("treats %j as an empty config", (existing) => {
    expect(JSON.parse(installServerConfig("cursor", existing).text)).toEqual({
      mcpServers: { "bt-mcp": ENTRY },
    });
  });

  it("preserves other servers and top-level keys", () => {
    const result = installServerConfig("claude-desktop", existingConfig());
    expect(result.action).toBe("added");
    expect(JSON.parse(result.text)).toEqual({
      theme: "dark",
      mcpServers: { github: OTHER_SERVER, "bt-mcp": ENTRY },
    });
  });

  it("adds mcpServers when the config has none", () => {
    const result = installServerConfig("bitts", JSON.stringify({ globalShortcut: "Ctrl+K" }));
    expect(JSON.parse(result.text)).toEqual({
      globalShortcut: "Ctrl+K",
      mcpServers: { "bt-mcp": ENTRY },
    });
  });

  it("returns the original text untouched when the entry is already installed", () => {
    const first = installServerConfig("grokbuild", existingConfig()).text;
    const second = installServerConfig("grokbuild", first);
    expect(second.action).toBe("unchanged");
    expect(second.text).toBe(first);
  });

  it("treats entries with reordered keys as unchanged", () => {
    const reordered = JSON.stringify({
      mcpServers: { "bt-mcp": { env: ENTRY.env, args: ENTRY.args, command: ENTRY.command } },
    });
    expect(installServerConfig("cursor", reordered).action).toBe("unchanged");
  });

  it("installs alongside an existing entry under a different name", () => {
    const existing = JSON.stringify({ mcpServers: { "bt-mcp": OTHER_SERVER } });
    const result = installServerConfig("cursor", existing, { serverName: "bt-mcp-ro" });
    expect(JSON.parse(result.text).mcpServers).toEqual({
      "bt-mcp": OTHER_SERVER,
      "bt-mcp-ro": ENTRY,
    });
  });

  it("is deterministic for the same input", () => {
    const existing = existingConfig();
    expect(installServerConfig("cursor", existing)).toEqual(installServerConfig("cursor", existing));
  });
});

describe("installServerConfig conflicts", () => {
  const stale = JSON.stringify({
    mcpServers: { "bt-mcp": { command: "node", args: ["old.js"] }, github: OTHER_SERVER },
  });

  it("refuses to clobber a different entry without overwrite", () => {
    expect(() => installServerConfig("cursor", stale)).toThrow(ConfigInstallError);
    expect(() => installServerConfig("cursor", stale)).toThrow(/overwrite/);
  });

  it("replaces only its own entry with overwrite", () => {
    const result = installServerConfig("cursor", stale, { overwrite: true });
    expect(result.action).toBe("updated");
    expect(JSON.parse(result.text).mcpServers).toEqual({ "bt-mcp": ENTRY, github: OTHER_SERVER });
  });
});

describe("installServerConfig invalid input", () => {
  it("rejects unsupported clients", () => {
    expect(() => installServerConfig("vscode" as InstallClient)).toThrow(/unsupported client/);
  });

  it("rejects non-object options", () => {
    expect(() => installServerConfig("cursor", undefined, null as never)).toThrow(
      ConfigInstallError,
    );
  });

  it("rejects malformed JSON without echoing the file contents", () => {
    const broken = '{"mcpServers": {"x": {"env": {"API_KEY": "hunter2"}}}';
    let message = "";
    try {
      installServerConfig("cursor", broken);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInstallError);
      message = (error as Error).message;
    }
    expect(message).toBe("ConfigInstaller: existing config is not valid JSON");
  });

  it.each(["[]", "42", '"text"', "null"])("rejects non-object root %s", (existing) => {
    expect(() => installServerConfig("cursor", existing)).toThrow(/must be a JSON object/);
  });

  it.each(['{"mcpServers": []}', '{"mcpServers": "x"}', '{"mcpServers": null}'])(
    "rejects non-object mcpServers in %s",
    (existing) => {
      expect(() => installServerConfig("cursor", existing)).toThrow(/mcpServers/);
    },
  );

  it("rejects endpoints carrying credentials", () => {
    expect(() =>
      installServerConfig("cursor", undefined, { endpoint: "https://user:hunter2@rpc.example.org" }),
    ).toThrow(ClientConfigError);
  });
});

describe("secret handling", () => {
  it("never writes secrets into the generated entry", () => {
    const { text } = installServerConfig("claude-desktop");
    expect(text).not.toMatch(/token|secret|password|key/i);
  });

  it("keeps other servers' secrets in the written text but masks them in the preview", () => {
    const result = installServerConfig("cursor", existingConfig());
    expect(JSON.parse(result.text).mcpServers.github.env.GITHUB_TOKEN).toBe("hunter2");
    expect(result.preview).not.toContain("hunter2");
    const preview = JSON.parse(result.preview);
    expect(preview.mcpServers.github.env).toEqual({ GITHUB_TOKEN: REDACTED, LOG_LEVEL: "debug" });
    expect(preview.mcpServers["bt-mcp"]).toEqual(ENTRY);
  });

  it("redacts headers and URL credentials without mutating the input", () => {
    const config = {
      mcpServers: {
        remote: {
          url: "https://alice:hunter2@mcp.example.org/sse",
          headers: { Authorization: "Bearer hunter2", Accept: "text/event-stream" },
          args: ["--db", "postgres://bob:hunter2@db.local/app"],
        },
      },
    };
    const snapshot = structuredClone(config);
    const redacted = redactConfig(config);
    expect(redacted.mcpServers.remote).toEqual({
      url: `https://${REDACTED}@mcp.example.org/sse`,
      headers: { Authorization: REDACTED, Accept: "text/event-stream" },
      args: ["--db", `postgres://${REDACTED}@db.local/app`],
    });
    expect(config).toEqual(snapshot);
  });

  it("does not mask secret-looking keys outside env or headers", () => {
    expect(redactConfig({ apiKeyHelp: "see docs", env: { NAME: "x" } })).toEqual({
      apiKeyHelp: "see docs",
      env: { NAME: "x" },
    });
  });
});
