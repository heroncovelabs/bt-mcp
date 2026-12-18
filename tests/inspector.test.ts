import { describe, expect, it } from "vitest";
import { GUARD_DENIED } from "../src/error_map.js";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { runInteractiveSmoke, type InspectorRuntime } from "../src/inspector.js";
import { MCP_PROTOCOL_VERSION } from "../src/rpc.js";
import { listToolDefinitions, type ChainReader, type NeuronInfo } from "../src/tools.js";

const ADDRESS = "5" + "C".repeat(47);

const neurons: NeuronInfo[] = [
  { uid: 0, hotkey: "hk0", stakeRao: 5_000_000_000n, incentive: 0.1, validatorPermit: true, active: true },
  { uid: 1, hotkey: "hk1", stakeRao: 1_500_000_000n, incentive: 0.4, validatorPermit: false, active: true },
];

const chain: ChainReader = {
  chainStatus: () => ({ network: "finney", blockNumber: 1000, blockHash: "0xabc", specVersion: 245 }),
  subnetTempo: (netuid) => (netuid === 1 ? 360 : undefined),
  metagraph: (netuid) => (netuid === 1 ? neurons : undefined),
  freeBalanceRao: (address) => (address === ADDRESS ? 12_345_678_901n : 0n),
};

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function makeRuntime(
  overrides: Partial<InspectorRuntime> & { policy?: Partial<GuardPolicy> } = {},
): InspectorRuntime {
  const { policy, ...rest } = overrides;
  return {
    chain,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
    probeNetuid: 1,
    probeAddress: ADDRESS,
    ...rest,
  };
}

const TOOL_NAMES = listToolDefinitions().map((d) => d.qualifiedName);

describe("runInteractiveSmoke happy path", () => {
  const transcript = runInteractiveSmoke(makeRuntime());

  it("passes with no failures", () => {
    expect(transcript.failures).toEqual([]);
    expect(transcript.ok).toBe(true);
  });

  it("sends initialize, tools/list, every tool, then the mutating probe with sequential ids", () => {
    expect(transcript.exchanges.map((e) => e.request.method)).toEqual([
      "initialize",
      "tools/list",
      ...TOOL_NAMES.map(() => "tools/call"),
      "tools/call",
    ]);
    expect(transcript.exchanges.map((e) => e.request.id)).toEqual(
      transcript.exchanges.map((_, i) => i + 1),
    );
    for (const { request, response } of transcript.exchanges) {
      expect(response.id).toBe(request.id);
    }
  });

  it("negotiates the MCP protocol version", () => {
    expect(transcript.exchanges[0].response.result).toMatchObject({
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: { name: "bt-mcp" },
    });
  });

  it("lists every read-only Finney tool", () => {
    expect(transcript.toolNames).toEqual(TOOL_NAMES);
    expect(Object.keys(transcript.toolResults)).toEqual(TOOL_NAMES);
  });

  it("calls each tool with its required probe arguments", () => {
    const calls = transcript.exchanges.slice(2, 2 + TOOL_NAMES.length).map((e) => e.request.params);
    expect(calls).toEqual([
      { name: "sn0_finney_chain_status", arguments: {} },
      { name: "sn0_subnet_epoch_window", arguments: { netuid: 1 } },
      { name: "sn0_subnet_metagraph_summary", arguments: { netuid: 1 } },
      { name: "sn0_wallet_balance_readonly", arguments: { address: ADDRESS } },
    ]);
  });

  it("records parsed tool results", () => {
    expect(transcript.toolResults.sn0_finney_chain_status).toEqual({
      network: "finney",
      blockNumber: 1000,
      blockHash: "0xabc",
      specVersion: 245,
    });
    expect(transcript.toolResults.sn0_subnet_epoch_window).toMatchObject({ netuid: 1, tempo: 360 });
    expect(transcript.toolResults.sn0_subnet_metagraph_summary).toMatchObject({
      neuronCount: 2,
      totalStakeRao: "6500000000",
    });
    expect(transcript.toolResults.sn0_wallet_balance_readonly).toMatchObject({
      address: ADDRESS,
      freeTao: "12.345678901",
    });
  });

  it("refuses the mutating extrinsic call with a structured guard error", () => {
    const last = transcript.exchanges[transcript.exchanges.length - 1];
    expect(last.request.params).toMatchObject({ arguments: { extrinsic: expect.any(String) } });
    expect(last.response.result).toBeUndefined();
    expect(transcript.refusal).toEqual({
      jsonrpc: "2.0",
      id: last.request.id,
      error: {
        code: GUARD_DENIED,
        message: expect.stringContaining("refusing mutating/extrinsic call"),
        data: { kind: "guard_denied" },
      },
    });
    expect(transcript.refusal?.error.message).toMatch(/^Request denied by guard: /);
  });

  it("is deterministic across runs", () => {
    expect(runInteractiveSmoke(makeRuntime())).toEqual(transcript);
  });

  it("produces a JSON-serializable transcript", () => {
    expect(JSON.parse(JSON.stringify(transcript))).toEqual(transcript);
  });
});

