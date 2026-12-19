import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  analyzeBurnHistory,
  BURN_HISTORY_QUALIFIED_NAME,
  type BurnPoint,
  type BurnSeriesReader,
  buildSubnetBurnHistory,
  buildSubnetBurnHistoryTool,
  MOVING_AVERAGE_WINDOW_BLOCKS,
} from "../src/sn0_subnet_burn_history_tool.js";
import type { ChainReader } from "../src/tools.js";

const HEAD_BLOCK = 100_000;

function makeChain(blockNumber = HEAD_BLOCK): ChainReader {
  const tempos = new Map([[1, 360], [3, 360], [4, 360]]);
  return {
    chainStatus: () => ({ network: "finney", blockNumber, blockHash: "0xabc", specVersion: 245 }),
    subnetTempo: (netuid) => tempos.get(netuid),
    metagraph: () => [],
    freeBalanceRao: () => 0n,
  };
}

/** Deliberately unordered: the analysis sorts samples by block. Block 10_000 falls outside the 7-day window. */
const SUBNET1_SERIES: readonly BurnPoint[] = [
  { block: 90_000, burnRao: 2_000_000_000n },
  { block: 10_000, burnRao: 4_000_000_000n },
  { block: 100_000, burnRao: 3_000_000_000n },
  { block: 60_000, burnRao: 1_000_000_000n },
  { block: 80_000, burnRao: 1_000_000_000n },
];

/** Subnet 1 has a full series, subnet 3 an empty one, subnet 4 none at all. */
function makeBurns(subnet1: readonly BurnPoint[] = SUBNET1_SERIES): BurnSeriesReader {
  const series = new Map<number, readonly BurnPoint[]>([
    [1, subnet1],
    [3, []],
  ]);
  return { burnSeries: (netuid) => series.get(netuid) };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}, burns = makeBurns()) {
  const tool = buildSubnetBurnHistoryTool({
    chain: makeChain(),
    burns,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[BURN_HISTORY_QUALIFIED_NAME] };
}

function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
  return handleMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: BURN_HISTORY_QUALIFIED_NAME, arguments: args } },
    [tool.definition],
    tool.handlers,
  );
}

function series(...burns: bigint[]): BurnPoint[] {
  return burns.map((burnRao, i) => ({ block: i + 1, burnRao }));
}

describe("analyzeBurnHistory", () => {
  it("computes exact statistics over an unordered series", () => {
    expect(analyzeBurnHistory(SUBNET1_SERIES)).toEqual({
      samples: 5,
      firstBlock: 10_000,
      latestBlock: 100_000,
      minBurnRao: "1000000000",
      maxBurnRao: "4000000000",
      medianBurnRao: "2000000000",
      latestBurnRao: "3000000000",
      movingAverage7dRao: "1750000000",
      movingAverage7dSamples: 4,
      latestVsAveragePercent: 171.42,
      spike: "elevated",
    });
  });

  it("returns nulls and unknown classification for an empty series", () => {
    expect(analyzeBurnHistory([])).toEqual({
      samples: 0,
      firstBlock: null,
      latestBlock: null,
      minBurnRao: null,
      maxBurnRao: null,
      medianBurnRao: null,
      latestBurnRao: null,
      movingAverage7dRao: null,
      movingAverage7dSamples: 0,
      latestVsAveragePercent: null,
      spike: "unknown",
    });
  });

  it("treats a single sample as its own average", () => {
    expect(analyzeBurnHistory([{ block: 5, burnRao: 42n }])).toMatchObject({
      samples: 1,
      firstBlock: 5,
      latestBlock: 5,
      minBurnRao: "42",
      maxBurnRao: "42",
      medianBurnRao: "42",
      movingAverage7dRao: "42",
      movingAverage7dSamples: 1,
      latestVsAveragePercent: 100,
      spike: "normal",
    });
  });

  it("floors the median of an even count and the moving average", () => {
    expect(analyzeBurnHistory(series(1n, 2n))).toMatchObject({ medianBurnRao: "1", movingAverage7dRao: "1" });
    expect(analyzeBurnHistory(series(9n, 1n, 5n, 3n))).toMatchObject({ medianBurnRao: "4", movingAverage7dRao: "4" });
  });

  it("excludes samples at or before the 7-day window start", () => {
    const latest = MOVING_AVERAGE_WINDOW_BLOCKS + 10;
    const analysis = analyzeBurnHistory([
      { block: 10, burnRao: 1_000n },
      { block: 11, burnRao: 10n },
      { block: latest, burnRao: 20n },
    ]);
    expect(analysis).toMatchObject({ movingAverage7dRao: "15", movingAverage7dSamples: 2, minBurnRao: "10" });
  });

  it.each([
    ["spike well above twice the average", series(1n, 1n, 1n, 7n), 350, "spike"],
    ["spike exactly at twice the average", series(0n, 2n), 200, "spike"],
    ["elevated exactly at 125%", series(3n, 5n), 125, "elevated"],
    ["normal just below 125%", series(76n, 124n), 124, "normal"],
    ["normal at the average", series(10n, 10n), 100, "normal"],
    ["normal just above 80%", series(119n, 81n), 81, "normal"],
    ["dip exactly at 80%", series(6n, 4n), 80, "dip"],
    ["dip after a collapse", series(100n, 0n), 0, "dip"],
  ])("classifies %s", (_label, points, percent, spike) => {
    expect(analyzeBurnHistory(points)).toMatchObject({ latestVsAveragePercent: percent, spike });
  });

  it("truncates the percentage toward zero", () => {
    expect(analyzeBurnHistory(series(4n, 2n)).latestVsAveragePercent).toBe(66.66);
  });

  it("reports a normal classification with no percentage when every windowed burn is zero", () => {
    expect(analyzeBurnHistory(series(0n, 0n))).toMatchObject({
      movingAverage7dRao: "0",
      latestVsAveragePercent: null,
      spike: "normal",
    });
  });

  it("stays exact for burns beyond the float-safe range", () => {
    const big = 2n ** 64n;
    const analysis = analyzeBurnHistory(series(big, big + 2n));
    expect(analysis.maxBurnRao).toBe("18446744073709551618");
    expect(analysis.movingAverage7dRao).toBe("18446744073709551617");
    expect(analysis.spike).toBe("normal");
  });

  it("does not mutate its input", () => {
    const points: BurnPoint[] = [
      { block: 2, burnRao: 1n },
      { block: 1, burnRao: 2n },
    ];
    analyzeBurnHistory(points);
    expect(points).toEqual([
      { block: 2, burnRao: 1n },
      { block: 1, burnRao: 2n },
    ]);
  });

  it("rejects duplicate blocks, invalid blocks and negative burns", () => {
    expect(() => analyzeBurnHistory([{ block: 1, burnRao: 1n }, { block: 1, burnRao: 2n }])).toThrow(
      /more than one sample at block 1/,
    );
    expect(() => analyzeBurnHistory([{ block: -1, burnRao: 1n }])).toThrow(RangeError);
    expect(() => analyzeBurnHistory([{ block: 1.5, burnRao: 1n }])).toThrow(/series\[0\]\.block/);
    expect(() => analyzeBurnHistory([{ block: 1, burnRao: -1n }])).toThrow(/series\[0\]\.burnRao/);
  });
});

