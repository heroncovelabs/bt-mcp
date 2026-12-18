import { afterEach, describe, expect, it, vi } from "vitest";
import {
  renderDoctorText,
  runDoctorChecks,
  runDoctorCli,
  toHttpRpcUrl,
  type DoctorIo,
  type DoctorReport,
  type FetchLike,
} from "../src/doctor_cli.js";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "../src/cli.js";
import { FINNEY_ENDPOINT } from "../src/config.js";
import { MCP_PROTOCOL_VERSION, type ServerHandlers } from "../src/server.js";

type FetchCall = Parameters<FetchLike>;

/** Fake fetch answering every request with `body` (HTTP `status`), recording calls. */
function fakeFetch(body: unknown, status = 200) {
  const calls: FetchCall[] = [];
  const fetch: FetchLike = async (...args) => {
    calls.push(args);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { fetch, calls };
}

const HEADER_OK = { jsonrpc: "2.0", id: 1, result: { number: "0x401640", parentHash: "0x00" } };

async function run(argv: string[], extra: Partial<DoctorIo> = {}) {
  const out = { stdout: "", stderr: "" };
  const code = await runDoctorCli(argv, {
    stdout: { write: (chunk: string) => (out.stdout += chunk) },
    stderr: { write: (chunk: string) => (out.stderr += chunk) },
    now: () => 1_000,
    fetch: fakeFetch(HEADER_OK).fetch,
    ...extra,
  });
  return { code, ...out };
}

function statuses(report: DoctorReport): Record<string, string> {
  return Object.fromEntries(report.checks.map((check) => [check.name, check.status]));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("runDoctorChecks", () => {
  it("passes every check against the hub tools and a healthy node", async () => {
    const { fetch, calls } = fakeFetch(HEADER_OK);
    const report = await runDoctorChecks({ fetch, now: () => 1_000 });

    expect(report.ok).toBe(true);
    expect(report.endpoint).toBe(FINNEY_ENDPOINT);
    expect(report.checks).toEqual([
      { name: "mcp-handshake", status: "pass", detail: `protocol ${MCP_PROTOCOL_VERSION}, 4 tools listed` },
      { name: "read-only-guard", status: "pass", detail: "4 tools refuse signing; mutating tools are blocked" },
      {
        name: "finney-rpc",
        status: "pass",
        detail: "https://entrypoint-finney.opentensor.ai/ reachable at block #4200000",
      },
    ]);

    expect(calls).toHaveLength(1);
    const [url, init] = calls[0]!;
    expect(url).toBe("https://entrypoint-finney.opentensor.ai/");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(init.body)).toEqual({ jsonrpc: "2.0", id: 1, method: "chain_getHeader", params: [] });
  });

  it("accepts a decimal block number", async () => {
    const { fetch } = fakeFetch({ jsonrpc: "2.0", id: 1, result: { number: 12 } });
    const report = await runDoctorChecks({ fetch });
    expect(report.checks[2]).toMatchObject({ status: "pass", detail: expect.stringContaining("block #12") });
  });

  it("skips the RPC probe in offline mode without calling fetch", async () => {
    const { fetch, calls } = fakeFetch(HEADER_OK);
    const report = await runDoctorChecks({ fetch, offline: true });
    expect(report.ok).toBe(true);
    expect(report.checks[2]).toEqual({ name: "finney-rpc", status: "skip", detail: "offline mode" });
    expect(calls).toHaveLength(0);
  });

  it("probes a custom https endpoint unchanged", async () => {
    const { fetch, calls } = fakeFetch(HEADER_OK);
    const report = await runDoctorChecks({ fetch, endpoint: "https://node.example:9944/rpc" });
    expect(report.endpoint).toBe("https://node.example:9944/rpc");
    expect(calls[0]![0]).toBe("https://node.example:9944/rpc");
  });

  it("rejects invalid endpoints and timeouts through the config parser", async () => {
    const { fetch } = fakeFetch(HEADER_OK);
    await expect(runDoctorChecks({ fetch, endpoint: "http://insecure.example" })).rejects.toThrow(/https: or wss:/);
    await expect(runDoctorChecks({ fetch, timeoutMs: 5 })).rejects.toThrow(/timeoutMs/);
  });

  it.each([
    ["an HTTP error status", fakeFetch({}, 503).fetch, "answered HTTP 503"],
    ["an RPC error", fakeFetch({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "nope" } }).fetch, "RPC error: nope"],
    ["a missing header", fakeFetch({ jsonrpc: "2.0", id: 1, result: null }).fetch, "returned no block header"],
    ["a malformed block number", fakeFetch({ jsonrpc: "2.0", id: 1, result: { number: "12" } }).fetch, "returned no block header"],
    ["a non-object body", fakeFetch("pong").fetch, "returned no block header"],
  ])("fails the RPC check on %s", async (_label, fetch, detail) => {
    const report = await runDoctorChecks({ fetch });
    expect(report.ok).toBe(false);
    expect(statuses(report)).toEqual({ "mcp-handshake": "pass", "read-only-guard": "pass", "finney-rpc": "fail" });
    expect(report.checks[2]!.detail).toContain(detail);
  });

  it("fails the RPC check when the network call throws", async () => {
    const fetch: FetchLike = async () => {
      throw new TypeError("getaddrinfo ENOTFOUND");
    };
    const report = await runDoctorChecks({ fetch });
    expect(report.checks[2]).toEqual({
      name: "finney-rpc",
      status: "fail",
      detail: "https://entrypoint-finney.opentensor.ai/ unreachable: getaddrinfo ENOTFOUND",
    });
  });

  it("fails the RPC check when the node does not answer within the timeout", async () => {
    vi.useFakeTimers();
    const fetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const pending = runDoctorChecks({ fetch, timeoutMs: 1_500 });
    await vi.advanceTimersByTimeAsync(1_500);
    const report = await pending;
    expect(report.checks[2]!.detail).toBe("https://entrypoint-finney.opentensor.ai/ did not answer within 1500ms");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails the handshake when tools/list omits hub tools", async () => {
    const report = await runDoctorChecks({ handlers: {}, offline: true });
    expect(report.ok).toBe(false);
    expect(report.checks[0]).toMatchObject({
      name: "mcp-handshake",
      status: "fail",
      detail: expect.stringMatching(/^tools\/list is missing: sn0_finney_chain_status, /),
    });
  });

  it("fails the guard check when a tool accepts a signing argument", async () => {
    const permissive: ServerHandlers = {};
    for (const name of [
      "sn0_finney_chain_status",
      "sn0_subnet_epoch_window",
      "sn0_subnet_metagraph_summary",
      "sn0_wallet_balance_readonly",
    ]) {
      permissive[name] = { description: name, inputSchema: { type: "object" }, handler: () => "signed" };
    }
    const report = await runDoctorChecks({ handlers: permissive, offline: true });
    expect(statuses(report)).toEqual({ "mcp-handshake": "pass", "read-only-guard": "fail", "finney-rpc": "skip" });
    expect(report.checks[1]!.detail).toBe("sn0_finney_chain_status accepted a signing argument");
  });
});

