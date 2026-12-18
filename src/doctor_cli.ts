/**
 * `bt-mcp doctor`: a self-test of the hub's MCP surface and its Finney link.
 *
 * Three checks run in order:
 *   1. `mcp-handshake`: `initialize` reports the expected protocol and server,
 *      and `tools/list` advertises exactly the registered read-only tools.
 *   2. `read-only-guard`: every tool refuses a signing argument, the dispatcher
 *      blocks a tool flagged as mutating, and a read-only `CallGuard` rejects
 *      a mutating request.
 *   3. `finney-rpc`: the Subtensor endpoint answers a `chain_getHeader`
 *      JSON-RPC call over HTTP(S) within the timeout (skipped with `--offline`).
 *
 * `runDoctorCli` writes a text or `--json` report and resolves to an exit code:
 * `0` when every check passes or is skipped, `1` when any check fails, and `2`
 * on a usage error. It never calls `process.exit`. Uses only built-in globals.
 */

import { CallGuard } from "./guard.js";
import { ConfigError, DEFAULT_READ_ONLY_CONFIG, parseServerConfig } from "./config.js";
import {
  handleMcpRequest,
  MCP_PROTOCOL_VERSION,
  type JsonRpcResponse,
  type ServerHandlers,
  type StdioOutput,
} from "./server.js";
import { buildReadOnlyToolHandlers, listToolDefinitions, type ChainReader } from "./tools.js";
import { createDemoChain, EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "./cli.js";

/** Minimal view of the Node.js `process` global; the project ships no Node typings. */
declare const process: {
  argv: string[];
  stdout: StdioOutput;
  stderr: StdioOutput;
  exitCode?: number;
};

export type CheckStatus = "pass" | "fail" | "skip";

export interface DoctorCheck {
  name: "mcp-handshake" | "read-only-guard" | "finney-rpc";
  status: CheckStatus;
  detail: string;
}

export interface DoctorReport {
  /** True when no check failed. */
  ok: boolean;
  endpoint: string;
  checks: DoctorCheck[];
}

/** The subset of the Fetch API the RPC probe relies on. */
export type FetchLike = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface DoctorOptions {
  /** Subtensor endpoint (`https:` or `wss:`); defaults to the public Finney entrypoint. */
  endpoint?: string;
  /** RPC probe timeout in milliseconds. */
  timeoutMs?: number;
  /** Skip the network probe. */
  offline?: boolean;
  /** HTTP client for the RPC probe; defaults to the global `fetch`. */
  fetch?: FetchLike;
  /** MCP tool handlers under test; defaults to the hub's read-only tools. */
  handlers?: ServerHandlers;
  /** Chain state source for the default handlers; defaults to the demo chain. */
  chain?: ChainReader;
  /** Clock for guard rate limiting, in milliseconds. */
  now?: () => number;
}

export interface DoctorIo extends Omit<DoctorOptions, "endpoint" | "timeoutMs" | "offline"> {
  stdout?: StdioOutput;
  stderr?: StdioOutput;
}

const USAGE = `Usage: bt-mcp doctor [options]

Options:
  --json               Print the report as JSON
  --endpoint <url>     Subtensor endpoint to probe (default ${DEFAULT_READ_ONLY_CONFIG.endpoint})
  --timeout-ms <n>     RPC probe timeout in milliseconds (default ${DEFAULT_READ_ONLY_CONFIG.timeoutMs})
  --offline            Skip the Finney RPC reachability probe
  --help               Show this message
`;

const SERVER_NAME = "bt-mcp";
const MAX_PAYLOAD_BYTES = 4_096;
const CANARY_TOOL = "doctor_mutating_canary";

class UsageError extends Error {}

function buildHubHandlers(chain: ChainReader, now: () => number): ServerHandlers {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pass(name: DoctorCheck["name"], detail: string): DoctorCheck {
  return { name, status: "pass", detail };
}

function fail(name: DoctorCheck["name"], detail: string): DoctorCheck {
  return { name, status: "fail", detail };
}

async function checkHandshake(handlers: ServerHandlers): Promise<DoctorCheck> {
  const name = "mcp-handshake";
  const init = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, handlers);
  if (init.error) return fail(name, `initialize failed: ${init.error.message}`);
  const initResult = isRecord(init.result) ? init.result : {};
  if (initResult.protocolVersion !== MCP_PROTOCOL_VERSION) {
    return fail(name, `initialize returned protocol ${String(initResult.protocolVersion)}, expected ${MCP_PROTOCOL_VERSION}`);
  }
  const serverInfo = isRecord(initResult.serverInfo) ? initResult.serverInfo : {};
  if (serverInfo.name !== SERVER_NAME) {
    return fail(name, `initialize returned server ${String(serverInfo.name)}, expected ${SERVER_NAME}`);
  }

  const list = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, handlers);
  if (list.error) return fail(name, `tools/list failed: ${list.error.message}`);
  const tools = isRecord(list.result) && Array.isArray(list.result.tools) ? list.result.tools : [];
  const listed = new Set(tools.map((tool: unknown) => (isRecord(tool) ? tool.name : undefined)));
  const missing = listToolDefinitions()
    .map((tool) => tool.qualifiedName)
    .filter((toolName) => !listed.has(toolName));
  if (missing.length > 0) return fail(name, `tools/list is missing: ${missing.join(", ")}`);

  return pass(name, `protocol ${MCP_PROTOCOL_VERSION}, ${tools.length} tools listed`);
}