describe("buildSubnetBurnHistory", () => {
  it("summarizes the burn history of a subnet", () => {
    expect(buildSubnetBurnHistory({ chain: makeChain(), burns: makeBurns() }, 1)).toEqual({
      network: "finney",
      headBlock: HEAD_BLOCK,
      netuid: 1,
      ...analyzeBurnHistory(SUBNET1_SERIES),
      latestBurnTao: "3",
      summary:
        "SN1 burn history at finney block #100000: latest 3 TAO at block #100000 " +
        "(171.42% of 7d average), classified elevated over 5 samples",
    });
  });

  it("reports an empty series without failing", () => {
    const history = buildSubnetBurnHistory({ chain: makeChain(), burns: makeBurns() }, 3);
    expect(history).toMatchObject({ netuid: 3, samples: 0, latestBurnTao: null, spike: "unknown" });
    expect(history.summary).toBe("SN3 burn history at finney block #100000: no samples");
  });

  it("omits the percentage from the summary when the average is zero", () => {
    const history = buildSubnetBurnHistory({ chain: makeChain(), burns: makeBurns(series(0n)) }, 1);
    expect(history.summary).toBe(
      "SN1 burn history at finney block #100000: latest 0 TAO at block #1, classified normal over 1 samples",
    );
  });

  it("throws for missing subnets, missing series and samples after the head block", () => {
    const deps = { chain: makeChain(), burns: makeBurns() };
    expect(() => buildSubnetBurnHistory(deps, 2)).toThrow("subnet 2 does not exist");
    expect(() => buildSubnetBurnHistory(deps, 4)).toThrow("no burn series for subnet 4");
    const future = makeBurns([{ block: HEAD_BLOCK + 1, burnRao: 1n }]);
    expect(() => buildSubnetBurnHistory({ chain: makeChain(), burns: future }, 1)).toThrow(
      /sample after head block 100000/,
    );
  });
});

describe("buildSubnetBurnHistoryTool", () => {
  it("registers sn0_subnet_burn_history with a closed schema", () => {
    const { tool } = setup();
    expect(BURN_HISTORY_QUALIFIED_NAME).toBe("sn0_subnet_burn_history");
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_burn_history");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.inputSchema).toMatchObject({
      type: "object",
      properties: { netuid: { type: "integer", minimum: 0, maximum: 65_535 } },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_burn_history"]);
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 1 });
    const second = call(tool, { netuid: 1 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({ netuid: 1, latestBurnRao: "3000000000", spike: "elevated" });
  });

  it.each([
    [{}, /netuid must be an integer/],
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: "1" }, /netuid must be an integer/],
    [{ netuid: 1.5 }, /netuid must be an integer/],
    [{ netuid: 1, submit: true }, /unknown argument "submit"; sn0_subnet_burn_history is read-only/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(error);
  });

  it("reports handler failures as tool errors", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 4 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_burn_history failed: no burn series for subnet 4",
    });
  });

  it("checks the guard as a non-mutating call before reading state", () => {
    let reads = 0;
    const burns: BurnSeriesReader = {
      burnSeries: (netuid) => {
        reads += 1;
        return makeBurns().burnSeries(netuid);
      },
    };
    const { handler } = setup({ allowedNetuids: [3] }, burns);
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call: netuid 1 is not in the allowed netuids/);
    expect(reads).toBe(0);
    expect(handler({ netuid: 3 })).toMatchObject({ netuid: 3 });
    expect(reads).toBe(1);
  });

  it("enforces the guard rate limit", () => {
    const { handler } = setup({ maxCallsPerMinute: 1 });
    handler({ netuid: 1 });
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call/);
  });
});
