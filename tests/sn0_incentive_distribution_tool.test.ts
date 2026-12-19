import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildIncentiveDistributionTool,
  computeIncentiveStats,
  MINER_INCENTIVE_DISTRIBUTION_TOOL,
  type IncentiveDistributionReport,
  type MetagraphSnapshot,
} from "../src/sn0_incentive_distribution_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

function snapshot(incentives: readonly number[], block = 1_000): MetagraphSnapshot {
  return {
    block,
    miners: incentives.map((incentive, uid) => ({ uid, hotkey: `hk${uid}`, incentive })),
  };
}

function setup(snap: MetagraphSnapshot = snapshot([0, 0, 1, 2, 3, 4]), policy: Partial<GuardPolicy> = {}) {
  const reads: number[] = [];
  const tool = buildIncentiveDistributionTool({
    reader: {
      metagraph: (netuid) => {
        reads.push(netuid);
        return netuid === 5 ? snap : undefined;
      },
    },
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[MINER_INCENTIVE_DISTRIBUTION_TOOL], reads };
}

describe("computeIncentiveStats", () => {
  it("reports zero inequality for an equal distribution", () => {
    const stats = computeIncentiveStats([1, 1, 1, 1]);
    expect(stats).toMatchObject({
      minerCount: 4,
      totalIncentive: 4,
      gini: 0,
      top5Share: 1,
      top10Share: 1,
      zeroIncentiveCount: 0,
    });
    expect(stats.percentiles.every((band) => band.incentive === 1)).toBe(true);
  });

  it("computes the Gini coefficient for known distributions", () => {
    expect(computeIncentiveStats([1, 2, 3, 4]).gini).toBe(0.25);
    expect(computeIncentiveStats([0, 0, 0, 10]).gini).toBe(0.75);
    // Gini of 1..n is (n - 1) / (3n).
    const oneToTwenty = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(computeIncentiveStats(oneToTwenty).gini).toBe(0.316667);
  });

  it("is independent of input order", () => {
    expect(computeIncentiveStats([4, 1, 3, 2])).toEqual(computeIncentiveStats([1, 2, 3, 4]));
  });

  it("computes top-5 and top-10 shares", () => {
    const oneToTwenty = Array.from({ length: 20 }, (_, i) => i + 1);
    const stats = computeIncentiveStats(oneToTwenty);
    expect(stats.totalIncentive).toBe(210);
    expect(stats.top5Share).toBe(0.428571); // 90 / 210
    expect(stats.top10Share).toBe(0.738095); // 155 / 210
  });

  it("counts zero-incentive miners", () => {
    const stats = computeIncentiveStats([0, 0.5, 0, 0.25, 0, 0.25]);
    expect(stats.zeroIncentiveCount).toBe(3);
    expect(stats.totalIncentive).toBe(1);
  });

  it("interpolates percentile bands linearly", () => {
    const stats = computeIncentiveStats([10, 0, 9, 1, 8, 2, 7, 3, 6, 4, 5]);
    expect(stats.percentiles).toEqual([
      { percentile: 10, incentive: 1 },
      { percentile: 25, incentive: 2.5 },
      { percentile: 50, incentive: 5 },
      { percentile: 75, incentive: 7.5 },
      { percentile: 90, incentive: 9 },
      { percentile: 99, incentive: 9.9 },
    ]);
  });

  it("handles a single miner", () => {
    const stats = computeIncentiveStats([0.7]);
    expect(stats).toMatchObject({ minerCount: 1, gini: 0, top5Share: 1, top10Share: 1, zeroIncentiveCount: 0 });
    expect(stats.percentiles.map((band) => band.incentive)).toEqual([0.7, 0.7, 0.7, 0.7, 0.7, 0.7]);
  });

  it("handles an empty snapshot", () => {
    expect(computeIncentiveStats([])).toEqual({
      minerCount: 0,
      totalIncentive: 0,
      gini: 0,
      top5Share: 0,
      top10Share: 0,
      zeroIncentiveCount: 0,
      percentiles: [],
    });
  });

  it("handles a snapshot where no miner earns incentive", () => {
    const stats = computeIncentiveStats([0, 0, 0]);
    expect(stats).toMatchObject({ gini: 0, top5Share: 0, top10Share: 0, zeroIncentiveCount: 3, totalIncentive: 0 });
    expect(stats.percentiles.every((band) => band.incentive === 0)).toBe(true);
  });

  it("does not mutate its input", () => {
    const incentives = [3, 1, 2];
    computeIncentiveStats(incentives);
    expect(incentives).toEqual([3, 1, 2]);
  });

  it("rejects negative or non-finite incentives", () => {
    expect(() => computeIncentiveStats([1, -0.1])).toThrow(RangeError);
    expect(() => computeIncentiveStats([Number.NaN])).toThrow("finite non-negative");
    expect(() => computeIncentiveStats([Number.POSITIVE_INFINITY])).toThrow(RangeError);
  });
});

describe("buildIncentiveDistributionTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(MINER_INCENTIVE_DISTRIBUTION_TOOL).toBe("sn0_miner_incentive_distribution");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "miner_incentive_distribution",
      qualifiedName: "sn0_miner_incentive_distribution",
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_miner_incentive_distribution"]);
  });

  it("reports incentive statistics for the requested subnet", () => {
    const { handler, reads } = setup();
    const report = handler({ netuid: 5 }) as IncentiveDistributionReport;
    expect(reads).toEqual([5]);
    expect(report).toMatchObject({
      netuid: 5,
      block: 1_000,
      minerCount: 6,
      totalIncentive: 10,
      zeroIncentiveCount: 2,
      top5Share: 1,
      top10Share: 1,
    });
    expect(report).toEqual({ netuid: 5, block: 1_000, ...computeIncentiveStats([0, 0, 1, 2, 3, 4]) });
  });

  it("is deterministic across repeated calls", () => {
    const { handler } = setup();
    expect(handler({ netuid: 5 })).toEqual(handler({ netuid: 5 }));
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_miner_incentive_distribution", arguments: { netuid: 5 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({ netuid: 5, minerCount: 6, zeroIncentiveCount: 2 });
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
      'refusing mutating/extrinsic call: "sn0_miner_incentive_distribution" is read-only (argument "submit")',
    );
    expect(() => handler({ netuid: 5, extrinsic: "0x00" })).toThrow("refusing mutating/extrinsic call");
    expect(reads).toEqual([]);
  });

  it("errors on an unknown subnet", () => {
    expect(() => setup().handler({ netuid: 6 })).toThrow("subnet 6 does not exist");
  });

  it("rejects snapshots with invalid incentives", () => {
    expect(() => setup(snapshot([1, -1])).handler({ netuid: 5 })).toThrow(RangeError);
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
        params: { name: "sn0_miner_incentive_distribution", arguments: { netuid: 6 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_miner_incentive_distribution failed: subnet 6 does not exist",
    });
  });
});
