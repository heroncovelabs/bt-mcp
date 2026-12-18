/**
 * Production `bt-mcp` executable: a subcommand dispatcher over the hub's CLIs.
 *
 *   bt-mcp serve                     Serve MCP JSON-RPC 2.0 over stdin/stdout
 *   bt-mcp init --client <client>    Print an MCP client config snippet
 *   bt-mcp doctor [options]          Self-test the MCP surface and Finney link
 *   bt-mcp tools [--json]            List the read-only tools
 *
 * `runBinMcp` writes to the injected streams and resolves to an exit code:
 * `0` on success, `1` on a runtime failure, and `2` on a usage error. It never
 * calls `process.exit`. Uses only built-in globals and in-repo modules.
 */

import { ClientConfigError, generateHarnessConfig, type HarnessConfigOptions } from "./client_config.js";
import { ConfigInstallError, installServerConfig } from "./config_installer.js";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runBtMcpCli, type CliIo } from "./cli.js";
import { runDoctorCli, type DoctorIo } from "./doctor_cli.js";
import type { StdioInput, StdioOutput } from "./server.js";
import { listToolDefinitions } from "./tools.js";

/** Minimal view of the Node.js `process` global; the project ships no Node typings. */
declare const process: {
  argv: string[];
  stdin: StdioInput;
  stdout: StdioOutput;
  stderr: StdioOutput;
  exitCode?: number;
};

export { EXIT_FAILURE, EXIT_OK, EXIT_USAGE };

/** Streams and dependencies shared by every subcommand; each defaults to the real process. */
export type BinMcpIo = CliIo & Omit<DoctorIo, "stdout" | "stderr">;

export type InitClient = "cursor" | "claude" | "grokbuild" | "bitts";

export const SUPPORTED_INIT_CLIENTS: readonly InitClient[] = Object.freeze([
  "cursor",
  "claude",
  "grokbuild",
  "bitts",
]);

/** Arguments the generated client config passes to `npx` to launch the server. */
export const INIT_SERVE_ARGS: readonly string[] = Object.freeze(["-y", "bt-mcp", "serve"]);

export const USAGE = `Usage: bt-mcp <command> [options]

Commands:
  serve                     Serve MCP JSON-RPC 2.0 over stdin/stdout
  init --client <client>    Print the MCP server config for a client
                            (${SUPPORTED_INIT_CLIENTS.join(", ")})
  doctor [options]          Check the MCP handshake, read-only guard and Finney RPC
                            (run "bt-mcp doctor --help" for options)
  tools [--json]            List the read-only tools
  help                      Show this message

Exit codes: 0 success, 1 failure, 2 usage error
`;

const SERVE_USAGE = `Usage: bt-mcp serve

Serve MCP JSON-RPC 2.0 over stdin/stdout until stdin closes.
`;

const INIT_USAGE = `Usage: bt-mcp init --client <client> [--endpoint <url>]

Print a copy-pasteable MCP server config for a client.

Options:
  --client <client>   One of: ${SUPPORTED_INIT_CLIENTS.join(", ")}
  --endpoint <url>    Subtensor endpoint (https: or wss:, no credentials)
  --help              Show this message
`;

const TOOLS_USAGE = `Usage: bt-mcp tools [--json]

List the read-only tools by qualified name.

Options:
  --json   Print name, description and input schema as JSON
  --help   Show this message
`;

class UsageError extends Error {
  constructor(
    message: string,
    readonly usage: string,
  ) {
    super(message);
  }
}

function isHelp(arg: string | undefined): boolean {
  return arg === "--help" || arg === "-h";
}

/** Read the value of a `--flag <value>` or `--flag=<value>` option at `argv[index]`. */
function readOption(argv: readonly string[], index: number, flag: string): { value: string; next: number } {
  const arg = argv[index]!;
  if (arg.startsWith(`${flag}=`)) {
    const value = arg.slice(flag.length + 1);
    if (value === "") throw new UsageError(`${flag} requires a value`, INIT_USAGE);
    return { value, next: index + 1 };
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("-")) {
    throw new UsageError(`${flag} requires a value`, INIT_USAGE);
  }
  return { value, next: index + 2 };
}

function isInitClient(value: string): value is InitClient {
  return (SUPPORTED_INIT_CLIENTS as readonly string[]).includes(value);
}