function callRequest(id: number, name: string, args: Record<string, unknown>): Record<string, unknown> {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } };
}

async function checkReadOnlyGuard(handlers: ServerHandlers): Promise<DoctorCheck> {
  const name = "read-only-guard";
  const toolNames = listToolDefinitions().map((tool) => tool.qualifiedName);
  for (const [index, toolName] of toolNames.entries()) {
    const response: JsonRpcResponse = await handleMcpRequest(
      callRequest(10 + index, toolName, { sign: true }),
      handlers,
    );
    if (response.error === undefined) return fail(name, `${toolName} accepted a signing argument`);
  }

  let canaryRan = false;
  const withCanary: ServerHandlers = {
    ...handlers,
    [CANARY_TOOL]: {
      description: "Mutating tool the read-only dispatcher must block.",
      inputSchema: { type: "object" },
      mutatesState: true,
      handler: () => {
        canaryRan = true;
        return "mutated";
      },
    },
  };
  const canary = await handleMcpRequest(callRequest(1, CANARY_TOOL, {}), withCanary);
  if (canary.error === undefined || canaryRan) {
    return fail(name, "dispatcher ran a tool flagged as mutating state");
  }

  const decision = new CallGuard({
    readOnly: true,
    maxCallsPerMinute: 1,
    maxPayloadBytes: MAX_PAYLOAD_BYTES,
  }).check({ toolName: CANARY_TOOL, netuid: 0, mutatesState: true, payloadBytes: 0, timestampMs: 0 });
  if (decision.allowed) return fail(name, "CallGuard allowed a mutating call in read-only mode");

  return pass(name, `${toolNames.length} tools refuse signing; mutating tools are blocked`);
}

/** Map a `wss:` endpoint to the `https:` URL serving the same node's HTTP JSON-RPC. */
export function toHttpRpcUrl(endpoint: string): string {
  const url = new URL(endpoint);
  if (url.protocol === "wss:") url.protocol = "https:";
  return url.toString();
}