describe("toHttpRpcUrl", () => {
  it("maps wss endpoints to https and leaves https untouched", () => {
    expect(toHttpRpcUrl("wss://entrypoint-finney.opentensor.ai:443")).toBe("https://entrypoint-finney.opentensor.ai/");
    expect(toHttpRpcUrl("wss://node.example:9944")).toBe("https://node.example:9944/");
    expect(toHttpRpcUrl("https://node.example/rpc")).toBe("https://node.example/rpc");
  });
});

describe("renderDoctorText", () => {
  it("renders one line per check and a summary", () => {
    const text = renderDoctorText({
      ok: false,
      endpoint: FINNEY_ENDPOINT,
      checks: [
        { name: "mcp-handshake", status: "pass", detail: "a" },
        { name: "read-only-guard", status: "fail", detail: "b" },
        { name: "finney-rpc", status: "skip", detail: "c" },
      ],
    });
    expect(text).toBe(
      ["PASS mcp-handshake: a", "FAIL read-only-guard: b", "SKIP finney-rpc: c", "doctor failed (1/3 checks passed)", ""].join(
        "\n",
      ),
    );
  });
});

describe("runDoctorCli", () => {
  it("prints a text report and exits 0 when healthy", async () => {
    const { code, stdout, stderr } = await run([]);
    expect(code).toBe(EXIT_OK);
    expect(stderr).toBe("");
    expect(stdout).toContain(`PASS mcp-handshake: protocol ${MCP_PROTOCOL_VERSION}, 4 tools listed\n`);
    expect(stdout).toContain("PASS read-only-guard: ");
    expect(stdout).toContain("PASS finney-rpc: https://entrypoint-finney.opentensor.ai/ reachable at block #4200000\n");
    expect(stdout.endsWith("doctor passed (3/3 checks passed)\n")).toBe(true);
  });

  it("prints a parseable JSON report with --json", async () => {
    const { code, stdout } = await run(["--json", "--offline"]);
    expect(code).toBe(EXIT_OK);
    const report = JSON.parse(stdout) as DoctorReport;
    expect(report.ok).toBe(true);
    expect(report.endpoint).toBe(FINNEY_ENDPOINT);
    expect(statuses(report)).toEqual({ "mcp-handshake": "pass", "read-only-guard": "pass", "finney-rpc": "skip" });
  });

  it("exits 1 and reports the failure when the node is unreachable", async () => {
    const { code, stdout } = await run(["--json"], { fetch: fakeFetch({}, 502).fetch });
    expect(code).toBe(EXIT_FAILURE);
    const report = JSON.parse(stdout) as DoctorReport;
    expect(report.ok).toBe(false);
    expect(report.checks[2]!.detail).toContain("HTTP 502");
  });

  it("passes --endpoint and --timeout-ms through to the probe", async () => {
    const { fetch, calls } = fakeFetch(HEADER_OK);
    const { code, stdout } = await run(["--endpoint", "wss://node.example:9944", "--timeout-ms", "2000"], { fetch });
    expect(code).toBe(EXIT_OK);
    expect(calls[0]![0]).toBe("https://node.example:9944/");
    expect(stdout).toContain("reachable at block #4200000");
  });

  it("prints usage with --help", async () => {
    const { code, stdout } = await run(["--help"]);
    expect(code).toBe(EXIT_OK);
    expect(stdout).toMatch(/^Usage: bt-mcp doctor/);
  });

  it.each([
    [["--bogus"], 'unknown argument "--bogus"'],
    [["--endpoint"], "--endpoint requires a value"],
    [["--endpoint", "--json"], "--endpoint requires a value"],
    [["--timeout-ms", "soon"], '--timeout-ms must be an integer, got "soon"'],
    [["--timeout-ms", "10"], "timeoutMs must be an integer in [1000, 60000]"],
    [["--endpoint", "ftp://node.example"], "endpoint must use https: or wss:"],
    [["--endpoint", "wss://user:hunter2@node.example"], "endpoint must not embed credentials"],
  ])("exits 2 on usage error %j", async (argv, message) => {
    const { code, stdout, stderr } = await run(argv);
    expect(code).toBe(EXIT_USAGE);
    expect(stdout).toBe("");
    expect(stderr).toContain(message);
    expect(stderr).toContain("Usage: bt-mcp doctor");
  });
});
