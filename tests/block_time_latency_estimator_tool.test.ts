import { describe, expect, it } from "vitest";
import {
  BLOCK_TIME_LATENCY_ESTIMATOR_TOOL,
  buildBlockTimeLatencyEstimatorTool,
  computeBlockCadence,
  computeBlockTimeLatencyStats,
  DEFAULT_WINDOW_SIZE,
  estimateBlockTimeLatency,
  MAX_BLOCK,
  MAX_LATENCY_SAMPLES,
  MAX_TIMESTAMP_MS,
  MAX_WINDOW_SIZE,
  orderBlockTimeSamples,
  percentileOf,
  TARGET_BLOCK_TIME_MS,
  type BlockCadence,
  type BlockTimeLatencyReport,
  type BlockTimeSampleSet,
  type BlockTimestampSample,
} from "../src/block_time_latency_estimator_tool.js";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";

/** Repeating pattern of inter-block latencies (ms): mean 12000, median 12000, p95 13000. */
const STEADY_LATENCIES = [12000, 12500, 11500, 13000, 11000, 12000, 12500, 11500, 13000, 11000];
const BASE_TS = 1_700_000_000_000;

const ZERO_STATS = {
  sampleCount: 0,
  meanMs: 0,
  medianMs: 0,
  p95Ms: 0,
  p99Ms: 0,
  minMs: 0,
  maxMs: 0,
  stdDevMs: 0,
  madMs: 0,
  jitterRatio: 0,
  trendMsPerBlock: 0,
};
const ZERO_CADENCE: BlockCadence = {
  latestBlock: null,
  latestTimestampMs: 0,
  nextBlockAtMs: null,
  blocksPerSecond: 0,
  secondsPerBlock: null,
  ratioToTarget: null,
};

/** Build a monotonic timestamp list (optionally numbered) from the starting timestamp. */
function timestampsFrom(
  latencies: readonly number[],
  startMs: number = BASE_TS,
  numbered = false,
): BlockTimestampSample[] {
  const samples: BlockTimestampSample[] = [{ timestampMs: startMs }];
  let ts = startMs;
  latencies.forEach((l, i) => {
    ts += l;
    samples.push(numbered ? { blockNumber: 1_000 + i + 1, timestampMs: ts } : { timestampMs: ts });
  });
  return samples;
}

function stateOf(latencies: readonly number[], extra: Partial<BlockTimeSampleSet> = {}): BlockTimeSampleSet {
  return { samples: timestampsFrom(latencies), ...extra };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

function setup(states: Record<number, BlockTimeSampleSet | undefined> = {}, policy: Partial<GuardPolicy> = {}) {
  const reads: number[] = [];
  const tool = buildBlockTimeLatencyEstimatorTool({
    reader: {
      blockTimestamps: (netuid) => {
        reads.push(netuid);
        return states[netuid];
      },
    },
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[BLOCK_TIME_LATENCY_ESTIMATOR_TOOL], reads };
}

function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
  return handleMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: BLOCK_TIME_LATENCY_ESTIMATOR_TOOL, arguments: args },
    },
    [tool.definition],
    tool.handlers,
  );
}

function textOf(response: ReturnType<typeof call>): string {
  return (response.result as { content: { type: string; text: string }[] }).content[0].text;
}

describe("percentileOf", () => {
  it("returns 0 for an empty array", () => {
    expect(percentileOf([], 95)).toBe(0);
    expect(percentileOf([], 50)).toBe(0);
    expect(percentileOf([], 0)).toBe(0);
    expect(percentileOf([], 100)).toBe(0);
  });

  it("returns the only value of a single-element array", () => {
    expect(percentileOf([42], 0)).toBe(42);
    expect(percentileOf([42], 50)).toBe(42);
    expect(percentileOf([42], 100)).toBe(42);
  });

  it("uses linear interpolation between closest ranks (R-7)", () => {
    const ascending = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentileOf(ascending, 0)).toBe(1);
    expect(percentileOf(ascending, 100)).toBe(10);
    expect(percentileOf(ascending, 25)).toBe(3.25);
    expect(percentileOf(ascending, 50)).toBe(5.5);
    expect(percentileOf(ascending, 90)).toBe(9.1);
    expect(percentileOf(ascending, 95)).toBeCloseTo(9.55, 12);
  });

  it("snaps to a neighbour when the rank is an integer", () => {
    expect(percentileOf([10, 20, 30, 40], 50)).toBe(25);
    expect(percentileOf([10, 20, 30, 40], 0)).toBe(10);
    expect(percentileOf([10, 20, 30, 40], 100)).toBe(40);
    expect(percentileOf([10, 20, 30, 40, 50], 50)).toBe(30);
  });
});

