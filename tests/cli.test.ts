import { describe, expect, it, vi } from "vitest";
import {
  createDemoChain,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  runBtMcpCli,
  SUPPORTED_HARNESSES,
  type CliIo,
} from "../src/cli.js";
import type { StdioInput } from "../src/server.js";
import type { ChainReader } from "../src/tools.js";

const QUALIFIED_TOOLS = [
  "sn0_finney_chain_status",
  "sn0_subnet_epoch_window",
  "sn0_subnet_metagraph_summary",
  "sn0_wallet_balance_readonly",
];

function capture() {
  const chunks = { stdout: "", stderr: "" };
  const io: CliIo = {
    stdout: { write: (chunk: string) => (chunks.stdout += chunk) },
    stderr: { write: (chunk: string) => (chunks.stderr += chunk) },
    now: () => 1_000,
  };
  return { io, chunks };
}

async function run(argv: string[], extra: Partial<CliIo> = {}) {
  const { io, chunks } = capture();
  const code = await runBtMcpCli(argv, { ...io, ...extra });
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

describe("runBtMcpCli usage handling", () => {
  it("prints usage on --help and exits 0", async () => {
    const result = await run(["--help"]);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toContain("Usage: bt-mcp <command>");
    expect(result.stderr).toBe("");
  });

  it.each([
    [[], "missing command"],
    [["--bogus"], 'unknown argument "--bogus"'],
    [["serve"], 'unknown argument "serve"'],
    [["--list-tools", "extra"], 'unexpected argument "extra" after --list-tools'],
    [["--docs", "--list-tools"], 'unexpected argument "--list-tools" after --docs'],
    [["--demo-smoke", "x"], 'unexpected argument "x" after --demo-smoke'],
    [["--serve-stdio", "x"], 'unexpected argument "x" after --serve-stdio'],
    [["--print-config"], "--print-config requires a <harness> argument"],
    [["--print-config", "--docs"], "--print-config requires a <harness> argument"],
    [["--print-config", "cursor", "x"], 'unexpected argument "x" after --print-config cursor'],
    [["--print-config", "vim"], 'unknown harness "vim"'],
  ])("exits 2 for %j", async (argv, message) => {
    const result = await run(argv);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`bt-mcp: ${message}`);
    expect(result.stderr).toContain("Usage: bt-mcp <command>");
  });

  it("returns exit codes without calling process.exit", async () => {
    const proc = (globalThis as unknown as { process: { exit: (code?: number) => never } }).process;
    const exit = vi.spyOn(proc, "exit").mockImplementation(() => undefined as never);
    try {
      for (const argv of [[], ["--bogus"], ["--help"], ["--list-tools"], ["--docs"], ["--demo-smoke"]]) {
        await run(argv);
      }
      expect(exit).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
    }
  });
});

describe("--list-tools", () => {
  it("lists every qualified tool with its description in sorted order", async () => {
    const result = await run(["--list-tools"]);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines.map((line) => line.split("\t")[0])).toEqual(QUALIFIED_TOOLS);
    expect(lines[3]).toBe(
      "sn0_wallet_balance_readonly\tRead the free balance of an SS58 address. Never signs or transfers.",
    );
  });
});

describe("--docs", () => {
  it("renders deterministic markdown for every tool with a read-only badge", async () => {
    const first = await run(["--docs"]);
    const second = await run(["--docs"]);
    expect(first.code).toBe(EXIT_OK);
    expect(first.stdout).toBe(second.stdout);
    expect(first.stdout.startsWith("# Tool reference\n\n")).toBe(true);
    for (const name of QUALIFIED_TOOLS) expect(first.stdout).toContain(`## \`${name}\``);
    expect(first.stdout.match(/`read-only`/g)).toHaveLength(QUALIFIED_TOOLS.length);
    expect(first.stdout).toContain("| `netuid` | integer | yes |");
  });
});