/** Parse a hex or decimal block number from a `chain_getHeader` result. */
function readBlockNumber(result: unknown): number | undefined {
  if (!isRecord(result)) return undefined;
  const { number } = result;
  if (typeof number === "number" && Number.isSafeInteger(number) && number >= 0) return number;
  if (typeof number === "string" && /^0x[0-9a-f]+$/i.test(number)) {
    const parsed = Number.parseInt(number.slice(2), 16);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

async function checkFinneyRpc(endpoint: string, timeoutMs: number, fetchImpl: FetchLike): Promise<DoctorCheck> {
  const name = "finney-rpc";
  const url = toHttpRpcUrl(endpoint);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "chain_getHeader", params: [] }),
      signal: controller.signal,
    });
    if (!response.ok) return fail(name, `${url} answered HTTP ${response.status}`);
    const body = await response.json();
    if (isRecord(body) && isRecord(body.error)) {
      return fail(name, `${url} returned RPC error: ${String(body.error.message)}`);
    }
    const block = readBlockNumber(isRecord(body) ? body.result : undefined);
    if (block === undefined) return fail(name, `${url} returned no block header`);
    return pass(name, `${url} reachable at block #${block}`);
  } catch (error) {
    if (controller.signal.aborted) return fail(name, `${url} did not answer within ${timeoutMs}ms`);
    return fail(name, `${url} unreachable: ${describeError(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Run every doctor check and collect the results; never throws on a failed check. */
export async function runDoctorChecks(options: DoctorOptions = {}): Promise<DoctorReport> {
  const config = parseServerConfig({
    endpoint: options.endpoint ?? DEFAULT_READ_ONLY_CONFIG.endpoint,
    timeoutMs: options.timeoutMs ?? DEFAULT_READ_ONLY_CONFIG.timeoutMs,
  });
  const handlers = options.handlers ?? buildHubHandlers(options.chain ?? createDemoChain(), options.now ?? Date.now);

  const checks = [await checkHandshake(handlers), await checkReadOnlyGuard(handlers)];
  if (options.offline) {
    checks.push({ name: "finney-rpc", status: "skip", detail: "offline mode" });
  } else {
    const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike | undefined);
    checks.push(
      fetchImpl === undefined
        ? fail("finney-rpc", "no fetch implementation available")
        : await checkFinneyRpc(config.endpoint, config.timeoutMs, fetchImpl),
    );
  }
  return { ok: checks.every((check) => check.status !== "fail"), endpoint: config.endpoint, checks };
}

/** Render a report as one line per check followed by a summary line. */
export function renderDoctorText(report: DoctorReport): string {
  const lines = report.checks.map((check) => `${check.status.toUpperCase().padEnd(4)} ${check.name}: ${check.detail}`);
  const passed = report.checks.filter((check) => check.status === "pass").length;
  lines.push(`doctor ${report.ok ? "passed" : "failed"} (${passed}/${report.checks.length} checks passed)`);
  return `${lines.join("\n")}\n`;
}

function parseArgs(argv: readonly string[]): DoctorOptions & { json: boolean; help: boolean } {
  const parsed: DoctorOptions & { json: boolean; help: boolean } = { json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    switch (arg) {
      case "--json":
        parsed.json = true;
        break;
      case "--offline":
        parsed.offline = true;
        break;
      case "--help":
        parsed.help = true;
        break;
      case "--endpoint":
      case "--timeout-ms": {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} requires a value`);
        i += 1;
        if (arg === "--endpoint") {
          parsed.endpoint = value;
        } else if (/^\d+$/.test(value)) {
          parsed.timeoutMs = Number(value);
        } else {
          throw new UsageError(`--timeout-ms must be an integer, got "${value}"`);
        }
        break;
      }
      default:
        throw new UsageError(`unknown argument "${arg}"`);
    }
  }
  return parsed;
}

/**
 * Run `bt-mcp doctor` with `argv` (arguments after `doctor`) and resolve to the
 * exit code. Never calls `process.exit`; the caller decides how to exit.
 */
export async function runDoctorCli(argv: readonly string[], io: DoctorIo = {}): Promise<number> {
  const { stdout = process.stdout, stderr = process.stderr, ...deps } = io;
  try {
    const { json, help, ...options } = parseArgs(argv);
    if (help) {
      stdout.write(USAGE);
      return EXIT_OK;
    }
    let report: DoctorReport;
    try {
      report = await runDoctorChecks({ ...deps, ...options });
    } catch (error) {
      if (error instanceof ConfigError) throw new UsageError(error.message);
      throw error;
    }
    stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : renderDoctorText(report));
    return report.ok ? EXIT_OK : EXIT_FAILURE;
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`bt-mcp doctor: ${error.message}\n\n${USAGE}`);
      return EXIT_USAGE;
    }
    stderr.write(`bt-mcp doctor: ${describeError(error)}\n`);
    return EXIT_FAILURE;
  }
}

if (typeof process !== "undefined" && process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1])) {
  const args = process.argv.slice(2);
  void runDoctorCli(args[0] === "doctor" ? args.slice(1) : args).then((code) => {
    process.exitCode = code;
  });
}
