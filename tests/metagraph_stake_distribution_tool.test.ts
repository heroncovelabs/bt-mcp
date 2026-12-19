import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildMetagraphStakeDistributionTool,
  METAGRAPH_STAKE_DISTRIBUTION_TOOL,
  summarizeStakeDistribution,
  type MetagraphStakeSnapshot,
  type StakeDistributionReport,
  type StakeNeuron,
} from "../src/metagraph_stake_distribution_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

function neurons(stakes: readonly number[]): StakeNeuron[] {
  return stakes.map((stake) => ({ stake }));
}

function snapshot(stakes: readonly number[], block = 1_000): MetagraphStakeSnapshot {
  return { block, neurons: neurons(stakes) };
}

function setup(snap: MetagraphStakeSnapshot = snapshot([0, 0, 1, 2, 3, 4]), policy: Partial<GuardPolicy> = {}) {
  const reads: number[] = [];
  const tool = buildMetagraphStakeDistributionTool({
    reader: {
      metagraph: (netuid) => {
        reads.push(netuid);
        return netuid === 5 ? snap : undefined;
      },
    },
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[METAGRAPH_STAKE_DISTRIBUTION_TOOL], reads };
}

describe("summarizeStakeDistribution", () => {
  it("reports zero inequality for an equal distribution", () => {
    const stats = summarizeStakeDistribution(neurons([1, 1, 1, 1]));
    expect(stats).toEqual({
      neuronCount: 4,
      totalStake: 4,
      top1Share: 0.25,
      top5Share: 1,
      top10Share: 1,
      gini: 0,
      zeroStakeCount: 0,
    });
  });

  it("computes the Gini coefficient for known distributions", () => {
    expect(summarizeStakeDistribution(neurons([1, 2, 3, 4])).gini).toBe(0.25);
    expect(summarizeStakeDistribution(neurons([0, 0, 0, 10])).gini).toBe(0.75);
    // Gini of 1..n is (n - 1) / (3n); with n = 20 that is 19/60.
    const oneToTwenty = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(summarizeStakeDistribution(neurons(oneToTwenty)).gini).toBe(0.316667);
  });

  it("is independent of input order", () => {
    expect(summarizeStakeDistribution(neurons([4, 1, 3, 2]))).toEqual(
      summarizeStakeDistribution(neurons([1, 2, 3, 4])),
    );
  });

  it("computes top-1, top-5 and top-10 shares", () => {
    const stakes = Array.from({ length: 20 }, (_, i) => i + 1);
    const stats = summarizeStakeDistribution(neurons(stakes));
    expect(stats.neuronCount).toBe(20);
    expect(stats.totalStake).toBe(210);
    expect(stats.top1Share).toBe(0.095238); // 20 / 210
    expect(stats.top5Share).toBe(0.428571); // 90 / 210
    expect(stats.top10Share).toBe(0.738095); // 155 / 210
  });

  it("caps top shares at the full total when there are fewer neurons than the band", () => {
    const stats = summarizeStakeDistribution(neurons([1, 3]));
    expect(stats.top1Share).toBe(0.75);
    expect(stats.top5Share).toBe(1);
    expect(stats.top10Share).toBe(1);
  });

  it("counts zero-stake neurons", () => {
    const stats = summarizeStakeDistribution(neurons([0, 0.5, 0, 0.25, 0, 0.25]));
    expect(stats.zeroStakeCount).toBe(3);
    expect(stats.totalStake).toBe(1);
    expect(stats.top1Share).toBe(0.5);
  });

  it("handles a single staked neuron", () => {
    const stats = summarizeStakeDistribution(neurons([0.7]));
    expect(stats).toEqual({
      neuronCount: 1,
      totalStake: 0.7,
      top1Share: 1,
      top5Share: 1,
      top10Share: 1,
      gini: 0,
      zeroStakeCount: 0,
    });
  });

  it("handles a single zero-stake neuron", () => {
    const stats = summarizeStakeDistribution(neurons([0]));
    expect(stats).toEqual({
      neuronCount: 1,
      totalStake: 0,
      top1Share: 0,
      top5Share: 0,
      top10Share: 0,
      gini: 0,
      zeroStakeCount: 1,
    });
  });

  it("handles an empty metagraph", () => {
    expect(summarizeStakeDistribution([])).toEqual({
      neuronCount: 0,
      totalStake: 0,
      top1Share: 0,
      top5Share: 0,
      top10Share: 0,
      gini: 0,
      zeroStakeCount: 0,
    });
  });

  it("handles a metagraph where no neuron has stake", () => {
    const stats = summarizeStakeDistribution(neurons([0, 0, 0]));
    expect(stats).toEqual({
      neuronCount: 3,
      totalStake: 0,
      top1Share: 0,
      top5Share: 0,
      top10Share: 0,
      gini: 0,
      zeroStakeCount: 3,
    });
  });

  it("rounds totals and shares to 6 decimals without negative zero", () => {
    const stats = summarizeStakeDistribution(neurons([1 / 3, 1 / 3, 1 / 3]));
    expect(stats.totalStake).toBe(1);
    expect(stats.top1Share).toBe(0.333333);
    expect(Object.is(stats.gini, -0)).toBe(false);
  });

  it("reads stale snapshot objects and does not mutate its input", () => {
    const input: StakeNeuron[] = [{ stake: 3 }, { stake: 1 }];
    const stats = summarizeStakeDistribution(input);
    expect(stats.totalStake).toBe(4);
    expect(input).toEqual([{ stake: 3 }, { stake: 1 }]);
  });

  it("rejects negative or non-finite stake", () => {
    expect(() => summarizeStakeDistribution(neurons([1, -0.1]))).toThrow(RangeError);
    expect(() => summarizeStakeDistribution(neurons([Number.NaN]))).toThrow("finite non-negative");
    expect(() => summarizeStakeDistribution(neurons([Number.POSITIVE_INFINITY]))).toThrow(RangeError);
    expect(() => summarizeStakeDistribution(neurons([Number.NEGATIVE_INFINITY]))).toThrow(RangeError);
  });
});

describe("buildMetagraphStakeDistributionTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(METAGRAPH_STAKE_DISTRIBUTION_TOOL).toBe("sn0_metagraph_stake_distribution");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "metagraph_stake_distribution",
      qualifiedName: "sn0_metagraph_stake_distribution",
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_metagraph_stake_distribution"]);
  });

  it("reports stake distribution statistics for the requested subnet", () => {
    const { handler, reads } = setup();
    const report = handler({ netuid: 5 }) as StakeDistributionReport;
    expect(reads).toEqual([5]);
    expect(report).toEqual({ netuid: 5, block: 1_000, ...summarizeStakeDistribution(neurons([0, 0, 1, 2, 3, 4])) });
    expect(report).toMatchObject({
      netuid: 5,
      block: 1_000,
      neuronCount: 6,
      totalStake: 10,
      zeroStakeCount: 2,
      top5Share: 1,
      top10Share: 1,
    });
  });

  it("is deterministic across repeated calls", () => {
    const { handler } = setup();
    expect(handler({ netuid: 5 })).toEqual(handler({ netuid: 5 }));
  });

  it("handles an empty metagraph snapshot", () => {
    const { handler } = setup(snapshot([], 42));
    expect(handler({ netuid: 5 })).toEqual({
      netuid: 5,
      block: 42,
      neuronCount: 0,
      totalStake: 0,
      top1Share: 0,
      top5Share: 0,
      top10Share: 0,
      gini: 0,
      zeroStakeCount: 0,
    });
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_metagraph_stake_distribution", arguments: { netuid: 5 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({ netuid: 5, neuronCount: 6, totalStake: 10 });
  });

  it("rejects invalid arguments", () => {
    const { handler } = setup();
    expect(() => handler({})).toThrow(RangeError);
    expect(() => handler({ netuid: -1 })).toThrow("netuid must be an integer");
    expect(() => handler({ netuid: 1.5 })).toThrow(RangeError);
    expect(() => handler({ netuid: 65_536 })).toThrow(RangeError);
    expect(() => handler({ netuid: "5" })).toThrow(RangeError);
    expect(() => handler({ netuid: 5, verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses extrinsic-style arguments without reading the chain", () => {
    const { handler, reads } = setup();
    expect(() => handler({ netuid: 5, submit: true })).toThrow(
      'refusing mutating/extrinsic call: "sn0_metagraph_stake_distribution" is read-only (argument "submit")',
    );
    expect(() => handler({ netuid: 5, extrinsic: "0x00" })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler({ netuid: 5, sign: "0x01" })).toThrow("refusing mutating/extrinsic call");
    expect(reads).toEqual([]);
  });

  it("errors on an unknown subnet", () => {
    expect(() => setup().handler({ netuid: 6 })).toThrow("subnet 6 does not exist");
  });

  it("rejects snapshots with invalid stake", () => {
    expect(() => setup(snapshot([1, -1])).handler({ netuid: 5 })).toThrow(RangeError);
    expect(() => setup(snapshot([Number.NaN])).handler({ netuid: 5 })).toThrow(RangeError);
  });

  it("honours the guard netuid allow-list and rate limit", () => {
    const denied = setup(snapshot([1]), { allowedNetuids: [1] });
    expect(() => denied.handler({ netuid: 5 })).toThrow("guard rejected call: netuid 5 is not in the allowed netuids");
    expect(denied.reads).toEqual([]);

    const limited = setup(snapshot([1]), { maxCallsPerMinute: 1 }).handler;
    limited({ netuid: 5 });
    expect(() => limited({ netuid: 5 })).toThrow("guard rejected call");
  });

  it("reports handler failures as tool errors over MCP", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_metagraph_stake_distribution", arguments: { netuid: 6 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_metagraph_stake_distribution failed: subnet 6 does not exist",
    });
  });
});
