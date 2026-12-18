/**
 * Command-line entry point for the bt-mcp hub.
 *
 * `runBtMcpCli` parses its arguments, writes to the injected streams, and
 * resolves to an exit code instead of terminating the process:
 * `0` on success, `1` on a runtime failure, and `2` on a usage error.
 */

import { CallGuard } from "./guard.js";
import { renderToolsMarkdown } from "./schema_docs.js";
import { DEFAULT_READ_ONLY_CONFIG } from "./config.js";
import {
  createStdioServer,
  handleMcpRequest,
  type JsonRpcResponse,
  type ServerHandlers,
  type StdioInput,
  type StdioOutput,
} from "./server.js";
import { buildReadOnlyToolHandlers, listToolDefinitions, type ChainReader } from "./tools.js";

/** Minimal view of the Node.js `process` global; the project ships no Node typings. */
declare const process: {
  argv: string[];
  stdin: StdioInput;
  stdout: StdioOutput;
  stderr: StdioOutput;
  exitCode?: number;
};

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

/** Streams and dependencies used by the CLI; every field defaults to the real process. */
export interface CliIo {
  stdin?: StdioInput;
  stdout?: StdioOutput;
  stderr?: StdioOutput;
  /** Chain state source; defaults to the deterministic demo chain. */
  chain?: ChainReader;
  /** Clock for guard rate limiting, in milliseconds. */
  now?: () => number;
}

/** Harnesses `--print-config` can emit an MCP server entry for. */
export const SUPPORTED_HARNESSES: readonly string[] = ["claude-code", "claude-desktop", "codex", "cursor"];

const SERVER_NAME = "bt-mcp";
const SERVE_COMMAND = "npx";
const SERVE_ARGS: readonly string[] = ["tsx", "src/cli.ts", "--serve-stdio"];
const MAX_PAYLOAD_BYTES = 4_096;
const DEMO_ADDRESS = "5GrwvaEF5zXb26Fz9rcQpDWS49dRnBHTKwxXkUPFVMAiJiZ";

const USAGE = `Usage: bt-mcp <command>

Commands:
  --demo-smoke              Run an offline smoke test against the demo chain
  --print-config <harness>  Print the MCP server config for a harness
                            (${SUPPORTED_HARNESSES.join(", ")})
  --list-tools              List the read-only tools by qualified name
  --docs                    Print markdown reference docs for every tool
  --serve-stdio             Serve MCP JSON-RPC 2.0 over stdin/stdout
  --help                    Show this message
`;

class UsageError extends Error {}

/** Deterministic in-memory chain used for demos and when no reader is injected. */
export function createDemoChain(): ChainReader {
  const neurons = [
    { uid: 0, hotkey: DEMO_ADDRESS, stakeRao: 1_500_000_000_000n, incentive: 0.25, validatorPermit: true, active: true },
    { uid: 1, hotkey: DEMO_ADDRESS, stakeRao: 250_000_000_000n, incentive: 0.5, validatorPermit: false, active: true },
    { uid: 2, hotkey: DEMO_ADDRESS, stakeRao: 0n, incentive: 0.25, validatorPermit: false, active: false },
  ];
  return {
    chainStatus: () => ({
      network: "finney-demo",
      blockNumber: 4_200_000,
      blockHash: `0x${"ab".repeat(32)}`,
      specVersion: 230,
    }),
    subnetTempo: (netuid) => (netuid === 1 ? 360 : undefined),
    metagraph: (netuid) => (netuid === 1 ? neurons : undefined),
    freeBalanceRao: () => 42_000_000_000n,
  };
}

function buildServerHandlers(chain: ChainReader, now: () => number): ServerHandlers {
  const guard = new CallGuard({
    readOnly: true,
    maxCallsPerMinute: DEFAULT_READ_ONLY_CONFIG.maxCallsPerMinute,
    maxPayloadBytes: MAX_PAYLOAD_BYTES,
  });
  const handlers = buildReadOnlyToolHandlers({ chain, guard, now });
  const serverHandlers: ServerHandlers = {};
  for (const tool of listToolDefinitions()) {
    serverHandlers[tool.qualifiedName] = {
      description: tool.description,
      inputSchema: tool.inputSchema,
      mutatesState: false,
      handler: handlers[tool.qualifiedName]!,
    };
  }
  return serverHandlers;
}

function listTools(): string {
  return listToolDefinitions()
    .map((tool) => `${tool.qualifiedName}\t${tool.description}\n`)
    .join("");
}

function renderDocs(): string {
  return renderToolsMarkdown(
    listToolDefinitions().map((tool) => ({
      name: tool.qualifiedName,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: { readOnlyHint: true },
    })),
  );
}

