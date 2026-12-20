import { describe, expect, it } from "vitest";
import { handleMcpRequest, INTERNAL_ERROR, METHOD_NOT_FOUND } from "../src/rpc.js";
import {
  buildSubnetDifficultyTrendTool,
  computeDifficultyTrend,
  type DifficultySample,
  FLAT_RELATIVE_CHANGE,
  SUBNET_DIFFICULTY_TREND_TOOL,
  subnetDifficultyTrendToolDefinition,
} from "../src/subnet_difficulty_trend_tool.js";

/** Build samples from `[block, difficulty]` pairs, in the given order. */
function series(...pairs: Array<[number, number]>): DifficultySample[] {
  return pairs.map(([block, difficulty]) => ({ block, difficulty }));
}

/** Difficulty 100, 110, 120, 130 every 10 blocks: slope exactly 1 per block. */
const RISING = series([0, 100], [10, 110], [20, 120], [30, 130]);

describe("computeDifficultyTrend", () => {
  it("reports a rising series with its exact least-squares slope", () => {
    expect(computeDifficultyTrend(RISING)).toEqual({
      sampleCount: 4,
      firstBlock: 0,
      lastBlock: 30,
      blockSpan: 30,
      firstDifficulty: 100,
      lastDifficulty: 130,
      minDifficulty: 100,
      maxDifficulty: 130,
      meanDifficulty: 115,
      netChange: 30,
      netChangePercent: 30,
      slopePerBlock: 1,
      fittedChangePercent: 26.086957,
      direction: "rising",
    });
  });

  it("reports a falling series", () => {
    const trend = computeDifficultyTrend(series([100, 1_000], [200, 800], [300, 600]));
    expect(trend).toMatchObject({
      blockSpan: 200,
      netChange: -400,
      netChangePercent: -40,
      slopePerBlock: -2,
      meanDifficulty: 800,
      fittedChangePercent: -50,
      direction: "falling",
    });
  });

  it("fits the slope by least squares rather than endpoints", () => {
    // Endpoints are equal, but the middle samples pull the fit upward.
    const trend = computeDifficultyTrend(series([0, 10], [1, 20], [2, 30], [3, 10]));
    expect(trend.netChange).toBe(0);
    expect(trend.slopePerBlock).toBe(1);
    expect(trend.direction).toBe("rising");
  });

  it("classifies a constant series as flat", () => {
    expect(computeDifficultyTrend(series([0, 500], [5, 500], [9, 500]))).toMatchObject({
      slopePerBlock: 0,
      netChange: 0,
      fittedChangePercent: 0,
      direction: "flat",
    });
  });

  it("classifies changes within the flat threshold as flat and just above it as moving", () => {
    expect(FLAT_RELATIVE_CHANGE).toBe(0.01);
    // Mean 1,000.5, fitted change 1: well within 1%.
    expect(computeDifficultyTrend(series([0, 1_000], [100, 1_001])).direction).toBe("flat");
    // Mean 1,005, fitted change 10: about 0.995%, still flat.
    expect(computeDifficultyTrend(series([0, 1_000], [100, 1_010])).direction).toBe("flat");
    // Mean 1,010.5, fitted change 21: above 1%.
    expect(computeDifficultyTrend(series([0, 1_000], [100, 1_021])).direction).toBe("rising");
    expect(computeDifficultyTrend(series([0, 1_021], [100, 1_000])).direction).toBe("falling");
  });

  it("treats an all-zero series as flat with no percentages", () => {
    expect(computeDifficultyTrend(series([0, 0], [10, 0]))).toMatchObject({
      meanDifficulty: 0,
      slopePerBlock: 0,
      netChangePercent: null,
      fittedChangePercent: null,
      direction: "flat",
    });
  });

  it("leaves netChangePercent null when the first difficulty is zero", () => {
    expect(computeDifficultyTrend(series([0, 0], [10, 50]))).toMatchObject({
      netChange: 50,
      netChangePercent: null,
      slopePerBlock: 5,
      fittedChangePercent: 200,
      direction: "rising",
    });
  });

  it("reports an empty series as insufficient data", () => {
    expect(computeDifficultyTrend([])).toEqual({
      sampleCount: 0,
      firstBlock: null,
      lastBlock: null,
      blockSpan: 0,
      firstDifficulty: null,
      lastDifficulty: null,
      minDifficulty: null,
      maxDifficulty: null,
      meanDifficulty: null,
      netChange: 0,
      netChangePercent: null,
      slopePerBlock: null,
      fittedChangePercent: null,
      direction: "insufficient_data",
    });
  });

  it("reports a single sample as insufficient data", () => {
    expect(computeDifficultyTrend(series([42, 7]))).toEqual({
      sampleCount: 1,
      firstBlock: 42,
      lastBlock: 42,
      blockSpan: 0,
      firstDifficulty: 7,
      lastDifficulty: 7,
      minDifficulty: 7,
      maxDifficulty: 7,
      meanDifficulty: 7,
      netChange: 0,
      netChangePercent: 0,
      slopePerBlock: null,
      fittedChangePercent: null,
      direction: "insufficient_data",
    });
  });

  it("is independent of input order and never mutates the input", () => {
    const shuffled = series([20, 120], [0, 100], [30, 130], [10, 110]);
    const before = JSON.stringify(shuffled);
    expect(computeDifficultyTrend(shuffled)).toEqual(computeDifficultyTrend(RISING));
    expect(JSON.stringify(shuffled)).toBe(before);
  });

  it("returns byte-identical JSON on repeated calls", () => {
    const input = series([0, 1.5], [7, 2.25], [13, 1.75], [21, 3.125]);
    expect(JSON.stringify(computeDifficultyTrend(input))).toBe(JSON.stringify(computeDifficultyTrend(input)));
  });

  it("rounds fractional values to 6 decimals", () => {
    const trend = computeDifficultyTrend(series([0, 0], [3, 1]));
    expect(trend.slopePerBlock).toBe(0.333333);
    expect(trend.meanDifficulty).toBe(0.5);
  });

  it("handles large difficulties without losing the direction", () => {
    const trend = computeDifficultyTrend(series([0, 1e15], [1_000, 2e15]));
    expect(trend.slopePerBlock).toBe(1e12);
    expect(trend.direction).toBe("rising");
  });

  it.each([
    ["a non-array series", "nope", TypeError, /series must be an array/],
    ["a null sample", [null], TypeError, /series\[0\] must be a difficulty sample object/],
    ["an array sample", [[0, 1]], TypeError, /series\[0\] must be a difficulty sample object/],
    ["a negative block", [{ block: -1, difficulty: 1 }], RangeError, /series\[0\]\.block must be a non-negative integer/],
    ["a fractional block", [{ block: 1.5, difficulty: 1 }], RangeError, /series\[0\]\.block/],
    ["a string difficulty", [{ block: 0, difficulty: "1" }], RangeError, /series\[0\]\.difficulty must be a non-negative finite/],
    ["a negative difficulty", [{ block: 0, difficulty: -1 }], RangeError, /series\[0\]\.difficulty/],
    ["a NaN difficulty", [{ block: 0, difficulty: Number.NaN }], RangeError, /series\[0\]\.difficulty/],
    ["an infinite difficulty", [{ block: 0, difficulty: Infinity }], RangeError, /series\[0\]\.difficulty/],
    [
      "duplicate blocks",
      [
        { block: 5, difficulty: 1 },
        { block: 5, difficulty: 1 },
      ],
      RangeError,
      /more than one sample at block 5/,
    ],
  ])("rejects %s", (_label, input, errorType, message) => {
    const run = () => computeDifficultyTrend(input as unknown as DifficultySample[]);
    expect(run).toThrow(errorType as ErrorConstructor);
    expect(run).toThrow(message as RegExp);
  });
});