describe("runInteractiveSmoke edge cases", () => {
  it("reports tools that fail for a missing subnet without throwing", () => {
    const transcript = runInteractiveSmoke(makeRuntime({ probeNetuid: 99 }));
    expect(transcript.ok).toBe(false);
    expect(transcript.failures).toEqual([
      "sn0_subnet_epoch_window: Tool sn0_subnet_epoch_window failed: subnet 99 does not exist",
      "sn0_subnet_metagraph_summary: Tool sn0_subnet_metagraph_summary failed: subnet 99 does not exist",
    ]);
    expect(Object.keys(transcript.toolResults)).toEqual([
      "sn0_finney_chain_status",
      "sn0_wallet_balance_readonly",
    ]);
    expect(transcript.refusal).not.toBeNull();
  });

  it("reports an invalid probe address", () => {
    const transcript = runInteractiveSmoke(makeRuntime({ probeAddress: "not-an-address" }));
    expect(transcript.failures).toEqual([
      expect.stringMatching(/^sn0_wallet_balance_readonly: .*SS58/),
    ]);
  });

  it("reports guard rejections such as an exhausted rate limit", () => {
    const transcript = runInteractiveSmoke(makeRuntime({ policy: { maxCallsPerMinute: 2 } }));
    expect(transcript.failures).toHaveLength(2);
    for (const failure of transcript.failures) {
      expect(failure).toMatch(/guard rejected call: rate limit of 2 calls per minute exceeded/);
    }
    expect(Object.keys(transcript.toolResults)).toEqual(TOOL_NAMES.slice(0, 2));
  });

  it("reports netuids outside the guard allow-list", () => {
    const transcript = runInteractiveSmoke(makeRuntime({ policy: { allowedNetuids: [0] } }));
    expect(transcript.failures).toEqual([
      expect.stringContaining("sn0_subnet_epoch_window: Tool sn0_subnet_epoch_window failed: guard rejected call: netuid 1"),
      expect.stringContaining("sn0_subnet_metagraph_summary: Tool sn0_subnet_metagraph_summary failed: guard rejected call: netuid 1"),
    ]);
  });

  it("refuses the extrinsic before consulting the guard budget", () => {
    const transcript = runInteractiveSmoke(makeRuntime({ policy: { maxCallsPerMinute: 0 } }));
    expect(transcript.failures).toHaveLength(TOOL_NAMES.length);
    expect(transcript.refusal?.error.code).toBe(GUARD_DENIED);
  });

  it("does not spend guard budget on the refused extrinsic", () => {
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: TOOL_NAMES.length + 1 });
    const transcript = runInteractiveSmoke(makeRuntime({ guard }));
    expect(transcript.ok).toBe(true);
    expect(guard.check({ toolName: "probe", netuid: 0, payloadBytes: 0, timestampMs: 0 })).toEqual({
      allowed: true,
      remainingCalls: 0,
    });
  });

  it("keeps the session alive when the chain reader throws", () => {
    const transcript = runInteractiveSmoke(
      makeRuntime({
        chain: {
          ...chain,
          freeBalanceRao: () => {
            throw new Error("upstream unavailable");
          },
        },
      }),
    );
    expect(transcript.failures).toEqual([
      "sn0_wallet_balance_readonly: Tool sn0_wallet_balance_readonly failed: upstream unavailable",
    ]);
    expect(transcript.refusal).not.toBeNull();
  });
});
