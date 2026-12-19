import { describe, expect, it } from "vitest";
import { createDemoChainReader, DEMO_BLOCK_NUMBER, DEMO_NETUIDS } from "../src/demo_chain.js";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetCompareToolHandler,
  buildSubnetComparison,
  MAX_COMPARE_SUBNETS,
  SUBNET_COMPARE_QUALIFIED_NAME,
  subnetCompareToolDefinition,
} from "../src/subnet_compare_tool.js";
import type { ChainReader, NeuronInfo } from "../src/tools.js";

function neuron(uid: number, validatorPermit: boolean, active: boolean): NeuronInfo {
  return { uid, hotkey: `hk${uid}`, stakeRao: 1_000n, incentive: 0, validatorPermit, active };
}

const busy = [neuron(0, true, true), neuron(1, true, true), neuron(2, true, false), neuron(3, false, true)];
const quiet = [neuron(0, true, true), neuron(1, false, false), neuron(2, false, false), neuron(3, false, true)];
const tiny = [neuron(0, true, false), neuron(1, false, true)];

function makeChain(blockNumber = 1000): ChainReader {
  const tempos = new Map([[1, 360], [2, 360], [3, 99], [4, 0], [5, 99]]);
  const metagraphs = new Map<number, readonly NeuronInfo[]>([
    [1, busy],
    [2, quiet],
    [3, tiny],
    [4, busy],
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
  const handlers = buildSubnetCompareToolHandler({
    chain,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return handlers[SUBNET_COMPARE_QUALIFIED_NAME];
}

describe("subnetCompareToolDefinition", () => {
  it("registers sn0_compare_subnets with a closed netuids schema", () => {
    const def = subnetCompareToolDefinition();
    expect(SUBNET_COMPARE_QUALIFIED_NAME).toBe("sn0_compare_subnets");
    expect(def.qualifiedName).toBe("sn0_compare_subnets");
    expect(def.subnetUid).toBe(0);
    expect(def.inputSchema).toMatchObject({
      type: "object",
      properties: { netuids: { type: "array", minItems: 2, maxItems: MAX_COMPARE_SUBNETS, uniqueItems: true } },
      required: ["netuids"],
      additionalProperties: false,
    });
    expect(subnetCompareToolDefinition()).toEqual(def);
  });
});

describe("buildSubnetComparison", () => {
  it("compares tempo, validator density, active neurons and epoch timing", () => {
    expect(buildSubnetComparison(makeChain(), [1, 2, 3])).toEqual({
      network: "finney",
      headBlock: 1000,
      subnets: [
        {
          netuid: 1,
          tempo: 360,
          epochLengthBlocks: 361,
          blocksUntilNextEpoch: 80,
          nextEpochBlock: 1080,
          lastEpochBlock: 719,
          neuronCount: 4,
          activeNeurons: 3,
          activeNeuronRatio: 0.75,
          permittedValidators: 3,
          activeValidators: 2,
          validatorDensity: 0.75,
        },
        {
          netuid: 2,
          tempo: 360,
          epochLengthBlocks: 361,
          blocksUntilNextEpoch: 79,
          nextEpochBlock: 1079,
          lastEpochBlock: 718,
          neuronCount: 4,
          activeNeurons: 2,
          activeNeuronRatio: 0.5,
          permittedValidators: 1,
          activeValidators: 1,
          validatorDensity: 0.25,
        },
        {
          netuid: 3,
          tempo: 99,
          epochLengthBlocks: 100,
          blocksUntilNextEpoch: 95,
          nextEpochBlock: 1095,
          lastEpochBlock: 995,
          neuronCount: 2,
          activeNeurons: 1,
          activeNeuronRatio: 0.5,
          permittedValidators: 1,
          activeValidators: 0,
          validatorDensity: 0.5,
        },
      ],
      rankings: {
        tempo: [3, 1, 2],
        validatorDensity: [1, 3, 2],
        activeNeurons: [1, 2, 3],
        nextEpoch: [2, 1, 3],
      },
      summary:
        "Compared 3 subnets at finney block #1000: fastest tempo SN3, densest validators SN1, " +
        "most active neurons SN1, next epoch SN2",
    });
  });

  it("keeps the requested order and breaks ranking ties by netuid", () => {
    const result = buildSubnetComparison(makeChain(), [4, 1]);
    expect(result.subnets.map((s) => s.netuid)).toEqual([4, 1]);
    expect(result.rankings.validatorDensity).toEqual([1, 4]);
    expect(result.rankings.activeNeurons).toEqual([1, 4]);
  });

  it("ranks subnets with tempo 0 last and reports null epoch timing", () => {
    const result = buildSubnetComparison(makeChain(), [4, 2]);
    expect(result.subnets[0]).toMatchObject({
      tempo: 0,
      epochLengthBlocks: null,
      blocksUntilNextEpoch: null,
      nextEpochBlock: null,
      lastEpochBlock: null,
    });
    expect(result.rankings.tempo).toEqual([2, 4]);
    expect(result.rankings.nextEpoch).toEqual([2, 4]);
  });

  it("reports a zero countdown when the head block runs an epoch", () => {
    const [entry] = buildSubnetComparison(makeChain(1080), [1, 2]).subnets;
    expect(entry).toMatchObject({ blocksUntilNextEpoch: 0, nextEpochBlock: 1080, lastEpochBlock: 1080 });
  });

  it("reports a null last epoch before the first epoch block", () => {
    const [entry] = buildSubnetComparison(makeChain(0), [3, 1]).subnets;
    expect(entry).toMatchObject({ blocksUntilNextEpoch: 95, lastEpochBlock: null });
  });

  it("reports zero ratios for an empty metagraph", () => {
    const empty = buildSubnetComparison(makeChain(), [5, 1]).subnets[0];
    expect(empty).toMatchObject({
      neuronCount: 0,
      activeNeurons: 0,
      activeNeuronRatio: 0,
      permittedValidators: 0,
      validatorDensity: 0,
    });
  });

  it("throws for a subnet that does not exist", () => {
    expect(() => buildSubnetComparison(makeChain(), [1, 42])).toThrow("subnet 42 does not exist");
  });

  it("is deterministic against the demo chain", () => {
    const first = buildSubnetComparison(createDemoChainReader(), DEMO_NETUIDS);
    expect(buildSubnetComparison(createDemoChainReader(), DEMO_NETUIDS)).toEqual(first);
    expect(first.headBlock).toBe(DEMO_BLOCK_NUMBER);
    expect(first.subnets.map((s) => s.validatorDensity)).toEqual([0.25, 0.25, 0.25, 0.25]);
    expect([...first.rankings.nextEpoch].sort((a, b) => a - b)).toEqual([...DEMO_NETUIDS]);
  });
});

describe("buildSubnetCompareToolHandler", () => {
  it("exposes exactly one handler under the qualified name", () => {
    const handlers = buildSubnetCompareToolHandler({
      chain: makeChain(),
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    expect(Object.keys(handlers)).toEqual(["sn0_compare_subnets"]);
  });

  it("returns the comparison for valid netuids", () => {
    expect(setup()({ netuids: [1, 2] })).toEqual(buildSubnetComparison(makeChain(), [1, 2]));
  });

  it.each([
    {},
    { netuids: 1 },
    { netuids: [] },
    { netuids: [1] },
    { netuids: Array.from({ length: MAX_COMPARE_SUBNETS + 1 }, (_, i) => i) },
    { netuids: [1, -1] },
    { netuids: [1, 1.5] },
    { netuids: [1, 65_536] },
    { netuids: [1, "2"] },
    { netuids: [1, 1] },
  ])("rejects invalid netuids %j", (args) => {
    expect(() => setup()(args)).toThrow(RangeError);
  });

  it("rejects unknown and extrinsic-style arguments", () => {
    expect(() => setup()({ netuids: [1, 2], netuid: 1 })).toThrow('unknown argument "netuid"');
    expect(() => setup()({ netuids: [1, 2], submit: true })).toThrow('unknown argument "submit"');
  });

  it("passes every netuid through the guard as non-mutating", () => {
    expect(() => setup({ allowedNetuids: [1] })({ netuids: [1, 2] })).toThrow(
      "guard rejected call: netuid 2 is not in the allowed netuids",
    );
    const limited = setup({ maxCallsPerMinute: 3 });
    limited({ netuids: [1, 2] });
    expect(() => limited({ netuids: [1, 2] })).toThrow("rate limit");
    expect(() => setup({ maxPayloadBytes: 4 })({ netuids: [1, 2] })).toThrow("payload");
  });

  it("plugs into handleMcpRequest as one concise text response", () => {
    const tools = [subnetCompareToolDefinition()];
    const handlers = buildSubnetCompareToolHandler({
      chain: makeChain(),
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    const ok = handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sn0_compare_subnets", arguments: { netuids: [1, 3] } } },
      tools,
      handlers,
    );
    const result = ok.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      headBlock: 1000,
      rankings: { tempo: [3, 1] },
    });

    const missing = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sn0_compare_subnets", arguments: { netuids: [1, 42] } } },
      tools,
      handlers,
    );
    expect(missing.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_compare_subnets failed: subnet 42 does not exist",
    });
  });
});
