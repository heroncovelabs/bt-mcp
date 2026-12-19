import { describe, expect, it } from "vitest";
import { handleMcpRequest, INTERNAL_ERROR, METHOD_NOT_FOUND } from "../src/rpc.js";
import {
  BLOCKS_PER_DAY,
  buildSubnetBurnRateSummaryTool,
  type BurnRecord,
  ROLLING_WINDOW_BLOCKS,
  SHORT_ROLLING_WINDOW_BLOCKS,
  SUBNET_BURN_RATE_SUMMARY_QUALIFIED_NAME,
  subnetBurnRateSummaryToolDefinition,
  summarizeSubnetBurnRate,
} from "../src/subnet_burn_rate_summary_tool.js";

/** Allow a test to write a burn as a plain number and still inject exact `bigint` rao. */
function token(burnRao: bigint | number): bigint {
  return typeof burnRao === "bigint" ? burnRao : BigInt(burnRao);
}

/** Build burn records from `[netuid, block, burnRao]` triples, in the given order. */
function rec(...triples: Array<[number, number, bigint | number]>): BurnRecord[] {
  return triples.map(([netuid, block, burnRao]) => ({ netuid, block, burnRao: token(burnRao) }));
}

/** Copy of a record list that is safe to compare with `toEqual` and to snapshot. */
function plain(records: readonly BurnRecord[]): Array<{ netuid: number; block: number; burnRao: string }> {
  return records.map(({ netuid, block, burnRao }) => ({ netuid, block, burnRao: burnRao.toString() }));
}

/** The summary's half-up rounding of `sum / count` to a whole number of rao. */
function halfUp(sum: bigint, count: bigint): bigint {
  return (2n * sum + count) / (2n * count);
}

/**
 * Four records on subnet 1, one every 10 blocks (10, 20, 30 and 40 rao), so
 * 100 rao over 30 blocks: 3 rao/block in total and 25 rao/block over all of
 * them. All of them fit in one day's window, so there is no previous window.
 */
const SUBNET1_RECORDS = rec(
  [1, 0, 10n],
  [1, 10, 20n],
  [1, 20, 30n],
  [1, 30, 40n],
);

/**
 * Mixed subnets, deliberately unordered, summarized with `windowBlocks: 10`:
 * - subnet 3: blocks 0 and 10, burns 100 then 200. The latest window (0, 10]
 *   holds only block 10, the previous window (-10, 0] only block 0: the
 *   average rises 100 -> 200, delta +100;
 * - subnet 1: blocks 0, 10, 20 and 30 (10, 20, 30, 40 rao). The latest window
 *   (20, 30] holds only block 30 (40), the previous (10, 20] only block 20
 *   (30): delta +10;
 * - subnet 10: a single record at block 100,000 (5,000 rao): no previous
 *   window, delta unknown;
 * - subnet 2: records at blocks 0 (100 rao) and 50 (300 rao), more than two
 *   windows apart: the latest window (40, 50] holds only block 50 and the
 *   previous (30, 40] is empty, so its delta is unknown even though its
 *   latest average (300) is the highest.
 */
const MIXED_RECORDS = rec(
  [3, 10, 200n],
  [1, 20, 30n],
  [10, 100_000, 5_000n],
  [2, 50, 300n],
  [1, 0, 10n],
  [3, 0, 100n],
  [2, 0, 100n],
  [1, 30, 40n],
  [1, 10, 20n],
);

/** Burns 1..9 rao on subnet 7 at consecutive blocks 0..8. */
const SERIES_RECORDS = rec(
  [7, 0, 1n],
  [7, 1, 2n],
  [7, 2, 3n],
  [7, 3, 4n],
  [7, 4, 5n],
  [7, 5, 6n],
  [7, 6, 7n],
  [7, 7, 8n],
  [7, 8, 9n],
);

describe("constants", () => {
  it("derives the rolling windows from Finney's 12 second block time", () => {
    expect(BLOCKS_PER_DAY).toBe(7_200);
    expect(ROLLING_WINDOW_BLOCKS).toBe(7_200);
    expect(SHORT_ROLLING_WINDOW_BLOCKS).toBe(300);
    expect(SUBNET_BURN_RATE_SUMMARY_QUALIFIED_NAME).toBe("sn0_subnet_burn_rate_summary");
  });
});

