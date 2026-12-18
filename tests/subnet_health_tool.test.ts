import { describe, expect, it } from "vitest";
import { createDemoChainReader, DEMO_BLOCK_NUMBER } from "../src/demo_chain.js";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetHealthReport,
  buildSubnetHealthToolHandler,
  SUBNET_HEALTH_QUALIFIED_NAME,
  subnetHealthToolDefinition,
} from "../src/subnet_health_tool.js";
import type { ChainReader, NeuronInfo } from "../src/tools.js";

function neuron(uid: number, validatorPermit: boolean, active: boolean): NeuronInfo {
  return { uid, hotkey: `hk${uid}`, stakeRao: 1_000n, incentive: 0, validatorPermit, active };
}

const healthy = [neuron(0, true, true), neuron(1, true, true), neuron(2, true, false), neuron(3, false, true)];
const sparse = [neuron(0, true, true), neuron(1, true, false), neuron(2, true, false), neuron(3, false, true)];
const idle = [neuron(0, true, false), neuron(1, false, true)];

function makeChain(blockNumber = 1000): ChainReader {
  const tempos = new Map([[1, 360], [2, 360], [3, 360], [4, 0], [5, 99]]);
  const metagraphs = new Map<number, readonly NeuronInfo[]>([
    [1, healthy],
    [2, sparse],
    [3, idle],
    [4, healthy],
    [5, []],
  ]);
  return {
    chainStatus: () => ({ network: "finney", blockNumber, blockHash: "0xabc", specVersion: 245 }),
    subnetTempo: (netuid) => tempos.get(netuid),
    metagraph: (netuid) => metagraphs.get(netuid),
    freeBalanceRao: () => 0n,
  };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}, chain = makeChain()) {
  const handlers = buildSubnetHealthToolHandler({
    chain,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return handlers[SUBNET_HEALTH_QUALIFIED_NAME];
}

describe("subnetHealthToolDefinition", () => {
  it("registers sn0_subnet_health_report with a closed netuid schema", () => {
    const def = subnetHealthToolDefinition();
    expect(SUBNET_HEALTH_QUALIFIED_NAME).toBe("sn0_subnet_health_report");
    expect(def.qualifiedName).toBe("sn0_subnet_health_report");
    expect(def.subnetUid).toBe(0);
    expect(def.inputSchema).toMatchObject({
      type: "object",
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(subnetHealthToolDefinition()).toEqual(def);
  });
});

describe("buildSubnetHealthReport", () => {
  it("combines head block, epoch countdown and validator counts for a healthy subnet", () => {
    expect(buildSubnetHealthReport(makeChain(), 1)).toEqual({
      netuid: 1,
      network: "finney",
      headBlock: 1000,
      tempo: 360,
      blocksUntilNextEpoch: 80,
      nextEpochBlock: 1080,
      activeValidators: 2,
      permittedValidators: 3,
      neuronCount: 4,
      status: "ok",
      reasons: [],
      summary: "SN1 ok at finney block #1000: next epoch in 80 blocks (#1080), 2/3 validators active",
    });
  });

  it("reports a zero countdown when the head block runs an epoch", () => {
    const report = buildSubnetHealthReport(makeChain(1080), 1);
    expect(report.blocksUntilNextEpoch).toBe(0);
    expect(report.nextEpochBlock).toBe(1080);
  });

  it("is degraded when fewer than half of permitted validators are active", () => {
    const report = buildSubnetHealthReport(makeChain(), 2);
    expect(report.status).toBe("degraded");
    expect(report.reasons).toEqual(["degraded: only 1 of 3 validators active"]);
  });

  it("is unhealthy when no validator is active", () => {
    const report = buildSubnetHealthReport(makeChain(), 3);
    expect(report.status).toBe("unhealthy");
    expect(report.activeValidators).toBe(0);
    expect(report.reasons).toEqual(["unhealthy: no active validators"]);
  });

  it("is unhealthy for an empty metagraph", () => {
    const report = buildSubnetHealthReport(makeChain(), 5);
    expect(report).toMatchObject({ neuronCount: 0, permittedValidators: 0, status: "unhealthy" });
  });

  it("reports null countdown and degraded status when tempo 0 disables epochs", () => {
    const report = buildSubnetHealthReport(makeChain(), 4);
    expect(report).toMatchObject({
      tempo: 0,
      blocksUntilNextEpoch: null,
      nextEpochBlock: null,
      status: "degraded",
      reasons: ["degraded: epochs disabled (tempo 0)"],
    });
    expect(report.summary).toBe("SN4 degraded at finney block #1000: epochs disabled, 2/3 validators active");
  });

  it("throws for a subnet that does not exist", () => {
    expect(() => buildSubnetHealthReport(makeChain(), 42)).toThrow("subnet 42 does not exist");
  });

  it("is deterministic against the demo chain", () => {
    const first = buildSubnetHealthReport(createDemoChainReader(), 76);
    expect(buildSubnetHealthReport(createDemoChainReader(), 76)).toEqual(first);
    expect(first.headBlock).toBe(DEMO_BLOCK_NUMBER);
    expect(first.permittedValidators).toBe(32);
    expect(first.activeValidators).toBeGreaterThan(0);
  });
});

describe("buildSubnetHealthToolHandler", () => {
  it("exposes exactly one handler under the qualified name", () => {
    const handlers = buildSubnetHealthToolHandler({
      chain: makeChain(),
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    expect(Object.keys(handlers)).toEqual(["sn0_subnet_health_report"]);
  });

  it("returns the report for a valid netuid", () => {
    expect(setup()({ netuid: 1 })).toEqual(buildSubnetHealthReport(makeChain(), 1));
  });

  it.each([{}, { netuid: -1 }, { netuid: 1.5 }, { netuid: 65_536 }, { netuid: "1" }])(
    "rejects invalid netuid %j",
    (args) => {
      expect(() => setup()(args)).toThrow(RangeError);
    },
  );

  it("rejects unknown and extrinsic-style arguments", () => {
    expect(() => setup()({ netuid: 1, limit: 5 })).toThrow('unknown argument "limit"');
    expect(() => setup()({ netuid: 1, submit: true })).toThrow('unknown argument "submit"');
  });

  it("passes calls through the guard as non-mutating", () => {
    expect(() => setup({ allowedNetuids: [2] })({ netuid: 1 })).toThrow(
      "guard rejected call: netuid 1 is not in the allowed netuids",
    );
    const limited = setup({ maxCallsPerMinute: 1 });
    limited({ netuid: 1 });
    expect(() => limited({ netuid: 1 })).toThrow("rate limit");
  });

  it("plugs into handleMcpRequest as one concise text response", () => {
    const tools = [subnetHealthToolDefinition()];
    const handlers = buildSubnetHealthToolHandler({
      chain: makeChain(),
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    const ok = handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sn0_subnet_health_report", arguments: { netuid: 1 } } },
      tools,
      handlers,
    );
    const result = ok.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(result.content[0].text)).toMatchObject({ netuid: 1, status: "ok", headBlock: 1000 });

    const missing = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sn0_subnet_health_report", arguments: { netuid: 42 } } },
      tools,
      handlers,
    );
    expect(missing.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_health_report failed: subnet 42 does not exist",
    });
  });
});