describe("computeBlockTimeLatencyStats", () => {
  it("reports mean, median and p95 for a steady latency distribution", () => {
    expect(computeBlockTimeLatencyStats(STEADY_LATENCIES)).toEqual({
      sampleCount: 10,
      meanMs: 12000,
      medianMs: 12000,
      p95Ms: 13000,
      p99Ms: 13000,
      minMs: 11000,
      maxMs: 13000,
      stdDevMs: 707.106781,
      madMs: 500,
      jitterRatio: 0.166667,
      trendMsPerBlock: -36.363636,
    });
  });

  it("weights a single slow block through the interpolated upper percentiles", () => {
    const stats = computeBlockTimeLatencyStats([10000, 35000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000]);
    expect(stats).toMatchObject({
      sampleCount: 10,
      meanMs: 12500,
      medianMs: 10000,
      p95Ms: 23750, // 10000 + (35000 - 10000) * 0.55
      p99Ms: 32750, // 10000 + (35000 - 10000) * 0.91
      minMs: 10000,
      maxMs: 35000,
      stdDevMs: 7500,
      madMs: 0,
      jitterRatio: 2.5,
    });
  });

  it("computes p95 of an evenly spaced sample as 9.55 of the upper value 10", () => {
    const stats = computeBlockTimeLatencyStats([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(stats).toMatchObject({
      sampleCount: 10,
      meanMs: 5.5,
      medianMs: 5.5,
      p95Ms: 9.55,
      p99Ms: 9.91,
      minMs: 1,
      maxMs: 10,
      stdDevMs: 2.872281,
      madMs: 2.5,
      jitterRatio: 1.636364,
      trendMsPerBlock: 1,
    });
  });

  it("handles a single latency sample", () => {
    expect(computeBlockTimeLatencyStats([1000])).toEqual({
      sampleCount: 1,
      meanMs: 1000,
      medianMs: 1000,
      p95Ms: 1000,
      p99Ms: 1000,
      minMs: 1000,
      maxMs: 1000,
      stdDevMs: 0,
      madMs: 0,
      jitterRatio: 0,
      trendMsPerBlock: 0,
    });
  });

  it("handles all-zero latencies without negative zero", () => {
    const stats = computeBlockTimeLatencyStats([0, 0, 0, 0]);
    expect(stats).toEqual({
      sampleCount: 4,
      meanMs: 0,
      medianMs: 0,
      p95Ms: 0,
      p99Ms: 0,
      minMs: 0,
      maxMs: 0,
      stdDevMs: 0,
      madMs: 0,
      jitterRatio: 0,
      trendMsPerBlock: 0,
    });
    expect(Object.is(stats.medianMs, -0)).toBe(false);
  });

  it("is independent of input order except for the time-ordered trend", () => {
    const sorted = computeBlockTimeLatencyStats([1, 2, 3]);
    const shuffled = computeBlockTimeLatencyStats([3, 1, 2]);
    const { trendMsPerBlock: _sortedTrend, ...sortedRest } = sorted;
    const { trendMsPerBlock: _shuffledTrend, ...shuffledRest } = shuffled;
    expect(shuffledRest).toEqual(sortedRest);
    expect(sorted.trendMsPerBlock).toBe(1);
    expect(shuffled.trendMsPerBlock).toBe(-0.5);

    const forward = computeBlockTimeLatencyStats(STEADY_LATENCIES);
    const reversed = computeBlockTimeLatencyStats([...STEADY_LATENCIES].reverse());
    const { trendMsPerBlock: _forwardTrend, ...forwardRest } = forward;
    const { trendMsPerBlock: _reversedTrend, ...reversedRest } = reversed;
    expect(reversedRest).toEqual(forwardRest);
    expect(forwardRest.p95Ms).toBe(13000);
  });

  it("does not mutate its input array", () => {
    const input = [300, 100, 200];
    computeBlockTimeLatencyStats(input);
    expect(input).toEqual([300, 100, 200]);
  });

  it("derives the trend from the input order and not from sorted values", () => {
    // Latency falling by 500 ms per block: slope over indices 0,1,2 is -500.
    expect(computeBlockTimeLatencyStats([12000, 13000, 11000]).trendMsPerBlock).toBe(-500);
    // The same multiset in a rising order has the opposite slope.
    expect(computeBlockTimeLatencyStats([11000, 13000, 12000]).trendMsPerBlock).toBe(500);
    expect(computeBlockTimeLatencyStats([10000, 10000, 10000]).trendMsPerBlock).toBe(0);
    // Sorted ascending and descending sequences are mirror images.
    expect(computeBlockTimeLatencyStats([11000, 12000, 13000]).trendMsPerBlock).toBe(1000);
    expect(computeBlockTimeLatencyStats([13000, 12000, 11000]).trendMsPerBlock).toBe(-1000);
    // Least squares over indices 0..3 (mean index 1.5): Σdx·dy = 10, Σdx² = 5.
    const mixed = computeBlockTimeLatencyStats([0, 4, 6, 6]);
    expect(mixed.trendMsPerBlock).toBe(2);
    expect(computeBlockTimeLatencyStats([6, 6, 4, 0]).trendMsPerBlock).toBe(-2);
    // A spike in the middle leaves the slope at zero.
    expect(computeBlockTimeLatencyStats([10, 30, 10]).trendMsPerBlock).toBe(0);
  });

  it("rounds values to 6 decimals", () => {
    expect(computeBlockTimeLatencyStats([12000, 12345, 12690])).toEqual({
      sampleCount: 3,
      meanMs: 12345,
      medianMs: 12345,
      p95Ms: 12655.5,
      p99Ms: 12683.1,
      minMs: 12000,
      maxMs: 12690,
      stdDevMs: 281.69132,
      madMs: 345,
      jitterRatio: 0.055893,
      trendMsPerBlock: 345,
    });
  });

  it("rejects empty sample lists", () => {
    expect(() => computeBlockTimeLatencyStats([])).toThrow(RangeError);
    expect(() => computeBlockTimeLatencyStats([])).toThrow(/at least one latency sample/);
  });

  it.each([
    ["negative", -1],
    ["NaN", Number.NaN],
    ["+Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["above the timestamp limit", MAX_TIMESTAMP_MS + 1],
  ])("rejects a %s latency", (_label, bad) => {
    expect(() => computeBlockTimeLatencyStats([1000, bad])).toThrow(RangeError);
    expect(() => computeBlockTimeLatencyStats([1000, bad])).toThrow(/latenciesMs\[1\]/);
  });

  it("rejects non-array input", () => {
    expect(() => computeBlockTimeLatencyStats("nope" as unknown as number[])).toThrow(TypeError);
  });

  it("rejects more than MAX_LATENCY_SAMPLES samples", () => {
    const tooMany = Array.from({ length: MAX_LATENCY_SAMPLES + 1 }, () => 1);
    expect(() => computeBlockTimeLatencyStats(tooMany)).toThrow(RangeError);
    expect(() => computeBlockTimeLatencyStats(tooMany)).toThrow(/at most 10000/);
    const limit = Array.from({ length: MAX_LATENCY_SAMPLES }, (_, i) => i + 1);
    expect(computeBlockTimeLatencyStats(limit).sampleCount).toBe(MAX_LATENCY_SAMPLES);
  });
});

describe("orderBlockTimeSamples", () => {
  it("sorts by timestamp, then block number, then input position", () => {
    const ordered = orderBlockTimeSamples([
      { timestampMs: 300, blockNumber: 7 },
      { timestampMs: 100 },
      { timestampMs: 200, blockNumber: 5 },
      { timestampMs: 200, blockNumber: 4 },
    ]);
    expect(ordered.window.map((s) => [s.timestampMs, s.blockNumber ?? null])).toEqual([
      [100, null],
      [200, 4],
      [200, 5],
      [300, 7],
    ]);
    expect(ordered.dropped).toBe(0);
  });

  it("keeps the most recent windowSize timestamps", () => {
    const samples = timestampsFrom([1, 1, 1, 1, 1]); // six timestamps: 0..5
    const ordered = orderBlockTimeSamples([...samples].reverse(), 3);
    expect(ordered.dropped).toBe(3);
    expect(ordered.window.map((s) => s.timestampMs)).toEqual([BASE_TS + 3, BASE_TS + 4, BASE_TS + 5]);
  });

  it("handles a window larger than the sample list and an empty list", () => {
    expect(orderBlockTimeSamples([], 10)).toEqual({ window: [], dropped: 0 });
    expect(orderBlockTimeSamples(timestampsFrom([1, 2]), 99).window).toHaveLength(3);
  });

  it("orders partially numbered samples by timestamp first", () => {
    const { window } = orderBlockTimeSamples(
      [
        { timestampMs: 200 },
        { blockNumber: 3, timestampMs: 100 },
        { blockNumber: 9, timestampMs: 200 },
      ],
      10,
    );
    expect(window.map((s) => [s.timestampMs, s.blockNumber ?? null, s.index])).toEqual([
      [100, 3, 1],
      [200, null, 0],
      [200, 9, 2],
    ]);
  });

  it("keeps duplicate timestamps in input order", () => {
    const { window } = orderBlockTimeSamples([
      { timestampMs: 5, blockNumber: 1 },
      { timestampMs: 5, blockNumber: 1 },
      { timestampMs: 5, blockNumber: 0 },
    ]);
    expect(window.map((s) => s.index)).toEqual([2, 0, 1]);
  });

  it("rejects invalid samples and inputs", () => {
    expect(() => orderBlockTimeSamples("nope" as unknown as BlockTimestampSample[], 5)).toThrow(TypeError);
    expect(() => orderBlockTimeSamples([null as unknown as BlockTimestampSample], 5)).toThrow(TypeError);
    expect(() => orderBlockTimeSamples([{ timestampMs: -1 }], 5)).toThrow(/samples\[0\]\.timestampMs/);
    expect(() => orderBlockTimeSamples([{ timestampMs: Number.NaN }], 5)).toThrow(RangeError);
    expect(() => orderBlockTimeSamples([{ timestampMs: 1, blockNumber: -1 }], 5)).toThrow(/samples\[0\]\.blockNumber/);
    expect(() => orderBlockTimeSamples([{ timestampMs: 1, blockNumber: 1.5 }], 5)).toThrow(RangeError);
    expect(() => orderBlockTimeSamples([{ timestampMs: 1, blockNumber: MAX_BLOCK + 1 }], 5)).toThrow(RangeError);
    expect(() => orderBlockTimeSamples([{ timestampMs: MAX_TIMESTAMP_MS + 1 }], 5)).toThrow(RangeError);
    expect(() => orderBlockTimeSamples([], 0)).toThrow(/block windowSize must be a positive integer/);
    expect(() => orderBlockTimeSamples([], 1.5)).toThrow(RangeError);
  });

  it("rejects a timestamp span above MAX_TIMESTAMP_MS", () => {
    expect(() => orderBlockTimeSamples([{ timestampMs: 0 }, { timestampMs: MAX_TIMESTAMP_MS + 1 }], 5)).toThrow(RangeError);
    expect(() => orderBlockTimeSamples([{ timestampMs: 0 }, { timestampMs: MAX_TIMESTAMP_MS }], 5)).not.toThrow();
  });
});

describe("computeBlockCadence", () => {
  const windowOf = (latencies: readonly number[], numbered = false) =>
    orderBlockTimeSamples(timestampsFrom(latencies, BASE_TS, numbered), 1_000).window;

  it("derives cadence and the next-block estimate from unnumbered timestamps", () => {
    const cadence = computeBlockCadence(windowOf(STEADY_LATENCIES), 0);
    expect(cadence).toEqual({
      latestBlock: null,
      latestTimestampMs: BASE_TS + 120_000,
      nextBlockAtMs: BASE_TS + 132_000,
      blocksPerSecond: 0.083333,
      secondsPerBlock: 12,
      ratioToTarget: 1,
    });
  });

  it("takes the mean latency over consecutive timestamp pairs when block numbers are present", () => {
    // Blocks 500, 512 and 520 at 0, 16000 and 112000 ms: the mean gap between
    // consecutive timestamps is (16000 + 96000) / 2 = 56000 ms.
    const window = orderBlockTimeSamples(
      [
        { blockNumber: 512, timestampMs: 16_000 },
        { blockNumber: 500, timestampMs: 0 },
        { blockNumber: 520, timestampMs: 112_000 },
      ],
      1_000,
    ).window;
    expect(computeBlockCadence(window, 112_000)).toEqual({
      latestBlock: 520,
      latestTimestampMs: 112_000,
      nextBlockAtMs: 168_000,
      blocksPerSecond: 0.017857, // 1000 / 56000
      secondsPerBlock: 56,
      ratioToTarget: 4.666667,
    });
    expect(computeBlockCadence(window)).toMatchObject({ nextBlockAtMs: null });
    expect(TARGET_BLOCK_TIME_MS).toBe(12_000);
  });

  it("projects the next block of the latest numbered block", () => {
    const window = orderBlockTimeSamples(timestampsFrom(STEADY_LATENCIES, BASE_TS, true), 1_000).window;
    expect(computeBlockCadence(window, BASE_TS + 120_000)).toEqual({
      latestBlock: 1_010,
      latestTimestampMs: BASE_TS + 120_000,
      nextBlockAtMs: BASE_TS + 132_000,
      blocksPerSecond: 0.083333,
      secondsPerBlock: 12,
      ratioToTarget: 1,
    });
  });

  it("omits the next-block estimate without a capture time", () => {
    expect(computeBlockCadence(windowOf([12_000, 12_000])).nextBlockAtMs).toBeNull();
    expect(computeBlockCadence(windowOf([12_000, 12_000]), 0).nextBlockAtMs).toBe(BASE_TS + 36_000);
  });

  it("reports no rate when the window covers a single timestamp", () => {
    const cadence = computeBlockCadence(windowOf([]), 0);
    expect(cadence).toEqual({
      latestBlock: null,
      latestTimestampMs: BASE_TS,
      nextBlockAtMs: BASE_TS + TARGET_BLOCK_TIME_MS, // projected with the 12-second target
      blocksPerSecond: 0,
      secondsPerBlock: null,
      ratioToTarget: null,
    });
  });

  it("uses the target block time for a single numbered timestamp", () => {
    const window = orderBlockTimeSamples([{ blockNumber: 42, timestampMs: 1_000 }], 10).window;
    expect(computeBlockCadence(window, 1_000)).toEqual({
      latestBlock: 42,
      latestTimestampMs: 1_000,
      nextBlockAtMs: 13_000,
      blocksPerSecond: 0,
      secondsPerBlock: null,
      ratioToTarget: null,
    });
  });

  it("anchors single-timestamp cadence on that block's timestamp", () => {
    const window = orderBlockTimeSamples(
      [
        { blockNumber: 10, timestampMs: 1_000 },
        { blockNumber: 11, timestampMs: 2_000 },
        { blockNumber: 20, timestampMs: 10_000 },
      ],
      2,
    ).window;
    // Two timestamps remain: mean latency 8000 ms.
    expect(computeBlockCadence(window, 10_000)).toEqual({
      latestBlock: 20,
      latestTimestampMs: 10_000,
      nextBlockAtMs: 18_000,
      blocksPerSecond: 0.125,
      secondsPerBlock: 8,
      ratioToTarget: 0.666667,
    });
  });

  it("reports no rate when every timestamp is identical", () => {
    const window = orderBlockTimeSamples([{ timestampMs: 500 }, { timestampMs: 500 }, { timestampMs: 500 }], 10).window;
    expect(computeBlockCadence(window, 0)).toEqual({
      latestBlock: null,
      latestTimestampMs: 500,
      nextBlockAtMs: null,
      blocksPerSecond: 0,
      secondsPerBlock: null,
      ratioToTarget: null,
    });
  });

  it("counts repeated block numbers as zero-latency steps", () => {
    // Two samples of block 10 a second apart, then block 11 two seconds later.
    const window = orderBlockTimeSamples(
      [
        { blockNumber: 10, timestampMs: 1_000 },
        { blockNumber: 10, timestampMs: 2_000 },
        { blockNumber: 11, timestampMs: 4_000 },
      ],
      10,
    ).window;
    expect(computeBlockCadence(window, 4_000)).toEqual({
      latestBlock: 11,
      latestTimestampMs: 4_000,
      nextBlockAtMs: 5_500,
      blocksPerSecond: 0.666667, // 1000 / 1500
      secondsPerBlock: 1.5,
      ratioToTarget: 0.125,
    });
  });

  it("keeps the last known block number when only some samples carry one", () => {
    const window = orderBlockTimeSamples(
      [
        { timestampMs: 1_000 },
        { blockNumber: 10, timestampMs: 2_000 },
        { timestampMs: 3_000 },
      ],
      10,
    ).window;
    expect(computeBlockCadence(window, 3_000)).toEqual({
      latestBlock: null,
      latestTimestampMs: 3_000,
      nextBlockAtMs: 4_000,
      blocksPerSecond: 1,
      secondsPerBlock: 1,
      ratioToTarget: 0.083333,
    });
    const numberedLast = orderBlockTimeSamples(
      [
        { blockNumber: 9, timestampMs: 1_000 },
        { timestampMs: 2_000 },
        { blockNumber: 11, timestampMs: 3_000 },
      ],
      10,
    ).window;
    expect(computeBlockCadence(numberedLast, 3_000).latestBlock).toBe(11);
  });

  it("rejects an empty window", () => {
    expect(() => computeBlockCadence([])).toThrow(RangeError);
    expect(() => computeBlockCadence([])).toThrow("block cadence needs at least one block timestamp");
  });
});

describe("estimateBlockTimeLatency", () => {
  it("estimates statistics from injected timestamps", () => {
    const report = estimateBlockTimeLatency(stateOf(STEADY_LATENCIES));
    expect(report).toEqual({
      netuid: 0,
      windowSize: 11,
      sampleCount: 10,
      meanMs: 12000,
      medianMs: 12000,
      p95Ms: 13000,
      p99Ms: 13000,
      minMs: 11000,
      maxMs: 13000,
      stdDevMs: 707.106781,
      madMs: 500,
      jitterRatio: 0.166667,
      trendMsPerBlock: -36.363636,
      blocksPerSecond: 0.083333,
      meanSeconds: 12,
      unit: "ms",
      cadence: {
        latestBlock: null,
        latestTimestampMs: BASE_TS + 120_000,
        nextBlockAtMs: null,
        blocksPerSecond: 0.083333,
        secondsPerBlock: 12,
        ratioToTarget: 1,
      },
      summary:
        "SN0 block-time latency over 10 interval(s) (last 11 blocks): mean 12000ms, median 12000ms, " +
        "p95 13000ms, p99 13000ms, stdDev 707.106781ms; 0.083333 blocks/s",
    });
  });

  it("is deterministic across repeated calls and input orders", () => {
    const state = stateOf(STEADY_LATENCIES, { capturedAtMs: BASE_TS + 999_999 });
    const first = JSON.stringify(estimateBlockTimeLatency(state));
    const second = JSON.stringify(estimateBlockTimeLatency({ ...state, samples: [...state.samples].reverse() }));
    expect(second).toBe(first);
    expect(JSON.stringify(estimateBlockTimeLatency(stateOf(STEADY_LATENCIES, { capturedAtMs: BASE_TS + 999_999 })))).toBe(
      first,
    );
  });

  it("produces identical JSON for the same state built from differently ordered samples", () => {
    const forward = stateOf(STEADY_LATENCIES, { capturedAtMs: 0 });
    const shuffled = { samples: [...forward.samples].reverse(), capturedAtMs: 0 };
    expect(JSON.stringify(estimateBlockTimeLatency(shuffled))).toBe(JSON.stringify(estimateBlockTimeLatency(forward)));
  });

  it("does not mutate the state it reads", () => {
    const samples = timestampsFrom([3, 1, 2]);
    const state: BlockTimeSampleSet = { samples, capturedAtMs: BASE_TS + 10 };
    estimateBlockTimeLatency(state);
    expect(samples.map((s) => s.timestampMs)).toEqual(timestampsFrom([3, 1, 2]).map((s) => s.timestampMs));
    expect(state.samples).toBe(samples);
    expect(state.capturedAtMs).toBe(BASE_TS + 10);
  });

  it("projects the next block once the capture time is known", () => {
    const report = estimateBlockTimeLatency(stateOf([10_000, 14_000], { capturedAtMs: 0 }));
    expect(report.meanMs).toBe(12_000);
    expect(report.cadence.nextBlockAtMs).toBe(BASE_TS + 24_000 + 12_000);
  });

  it("uses block numbers for cadence when present", () => {
    const report = estimateBlockTimeLatency({ samples: timestampsFrom(STEADY_LATENCIES, BASE_TS, true) });
    expect(report.sampleCount).toBe(10);
    expect(report.cadence).toMatchObject({
      latestBlock: 1_010,
      latestTimestampMs: BASE_TS + 120_000,
      blocksPerSecond: 0.083333,
      secondsPerBlock: 12,
    });
  });

  it("handles a single timestamp as an empty latency sample", () => {
    const report = estimateBlockTimeLatency({ samples: [{ timestampMs: 5_000 }] });
    expect(report).toMatchObject({
      ...ZERO_STATS,
      windowSize: 1,
      blocksPerSecond: 0,
      meanSeconds: 0,
      unit: "ms",
      cadence: { ...ZERO_CADENCE, latestTimestampMs: 5_000, nextBlockAtMs: null },
      summary: "SN0 block-time latency: 1 timestamp(s), no inter-block intervals to estimate",
    });
  });

  it("handles an empty state", () => {
    expect(estimateBlockTimeLatency({ samples: [] })).toEqual({
      netuid: 0,
      windowSize: 0,
      ...ZERO_STATS,
      blocksPerSecond: 0,
      meanSeconds: 0,
      unit: "ms",
      cadence: ZERO_CADENCE,
      summary: "SN0 block-time latency: 0 timestamp(s), no inter-block intervals to estimate",
    });
  });

  it("handles a single interval", () => {
    const report = estimateBlockTimeLatency({ samples: [{ timestampMs: 0 }, { timestampMs: 12_000 }] });
    expect(report).toMatchObject({
      windowSize: 2,
      sampleCount: 1,
      meanMs: 12_000,
      medianMs: 12_000,
      p95Ms: 12_000,
      stdDevMs: 0,
      trendMsPerBlock: 0,
      blocksPerSecond: 0.083333,
      meanSeconds: 12,
    });
  });

  it("handles many timestamps in a single call", () => {
    const samples = Array.from({ length: 5_001 }, (_, i) => ({ timestampMs: i * 12_000 }));
    const report = estimateBlockTimeLatency({ samples });
    expect(report.windowSize).toBe(5_001);
    expect(report.sampleCount).toBe(5_000);
    expect(report.meanMs).toBe(12_000);
    expect(report.p95Ms).toBe(12_000);
  });

  it("maps zero-mean latencies to a zero block rate", () => {
    const report = estimateBlockTimeLatency({ samples: [{ timestampMs: 7 }, { timestampMs: 7 }] });
    expect(report).toMatchObject({ sampleCount: 1, meanMs: 0, blocksPerSecond: 0, meanSeconds: 0 });
  });

  it("works at the top of the safe timestamp range", () => {
    const report = estimateBlockTimeLatency({
      samples: [{ timestampMs: MAX_TIMESTAMP_MS - 12_000 }, { timestampMs: MAX_TIMESTAMP_MS }],
    });
    expect(report).toMatchObject({ meanMs: 12_000, medianMs: 12_000, p95Ms: 12_000 });
  });

  it.each([
    ["undefined", undefined] as const,
    ["null", null] as const,
    ["a string", "state" as unknown as BlockTimeSampleSet] as const,
    ["an array", [] as unknown as BlockTimeSampleSet] as const,
    ["a state without samples", {} as unknown as BlockTimeSampleSet] as const,
    ["a state with non-array samples", { samples: "nope" } as unknown as BlockTimeSampleSet] as const,
  ])("rejects %s", (_label, state) => {
    expect(() => estimateBlockTimeLatency(state as BlockTimeSampleSet)).toThrow(TypeError);
    expect(() => estimateBlockTimeLatency(state as BlockTimeSampleSet)).toThrow(/samples array/);
  });

  it("rejects malformed samples and capture times", () => {
    expect(() => estimateBlockTimeLatency({ samples: [{ timestampMs: -5 }] })).toThrow(/samples\[0\]\.timestampMs/);
    expect(() => estimateBlockTimeLatency({ samples: [{ timestampMs: Number.NaN }] })).toThrow(RangeError);
    expect(() => estimateBlockTimeLatency({ samples: [{} as BlockTimestampSample] })).toThrow(/samples\[0\]\.timestampMs/);
    expect(() => estimateBlockTimeLatency({ samples: [], capturedAtMs: -1 })).toThrow(/state\.capturedAtMs/);
    expect(() => estimateBlockTimeLatency({ samples: [], capturedAtMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });

  it("handles uniformly spaced timestamps at a large epoch offset", () => {
    const samples = Array.from({ length: 11 }, (_, i) => ({ timestampMs: 1e15 - 120_000 + i * 12_000 }));
    const report = estimateBlockTimeLatency({ samples, capturedAtMs: 1e15 });
    expect(report).toMatchObject({ meanMs: 12_000, medianMs: 12_000, p95Ms: 12_000, stdDevMs: 0 });
    expect(report.cadence.nextBlockAtMs).toBe(1e15 + 12_000);
  });

  it("uses every sample regardless of timestamp gaps", () => {
    const report = estimateBlockTimeLatency({
      samples: [{ timestampMs: 0 }, { timestampMs: 1_000 }, { timestampMs: 60_000_000 }],
    });
    expect(report.sampleCount).toBe(2);
    expect(report.maxMs).toBe(59_999_000);
  });
});

describe("buildBlockTimeLatencyEstimatorTool", () => {
  it("exposes the qualified sn0 tool definition with a closed schema", () => {
    const { tool } = setup();
    expect(BLOCK_TIME_LATENCY_ESTIMATOR_TOOL).toBe("sn0_block_time_latency_estimator");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "block_time_latency_estimator",
      qualifiedName: "sn0_block_time_latency_estimator",
    });
    expect(tool.definition.inputSchema).toEqual({
      type: "object",
      properties: {
        netuid: { type: "integer", minimum: 0, maximum: 65_535, description: expect.any(String) },
        windowSize: {
          type: "integer",
          minimum: 2,
          maximum: MAX_WINDOW_SIZE,
          default: DEFAULT_WINDOW_SIZE,
          description: expect.any(String),
        },
      },
      required: [],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_block_time_latency_estimator"]);
    expect(tool.definition.description).toMatch(/Read-only\.$/);
    expect(tool.definition.description).toMatch(/mean, median and p95/);
  });

  it("reports block-time latency statistics for the requested subnet", () => {
    const { handler, reads } = setup({ 5: stateOf(STEADY_LATENCIES) });
    const report = handler({ netuid: 5 }) as BlockTimeLatencyReport;
    expect(reads).toEqual([5]);
    expect(report).toMatchObject({
      netuid: 5,
      windowSize: 11,
      sampleCount: 10,
      meanMs: 12000,
      medianMs: 12000,
      p95Ms: 13000,
    });
    expect(report.summary).toContain("SN5 block-time latency over 10 interval(s)");
  });

  it("defaults netuid to the hub and reads its timestamp state", () => {
    const { handler, reads } = setup({ 0: stateOf([12_000, 12_000]) });
    expect(handler({})).toMatchObject({ netuid: 0, sampleCount: 2, meanMs: 12_000, medianMs: 12_000, p95Ms: 12_000 });
    expect(reads).toEqual([0]);
  });

  it("keeps the statistics of estimateBlockTimeLatency for a window of every timestamp", () => {
    const state = stateOf(STEADY_LATENCIES, { capturedAtMs: 0 });
    const { tool, handler } = setup({ 5: state });
    const expected = estimateBlockTimeLatency(state) as unknown as Record<string, unknown>;
    const actual = handler({ netuid: 5, windowSize: 1_000 }) as unknown as Record<string, unknown>;
    const { netuid: _e, summary: _es, ...expectedRest } = expected;
    const { netuid: _a, summary: _as, ...actualRest } = actual;
    expect(actualRest).toEqual(expectedRest);
    expect(actual.summary).toBe((expected.summary as string).replace("SN0 ", "SN5 "));
    expect(tool.definition.qualifiedName).toBe("sn0_block_time_latency_estimator");
  });

  it("analyses only the most recent windowSize timestamps", () => {
    // Older, very slow blocks fall outside a window of the last four timestamps.
    const slowThenFast = [...Array.from({ length: 6 }, () => 60_000), 12_000, 13_000, 11_000];
    const { handler } = setup({ 5: stateOf(slowThenFast) });
    const report = handler({ netuid: 5, windowSize: 4 }) as BlockTimeLatencyReport;
    expect(report).toMatchObject({
      windowSize: 4,
      sampleCount: 3,
      meanMs: 12_000,
      medianMs: 12_000,
      p95Ms: 12_900,
      minMs: 11_000,
      maxMs: 13_000,
    });
    expect(report.summary).toContain("(last 4 blocks)");
  });

  it("accepts the smallest and largest windows", () => {
    const samples = Array.from({ length: MAX_WINDOW_SIZE + 5 }, (_, i) => ({ timestampMs: i * 1_000 }));
    const { handler } = setup({ 5: { samples } });
    expect(handler({ netuid: 5, windowSize: 2 })).toMatchObject({ windowSize: 2, sampleCount: 1, meanMs: 1_000 });
    expect(handler({ netuid: 5, windowSize: MAX_WINDOW_SIZE })).toMatchObject({
      windowSize: MAX_WINDOW_SIZE,
      sampleCount: MAX_WINDOW_SIZE - 1,
    });
    expect(DEFAULT_WINDOW_SIZE).toBe(100);
    const wide = Array.from({ length: 500 }, (_, i) => ({ timestampMs: i * 12_000 }));
    expect(setup({ 5: { samples: wide } }).handler({ netuid: 5 })).toMatchObject({ windowSize: 100, sampleCount: 99 });
  });

  it("returns a window smaller than requested when fewer timestamps exist", () => {
    const { handler } = setup({ 5: stateOf([10_000]) });
    expect(handler({ netuid: 5, windowSize: 50 })).toMatchObject({
      windowSize: 2,
      sampleCount: 1,
      meanMs: 10_000,
      medianMs: 10_000,
      p95Ms: 10_000,
    });
  });

  it("handles an empty subnet state", () => {
    const { handler } = setup({ 5: { samples: [] } });
    expect(handler({ netuid: 5 })).toEqual({
      netuid: 5,
      windowSize: 0,
      ...ZERO_STATS,
      blocksPerSecond: 0,
      meanSeconds: 0,
      unit: "ms",
      cadence: ZERO_CADENCE,
      summary: "SN5 block-time latency: 0 timestamp(s), no inter-block intervals to estimate",
    });
  });

  it("reports cadence from timestamp state for the window", () => {
    const samples = timestampsFrom(STEADY_LATENCIES, BASE_TS, true);
    const { handler } = setup({ 5: { samples, capturedAtMs: 0 } });
    expect(handler({ netuid: 5, windowSize: 6 })).toMatchObject({
      windowSize: 6,
      cadence: {
        latestBlock: 1_010,
        latestTimestampMs: BASE_TS + 120_000,
        nextBlockAtMs: BASE_TS + 132_000,
        blocksPerSecond: 0.083333,
        secondsPerBlock: 12,
        ratioToTarget: 1,
      },
    });
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const { tool } = setup({ 5: stateOf(STEADY_LATENCIES) });
    const first = call(tool, { netuid: 5, windowSize: 6 });
    const second = call(tool, { windowSize: 6, netuid: 5 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    // The last 6 timestamps cover the last 5 latencies of STEADY_LATENCIES.
    expect(JSON.parse(textOf(first))).toEqual({
      netuid: 5,
      windowSize: 6,
      sampleCount: 5,
      meanMs: 12000,
      medianMs: 12000,
      p95Ms: 12900,
      p99Ms: 12980,
      minMs: 11000,
      maxMs: 13000,
      stdDevMs: 707.106781,
      madMs: 500,
      jitterRatio: 0.166667,
      trendMsPerBlock: -150,
      blocksPerSecond: 0.083333,
      meanSeconds: 12,
      unit: "ms",
      cadence: {
        latestBlock: null,
        latestTimestampMs: BASE_TS + 120_000,
        nextBlockAtMs: null,
        blocksPerSecond: 0.083333,
        secondsPerBlock: 12,
        ratioToTarget: 1,
      },
      summary:
        "SN5 block-time latency over 5 interval(s) (last 6 blocks): mean 12000ms, median 12000ms, " +
        "p95 12900ms, p99 12980ms, stdDev 707.106781ms; 0.083333 blocks/s",
    });
  });

  it("serves an empty argument object as the default window", () => {
    const { tool } = setup({ 0: { samples: [] } });
    const response = call(tool, {});
    expect(response.error).toBeUndefined();
    expect(JSON.parse(textOf(response))).toMatchObject({ netuid: 0, windowSize: 0, sampleCount: 0 });
  });

  it.each([
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: 1.5 }, /netuid must be an integer/],
    [{ netuid: "5" }, /netuid must be an integer/],
    [{ netuid: null }, /netuid must be an integer/],
    [{ windowSize: 1 }, /windowSize must be an integer between 2 and 1000/],
    [{ windowSize: 0 }, /windowSize must be an integer between 2 and 1000/],
    [{ windowSize: -10 }, /windowSize must be an integer between 2 and 1000/],
    [{ windowSize: 1_001 }, /windowSize must be an integer between 2 and 1000/],
    [{ windowSize: 2.5 }, /windowSize must be an integer between 2 and 1000/],
    [{ windowSize: "10" }, /windowSize must be an integer between 2 and 1000/],
    [{ windowSize: Number.NaN }, /windowSize must be an integer between 2 and 1000/],
    [{ verbose: true }, /unknown argument "verbose"; sn0_block_time_latency_estimator is read-only/],
    [{ samples: [] }, /unknown argument "samples"; sn0_block_time_latency_estimator is read-only/],
    [{ blockNumber: 1 }, /unknown argument "blockNumber"/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler, reads } = setup({ 5: stateOf([1_000]) });
    expect(() => handler(args)).toThrow(error);
    expect(reads).toEqual([]);
  });

  it("refuses extrinsic-style arguments without reading the timestamp state", () => {
    const { handler, reads } = setup({ 5: stateOf([1_000]) });
    expect(() => handler({ netuid: 5, submit: true })).toThrow(
      'refusing mutating/extrinsic call: "sn0_block_time_latency_estimator" is read-only (argument "submit")',
    );
    expect(() => handler({ netuid: 5, extrinsic: "0x00" })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler({ netuid: 5, sign: "0x01" })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler({ netuid: 5, seed: "phrase" })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler({ netuid: 5, privateKey: "0x02" })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler({ netuid: 5, call: "weights" })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler({ netuid: 5, signature: "0x03" })).toThrow("refusing mutating/extrinsic call");
    expect(reads).toEqual([]);
  });

  it("errors on an unknown subnet", () => {
    const { handler } = setup({ 5: stateOf([1_000]) });
    expect(() => handler({ netuid: 6 })).toThrow("subnet 6 does not exist");
    expect(() => handler({})).toThrow("subnet 0 does not exist");
  });

  it("rejects malformed timestamp states", () => {
    expect(() => setup({ 5: { samples: "nope" } as unknown as BlockTimeSampleSet }).handler({ netuid: 5 })).toThrow(
      "block timestamp state of subnet 5 must have a samples array",
    );
    expect(() => setup({ 5: null as unknown as BlockTimeSampleSet }).handler({ netuid: 5 })).toThrow(TypeError);
    expect(() => setup({ 5: { samples: [{ timestampMs: -1 }] } }).handler({ netuid: 5 })).toThrow(RangeError);
    expect(() => setup({ 5: { samples: [{ timestampMs: Number.NaN }] } }).handler({ netuid: 5 })).toThrow(RangeError);
    expect(() => setup({ 5: { samples: [{ timestampMs: Number.NEGATIVE_INFINITY }] } }).handler({ netuid: 5 })).toThrow(
      /samples\[0\]\.timestampMs/,
    );
    expect(() => setup({ 5: { samples: [{ timestampMs: 1, blockNumber: 1.5 }] } }).handler({ netuid: 5 })).toThrow(
      /samples\[0\]\.blockNumber/,
    );
    expect(() => setup({ 5: { samples: [{ timestampMs: 1, blockNumber: -2 }] } }).handler({ netuid: 5 })).toThrow(
      RangeError,
    );
    expect(() => setup({ 5: { samples: [{ timestampMs: MAX_TIMESTAMP_MS + 1 }] } }).handler({ netuid: 5 })).toThrow(
      RangeError,
    );
    expect(() => setup({ 5: { samples: [], capturedAtMs: -1 } }).handler({ netuid: 5 })).toThrow(
      /block timestamp state of subnet 5\.capturedAtMs must be a finite non-negative number/,
    );
    expect(() => setup({ 5: { samples: [], capturedAtMs: Number.NaN } }).handler({ netuid: 5 })).toThrow(RangeError);
    expect(() => setup({ 5: { samples: [], capturedAtMs: MAX_TIMESTAMP_MS + 1 } }).handler({ netuid: 5 })).toThrow(
      RangeError,
    );
  });

  it("checks the guard as a non-mutating call before reading state", () => {
    const { handler, reads } = setup({ 5: stateOf([12_000]) }, { allowedNetuids: [1] });
    expect(() => handler({ netuid: 5 })).toThrow("guard rejected call: netuid 5 is not in the allowed netuids");
    expect(reads).toEqual([]);
  });

  it("honours the guard payload limit and rate limit", () => {
    const tiny = setup({ 5: stateOf([12_000]) }, { maxPayloadBytes: 5 });
    expect(() => tiny.handler({ netuid: 5 })).toThrow(/guard rejected call: payload of .* bytes exceeds the limit of 5 bytes/);
    expect(tiny.reads).toEqual([]);

    const limited = setup({ 5: stateOf([12_000]) }, { maxCallsPerMinute: 1 });
    limited.handler({ netuid: 5 });
    expect(() => limited.handler({ netuid: 5 })).toThrow(/guard rejected call: rate limit of 1 calls per minute exceeded/);
  });

  it("surfaces invalid timestamps as tool errors over MCP", () => {
    const { tool } = setup({ 5: { samples: [{ timestampMs: 0 }, { timestampMs: MAX_TIMESTAMP_MS + 1 }] } });
    expect(call(tool, { netuid: 5 }).error).toEqual({
      code: INTERNAL_ERROR,
      message:
        "Tool sn0_block_time_latency_estimator failed: samples[1].timestampMs must be at most " +
        `${MAX_TIMESTAMP_MS}, got ${MAX_TIMESTAMP_MS + 1}`,
    });
  });

  it("reports handler failures as tool errors over MCP", () => {
    const { tool } = setup({ 5: stateOf([12_000]) });
    expect(call(tool, { netuid: 6 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_block_time_latency_estimator failed: subnet 6 does not exist",
    });
    expect(call(tool, { windowSize: 1 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_block_time_latency_estimator failed: windowSize must be an integer between 2 and 1000",
    });
    expect(call(tool, { netuid: 5, submit: true }).error).toEqual({
      code: INTERNAL_ERROR,
      message:
        'Tool sn0_block_time_latency_estimator failed: refusing mutating/extrinsic call: ' +
        '"sn0_block_time_latency_estimator" is read-only (argument "submit")',
    });
  });

  it("is advertised through tools/list with its input schema", () => {
    const { tool } = setup({ 5: stateOf([12_000]) });
    const response = handleMcpRequest({ jsonrpc: "2.0", id: 7, method: "tools/list" }, [tool.definition], tool.handlers);
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({
      tools: [
        {
          name: "sn0_block_time_latency_estimator",
          description: tool.definition.description,
          inputSchema: tool.definition.inputSchema,
        },
      ],
    });
  });
});