describe("summarizeSubnetBurnRate", () => {
  it("summarizes an unordered series with exact statistics", () => {
    const report = summarizeSubnetBurnRate(SUBNET1_RECORDS);

    expect(report).toEqual({
      windowBlocks: 7_200,
      shortWindowBlocks: 300,
      subnets: [
        {
          netuid: 1,
          sampleCount: 4,
          firstBlock: 0,
          latestBlock: 30,
          blockSpan: 30,
          totalBurnedRao: "100",
          burnedPerBlockRao: "3",
          rollingAverageRao: "25",
          rollingWindowSamples: 4,
          shortRollingAverageRao: "25",
          shortWindowSamples: 4,
          rollingAverageDeltaRao: null,
          rollingAverageChangePercent: null,
          // 25 rao/block * 7,200 blocks = 180,000 rao = 0.00018 TAO -> 0.000 at 3 decimals.
          rollingAverageTaoPerDay: 0,
        },
      ],
      totalRollingBurnRao: "100",
      accelerating: 0,
      decelerating: 0,
      unknownDelta: 1,
      fastestAccelerating: null,
      networkTotalBurnedRao: "100",
      networkBurnedPerBlockRao: "3",
      highestBurnRate: 1,
      summary:
        "Burn rate summary of 1 subnets over 7200-block windows: total burned 0.0000001 TAO, " +
        "0 accelerating, 0 decelerating, 1 unknown; no subnet accelerated",
    });
  });

  it("sorts subnet groups by ascending netuid regardless of record order", () => {
    const report = summarizeSubnetBurnRate(MIXED_RECORDS, { windowBlocks: 10 });
    expect(report.subnets.map((s) => s.netuid)).toEqual([1, 2, 3, 10]);
  });

  it("covers (latestBlock - windowBlocks, latestBlock] with the rolling average and the window before with the delta", () => {
    const subnet = summarizeSubnetBurnRate(SERIES_RECORDS, { windowBlocks: 2 }).subnets[0];

    expect(subnet).toMatchObject({
      latestBlock: 8,
      // Latest window (6, 8]: blocks 7 and 8 -> (8 + 9) / 2 = 8.5 -> 9 (half-up).
      rollingAverageRao: "9",
      rollingWindowSamples: 2,
      // Previous window (4, 6]: blocks 5 and 6 -> (6 + 7) / 2 = 6.5 -> 7 (half-up); delta 9 - 7.
      rollingAverageDeltaRao: "2",
    });
    // 9 / 7 = 128.571...% -> 128.57 (truncated).
    expect(subnet.rollingAverageChangePercent).toBe(128.57);
    // The 300-block short window covers every record: (1 + ... + 9) / 9 = 5.
    expect(subnet).toMatchObject({ shortRollingAverageRao: "5", shortWindowSamples: 9 });
  });

  it("rounds averages half-up when the count is even", () => {
    // Both records in one window: (1 + 2) / 2 = 1.5 -> 2.
    expect(summarizeSubnetBurnRate(rec([1, 0, 1n], [1, 1, 2n])).subnets[0].rollingAverageRao).toBe("2");
    // Four records: (1 + 1 + 2 + 2) / 4 = 1.5 -> 2.
    expect(
      summarizeSubnetBurnRate(rec([1, 0, 1n], [1, 1, 1n], [1, 2, 2n], [1, 3, 2n])).subnets[0].rollingAverageRao,
    ).toBe("2");
    // (0 + 1) / 2 = 0.5 -> 1.
    expect(summarizeSubnetBurnRate(rec([1, 0, 0n], [1, 1, 1n])).subnets[0].rollingAverageRao).toBe("1");
    // (0 + 0 + 1) / 3 = 0.333... -> 0.
    expect(
      summarizeSubnetBurnRate(rec([1, 0, 0n], [1, 1, 0n], [1, 2, 1n])).subnets[0].rollingAverageRao,
    ).toBe("0");
    // With a one-block window only block 1 counts: average 2, delta 2 - 1.
    expect(summarizeSubnetBurnRate(rec([1, 0, 1n], [1, 1, 2n]), { windowBlocks: 1 }).subnets[0]).toMatchObject({
      rollingAverageRao: "2",
      rollingWindowSamples: 1,
      rollingAverageDeltaRao: "1",
    });
  });

  it("reports null deltas and change percent when no record falls in the previous window", () => {
    // Records 100 blocks apart, 7,200-block windows: the previous window is empty.
    const report = summarizeSubnetBurnRate(rec([1, 0, 40n], [1, 100, 20n]));
    expect(report.subnets[0]).toMatchObject({
      rollingAverageRao: "30",
      rollingWindowSamples: 2,
      rollingAverageDeltaRao: null,
      rollingAverageChangePercent: null,
    });
    expect(report).toMatchObject({ accelerating: 0, decelerating: 0, unknownDelta: 1, fastestAccelerating: null });
  });

  it("reports a null change percent when the previous rolling average is zero", () => {
    // Latest window (7,200, 14,400] holds block 14,400 (10 rao); previous (0, 7,200] holds
    // block 7,200 (0 rao): the delta is +10 but a zero baseline has no percentage.
    const report = summarizeSubnetBurnRate(rec([1, 7_200, 0n], [1, 14_400, 10n]));
    expect(report.subnets[0]).toMatchObject({
      rollingAverageRao: "10",
      rollingWindowSamples: 1,
      rollingAverageDeltaRao: "10",
      rollingAverageChangePercent: null,
    });
    expect(report).toMatchObject({ accelerating: 1, decelerating: 0, unknownDelta: 0, fastestAccelerating: 1 });

    // A record exactly one window before the latest one still leaves the latest window alone.
    const boundary = summarizeSubnetBurnRate(rec([1, 0, 0n], [1, 7_200, 10n]));
    expect(boundary.subnets[0]).toMatchObject({
      rollingAverageRao: "10",
      rollingWindowSamples: 1,
      rollingAverageDeltaRao: "10",
      rollingAverageChangePercent: null,
    });
  });

  it("reports the short window over the last 300 blocks", () => {
    const report = summarizeSubnetBurnRate(
      rec([1, 0, 1n], [1, 10_000, 1n], [1, 10_300, 4n]),
    );
    // The 7,200-block window (3,100, 10,300] holds blocks 10,000 and 10,300: (1 + 4) / 2 = 2.5 -> 3.
    // The 300-block window (10,000, 10,300] holds only block 10,300 (block 10,000 is on its edge): 4.
    expect(report.subnets[0]).toMatchObject({
      sampleCount: 3,
      totalBurnedRao: "6",
      rollingWindowSamples: 2,
      rollingAverageRao: "3",
      rollingAverageDeltaRao: "2",
      rollingAverageChangePercent: 300,
      shortWindowSamples: 1,
      shortRollingAverageRao: "4",
    });
    // Burned per block over blocks 0..10,300: 6 / 10,300 = 0.00058 -> 0.
    expect(report.subnets[0].burnedPerBlockRao).toBe("0");
    expect(report.shortWindowBlocks).toBe(300);
  });

  it("narrows the short window when the latest records are close together", () => {
    // The short window (10,000 - 300, 10,000] = (9,700, 10,000] holds the last three records.
    const report = summarizeSubnetBurnRate(
      rec([1, 9_000, 1_000n], [1, 9_800, 2_000n], [1, 9_900, 4_000n], [1, 10_000, 6_000n]),
    );
    expect(report.subnets[0]).toMatchObject({
      rollingWindowSamples: 4,
      // (1,000 + 2,000 + 4,000 + 6,000) / 4 = 3,250.
      rollingAverageRao: "3250",
      // (2,000 + 4,000 + 6,000) / 3 = 4,000.
      shortWindowSamples: 3,
      shortRollingAverageRao: "4000",
    });
    // All four records fall in one 7,200-block window, so there is no previous window.
    expect(report.subnets[0].rollingAverageDeltaRao).toBeNull();
  });

  it("treats the window boundary as exclusive on the left and inclusive on the right", () => {
    const atBoundary = summarizeSubnetBurnRate(rec([1, 100, 10n], [1, 200, 30n]), { windowBlocks: 100 });
    // (100, 200] excludes the record at block 100; (0, 100] holds only that record.
    expect(atBoundary.subnets[0]).toMatchObject({
      rollingAverageRao: "30",
      rollingWindowSamples: 1,
      rollingAverageDeltaRao: "20",
      rollingAverageChangePercent: 300,
    });
    const justInside = summarizeSubnetBurnRate(rec([1, 101, 10n], [1, 200, 30n]), { windowBlocks: 100 });
    // Both records fall in (100, 200]: average 20; the previous window (0, 100] is empty.
    expect(justInside.subnets[0]).toMatchObject({
      rollingAverageRao: "20",
      rollingWindowSamples: 2,
      rollingAverageDeltaRao: null,
    });
  });

  it("puts the latest block inside the latest window and the window start outside it", () => {
    // One window wide: the latest window (0, 10] holds block 10 and the previous window (-10, 0] holds block 0.
    const oneWindow = summarizeSubnetBurnRate(rec([1, 0, 40n], [1, 10, 20n]), { windowBlocks: 10 });
    expect(oneWindow.subnets[0]).toMatchObject({
      rollingAverageRao: "20",
      rollingWindowSamples: 1,
      rollingAverageDeltaRao: "-20",
      rollingAverageChangePercent: 50,
    });
    // Two windows wide: (10 - 20, 10] = (-10, 10] holds both records and there is no previous window.
    const twoWindows = summarizeSubnetBurnRate(rec([1, 0, 40n], [1, 10, 20n]), { windowBlocks: 20 });
    expect(twoWindows.subnets[0]).toMatchObject({
      rollingAverageRao: "30",
      rollingWindowSamples: 2,
      rollingAverageDeltaRao: null,
    });
  });

  it("handles a single record as its own average with no delta", () => {
    const report = summarizeSubnetBurnRate(rec([5, 42, 7n]));
    expect(report.subnets).toEqual([
      {
        netuid: 5,
        sampleCount: 1,
        firstBlock: 42,
        latestBlock: 42,
        blockSpan: 0,
        totalBurnedRao: "7",
        burnedPerBlockRao: "7",
        rollingAverageRao: "7",
        rollingWindowSamples: 1,
        shortRollingAverageRao: "7",
        shortWindowSamples: 1,
        rollingAverageDeltaRao: null,
        rollingAverageChangePercent: null,
        // 7 rao/block * 7,200 = 50,400 rao = 0.0000504 TAO -> 0.000 at 3 decimals.
        rollingAverageTaoPerDay: 0,
      },
    ]);
    expect(report).toMatchObject({
      totalRollingBurnRao: "7",
      networkTotalBurnedRao: "7",
      networkBurnedPerBlockRao: "7",
      highestBurnRate: 5,
      fastestAccelerating: null,
    });
  });

  it("returns an empty report for no records", () => {
    expect(summarizeSubnetBurnRate([])).toEqual({
      windowBlocks: 7_200,
      shortWindowBlocks: 300,
      subnets: [],
      totalRollingBurnRao: "0",
      networkTotalBurnedRao: "0",
      accelerating: 0,
      decelerating: 0,
      unknownDelta: 0,
      fastestAccelerating: null,
      networkBurnedPerBlockRao: null,
      highestBurnRate: null,
      summary:
        "Burn rate summary of 0 subnets over 7200-block windows: total burned 0 TAO, " +
        "0 accelerating, 0 decelerating, 0 unknown; no subnet accelerated",
    });
  });

  it("counts accelerating, decelerating and unknown subnets and names the fastest accelerator", () => {
    const report = summarizeSubnetBurnRate(MIXED_RECORDS, { windowBlocks: 10 });
    const [sn1, sn2, sn3, sn10] = report.subnets;

    // Subnet 1: previous window (10, 20] holds block 20 (30 rao); latest (20, 30] holds block 30 (40 rao).
    expect(sn1).toMatchObject({
      sampleCount: 4,
      firstBlock: 0,
      latestBlock: 30,
      blockSpan: 30,
      totalBurnedRao: "100",
      burnedPerBlockRao: "3",
      rollingAverageRao: "40",
      rollingWindowSamples: 1,
      rollingAverageDeltaRao: "10",
      rollingAverageChangePercent: 133.33,
      shortRollingAverageRao: "25",
      shortWindowSamples: 4,
    });
    // Subnet 2: latest window (40, 50] holds block 50 (300 rao); previous (30, 40] is empty.
    expect(sn2).toMatchObject({
      sampleCount: 2,
      totalBurnedRao: "400",
      burnedPerBlockRao: "8",
      rollingAverageRao: "300",
      rollingWindowSamples: 1,
      rollingAverageDeltaRao: null,
      rollingAverageChangePercent: null,
      shortWindowSamples: 2,
      shortRollingAverageRao: "200",
    });
    // Subnet 3: previous window (-10, 0] holds block 0 (100 rao); latest (0, 10] holds block 10 (200 rao).
    expect(sn3).toMatchObject({
      sampleCount: 2,
      firstBlock: 0,
      latestBlock: 10,
      blockSpan: 10,
      totalBurnedRao: "300",
      burnedPerBlockRao: "30",
      rollingAverageRao: "200",
      rollingWindowSamples: 1,
      rollingAverageDeltaRao: "100",
      rollingAverageChangePercent: 200,
    });
    // Subnet 10: a single record has no previous window.
    expect(sn10).toMatchObject({
      sampleCount: 1,
      totalBurnedRao: "5000",
      burnedPerBlockRao: "5000",
      rollingAverageRao: "5000",
      rollingAverageDeltaRao: null,
      shortWindowSamples: 1,
      shortRollingAverageRao: "5000",
    });

    expect(report).toMatchObject({
      accelerating: 2,
      decelerating: 0,
      unknownDelta: 2,
      fastestAccelerating: 3,
      // Sum of the latest window of every subnet: 40 + 300 + 200 + 5000.
      totalRollingBurnRao: "5540",
      networkTotalBurnedRao: "5800",
      // Network span runs from block 0 to block 100,000: 5800 / 100,000 = 0.058 -> 0.
      networkBurnedPerBlockRao: "0",
      highestBurnRate: 10,
    });
  });

  it("reports decelerating subnets with a negative delta and a signed TAO summary", () => {
    // Blocks 0 (30), 50 (100) and 150 (40) with a 60-block window: latest (90, 150] = 40,
    // previous (30, 90] = 100, delta -60, 40% of the previous average.
    const report = summarizeSubnetBurnRate(
      rec([2, 0, 30n], [2, 50, 100n], [2, 150, 40n]),
      { windowBlocks: 60 },
    );
    expect(report.subnets[0]).toMatchObject({
      rollingAverageRao: "40",
      rollingWindowSamples: 1,
      rollingAverageDeltaRao: "-60",
      rollingAverageChangePercent: 40,
      // 40 + 100 + 30 = 170 over a span of 150 blocks: 1.133 -> 1.
      totalBurnedRao: "170",
      burnedPerBlockRao: "1",
    });
    // The short window (150 - 300, 150] holds all three records: (30 + 100 + 40) / 3 = 56.67 -> 57.
    expect(report.subnets[0]).toMatchObject({ shortWindowSamples: 3, shortRollingAverageRao: "57" });
    expect(report).toMatchObject({
      accelerating: 0,
      decelerating: 1,
      unknownDelta: 0,
      fastestAccelerating: 2,
      totalRollingBurnRao: "40",
      networkTotalBurnedRao: "170",
      networkBurnedPerBlockRao: "1",
    });
    // The summary names the subnet with the largest (least negative) delta, signed `-` once.
    expect(report.summary).toBe(
      "Burn rate summary of 1 subnets over 60-block windows: total burned 0.00000017 TAO, " +
        "0 accelerating, 1 decelerating, 0 unknown; fastest accelerating SN2 (-60 rao/block)",
    );
    expect(report.summary).not.toContain("+-");
    expect(report.summary).not.toContain("--");
  });

  it("says no subnet accelerated when every delta is zero", () => {
    const report = summarizeSubnetBurnRate(rec([1, 0, 10n], [1, 10, 10n]), { windowBlocks: 10 });
    expect(report.subnets[0]).toMatchObject({ rollingAverageDeltaRao: "0", rollingAverageChangePercent: 100 });
    expect(report).toMatchObject({ accelerating: 0, decelerating: 0, unknownDelta: 0, fastestAccelerating: null });
    expect(report.summary).toBe(
      "Burn rate summary of 1 subnets over 10-block windows: total burned 0.00000002 TAO, " +
        "0 accelerating, 0 decelerating, 0 unknown; no subnet accelerated",
    );
  });

  it("truncates the change percentage to two decimals", () => {
    // Previous window 30, latest window 20: 20 / 30 = 66.666...% -> 66.66 (truncated, not rounded).
    const falling = summarizeSubnetBurnRate(rec([1, 0, 30n], [1, 10, 20n]), { windowBlocks: 10 });
    expect(falling.subnets[0]).toMatchObject({
      rollingAverageRao: "20",
      rollingAverageDeltaRao: "-10",
      rollingAverageChangePercent: 66.66,
    });
    expect(falling).toMatchObject({ decelerating: 1, accelerating: 0, fastestAccelerating: 1 });

    // 20 / 30 for a rising pair as well: 133.333...% -> 133.33.
    const rising = summarizeSubnetBurnRate(rec([1, 0, 30n], [1, 10, 40n]), { windowBlocks: 10 });
    expect(rising.subnets[0]).toMatchObject({ rollingAverageDeltaRao: "10", rollingAverageChangePercent: 133.33 });
  });

  it("breaks fastest-accelerating ties by ascending netuid", () => {
    const report = summarizeSubnetBurnRate(
      rec(
        [12, 0, 10n], [12, 10, 30n],
        [4, 0, 10n], [4, 10, 30n],
        [9, 0, 10n], [9, 10, 30n],
      ),
      { windowBlocks: 10 },
    );
    // Each subnet: previous window holds block 0 (10 rao), latest holds block 10 (30 rao); delta +20.
    expect(report.subnets.map((s) => s.netuid)).toEqual([4, 9, 12]);
    expect(report.subnets.map((s) => s.rollingAverageDeltaRao)).toEqual(["20", "20", "20"]);
    expect(report).toMatchObject({ accelerating: 3, unknownDelta: 0, fastestAccelerating: 4 });
    expect(report.summary).toBe(
      "Burn rate summary of 3 subnets over 10-block windows: total burned 0.00000012 TAO, " +
        "3 accelerating, 0 decelerating, 0 unknown; fastest accelerating SN4 (+20 rao/block)",
    );
  });

  it("picks the highest rolling burn rate, breaking ties by ascending netuid", () => {
    const report = summarizeSubnetBurnRate(rec([3, 0, 500n], [20, 0, 500n], [5, 0, 100n], [7, 0, 499n]));
    expect(report.highestBurnRate).toBe(3);
    expect(summarizeSubnetBurnRate(rec([3, 0, 100n], [20, 0, 500n], [5, 0, 499n])).highestBurnRate).toBe(20);
  });

  it("compares the highest burn rate over the latest windowBlocks only", () => {
    const report = summarizeSubnetBurnRate(
      rec(
        // Subnet 1 fell a long way: its latest window (9,000, 10,000] holds only the 10 rao record.
        [1, 0, 1_000_000n],
        [1, 10_000, 10n],
        // Subnet 2 is steady at 50 in its latest window.
        [2, 10_000, 50n],
      ),
      { windowBlocks: 1_000 },
    );
    expect(report.subnets[0]).toMatchObject({ rollingAverageRao: "10", rollingWindowSamples: 1 });
    expect(report.subnets[1]).toMatchObject({ rollingAverageRao: "50", rollingWindowSamples: 1 });
    expect(report.highestBurnRate).toBe(2);
  });

  it("stays exact for burns beyond the float-safe range", () => {
    const big = 2n ** 64n;
    const report = summarizeSubnetBurnRate(
      rec([1, 0, big], [1, 10, big + 2n], [1, 20, big + 2n], [1, 30, big + 2n]),
      { windowBlocks: 20 },
    );
    const subnet = report.subnets[0];
    expect(subnet.sampleCount).toBe(4);
    expect(subnet.blockSpan).toBe(30);
    // Total: 4 * 2^64 + 6.
    expect(subnet.totalBurnedRao).toBe("73786976294838206470");
    // 73786976294838206470 / 30 = 2459565876494606882.33... -> 2459565876494606882.
    expect(subnet.burnedPerBlockRao).toBe("2459565876494606882");
    // Latest window (10, 30] holds blocks 20 and 30: both 2^64 + 2.
    expect(subnet.rollingAverageRao).toBe("18446744073709551618");
    expect(subnet.rollingWindowSamples).toBe(2);
    // Previous window (-10, 10] holds blocks 0 and 10: 2^64 and 2^64 + 2 average to 2^64 + 1.
    expect(subnet.rollingAverageDeltaRao).toBe("1");
    expect(subnet.rollingAverageChangePercent).toBe(100);
    expect(subnet.shortRollingAverageRao).toBe("18446744073709551618");
    // All records sit inside the short window (30 - 300, 30].
    expect(subnet.shortWindowSamples).toBe(4);
    expect(report.totalRollingBurnRao).toBe("36893488147419103236");
    expect(report.networkTotalBurnedRao).toBe("73786976294838206470");
    // The decimal string round-trips exactly, which a float would not.
    expect(BigInt(subnet.totalBurnedRao)).toBe(4n * big + 6n);
  });

  it("normalizes a zero rolling average to a non-negative zero", () => {
    const subnet = summarizeSubnetBurnRate(rec([1, 0, 0n], [1, 10, 0n])).subnets[0];
    expect(subnet).toMatchObject({
      totalBurnedRao: "0",
      burnedPerBlockRao: "0",
      rollingAverageRao: "0",
      rollingAverageTaoPerDay: 0,
      rollingAverageChangePercent: null,
    });
    expect(Object.is(subnet.rollingAverageTaoPerDay, -0)).toBe(false);
  });

  it("converts the rolling average to TAO per day, rounded half-up to 3 decimals", () => {
    const taoPerDay = (burnRao: bigint): number =>
      summarizeSubnetBurnRate([{ netuid: 1, block: 0, burnRao }]).subnets[0].rollingAverageTaoPerDay;
    // rao/block * 7,200 / 1e9 = TAO/day; 1 TAO/block -> 7,200 TAO/day.
    expect(taoPerDay(1_000_000_000n)).toBe(7_200);
    // 1 rao/block -> 7,200 rao/day = 0.0000072 TAO -> 0.000.
    expect(taoPerDay(1n)).toBe(0);
    // A zero average stays exactly zero, never -0.
    expect(taoPerDay(0n)).toBe(0);
    expect(Object.is(taoPerDay(0n), -0)).toBe(false);
    // 694,375 rao/block -> 4.9995 TAO/day, exactly on the half-way point between 4.999 and 5: rounds up.
    expect(taoPerDay(694_375n)).toBe(5);
    // One rao below: 694,374 -> 4.9994928 -> 4.999.
    expect(taoPerDay(694_374n)).toBe(4.999);
    // 69,375 rao/block -> 0.4995 TAO/day: the half-way point between 0.499 and 0.5 rounds up.
    expect(taoPerDay(69_375n)).toBe(0.5);
    // One rao below: 69,374 -> 0.4994928 -> 0.499.
    expect(taoPerDay(69_374n)).toBe(0.499);
    // 69,444 rao/block -> 0.4999968 -> 0.5; 5,000,000 rao/block -> 36 TAO/day.
    expect(taoPerDay(69_444n)).toBe(0.5);
    expect(taoPerDay(5_000_000n)).toBe(36);
  });

  it("uses a custom windowBlocks for both the rolling average and its delta", () => {
    const report = summarizeSubnetBurnRate(SERIES_RECORDS, { windowBlocks: 3 });
    // Latest window (5, 8]: blocks 6, 7, 8 -> (7 + 8 + 9) / 3 = 8.
    // Previous window (2, 5]: blocks 3, 4, 5 -> (4 + 5 + 6) / 3 = 5.
    expect(report).toMatchObject({ windowBlocks: 3, shortWindowBlocks: 300 });
    expect(report.subnets[0]).toMatchObject({
      rollingAverageRao: "8",
      rollingWindowSamples: 3,
      rollingAverageDeltaRao: "3",
      rollingAverageChangePercent: 160,
    });
  });

  it("sums the latest window burns of every subnet into totalRollingBurnRao", () => {
    const report = summarizeSubnetBurnRate(rec([1, 0, 10n], [1, 100, 20n], [1, 200, 30n], [2, 0, 7n], [2, 50, 8n]), {
      windowBlocks: 100,
    });
    // Subnet 1: window (100, 200] holds block 200 only -> 30; blocks 0 and 100 sit on or before the edge.
    expect(report.subnets[0]).toMatchObject({
      rollingWindowSamples: 1,
      rollingAverageRao: "30",
      rollingAverageDeltaRao: "10",
      rollingAverageChangePercent: 150,
    });
    // Subnet 2: window (-50, 50] holds blocks 0 and 50: (7 + 8) / 2 = 7.5 -> 8, with no previous window.
    expect(report.subnets[1]).toMatchObject({
      rollingWindowSamples: 2,
      rollingAverageRao: "8",
      rollingAverageDeltaRao: null,
    });
    // Sum of the latest window of every subnet: 30 + 7 + 8 = 45.
    expect(report.totalRollingBurnRao).toBe("45");
    expect(report.networkTotalBurnedRao).toBe("75");
    // Network span block 0..200: 75 rao over 200 blocks = 0.375 rao/block -> 0.
    expect(report.networkBurnedPerBlockRao).toBe("0");
    expect(report).toMatchObject({ accelerating: 1, decelerating: 0, unknownDelta: 1, fastestAccelerating: 1 });
  });

  it("divides by one block when records from several subnets share the only block", () => {
    const report = summarizeSubnetBurnRate(rec([1, 5, 10n], [2, 5, 20n]));
    expect(report.subnets.map((s) => s.burnedPerBlockRao)).toEqual(["10", "20"]);
    // The network span is block 5..5, so the 30 rao total is its own per-block rate.
    expect(report.networkTotalBurnedRao).toBe("30");
    expect(report.networkBurnedPerBlockRao).toBe("30");
    expect(report.highestBurnRate).toBe(2);
  });

  it("computes a single-record network per-block rate at its own block", () => {
    const report = summarizeSubnetBurnRate(rec([1, 5, 10n]));
    expect(report.networkBurnedPerBlockRao).toBe("10");
  });

  it("rounds the network per-block rate half-up", () => {
    // 5 rao over a span of 2 blocks -> 2.5 -> 3.
    const report = summarizeSubnetBurnRate(rec([1, 0, 2n], [1, 2, 3n]));
    expect(report.networkBurnedPerBlockRao).toBe("3");
    expect(report.subnets[0].burnedPerBlockRao).toBe("3");
  });

  it("is deterministic and independent of record order", () => {
    const forwards = summarizeSubnetBurnRate(MIXED_RECORDS, { windowBlocks: 10 });
    const backwards = summarizeSubnetBurnRate([...MIXED_RECORDS].reverse(), { windowBlocks: 10 });
    expect(backwards).toEqual(forwards);
    expect(summarizeSubnetBurnRate(MIXED_RECORDS, { windowBlocks: 10 })).toEqual(forwards);
    expect(JSON.stringify(backwards)).toBe(JSON.stringify(forwards));
  });

  it("does not mutate its input", () => {
    const records: BurnRecord[] = [
      { netuid: 2, block: 10, burnRao: 5n },
      { netuid: 1, block: 20, burnRao: 6n },
      { netuid: 2, block: 1, burnRao: 7n },
    ];
    const before = plain(records);
    summarizeSubnetBurnRate(records, { windowBlocks: 10 });
    expect(records).toEqual([
      { netuid: 2, block: 10, burnRao: 5n },
      { netuid: 1, block: 20, burnRao: 6n },
      { netuid: 2, block: 1, burnRao: 7n },
    ]);
    expect(plain(records)).toEqual(before);
  });

  it("produces a JSON-serializable report with no bigint values", () => {
    const report = summarizeSubnetBurnRate(MIXED_RECORDS, { windowBlocks: 10 });
    expect(() => JSON.stringify(report)).not.toThrow();
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });

  it("formats the one-line summary with the accelerating subnet and its delta", () => {
    const summary = summarizeSubnetBurnRate(MIXED_RECORDS, { windowBlocks: 10 }).summary;
    // Fastest accelerator SN3: delta +100 rao/block.
    expect(summary).toBe(
      "Burn rate summary of 4 subnets over 10-block windows: total burned 0.0000058 TAO, " +
        "2 accelerating, 0 decelerating, 2 unknown; fastest accelerating SN3 (+100 rao/block)",
    );
  });

  it("formats the network total in TAO with trailing zeros removed", () => {
    const report = summarizeSubnetBurnRate(rec([1, 0, 1_500_000_000n], [1, 1, 500_000_000n]));
    expect(report.networkTotalBurnedRao).toBe("2000000000");
    expect(report.summary).toContain("total burned 2 TAO");
  });

  describe("input validation", () => {
    it("rejects a non-object record", () => {
      expect(() => summarizeSubnetBurnRate([null as unknown as BurnRecord])).toThrow(
        "records[0] must be a burn record object",
      );
      expect(() => summarizeSubnetBurnRate([42 as unknown as BurnRecord])).toThrow(TypeError);
      expect(() => summarizeSubnetBurnRate([[] as unknown as BurnRecord])).toThrow(TypeError);
    });

    it("rejects out-of-range and non-integer netuids", () => {
      expect(() => summarizeSubnetBurnRate(rec([-1, 0, 1n]))).toThrow(
        "records[0].netuid must be an integer between 0 and 65535, got -1",
      );
      expect(() => summarizeSubnetBurnRate(rec([65_536, 0, 1n]))).toThrow(/netuid must be an integer/);
      expect(() => summarizeSubnetBurnRate(rec([1.5, 0, 1n]))).toThrow(RangeError);
      expect(() => summarizeSubnetBurnRate(rec(["1" as unknown as number, 0, 1n]))).toThrow(RangeError);
    });

    it("accepts the boundary netuids 0 and 65535", () => {
      const report = summarizeSubnetBurnRate(rec([0, 0, 1n], [65_535, 0, 2n]));
      expect(report.subnets.map((s) => s.netuid)).toEqual([0, 65_535]);
    });

    it("rejects negative and non-integer blocks", () => {
      expect(() => summarizeSubnetBurnRate(rec([1, -1, 1n]))).toThrow(
        "records[0].block must be a non-negative integer, got -1",
      );
      expect(() => summarizeSubnetBurnRate(rec([1, 1.5, 1n]))).toThrow(/records\[0\]\.block/);
      expect(() => summarizeSubnetBurnRate(rec([1, Number.NaN, 1n]))).toThrow(RangeError);
    });

    it("rejects negative and non-bigint burn amounts", () => {
      expect(() => summarizeSubnetBurnRate(rec([1, 0, -1n]))).toThrow(
        "records[0].burnRao must be a non-negative bigint rao amount, got -1",
      );
      expect(() => summarizeSubnetBurnRate([{ netuid: 1, block: 0, burnRao: 5 as unknown as bigint }])).toThrow(
        /records\[0\]\.burnRao must be a non-negative bigint rao amount, got 5/,
      );
      expect(() => summarizeSubnetBurnRate([{ netuid: 1, block: 0, burnRao: "5" as unknown as bigint }])).toThrow(
        /records\[0\]\.burnRao must be a non-negative bigint rao amount/,
      );
    });

    it("accepts a zero burn", () => {
      expect(summarizeSubnetBurnRate(rec([1, 0, 0n])).subnets[0].totalBurnedRao).toBe("0");
    });

    it("rejects two records of one subnet at the same block", () => {
      expect(() => summarizeSubnetBurnRate(rec([1, 7, 1n], [1, 7, 2n]))).toThrow(
        "subnet 1 has more than one burn record at block 7",
      );
      // The same block on different subnets is fine.
      expect(() => summarizeSubnetBurnRate(rec([1, 7, 1n], [2, 7, 2n]))).not.toThrow();
    });

    it("rejects invalid window sizes", () => {
      expect(() => summarizeSubnetBurnRate([], { windowBlocks: 0 })).toThrow(
        "windowBlocks must be a positive integer, got 0",
      );
      expect(() => summarizeSubnetBurnRate([], { windowBlocks: -5 })).toThrow(RangeError);
      expect(() => summarizeSubnetBurnRate([], { windowBlocks: 1.5 })).toThrow(RangeError);
      expect(() => summarizeSubnetBurnRate([], { windowBlocks: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    });

    it("rejects a non-array records argument", () => {
      expect(() => summarizeSubnetBurnRate(undefined as unknown as BurnRecord[])).toThrow(
        "summarizeSubnetBurnRate: records must be an array",
      );
      expect(() => summarizeSubnetBurnRate({} as unknown as BurnRecord[])).toThrow(TypeError);
    });

    it("reports the record index in the error message", () => {
      expect(() => summarizeSubnetBurnRate(rec([1, 0, 1n], [1, 1, 1n], [2, -3, 1n]))).toThrow(
        "records[2].block must be a non-negative integer, got -3",
      );
    });
  });
});

describe("subnetBurnRateSummaryToolDefinition", () => {
  it("registers sn0_subnet_burn_rate_summary with a closed records schema", () => {
    const def = subnetBurnRateSummaryToolDefinition();
    expect(def.name).toBe("subnet_burn_rate_summary");
    expect(def.qualifiedName).toBe("sn0_subnet_burn_rate_summary");
    expect(def.subnetUid).toBe(0);
    expect(def.inputSchema).toMatchObject({
      type: "object",
      properties: {
        records: {
          type: "array",
          items: {
            type: "object",
            properties: {
              netuid: { type: "integer", minimum: 0, maximum: 65_535 },
              block: { type: "integer", minimum: 0 },
              burnRao: { type: "integer", minimum: 0 },
            },
            required: ["netuid", "block", "burnRao"],
            additionalProperties: false,
          },
        },
        windowBlocks: { type: "integer", minimum: 1 },
      },
      required: ["records"],
      additionalProperties: false,
    });
    expect(def.description).toMatch(/read-only/i);
  });

  it("is deterministic across calls", () => {
    expect(subnetBurnRateSummaryToolDefinition()).toEqual(subnetBurnRateSummaryToolDefinition());
  });

  it("drops the records argument when the records come from an injected source", () => {
    const def = subnetBurnRateSummaryToolDefinition(true);
    expect(def.qualifiedName).toBe("sn0_subnet_burn_rate_summary");
    expect(def.inputSchema).toEqual({
      type: "object",
      properties: { windowBlocks: { type: "integer", minimum: 1, description: expect.any(String) } },
      required: [],
      additionalProperties: false,
    });
  });
});

describe("buildSubnetBurnRateSummaryTool", () => {
  function setup() {
    const tool = buildSubnetBurnRateSummaryTool();
    return { tool, handler: tool.handlers[SUBNET_BURN_RATE_SUMMARY_QUALIFIED_NAME] };
  }

  function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
    return handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: SUBNET_BURN_RATE_SUMMARY_QUALIFIED_NAME, arguments: args },
      },
      [tool.definition],
      tool.handlers,
    );
  }

  it("exposes exactly one handler under the qualified name", () => {
    const { tool } = setup();
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_burn_rate_summary");
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_burn_rate_summary"]);
  });

  it("returns the summary for valid records", () => {
    const { handler } = setup();
    expect(handler({ records: MIXED_RECORDS })).toEqual(summarizeSubnetBurnRate(MIXED_RECORDS));
    expect(handler({ records: SUBNET1_RECORDS, windowBlocks: 10 })).toEqual(
      summarizeSubnetBurnRate(SUBNET1_RECORDS, { windowBlocks: 10 }),
    );
  });

  it("defaults windowBlocks to one day when omitted or undefined", () => {
    const { handler } = setup();
    expect(handler({ records: SUBNET1_RECORDS })).toMatchObject({ windowBlocks: ROLLING_WINDOW_BLOCKS });
    expect(handler({ records: SUBNET1_RECORDS, windowBlocks: undefined })).toMatchObject({
      windowBlocks: ROLLING_WINDOW_BLOCKS,
    });
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const { tool } = setup();
    const first = call(tool, { records: MIXED_RECORDS, windowBlocks: 10 });
    const second = call(tool, { records: MIXED_RECORDS, windowBlocks: 10 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toEqual(summarizeSubnetBurnRate(MIXED_RECORDS, { windowBlocks: 10 }));
    expect(JSON.parse(text)).toMatchObject({ highestBurnRate: 10, fastestAccelerating: 3 });
  });

  it("accepts a windowBlocks override passed through the tool", () => {
    const { tool } = setup();
    const response = call(tool, { records: SERIES_RECORDS, windowBlocks: 2 });
    const text = (response.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toEqual(summarizeSubnetBurnRate(SERIES_RECORDS, { windowBlocks: 2 }));
    expect(JSON.parse(text).subnets[0]).toMatchObject({ rollingAverageRao: "9", rollingAverageDeltaRao: "2" });
  });

  it("returns the summary for an empty record list", () => {
    const { handler } = setup();
    expect(handler({ records: [] })).toEqual(summarizeSubnetBurnRate([]));
  });

  it.each([
    [{}, /records must be an array/],
    [{ records: "nope" }, /records must be an array/],
    [{ records: null }, /records must be an array/],
    [{ records: [], windowBlocks: 0 }, /windowBlocks must be a positive integer, got 0/],
    [{ records: [], windowBlocks: -1 }, /windowBlocks must be a positive integer/],
    [{ records: [], windowBlocks: 2.5 }, /windowBlocks must be a positive integer/],
    [{ records: [], windowBlocks: "10" }, /windowBlocks must be a positive integer, got string/],
    [{ records: [{ netuid: 1, block: 0, burnRao: "5" }] }, /records\[0\]\.burnRao must be a non-negative bigint/],
    [{ records: [], submit: true }, /unknown argument "submit"; sn0_subnet_burn_rate_summary is read-only/],
    [{ records: [], limit: 5 }, /unknown argument "limit"; sn0_subnet_burn_rate_summary is read-only/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler({ ...args })).toThrow(error as RegExp);
  });

  it("rejects every unknown argument before touching the records", () => {
    const { handler } = setup();
    // Even a malformed records value is not inspected when an unknown argument is present.
    expect(() => handler({ records: [null], sign: true })).toThrow(
      'unknown argument "sign"; sn0_subnet_burn_rate_summary is read-only',
    );
  });

  it("reports handler failures as tool errors", () => {
    const { tool } = setup();
    expect(
      call(tool, {
        records: [
          { netuid: 1, block: 5, burnRao: 1n },
          { netuid: 1, block: 5, burnRao: 2n },
        ],
      }).error,
    ).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_burn_rate_summary failed: subnet 1 has more than one burn record at block 5",
    });
    expect(call(tool, { records: [] }).error).toBeUndefined();
    expect(call(tool, {}).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_burn_rate_summary failed: records must be an array of burn records",
    });
  });

  it("is discoverable through tools/list", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      [tool.definition],
      tool.handlers,
    );
    expect(response.result).toEqual({
      tools: [
        {
          name: "sn0_subnet_burn_rate_summary",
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

  it("does not mutate the record objects passed through the handler", () => {
    const { handler } = setup();
    const records: BurnRecord[] = [
      { netuid: 3, block: 20, burnRao: 30n },
      { netuid: 1, block: 10, burnRao: 20n },
    ];
    handler({ records });
    expect(records).toEqual([
      { netuid: 3, block: 20, burnRao: 30n },
      { netuid: 1, block: 10, burnRao: 20n },
    ]);
  });

  it("builds independent tool instances", () => {
    const first = buildSubnetBurnRateSummaryTool();
    const second = buildSubnetBurnRateSummaryTool();
    expect(first.definition).toEqual(second.definition);
    expect(first.handlers).not.toBe(second.handlers);
    expect(first.handlers["sn0_subnet_burn_rate_summary"]).not.toBe(second.handlers["sn0_subnet_burn_rate_summary"]);
  });

  it("takes records from an injected source when one is supplied", () => {
    let reads = 0;
    const tool = buildSubnetBurnRateSummaryTool({
      records: {
        burnRecords: () => {
          reads += 1;
          return MIXED_RECORDS;
        },
      },
    });
    const handler = tool.handlers[SUBNET_BURN_RATE_SUMMARY_QUALIFIED_NAME];

    // The published schema no longer offers a records argument.
    expect(tool.definition.inputSchema).toMatchObject({ required: [], additionalProperties: false });
    expect(tool.definition.inputSchema.properties).not.toHaveProperty("records");

    expect(handler({ windowBlocks: 10 })).toEqual(summarizeSubnetBurnRate(MIXED_RECORDS, { windowBlocks: 10 }));
    expect(handler({})).toEqual(summarizeSubnetBurnRate(MIXED_RECORDS));
    expect(reads).toBe(2);

    // Supplying records as an argument is now an unknown argument, rejected before the source is read.
    expect(() => handler({ records: [] })).toThrow(
      'unknown argument "records"; sn0_subnet_burn_rate_summary is read-only',
    );
    expect(reads).toBe(2);

    // Invalid values coming from the source are still validated like injected records.
    const bad = buildSubnetBurnRateSummaryTool({ records: { burnRecords: () => rec([1, -1, 1n]) } });
    expect(() => bad.handlers[SUBNET_BURN_RATE_SUMMARY_QUALIFIED_NAME]({})).toThrow(/records\[0\]\.block/);
  });
});

describe("performance and scale", () => {
  it("summarizes many records and subnets deterministically", () => {
    const records: BurnRecord[] = [];
    for (let netuid = 0; netuid < 200; netuid++) {
      for (let i = 0; i < 50; i++) {
        records.push({ netuid, block: i * 500, burnRao: BigInt(netuid + 1) * BigInt(i + 1) * 1_000_000n });
      }
    }
    const first = summarizeSubnetBurnRate(records);
    expect(first.subnets).toHaveLength(200);
    expect(first.subnets.map((s) => s.sampleCount)).toEqual(Array.from({ length: 200 }, () => 50));
    expect(first.highestBurnRate).toBe(199);
    // Records sit every 500 blocks up to block 24,500. With a 7,200-block window the latest
    // window (17,300, 24,500] holds records i = 35..49 (15 records) and the previous window
    // (10,100, 17,300] holds i = 21..34 (14 records).
    // Subnet 0 burns (i + 1) * 1,000,000 rao at block 500 * i.
    const latestSum = 50n * 51n / 2n - 35n * 36n / 2n; // Σ(i+1), i = 35..49 = 645
    const previousSum = 35n * 36n / 2n - 21n * 22n / 2n; // Σ(i+1), i = 21..34 = 395
    expect(first.subnets[0]).toMatchObject({
      latestBlock: 24_500,
      rollingWindowSamples: 15,
      rollingAverageRao: halfUp(latestSum * 1_000_000n, 15n).toString(),
      rollingAverageDeltaRao: (halfUp(latestSum * 1_000_000n, 15n) - halfUp(previousSum * 1_000_000n, 14n)).toString(),
    });
    expect(first.subnets[0].rollingAverageRao).toBe("43000000");
    expect(first.subnets[0].rollingAverageDeltaRao).toBe("14500000");
    expect(first.fastestAccelerating).toBe(199);
    expect(first.subnets[199].rollingAverageRao).toBe("8600000000");
    expect(summarizeSubnetBurnRate([...records].reverse())).toEqual(first);
  });

  it("handles a subnet with a single very large burn exactly", () => {
    const huge = 10n ** 30n;
    const subnet = summarizeSubnetBurnRate(rec([1, 0, huge]), { windowBlocks: 1 }).subnets[0];
    expect(subnet.totalBurnedRao).toBe("1000000000000000000000000000000");
    expect(subnet.rollingAverageRao).toBe("1000000000000000000000000000000");
    expect(subnet.burnedPerBlockRao).toBe("1000000000000000000000000000000");
  });
});