/** Render the MCP server entry for `harness`, or throw `UsageError` if unsupported. */
function renderConfig(harness: string): string {
  const entry = { command: SERVE_COMMAND, args: [...SERVE_ARGS] };
  switch (harness) {
    case "claude-code":
      return `${JSON.stringify({ mcpServers: { [SERVER_NAME]: { type: "stdio", ...entry } } }, null, 2)}\n`;
    case "claude-desktop":
    case "cursor":
      return `${JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2)}\n`;
    case "codex":
      return [
        `[mcp_servers.${SERVER_NAME}]`,
        `command = ${JSON.stringify(SERVE_COMMAND)}`,
        `args = [${SERVE_ARGS.map((arg) => JSON.stringify(arg)).join(", ")}]`,
        "",
      ].join("\n");
    default:
      throw new UsageError(
        `unknown harness "${harness}"; expected one of: ${SUPPORTED_HARNESSES.join(", ")}`,
      );
  }
}

/** Run each tool through the MCP dispatcher and report one line per check. */
async function demoSmoke(chain: ChainReader, now: () => number, stdout: StdioOutput): Promise<boolean> {
  const handlers = buildServerHandlers(chain, now);
  const checks: { label: string; request: Record<string, unknown>; expectError?: boolean }[] = [
    { label: "initialize", request: { method: "initialize" } },
    { label: "tools/list", request: { method: "tools/list" } },
    { label: "sn0_finney_chain_status", request: callRequest("sn0_finney_chain_status", {}) },
    { label: "sn0_subnet_epoch_window", request: callRequest("sn0_subnet_epoch_window", { netuid: 1 }) },
    {
      label: "sn0_subnet_metagraph_summary",
      request: callRequest("sn0_subnet_metagraph_summary", { netuid: 1, limit: 2 }),
    },
    {
      label: "sn0_wallet_balance_readonly",
      request: callRequest("sn0_wallet_balance_readonly", { address: DEMO_ADDRESS }),
    },
    {
      label: "read-only guard rejects signing",
      request: callRequest("sn0_wallet_balance_readonly", { address: DEMO_ADDRESS, sign: true }),
      expectError: true,
    },
  ];

  let passed = true;
  for (const [index, check] of checks.entries()) {
    const response: JsonRpcResponse = await handleMcpRequest(
      { jsonrpc: "2.0", id: index + 1, ...check.request },
      handlers,
    );
    const ok = (response.error !== undefined) === (check.expectError ?? false);
    passed &&= ok;
    const detail = response.error ? ` (${response.error.message})` : "";
    stdout.write(`${ok ? "ok" : "FAIL"} ${check.label}${detail}\n`);
  }
  stdout.write(passed ? "demo smoke passed\n" : "demo smoke failed\n");
  return passed;
}

function callRequest(name: string, args: Record<string, unknown>): Record<string, unknown> {
  return { method: "tools/call", params: { name, arguments: args } };
}

/** Throw `UsageError` when a flag-only command is followed by more arguments. */
function expectNoExtraArgs(argv: readonly string[]): void {
  if (argv.length > 1) {
    throw new UsageError(`unexpected argument "${argv[1]}" after ${argv[0]}`);
  }
}

/**
 * Run the CLI with `argv` (arguments after the script name) and resolve to the
 * exit code. Never calls `process.exit`; the caller decides how to exit.
 */
export async function runBtMcpCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const chain = io.chain ?? createDemoChain();
  const now = io.now ?? Date.now;

  try {
    const [command] = argv;
    switch (command) {
      case "--help":
        expectNoExtraArgs(argv);
        stdout.write(USAGE);
        return EXIT_OK;
      case "--list-tools":
        expectNoExtraArgs(argv);
        stdout.write(listTools());
        return EXIT_OK;
      case "--docs":
        expectNoExtraArgs(argv);
        stdout.write(renderDocs());
        return EXIT_OK;
      case "--print-config": {
        const harness = argv[1];
        if (harness === undefined || harness.startsWith("--")) {
          throw new UsageError("--print-config requires a <harness> argument");
        }
        if (argv.length > 2) {
          throw new UsageError(`unexpected argument "${argv[2]}" after --print-config ${harness}`);
        }
        stdout.write(renderConfig(harness));
        return EXIT_OK;
      }
      case "--demo-smoke":
        expectNoExtraArgs(argv);
        return (await demoSmoke(chain, now, stdout)) ? EXIT_OK : EXIT_FAILURE;
      case "--serve-stdio": {
        expectNoExtraArgs(argv);
        if (io.chain === undefined) {
          stderr.write("bt-mcp: no ChainReader configured; serving deterministic demo chain data\n");
        }
        const server = createStdioServer(io.stdin ?? process.stdin, stdout, buildServerHandlers(chain, now));
        await server.done;
        return EXIT_OK;
      }
      case undefined:
        throw new UsageError("missing command");
      default:
        throw new UsageError(`unknown argument "${command}"`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`bt-mcp: ${error.message}\n\n${USAGE}`);
      return EXIT_USAGE;
    }
    stderr.write(`bt-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_FAILURE;
  }
}

if (typeof process !== "undefined" && process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1])) {
  void runBtMcpCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