describe("buildSubnetDifficultyTrendTool", () => {
  const SERIES_BY_NETUID: Record<number, DifficultySample[]> = {
    1: RISING,
    2: series([0, 50]),
  };

  function setup() {
    const requested: number[] = [];
    const tool = buildSubnetDifficultyTrendTool({
      source: {
        difficultySeries(netuid) {
          requested.push(netuid);
          return SERIES_BY_NETUID[netuid] ?? [];
        },
      },
    });
    return { tool, requested, handler: tool.handlers[SUBNET_DIFFICULTY_TREND_TOOL] };
  }

  function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
    return handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: SUBNET_DIFFICULTY_TREND_TOOL, arguments: args } },
      [tool.definition],
      tool.handlers,
    );
  }

  it("exposes exactly one handler under the qualified hub name", () => {
    const { tool } = setup();
    expect(SUBNET_DIFFICULTY_TREND_TOOL).toBe("sn0_subnet_difficulty_trend");
    expect(tool.definition).toEqual(subnetDifficultyTrendToolDefinition());
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_difficulty_trend");
    expect(tool.definition.inputSchema).toMatchObject({ required: ["netuid"], additionalProperties: false });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_difficulty_trend"]);
  });

  it("returns the trend of the requested subnet's injected series", () => {
    const { handler, requested } = setup();
    expect(handler({ netuid: 1 })).toEqual({ netuid: 1, ...computeDifficultyTrend(RISING) });
    expect(handler({ netuid: 2 })).toMatchObject({ netuid: 2, sampleCount: 1, direction: "insufficient_data" });
    expect(handler({ netuid: 9 })).toMatchObject({ netuid: 9, sampleCount: 0, direction: "insufficient_data" });
    expect(requested).toEqual([1, 2, 9]);
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 1 });
    const second = call(tool, { netuid: 1 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({ netuid: 1, slopePerBlock: 1, direction: "rising" });
  });

  it.each([
    [{}, /netuid must be an integer between 0 and 65535, got undefined/],
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: 1.5 }, /netuid must be an integer/],
    [{ netuid: "1" }, /netuid must be an integer/],
    [{ netuid: 1, submit: true }, /unknown argument "submit"; sn0_subnet_difficulty_trend is read-only/],
    [{ netuid: 1, series: [] }, /unknown argument "series"/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler({ ...args })).toThrow(error as RegExp);
  });

  it("rejects unknown arguments before reading the source", () => {
    const { handler, requested } = setup();
    expect(() => handler({ netuid: 1, sign: true })).toThrow('unknown argument "sign"');
    expect(requested).toEqual([]);
  });

  it("reports invalid injected series as tool errors", () => {
    const tool = buildSubnetDifficultyTrendTool({
      source: { difficultySeries: () => series([5, 1], [5, 2]) },
    });
    expect(call(tool, { netuid: 3 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_difficulty_trend failed: series has more than one sample at block 5",
    });
  });

  it("lists the tool and rejects unknown tool names", () => {
    const { tool } = setup();
    const listed = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, [tool.definition], tool.handlers);
    expect(listed.result).toEqual({
      tools: [
        {
          name: "sn0_subnet_difficulty_trend",
          description: tool.definition.description,
          inputSchema: tool.definition.inputSchema,
        },
      ],
    });
    const missing = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sn0_other_tool", arguments: {} } },
      [tool.definition],
      tool.handlers,
    );
    expect(missing.error?.code).toBe(METHOD_NOT_FOUND);
  });
});