/** Render the config snippet for `client`; `claude` targets Claude Code's `.mcp.json`. */
export function renderInitConfig(client: InitClient, options: HarnessConfigOptions = {}): string {
  const resolved: HarnessConfigOptions = { args: INIT_SERVE_ARGS, ...options };
  switch (client) {
    case "bitts":
      return installServerConfig("bitts", null, resolved).text;
    case "claude":
      return generateHarnessConfig("claude-code", resolved);
    case "cursor":
    case "grokbuild":
      return generateHarnessConfig(client, resolved);
  }
}

function runInit(argv: readonly string[], stdout: StdioOutput): number {
  let client: string | undefined;
  let endpoint: string | undefined;
  for (let i = 0; i < argv.length; ) {
    const arg = argv[i]!;
    if (isHelp(arg)) {
      stdout.write(INIT_USAGE);
      return EXIT_OK;
    }
    if (arg === "--client" || arg.startsWith("--client=")) {
      ({ value: client, next: i } = readOption(argv, i, "--client"));
    } else if (arg === "--endpoint" || arg.startsWith("--endpoint=")) {
      ({ value: endpoint, next: i } = readOption(argv, i, "--endpoint"));
    } else {
      throw new UsageError(`unknown argument "${arg}"`, INIT_USAGE);
    }
  }
  if (client === undefined) {
    throw new UsageError("init requires --client <client>", INIT_USAGE);
  }
  if (!isInitClient(client)) {
    throw new UsageError(
      `unknown client "${client}"; expected one of: ${SUPPORTED_INIT_CLIENTS.join(", ")}`,
      INIT_USAGE,
    );
  }
  let text: string;
  try {
    text = renderInitConfig(client, endpoint === undefined ? {} : { endpoint });
  } catch (error) {
    if (error instanceof ClientConfigError || error instanceof ConfigInstallError) {
      throw new UsageError(error.message, INIT_USAGE);
    }
    throw error;
  }
  stdout.write(text);
  return EXIT_OK;
}

function runTools(argv: readonly string[], stdout: StdioOutput): number {
  const [flag, extra] = argv;
  if (isHelp(flag)) {
    stdout.write(TOOLS_USAGE);
    return EXIT_OK;
  }
  if (flag !== undefined && flag !== "--json") {
    throw new UsageError(`unknown argument "${flag}"`, TOOLS_USAGE);
  }
  if (extra !== undefined) {
    throw new UsageError(`unexpected argument "${extra}" after ${flag}`, TOOLS_USAGE);
  }
  const tools = listToolDefinitions();
  if (flag === "--json") {
    const entries = tools.map(({ qualifiedName, description, inputSchema }) => ({
      name: qualifiedName,
      description,
      inputSchema,
    }));
    stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
  } else {
    stdout.write(tools.map((tool) => `${tool.qualifiedName}\t${tool.description}\n`).join(""));
  }
  return EXIT_OK;
}

async function runServe(argv: readonly string[], io: BinMcpIo, stdout: StdioOutput): Promise<number> {
  const [arg] = argv;
  if (isHelp(arg)) {
    stdout.write(SERVE_USAGE);
    return EXIT_OK;
  }
  if (arg !== undefined) {
    throw new UsageError(`unexpected argument "${arg}" after serve`, SERVE_USAGE);
  }
  return runBtMcpCli(["--serve-stdio"], io);
}

/**
 * Run `bt-mcp` with `argv` (arguments after the script name) and resolve to the
 * exit code. Never calls `process.exit`; the caller decides how to exit.
 */
export async function runBinMcp(argv: readonly string[], io: BinMcpIo = {}): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const [command, ...rest] = argv;

  try {
    switch (command) {
      case "serve":
        return await runServe(rest, io, stdout);
      case "init":
        return runInit(rest, stdout);
      case "doctor":
        return await runDoctorCli(rest, { ...io, stdout, stderr });
      case "tools":
        return runTools(rest, stdout);
      case "help":
      case "--help":
      case "-h":
        if (rest.length > 0) throw new UsageError(`unexpected argument "${rest[0]}" after ${command}`, USAGE);
        stdout.write(USAGE);
        return EXIT_OK;
      case undefined:
        throw new UsageError("missing command", USAGE);
      default:
        throw new UsageError(`unknown command "${command}"`, USAGE);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`bt-mcp: ${error.message}\n\n${error.usage}`);
      return EXIT_USAGE;
    }
    stderr.write(`bt-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_FAILURE;
  }
}

if (typeof process !== "undefined" && process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1])) {
  void runBinMcp(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
