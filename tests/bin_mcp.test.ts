import { describe, expect, it, vi } from "vitest";
import {
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  INIT_SERVE_ARGS,
  renderInitConfig,
  runBinMcp,
  SUPPORTED_INIT_CLIENTS,
  USAGE,
  type BinMcpIo,
} from "../src/bin_mcp.js";
import { FINNEY_ENDPOINT } from "../src/config.js";
import type { StdioInput } from "../src/server.js";

const QUALIFIED_TOOLS = [
  "sn0_finney_chain_status",
  "sn0_subnet_epoch_window",
  "sn0_subnet_metagraph_summary",
  "sn0_wallet_balance_readonly",
];

async function run(argv: string[], extra: Partial<BinMcpIo> = {}) {
  const chunks = { stdout: "", stderr: "" };
  const code = await runBinMcp(argv, {
    stdout: { write: (chunk: string) => (chunks.stdout += chunk) },
    stderr: { write: (chunk: string) => (chunks.stderr += chunk) },
    now: () => 1_000,
    ...extra,
  });
  return { code, ...chunks };
}

type Listener = (chunk?: string | Uint8Array) => void;

/** In-memory stdin that replays `frames` once listeners are attached, then ends. */
function scriptedInput(frames: string[]): StdioInput {
  const listeners: Record<string, Listener[]> = { data: [], end: [] };
  const input = {
    on(event: "data" | "end", listener: Listener) {
      listeners[event]!.push(listener);
      if (event === "end") {
        queueMicrotask(() => {
          for (const frame of frames) listeners.data!.forEach((l) => l(frame));
          listeners.end!.forEach((l) => l());
        });
      }
    },
    off(event: "data" | "end", listener: Listener) {
      listeners[event] = listeners[event]!.filter((l) => l !== listener);
    },
  };
  return input as unknown as StdioInput;
}

function expectedEntry(endpoint = FINNEY_ENDPOINT) {
  return {
    command: "npx",
    args: [...INIT_SERVE_ARGS],
    env: { BT_MCP_ENDPOINT: endpoint, BT_MCP_READ_ONLY: "true", BT_MCP_ALLOW_MUTATIONS: "false" },
  };
}

describe("bt-mcp help", () => {
  it.each([["help"], ["--help"], ["-h"]])("prints usage for %s and exits 0", async (flag) => {
    const result = await run([flag]);
    expect(result).toEqual({ code: EXIT_OK, stdout: USAGE, stderr: "" });
  });

  it("lists every subcommand and client in the usage text", () => {
    for (const command of ["serve", "init --client <client>", "doctor", "tools"]) {
      expect(USAGE).toContain(command);
    }
    expect(USAGE).toContain("cursor, claude, grokbuild, bitts");
  });

  it.each([
    [[], "missing command"],
    [["serve-stdio"], 'unknown command "serve-stdio"'],
    [["--serve-stdio"], 'unknown command "--serve-stdio"'],
    [["Tools"], 'unknown command "Tools"'],
    [["help", "init"], 'unexpected argument "init" after help'],
  ])("exits 2 with usage on stderr for %j", async (argv, message) => {
    const result = await run(argv);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`bt-mcp: ${message}\n\n${USAGE}`);
  });

  it("returns exit codes without calling process.exit", async () => {
    const proc = (globalThis as unknown as { process: { exit: (code?: number) => never } }).process;
    const exit = vi.spyOn(proc, "exit").mockImplementation(() => undefined as never);
    try {
      expect((await run(["nope"])).code).toBe(EXIT_USAGE);
      expect((await run(["tools"])).code).toBe(EXIT_OK);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
    }
  });
});

describe("bt-mcp tools", () => {
  it("lists qualified tool names with descriptions", async () => {
    const result = await run(["tools"]);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines.map((line) => line.split("\t")[0])).toEqual(QUALIFIED_TOOLS);
    for (const line of lines) expect(line.split("\t")[1]).not.toBe("");
  });

  it("prints JSON with name, description and input schema", async () => {
    const result = await run(["tools", "--json"]);
    expect(result.code).toBe(EXIT_OK);
    const tools = JSON.parse(result.stdout) as { name: string; description: string; inputSchema: unknown }[];
    expect(tools.map((tool) => tool.name)).toEqual(QUALIFIED_TOOLS);
    for (const tool of tools) {
      expect(typeof tool.description).toBe("string");
      expect(tool.inputSchema).toMatchObject({ type: "object" });
    }
  });

  it("is deterministic across runs", async () => {
    expect((await run(["tools", "--json"])).stdout).toBe((await run(["tools", "--json"])).stdout);
  });

  it("prints its own help", async () => {
    const result = await run(["tools", "--help"]);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toContain("Usage: bt-mcp tools [--json]");
  });

  it.each([
    [["tools", "--yaml"], 'unknown argument "--yaml"'],
    [["tools", "--json", "x"], 'unexpected argument "x" after --json'],
  ])("exits 2 for %j", async (argv, message) => {
    const result = await run(argv);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`bt-mcp: ${message}`);
    expect(result.stderr).toContain("Usage: bt-mcp tools");
  });
});