describe("--print-config", () => {
  const serverEntry = { command: "npx", args: ["tsx", "src/cli.ts", "--serve-stdio"] };

  it("supports a fixed harness list", () => {
    expect(SUPPORTED_HARNESSES).toEqual(["claude-code", "claude-desktop", "codex", "cursor"]);
  });

  it("prints a stdio mcpServers entry for claude-code", async () => {
    const result = await run(["--print-config", "claude-code"]);
    expect(result.code).toBe(EXIT_OK);
    expect(JSON.parse(result.stdout)).toEqual({
      mcpServers: { "bt-mcp": { type: "stdio", ...serverEntry } },
    });
  });

  it.each(["claude-desktop", "cursor"])("prints an mcpServers entry for %s", async (harness) => {
    const result = await run(["--print-config", harness]);
    expect(result.code).toBe(EXIT_OK);
    expect(JSON.parse(result.stdout)).toEqual({ mcpServers: { "bt-mcp": serverEntry } });
  });

  it("prints TOML for codex", async () => {
    const result = await run(["--print-config", "codex"]);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toBe(
      '[mcp_servers.bt-mcp]\ncommand = "npx"\nargs = ["tsx", "src/cli.ts", "--serve-stdio"]\n',
    );
  });

  it("is case-sensitive about harness names", async () => {
    const result = await run(["--print-config", "Cursor"]);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stderr).toContain("expected one of: claude-code, claude-desktop, codex, cursor");
  });
});

describe("--demo-smoke", () => {
  it("passes every check against the demo chain", async () => {
    const result = await run(["--demo-smoke"]);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(8);
    expect(lines.slice(0, 6)).toEqual([
      "ok initialize",
      "ok tools/list",
      ...QUALIFIED_TOOLS.map((name) => `ok ${name}`),
    ]);
    expect(lines[6]).toMatch(/^ok read-only guard rejects signing \(.*refusing mutating\/extrinsic call/);
    expect(lines[7]).toBe("demo smoke passed");
  });

  it("is deterministic across runs", async () => {
    expect((await run(["--demo-smoke"])).stdout).toBe((await run(["--demo-smoke"])).stdout);
  });

  it("exits 1 when the chain reader fails", async () => {
    const broken: ChainReader = {
      ...createDemoChain(),
      chainStatus: () => {
        throw new Error("rpc down");
      },
    };
    const result = await run(["--demo-smoke"], { chain: broken });
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.stdout).toContain("FAIL sn0_finney_chain_status (Tool sn0_finney_chain_status failed: rpc down)");
    expect(result.stdout).toContain("ok initialize");
    expect(result.stdout.trimEnd().endsWith("demo smoke failed")).toBe(true);
  });
});

describe("--serve-stdio", () => {
  it("answers newline-delimited JSON-RPC frames and exits 0 at end of input", async () => {
    const frames = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n",
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "sn0_subnet_epoch_window", arguments: { netuid: 1 } },
      }) + "\n",
      "not json\n",
    ];
    const result = await run(["--serve-stdio"], { stdin: scriptedInput(frames) });
    expect(result.code).toBe(EXIT_OK);
    expect(result.stderr).toContain("serving deterministic demo chain data");

    const responses = result.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(responses).toHaveLength(4);
    expect(responses[0].result.serverInfo).toEqual({ name: "bt-mcp", version: "0.1.0" });
    expect(responses[1].result.tools.map((t: { name: string }) => t.name)).toEqual(QUALIFIED_TOOLS);
    expect(JSON.parse(responses[2].result.content[0].text)).toMatchObject({
      netuid: 1,
      tempo: 360,
      currentBlock: 4_200_000,
    });
    expect(responses[3]).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: malformed JSON" },
    });
  });

  it("uses an injected chain reader without the demo notice", async () => {
    const chain: ChainReader = {
      ...createDemoChain(),
      chainStatus: () => ({ network: "custom", blockNumber: 7, blockHash: "0x00", specVersion: 1 }),
    };
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      id: "a",
      method: "tools/call",
      params: { name: "sn0_finney_chain_status" },
    });
    const result = await run(["--serve-stdio"], { stdin: scriptedInput([frame]), chain });
    expect(result.code).toBe(EXIT_OK);
    expect(result.stderr).toBe("");
    const response = JSON.parse(result.stdout);
    expect(JSON.parse(response.result.content[0].text)).toEqual({
      network: "custom",
      blockNumber: 7,
      blockHash: "0x00",
      specVersion: 1,
    });
  });

  it("exits 0 with no output on empty input", async () => {
    const result = await run(["--serve-stdio"], { stdin: scriptedInput([]) });
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toBe("");
  });
});
