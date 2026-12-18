import { describe, expect, it } from "vitest";
import { REDACTED, type AuditEntry } from "../src/audit.js";
import { ConfigError, DEFAULT_READ_ONLY_CONFIG, FINNEY_ENDPOINT } from "../src/config.js";
import {
  CircuitOpenError,
  createBtMcpRuntime,
  RateLimitError,
  UpstreamError,
  type BtMcpRuntimeOptions,
} from "../src/runtime.js";
import {
  INVALID_PARAMS, INVALID_REQUEST, MCP_PROTOCOL_VERSION, METHOD_NOT_FOUND, TOOL_ERROR,
  type JsonRpcResponse,
} from "../src/server.js";
import type { ChainReader, NeuronInfo } from "../src/tools.js";
const ADDRESS = "5" + "C".repeat(47);
const OTHER_ADDRESS = "5" + "D".repeat(47);
const RAW_PRIVATE_KEY = "0x" + "ab".repeat(32);
const TOOL_NAMES = [
  "sn0_finney_chain_status", "sn0_subnet_epoch_window",
  "sn0_subnet_metagraph_summary", "sn0_wallet_balance_readonly",
];
const NEURONS: readonly NeuronInfo[] = [
  { uid: 0, hotkey: "hk0", stakeRao: 5_000_000_000n, incentive: 0.1, validatorPermit: true, active: true },
  { uid: 1, hotkey: "hk1", stakeRao: 1_500_000_000n, incentive: 0.4, validatorPermit: false, active: true },
  { uid: 2, hotkey: "hk2", stakeRao: 0n, incentive: 0.4, validatorPermit: false, active: false },
  { uid: 3, hotkey: "hk3", stakeRao: 250n, incentive: 0.1, validatorPermit: true, active: true },
];
interface FakeClock {
  now: () => number;
  advance: (ms: number) => void;
  set: (ms: number) => void;
}
function createClock(startMs = 0): FakeClock {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms) => { current += ms; },
    set: (ms) => { current = ms; },
  };
}
interface ChainHarness {
  chain: ChainReader;
  calls: { chainStatus: number; subnetTempo: number[]; metagraph: number[]; freeBalanceRao: string[] };
}
function createChain(overrides: Partial<ChainReader> = {}): ChainHarness {
  const calls: ChainHarness["calls"] = {
    chainStatus: 0, subnetTempo: [], metagraph: [], freeBalanceRao: [],
  };
  const base: ChainReader = {
    chainStatus: () => {
      calls.chainStatus += 1;
      return { network: "finney", blockNumber: 1000, blockHash: "0xabc", specVersion: 245 };
    },
    subnetTempo: (netuid) => {
      calls.subnetTempo.push(netuid);
      return netuid === 1 ? 360 : netuid === 7 ? 0 : undefined;
    },
    metagraph: (netuid) => {
      calls.metagraph.push(netuid);
      return netuid === 1 ? NEURONS : netuid === 2 ? [] : undefined;
    },
    freeBalanceRao: (address) => {
      calls.freeBalanceRao.push(address);
      return address === ADDRESS ? 12_345_678_901n : 0n;
    },
  };
  return { chain: { ...base, ...overrides }, calls };
}
type RuntimeOverrides = Omit<BtMcpRuntimeOptions, "chain" | "now">;
function setup(options: RuntimeOverrides = {}, chainOverrides: Partial<ChainReader> = {}) {
  const clock = createClock();
  const harness = createChain(chainOverrides);
  const runtime = createBtMcpRuntime({ chain: harness.chain, now: clock.now, ...options });
  return { runtime, clock, ...harness };
}
function capture(fn: () => unknown): unknown {
  // Callers assert the thrown value with toBeInstanceOf / toMatchObject.
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected function to throw");
}
function request(method: string, id: string | number | null = 1, params?: Record<string, unknown>) {
  return { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
}
function callRequest(name: unknown, args?: unknown, id: string | number | null = 1) {
  const params: Record<string, unknown> = { name };
  if (args !== undefined) params.arguments = args;
  return { jsonrpc: "2.0", id, method: "tools/call", params };
}
function errorOf(response: JsonRpcResponse): { code: number; message: string } {
  expect(response.error).toBeDefined();
  return response.error!;
}
function textOf(response: JsonRpcResponse): string {
  expect(response.error).toBeUndefined();
  return (response.result as { content: { text: string }[] }).content[0]!.text;
}
describe("createBtMcpRuntime configuration", () => {
  it("uses read-only defaults and a frozen parsed config", () => {
    const { runtime } = setup();
    expect(runtime.config).toEqual(DEFAULT_READ_ONLY_CONFIG);
    expect(runtime.config.endpoint).toBe(FINNEY_ENDPOINT);
    expect(runtime.config.allowMutations).toBe(false);
    expect(Object.isFrozen(runtime.config)).toBe(true);
  });
  it("parses custom object and JSON string configs", () => {
    const custom = setup({
      config: { endpoint: "https://node.example.org", maxCallsPerMinute: 12, timeoutMs: 2500 },
    });
    expect(custom.runtime.config).toEqual({
      endpoint: "https://node.example.org", allowMutations: false,
      maxCallsPerMinute: 12, timeoutMs: 2500,
    });
    expect(setup({ config: '{"maxCallsPerMinute":5}' }).runtime.config).toEqual({
      ...DEFAULT_READ_ONLY_CONFIG, maxCallsPerMinute: 5,
    });
  });
  it("rejects mutation configs and invalid runtime options", () => {
    const { chain } = createChain();
    const now = createClock().now;
    const build = (overrides: Partial<BtMcpRuntimeOptions>) => () =>
      createBtMcpRuntime({ chain, now, ...overrides });
    expect(build({ config: { allowMutations: true } })).toThrow(/allowMutations must be false/);
    expect(build({ config: "{bad json" })).toThrow(ConfigError);
    expect(build({ config: { extra: true } })).toThrow(/unknown keys: extra/);
    expect(() => createBtMcpRuntime({ chain, now: 1 as unknown as () => number })).toThrow(TypeError);
    expect(build({ onAudit: 1 as unknown as BtMcpRuntimeOptions["onAudit"] })).toThrow(TypeError);
    expect(build({ maxPayloadBytes: 1.5 })).toThrow(RangeError);
    expect(build({ allowedNetuids: "0" as unknown as number[] })).toThrow(TypeError);
  });
});
describe("tool surface and JSON-RPC routing", () => {
  it("exposes four read-only definitions with matching handlers", () => {
    const { runtime } = setup();
    expect(runtime.definitions.map((d) => d.qualifiedName)).toEqual(TOOL_NAMES);
    expect(runtime.definitions.map((d) => d.name)).toEqual([
      "finney_chain_status", "subnet_epoch_window",
      "subnet_metagraph_summary", "wallet_balance_readonly",
    ]);
    expect(runtime.definitions.every((d) => d.subnetUid === 0)).toBe(true);
    expect(Object.keys(runtime.handlers)).toEqual(TOOL_NAMES);
    for (const definition of runtime.definitions) {
      const tool = runtime.handlers[definition.qualifiedName]!;
      expect(tool.mutatesState).toBe(false);
      expect(tool.description).toBe(definition.description);
      expect(tool.inputSchema).toBe(definition.inputSchema);
    }
  });
  it("serves initialize and tools/list", async () => {
    const { runtime } = setup();
    expect(await runtime.handleRequest(request("initialize"))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "bt-mcp", version: "0.1.0" },
      },
    });
    const list = await runtime.handleRequest(request("tools/list", "L"));
    // The server lists handlers in insertion order, which is definition order.
    const names = runtime.definitions.map((d) => d.qualifiedName);
    expect(list).toEqual({
      jsonrpc: "2.0",
      id: "L",
      result: {
        tools: names.map((name) => {
          const definition = runtime.definitions.find((d) => d.qualifiedName === name)!;
          return {
            name, description: definition.description, inputSchema: definition.inputSchema,
          };
        }),
      },
    });
  });
  it("routes tools/call and reports unknown tools, methods, and bad requests", async () => {
    const { runtime } = setup();
    const expectError = async (
      req: unknown,
      id: string | number | null,
      code: number,
      message: string,
    ) => {
      const response = await runtime.handleRequest(req);
      expect(response.jsonrpc).toBe("2.0");
      expect(response.id).toEqual(id);
      expect(response.result).toBeUndefined();
      expect(errorOf(response)).toEqual({ code, message });
    };
    expect(await runtime.handleRequest(callRequest("sn0_finney_chain_status", {}, 2))).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {
        content: [{
          type: "text",
          text: '{"network":"finney","blockNumber":1000,"blockHash":"0xabc","specVersion":245}',
        }],
      },
    });
    await expectError(callRequest("sn0_missing", {}, 3), 3, METHOD_NOT_FOUND, "Tool not found: sn0_missing");
    await expectError(request("resources/list", 4), 4, METHOD_NOT_FOUND, "Method not found: resources/list");
    await expectError(null, null, INVALID_REQUEST, "Invalid Request: expected a JSON-RPC object");
    await expectError(
      { jsonrpc: "2.0", id: 5, method: "tools/list", params: [] },
      5,
      INVALID_PARAMS,
      "Invalid params: params must be an object",
    );
    await expectError(
      callRequest("sn0_subnet_epoch_window", { netuid: 99 }, 6),
      6,
      TOOL_ERROR,
      "Tool sn0_subnet_epoch_window failed: subnet 99 does not exist",
    );
  });
});
describe("read-only tool results", () => {
  it("computes epoch windows, including zero tempo", () => {
    const { runtime } = setup();
    expect(runtime.callTool("sn0_subnet_epoch_window", { netuid: 1 })).toEqual({
      netuid: 1, tempo: 360, currentBlock: 1000, blocksUntilNextEpoch: 80,
      nextEpochBlock: 1080, lastEpochBlock: 719,
    });
    expect(runtime.callTool("sn0_subnet_epoch_window", { netuid: 7 })).toEqual({
      netuid: 7, tempo: 0, currentBlock: 1000, blocksUntilNextEpoch: null,
      nextEpochBlock: null, lastEpochBlock: null,
    });
  });
  it("summarises a metagraph with the requested top limit", () => {
    const { runtime } = setup();
    expect(runtime.callTool("sn0_subnet_metagraph_summary", { netuid: 1, limit: 2 })).toEqual({
      netuid: 1, block: 1000, neuronCount: 4, activeCount: 3, validatorCount: 2,
      totalStakeRao: "6500000250", totalStakeTao: "6.500000250",
      topByIncentive: [
        { uid: 1, hotkey: "hk1", incentive: 0.4, stakeRao: "1500000000", validatorPermit: false },
        { uid: 2, hotkey: "hk2", incentive: 0.4, stakeRao: "0", validatorPermit: false },
      ],
    });
  });
  it("reads wallet balances in rao and TAO", () => {
    const { runtime } = setup();
    expect(runtime.callTool("sn0_wallet_balance_readonly", { address: ADDRESS })).toEqual({
      address: ADDRESS, block: 1000, freeRao: "12345678901", freeTao: "12.345678901",
    });
    expect(runtime.callTool("sn0_wallet_balance_readonly", { address: OTHER_ADDRESS })).toEqual({
      address: OTHER_ADDRESS, block: 1000, freeRao: "0", freeTao: "0.000000000",
    });
  });
});
describe("cache integration", () => {
  it("serves cache hits and keys entries by tool arguments", () => {
    const { runtime, calls } = setup();
    const first = runtime.callTool("sn0_wallet_balance_readonly", { address: ADDRESS });
    expect(runtime.callTool("sn0_wallet_balance_readonly", { address: ADDRESS })).toEqual(first);
    expect(calls.freeBalanceRao).toEqual([ADDRESS]);
    expect(calls.chainStatus).toBe(1);
    expect(runtime.snapshot().cache).toEqual({ hits: 2, misses: 2, evictions: 0, size: 2 });
    expect(
      runtime.callTool("sn0_wallet_balance_readonly", { address: OTHER_ADDRESS }),
    ).toMatchObject({ freeRao: "0" });
    expect(calls.freeBalanceRao).toEqual([ADDRESS, OTHER_ADDRESS]);
    expect(runtime.snapshot().cache).toEqual({ hits: 3, misses: 3, evictions: 0, size: 3 });
  });
  it("expires entries at the configured TTL", () => {
    const { runtime, clock, calls } = setup({ cache: { defaultTtlMs: 1000 } });
    runtime.callTool("sn0_finney_chain_status");
    clock.advance(999);
    runtime.callTool("sn0_finney_chain_status");
    expect(calls.chainStatus).toBe(1);
    clock.advance(1);
    runtime.callTool("sn0_finney_chain_status");
    expect(calls.chainStatus).toBe(2);
    expect(runtime.snapshot().cache).toEqual({ hits: 1, misses: 2, evictions: 0, size: 1 });
  });
  it("caches undefined chain results so repeated reads stay cached", () => {
    const { runtime, calls } = setup();
    for (let i = 0; i < 2; i += 1) {
      expect(() => runtime.callTool("sn0_subnet_epoch_window", { netuid: 99 })).toThrow(
        "subnet 99 does not exist",
      );
    }
    expect(calls.subnetTempo).toEqual([99]);
    expect(runtime.snapshot().cache).toEqual({ hits: 1, misses: 1, evictions: 0, size: 1 });
  });
});
describe("guard integration", () => {
  it("enforces the guard rate limit independently of the token bucket", () => {
    const { runtime, clock, calls } = setup({
      config: { maxCallsPerMinute: 2 },
      rateLimit: { capacity: 100 },
    });
    runtime.callTool("sn0_finney_chain_status");
    runtime.callTool("sn0_finney_chain_status");
    expect(() => runtime.callTool("sn0_finney_chain_status")).toThrow(
      "guard rejected call: rate limit of 2 calls per minute exceeded",
    );
    expect(calls.chainStatus).toBe(1);
    expect(runtime.auditEntries()[2]).toMatchObject({ allowed: false, errorCode: "guard_denied" });
    expect(runtime.snapshot().metrics.totalErrors).toBe(1);
    clock.advance(60_000);
    expect(runtime.callTool("sn0_finney_chain_status")).toMatchObject({ blockNumber: 1000 });
  });
  it("denies oversized payloads and records the validation error code", () => {
    const { runtime, calls } = setup({ maxPayloadBytes: 10 });
    expect(() => runtime.callTool("sn0_wallet_balance_readonly", { address: ADDRESS })).toThrow(
      "guard rejected call: payload of 62 bytes exceeds the limit of 10 bytes",
    );
    expect(calls.freeBalanceRao).toEqual([]);
    expect(runtime.auditEntries()[0]).toMatchObject({
      toolName: "sn0_wallet_balance_readonly", allowed: false, errorCode: "validation",
    });
    const [tool] = runtime.snapshot().metrics.tools;
    expect(tool).toMatchObject({ calls: 1, errors: 1, errorsByCode: { validation: 1 } });
  });
  it("enforces the netuid allow-list and rejects mutating arguments", () => {
    const { runtime, calls } = setup({ allowedNetuids: [0] });
    expect(runtime.callTool("sn0_finney_chain_status")).toMatchObject({ network: "finney" });
    expect(() => runtime.callTool("sn0_subnet_epoch_window", { netuid: 1 })).toThrow(
      "guard rejected call: netuid 1 is not in the allowed netuids",
    );
    expect(calls.subnetTempo).toEqual([]);
    expect(runtime.auditEntries()[1]).toMatchObject({ allowed: false, errorCode: "guard_denied" });
    expect(() => runtime.callTool("sn0_finney_chain_status", { extrinsic: "0x00" })).toThrow(
      'refusing mutating/extrinsic call: "sn0_finney_chain_status" is read-only (argument "extrinsic")',
    );
    expect(calls.chainStatus).toBe(1);
    expect(runtime.auditEntries()[2]).toMatchObject({
      toolName: "sn0_finney_chain_status", allowed: false, errorCode: "guard_denied",
    });
    expect(runtime.snapshot().metrics.totalErrors).toBe(2);
  });
});
describe("token bucket integration", () => {
  it("denies exhausted buckets with retryAfterMs, refills, and isolates tools", () => {
    const { runtime, clock } = setup({ rateLimit: { capacity: 1, refillPerSecond: 2 } });
    expect(runtime.callTool("sn0_finney_chain_status")).toMatchObject({ blockNumber: 1000 });
    const denied = capture(() => runtime.callTool("sn0_finney_chain_status"));
    expect(denied).toBeInstanceOf(RateLimitError);
    expect((denied as RateLimitError).code).toBe("rate_limited");
    expect((denied as RateLimitError).retryAfterMs).toBe(500);
    expect(runtime.auditEntries()[1]).toMatchObject({ allowed: false, errorCode: "rate_limited" });
    const [tool] = runtime.snapshot().metrics.tools;
    expect(tool).toMatchObject({ calls: 2, errors: 1, errorsByCode: { rate_limited: 1 } });
    expect(runtime.callTool("sn0_subnet_epoch_window", { netuid: 7 })).toMatchObject({ tempo: 0 });
    clock.advance(500);
    expect(runtime.callTool("sn0_finney_chain_status")).toMatchObject({ blockNumber: 1000 });
  });
  it("reports an infinite retry delay when refill is disabled", () => {
    const { runtime } = setup({ rateLimit: { capacity: 0, refillPerSecond: 0 } });
    const denied = capture(() => runtime.callTool("sn0_finney_chain_status"));
    expect(denied).toBeInstanceOf(RateLimitError);
    expect((denied as RateLimitError).retryAfterMs).toBe(Number.POSITIVE_INFINITY);
  });
});
describe("circuit breaker integration", () => {
  it("opens at the threshold, serves cache hits while open, and recovers", () => {
    const clock = createClock();
    let tempoShouldFail = false;
    const chain: ChainReader = {
      chainStatus: () => ({
        network: "finney", blockNumber: 1000, blockHash: "0xabc", specVersion: 245,
      }),
      subnetTempo: (netuid) => {
        if (netuid === 5 && tempoShouldFail) throw new Error("rpc down");
        return 360;
      },
      metagraph: () => undefined,
      freeBalanceRao: () => 0n,
    };
    const runtime = createBtMcpRuntime({
      chain, now: clock.now, circuit: { failureThreshold: 2, openDurationMs: 1000 },
    });
    const warm = runtime.callTool("sn0_subnet_epoch_window", { netuid: 1 });
    expect(warm).toMatchObject({ tempo: 360, currentBlock: 1000 });
    tempoShouldFail = true;
    expect(() => runtime.callTool("sn0_subnet_epoch_window", { netuid: 5 })).toThrow("rpc down");
    expect(runtime.snapshot().circuit).toBe("closed");
    expect(() => runtime.callTool("sn0_subnet_epoch_window", { netuid: 5 })).toThrow("rpc down");
    expect(runtime.snapshot().circuit).toBe("open");
    const openError = capture(() => runtime.callTool("sn0_subnet_epoch_window", { netuid: 2 }));
    expect(openError).toBeInstanceOf(CircuitOpenError);
    expect((openError as CircuitOpenError).code).toBe("circuit_open");
    expect((openError as Error).message).toBe('circuit open: chain read "subnetTempo" is blocked');
    expect(runtime.callTool("sn0_subnet_epoch_window", { netuid: 1 })).toEqual(warm);
    clock.advance(999);
    expect(runtime.snapshot().circuit).toBe("open");
    clock.advance(1);
    expect(runtime.snapshot().circuit).toBe("half_open");
    tempoShouldFail = false;
    expect(runtime.callTool("sn0_subnet_epoch_window", { netuid: 2 })).toMatchObject({
      netuid: 2, tempo: 360,
    });
    expect(runtime.snapshot().circuit).toBe("closed");
  });
});
describe("metrics and audit integration", () => {
  it("records success/error counts and deterministic durations", () => {
    const clock = createClock();
    const { chain } = createChain({
      chainStatus: () => {
        clock.advance(7);
        return { network: "finney", blockNumber: 1000, blockHash: "0xabc", specVersion: 245 };
      },
    });
    const runtime = createBtMcpRuntime({ chain, now: clock.now });
    runtime.callTool("sn0_finney_chain_status");
    expect(() => runtime.callTool("sn0_finney_chain_status", { verbose: true })).toThrow(
      'unknown argument "verbose"',
    );
    expect(runtime.snapshot().metrics).toEqual({
      totalCalls: 2,
      totalErrors: 1,
      tools: [{
        toolName: "sn0_finney_chain_status",
        calls: 2,
        errors: 1,
        errorsByCode: { validation: 1 },
        latency: { count: 2, sumMs: 7, minMs: 0, maxMs: 7, meanMs: 3.5 },
      }],
    });
    expect(
      runtime.auditEntries().map((entry) => ({
        allowed: entry.allowed,
        durationMs: entry.durationMs,
        errorCode: entry.errorCode,
      })),
    ).toEqual([
      { allowed: true, durationMs: 7, errorCode: undefined },
      { allowed: false, durationMs: 0, errorCode: "validation" },
    ]);
  });
  it("counts upstream failures as admitted calls with upstream error codes", () => {
    const clock = createClock();
    const { chain } = createChain({
      subnetTempo: () => {
        clock.advance(3);
        throw new Error("rpc down");
      },
    });
    const runtime = createBtMcpRuntime({ chain, now: clock.now });
    expect(() => runtime.callTool("sn0_subnet_epoch_window", { netuid: 1 })).toThrow("rpc down");
    expect(runtime.snapshot().metrics).toEqual({
      totalCalls: 1,
      totalErrors: 1,
      tools: [{
        toolName: "sn0_subnet_epoch_window",
        calls: 1,
        errors: 1,
        errorsByCode: { upstream: 1 },
        latency: { count: 1, sumMs: 3, minMs: 3, maxMs: 3, meanMs: 3 },
      }],
    });
    expect(runtime.auditEntries()[0]).toMatchObject({
      allowed: true,
      errorCode: "upstream",
      durationMs: 3,
    });
  });
  it("stamps audit entries from the injected clock and returns detached copies", () => {
    const clock = createClock(Date.UTC(2026, 0, 2, 3, 4, 5, 6));
    const { chain } = createChain();
    const sink: AuditEntry[] = [];
    const runtime = createBtMcpRuntime({
      chain,
      now: clock.now,
      onAudit: (entry) => { sink.push(entry); },
    });
    runtime.callTool("sn0_finney_chain_status");
    const expected: AuditEntry = {
      timestamp: "2026-01-02T03:04:05.006Z",
      toolName: "sn0_finney_chain_status",
      args: {},
      allowed: true,
      durationMs: 0,
    };
    expect(runtime.auditEntries()).toEqual([expected]);
    expect(sink).toEqual([expected]);
    const first = runtime.auditEntries();
    const second = runtime.auditEntries();
    expect(first[0]).not.toBe(second[0]);
    expect(first[0]!.args).not.toBe(second[0]!.args);
    expect(sink[0]).not.toBe(first[0]);
    (first[0]!.args as Record<string, unknown>).leaked = true;
    first[0]!.allowed = false;
    expect(runtime.auditEntries()).toEqual([expected]);
    expect(sink).toEqual([expected]);
  });
  it("redacts sensitive argument names and records validation error codes", () => {
    const { runtime } = setup();
    expect(() =>
      runtime.callTool("sn0_subnet_epoch_window", { netuid: 1, apiKey: "s3cret" }),
    ).toThrow('unknown argument "apiKey"');
    expect(runtime.auditEntries()).toEqual([{
      timestamp: "1970-01-01T00:00:00.000Z",
      toolName: "sn0_subnet_epoch_window",
      args: { netuid: 1, apiKey: REDACTED },
      allowed: false,
      durationMs: 0,
      errorCode: "validation",
    }]);
  });
  it("drops unsafe raw-key audit records without changing the outcome", () => {
    const clock = createClock();
    const { chain, calls } = createChain();
    const sink: AuditEntry[] = [];
    const runtime = createBtMcpRuntime({
      chain,
      now: clock.now,
      onAudit: (entry) => { sink.push(entry); },
    });
    expect(() =>
      runtime.callTool("sn0_wallet_balance_readonly", { address: RAW_PRIVATE_KEY }),
    ).toThrow("address must be an SS58-encoded account address");
    expect(calls.freeBalanceRao).toEqual([]);
    expect(runtime.auditEntries()).toEqual([]);
    expect(sink).toEqual([]);
    expect(runtime.snapshot().metrics).toEqual({
      totalCalls: 1,
      totalErrors: 1,
      tools: [{
        toolName: "sn0_wallet_balance_readonly",
        calls: 1,
        errors: 1,
        errorsByCode: { validation: 1 },
        latency: { count: 1, sumMs: 0, minMs: 0, maxMs: 0, meanMs: 0 },
      }],
    });
  });
  it("ignores throwing audit sinks for direct and JSON-RPC calls", async () => {
    const { chain } = createChain();
    const runtime = createBtMcpRuntime({
      chain,
      now: createClock().now,
      onAudit: () => { throw new Error("sink down"); },
    });
    expect(runtime.callTool("sn0_finney_chain_status")).toMatchObject({ blockNumber: 1000 });
    expect(runtime.auditEntries()).toHaveLength(1);
    const response = await runtime.handleRequest(callRequest("sn0_finney_chain_status", {}, 1));
    expect(textOf(response)).toBe(
      '{"network":"finney","blockNumber":1000,"blockHash":"0xabc","specVersion":245}',
    );
    expect(runtime.auditEntries()).toHaveLength(2);
  });
});
describe("error classification edges", () => {
  it("classifies handler RangeErrors as validation", () => {
    const { runtime, calls } = setup();
    expect(() => runtime.callTool("sn0_subnet_epoch_window", { netuid: -1 })).toThrow(RangeError);
    expect(() => runtime.callTool("sn0_subnet_epoch_window", { netuid: 65_536 })).toThrow(RangeError);
    expect(calls.subnetTempo).toEqual([]);
    expect(runtime.auditEntries()).toMatchObject([
      { toolName: "sn0_subnet_epoch_window", allowed: false, errorCode: "validation" },
      { toolName: "sn0_subnet_epoch_window", allowed: false, errorCode: "validation" },
    ]);
    const [tool] = runtime.snapshot().metrics.tools;
    expect(tool).toMatchObject({
      toolName: "sn0_subnet_epoch_window",
      calls: 2,
      errors: 2,
      errorsByCode: { validation: 2 },
    });
  });
  it("classifies upstream TypeErrors as upstream and keeps their message", async () => {
    const boom = new TypeError("decode failed");
    const { runtime } = setup({}, { freeBalanceRao: () => { throw boom; } });
    const thrown = capture(() =>
      runtime.callTool("sn0_wallet_balance_readonly", { address: ADDRESS }),
    );
    expect(thrown).toBeInstanceOf(UpstreamError);
    expect((thrown as UpstreamError).code).toBe("upstream");
    expect((thrown as Error).message).toBe("decode failed");
    expect((thrown as { cause?: unknown }).cause).toBe(boom);
    expect(runtime.auditEntries()).toMatchObject([{ allowed: true, errorCode: "upstream" }]);
    const [tool] = runtime.snapshot().metrics.tools;
    expect(tool).toMatchObject({ calls: 1, errors: 1, errorsByCode: { upstream: 1 } });
    const response = await runtime.handleRequest(
      callRequest("sn0_wallet_balance_readonly", { address: ADDRESS }, 11),
    );
    expect(errorOf(response)).toEqual({
      code: TOOL_ERROR, message: "Tool sn0_wallet_balance_readonly failed: decode failed",
    });
  });
  it("tags chain RangeErrors as upstream but leaves tool-level errors untagged", () => {
    const { runtime } = setup({}, {
      metagraph: (netuid) => {
        if (netuid === 1) throw new RangeError("bad metagraph");
        return undefined;
      },
    });
    // A RangeError thrown inside the fetch is tagged upstream by the wrapper.
    const thrown = capture(() => runtime.callTool("sn0_subnet_metagraph_summary", { netuid: 1 }));
    expect(thrown).toBeInstanceOf(UpstreamError);
    expect((thrown as Error).message).toBe("bad metagraph");
    // Not-found is raised after the fetch in tool code; it stays an untagged upstream error.
    const missing = capture(() => runtime.callTool("sn0_subnet_metagraph_summary", { netuid: 99 }));
    expect(missing).not.toBeInstanceOf(UpstreamError);
    expect((missing as Error).message).toBe("subnet 99 does not exist");
    const [tool] = runtime.snapshot().metrics.tools;
    expect(tool).toMatchObject({ calls: 2, errors: 2, errorsByCode: { upstream: 2 } });
  });
  it("uses one clock read so metrics and audit durations agree", () => {
    const clock = createClock();
    const { chain } = createChain();
    const sink: AuditEntry[] = [];
    const runtime = createBtMcpRuntime({
      chain,
      now: () => { clock.advance(1); return clock.now(); },
      onAudit: (entry) => { sink.push(entry); },
    });
    runtime.callTool("sn0_finney_chain_status");
    // start=1, limiter=2, guard=3, cache.get=4, cache.set=5, settle=6: duration 5.
    expect(sink[0]!.durationMs).toBe(5);
    expect(runtime.auditEntries()[0]!.durationMs).toBe(5);
    expect(runtime.snapshot().metrics.tools[0]!.latency.sumMs).toBe(5);
  });
});
describe("callTool validation and snapshot", () => {
  it("rejects unknown tool names and non-plain args before invoking", () => {
    const { runtime } = setup();
    expect(() => runtime.callTool("sn0_missing")).toThrow("unknown tool: sn0_missing");
    expect(() => runtime.callTool("toString")).toThrow("unknown tool: toString");
    for (const args of [null, [], "x", 1]) {
      expect(() =>
        runtime.callTool("sn0_finney_chain_status", args as unknown as Record<string, unknown>),
      ).toThrow(TypeError);
    }
    expect(runtime.auditEntries()).toEqual([]);
    expect(runtime.snapshot().metrics.totalCalls).toBe(0);
  });
  it("accepts a null-prototype args object and propagates handler validation errors", async () => {
    const { runtime } = setup();
    const args = Object.create(null) as Record<string, unknown>;
    expect(runtime.callTool("sn0_finney_chain_status", args)).toMatchObject({ blockNumber: 1000 });
    expect(() => runtime.callTool("sn0_subnet_epoch_window", { netuid: -1 })).toThrow(RangeError);
    expect(() => runtime.callTool("sn0_subnet_epoch_window", { netuid: -1 })).toThrow(
      "netuid must be an integer between 0 and 65535",
    );
    expect(() => runtime.callTool("sn0_wallet_balance_readonly", { address: "bad" })).toThrow(
      TypeError,
    );
    const response = await runtime.handleRequest(
      callRequest("sn0_wallet_balance_readonly", { address: "bad" }, 9),
    );
    expect(response.jsonrpc).toBe("2.0");
    expect(response.id).toBe(9);
    expect(response.result).toBeUndefined();
    expect(errorOf(response)).toEqual({
      code: TOOL_ERROR,
      message:
        "Tool sn0_wallet_balance_readonly failed: address must be an SS58-encoded account address",
    });
  });
  it("starts with an empty snapshot and returns detached component copies", () => {
    const { runtime } = setup();
    expect(runtime.snapshot()).toEqual({
      metrics: { totalCalls: 0, totalErrors: 0, tools: [] },
      cache: { hits: 0, misses: 0, evictions: 0, size: 0 },
      circuit: "closed",
    });
    runtime.callTool("sn0_finney_chain_status");
    const snapshot = runtime.snapshot();
    expect(snapshot.metrics.totalCalls).toBe(1);
    expect(snapshot.cache).toEqual({ hits: 0, misses: 1, evictions: 0, size: 1 });
    snapshot.metrics.totalCalls = 99;
    snapshot.cache.size = 99;
    expect(runtime.snapshot().metrics.totalCalls).toBe(1);
    expect(runtime.snapshot().cache.size).toBe(1);
  });
});