describe("bt-mcp init", () => {
  it("supports a fixed client list", () => {
    expect(SUPPORTED_INIT_CLIENTS).toEqual(["cursor", "claude", "grokbuild", "bitts"]);
  });

  it.each(["cursor", "grokbuild", "bitts"])("prints an mcpServers entry for %s", async (client) => {
    const result = await run(["init", "--client", client]);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ mcpServers: { "bt-mcp": expectedEntry() } });
  });

  it("prints a stdio entry for claude", async () => {
    const result = await run(["init", "--client", "claude"]);
    expect(result.code).toBe(EXIT_OK);
    expect(JSON.parse(result.stdout)).toEqual({
      mcpServers: { "bt-mcp": { type: "stdio", ...expectedEntry() } },
    });
  });

  it("launches the serve subcommand", () => {
    expect(INIT_SERVE_ARGS).toEqual(["-y", "bt-mcp", "serve"]);
  });

  it("accepts --client=<client> and a custom endpoint", async () => {
    const endpoint = "wss://lite.example.org:443";
    const result = await run(["init", `--endpoint=${endpoint}`, "--client=cursor"]);
    expect(result.code).toBe(EXIT_OK);
    expect(JSON.parse(result.stdout)).toEqual({ mcpServers: { "bt-mcp": expectedEntry(endpoint) } });
  });

  it("matches renderInitConfig output byte for byte", async () => {
    for (const client of SUPPORTED_INIT_CLIENTS) {
      const result = await run(["init", "--client", client]);
      expect(result.stdout).toBe(renderInitConfig(client));
      expect(result.stdout.endsWith("\n")).toBe(true);
    }
  });

  it("prints its own help", async () => {
    const result = await run(["init", "--help"]);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toContain("Usage: bt-mcp init --client <client>");
  });

  it.each([
    [["init"], "init requires --client <client>"],
    [["init", "--client"], "--client requires a value"],
    [["init", "--client="], "--client requires a value"],
    [["init", "--client", "--endpoint"], "--client requires a value"],
    [["init", "--client", "vim"], 'unknown client "vim"; expected one of: cursor, claude, grokbuild, bitts'],
    [["init", "--client", "Cursor"], 'unknown client "Cursor"'],
    [["init", "--client", "claude-code"], 'unknown client "claude-code"'],
    [["init", "cursor"], 'unknown argument "cursor"'],
    [["init", "--client", "cursor", "--overwrite"], 'unknown argument "--overwrite"'],
    [["init", "--client", "cursor", "--endpoint", "http://example.org"], "endpoint"],
  ])("exits 2 for %j", async (argv, message) => {
    const result = await run(argv);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`bt-mcp: `);
    expect(result.stderr).toContain(message);
    expect(result.stderr).toContain("Usage: bt-mcp init");
  });

  it("never echoes endpoint credentials into the generated config", async () => {
    const secret = ["hunter", "2"].join("");
    const result = await run(["init", "--client", "cursor", "--endpoint", `https://user:${secret}@example.org`]);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
  });
});

describe("bt-mcp doctor", () => {
  it("runs offline checks and exits 0", async () => {
    const result = await run(["doctor", "--offline"]);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toContain("mcp-handshake");
    expect(result.stdout).toContain("read-only-guard");
  });

  it("forwards --json to the doctor report", async () => {
    const result = await run(["doctor", "--offline", "--json"]);
    expect(result.code).toBe(EXIT_OK);
    const report = JSON.parse(result.stdout) as { ok: boolean; checks: { name: string; status: string }[] };
    expect(report.ok).toBe(true);
    expect(report.checks.find((check) => check.name === "finney-rpc")?.status).toBe("skip");
  });

  it("exits 1 when the RPC probe fails", async () => {
    const fetch = vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    const result = await run(["doctor"], { fetch });
    expect(fetch).toHaveBeenCalled();
    expect(result.code).toBe(EXIT_FAILURE);
  });

  it("exits 2 on doctor usage errors", async () => {
    const result = await run(["doctor", "--bogus"]);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stderr).toContain("bt-mcp doctor: unknown argument");
  });
});

describe("bt-mcp serve", () => {
  it("serves MCP JSON-RPC over the injected stdin/stdout", async () => {
    const frames = [
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sn0_finney_chain_status", arguments: {} } })}\n`,
    ];
    const result = await run(["serve"], { stdin: scriptedInput(frames) });
    expect(result.code).toBe(EXIT_OK);
    const responses = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number; result?: { tools?: { name: string }[] } });
    expect(responses.map((response) => response.id)).toEqual([1, 2]);
    expect(responses[0]!.result!.tools!.map((tool) => tool.name)).toEqual(QUALIFIED_TOOLS);
  });

  it("prints its own help without starting the server", async () => {
    const result = await run(["serve", "--help"]);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toContain("Usage: bt-mcp serve");
  });

  it("rejects extra arguments", async () => {
    const result = await run(["serve", "--port", "8080"]);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('bt-mcp: unexpected argument "--port" after serve');
  });
});
