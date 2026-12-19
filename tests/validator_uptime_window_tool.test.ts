import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildValidatorUptimeWindowTool,
  listValidatorUptimeWindowToolDefinitions,
  resolveUptimeWindow,
  summarizeValidatorUptime,
  VALIDATOR_UPTIME_WINDOW_TOOL,
  type HeartbeatReader,
  type ValidatorHeartbeat,
  type ValidatorUptimeWindowSummary,
} from "../src/validator_uptime_window_tool.js";

function beats(...blocks: number[]): ValidatorHeartbeat[] {
  return blocks.map((block) => ({ block, hotkey: "hk-validator" }));
}

function readerOf(heartbeats: readonly ValidatorHeartbeat[]): HeartbeatReader {
  return { heartbeats: () => heartbeats };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 4096 };

function setup(heartbeats: readonly ValidatorHeartbeat[], policy: GuardPolicy = openPolicy) {
  return buildValidatorUptimeWindowTool({
    reader: readerOf(heartbeats),
    guard: new CallGuard(policy),
    now: () => 1_000,
  });
}

/** Heartbeats at 0, 1, 5 and 8: gaps 1, 4 and 3, so an inferred interval of 1 covers exactly the listed blocks. */
const SPARSE: readonly ValidatorHeartbeat[] = beats(0, 1, 5, 8);

/**
 * Heartbeats every 5 blocks from 0 through 45 (interval 5), then every block
 * from 65 through 79 (interval 1). The smallest gap is 1, so each heartbeat
 * covers only its own block; the outage is 46..64.
 */
const SAMPLE: readonly ValidatorHeartbeat[] = [
  ...beats(0, 5, 10, 15, 20, 25, 30, 35, 40, 45),
  ...beats(65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79),
];

/** Heartbeats every 10 blocks from 0 through 90: an inferred interval of 10 covers the whole 0..99 window. */
const REGULAR: readonly ValidatorHeartbeat[] = beats(0, 10, 20, 30, 40, 50, 60, 70, 80, 90);

describe("validator_uptime_window tool definition", () => {
  it("is registered read-only under the hub netuid", () => {
    const { definition, handlers } = setup(SAMPLE);
    expect(VALIDATOR_UPTIME_WINDOW_TOOL).toBe("sn0_validator_uptime_window");
    expect(definition).toMatchObject({
      subnetUid: 0,
      name: "validator_uptime_window",
      qualifiedName: "sn0_validator_uptime_window",
    });
    expect(definition.description).toMatch(/Never signs or submits extrinsics/);
    expect(Object.keys(handlers)).toEqual(["sn0_validator_uptime_window"]);
    expect(listValidatorUptimeWindowToolDefinitions()).toEqual([definition]);
  });

  it("publishes a closed JSON schema with numeric bounds", () => {
    const { definition } = setup(SAMPLE);
    const schema = definition.inputSchema as {
      type: string;
      additionalProperties: boolean;
      required?: string[];
      properties: Record<string, { type: string; minimum?: number; maximum?: number }>;
    };
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required ?? []).toEqual([]);
    expect(Object.keys(schema.properties).sort()).toEqual([
      "blockTimeMs",
      "endBlock",
      "expectedInterval",
      "minUptimeRatio",
      "netuid",
      "startBlock",
      "tempo",
    ]);
    expect(schema.properties.startBlock).toMatchObject({ type: "integer", minimum: 0 });
    expect(schema.properties.minUptimeRatio).toMatchObject({ type: "number", minimum: 0, maximum: 1 });
    expect(schema.properties.expectedInterval).toMatchObject({ type: "integer", minimum: 1 });
  });

  it("runs the handler through handleMcpRequest and returns JSON text", () => {
    const { definition, handlers } = setup(SAMPLE);
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: VALIDATOR_UPTIME_WINDOW_TOOL, arguments: { startBlock: 0, endBlock: 79 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const content = (response.result as { content: Array<{ type: string; text: string }> }).content;
    expect(content).toHaveLength(1);
    const summary = JSON.parse(content[0].text) as ValidatorUptimeWindowSummary;
    expect(summary).toEqual(summarizeValidatorUptime(SAMPLE, { startBlock: 0, endBlock: 79 }));
  });

  it("leaves the injected heartbeats untouched and repeats the same answer", () => {
    const heartbeats = beats(10, 5, 20, 15);
    const snapshot = JSON.stringify(heartbeats);
    const { handlers } = setup(heartbeats);
    const handler = handlers[VALIDATOR_UPTIME_WINDOW_TOOL];
    const first = handler({ startBlock: 0, endBlock: 24 });
    const second = handler({ startBlock: 0, endBlock: 24 });
    expect(second).toEqual(first);
    expect(JSON.stringify(heartbeats)).toBe(snapshot);
  });
});

describe("summarizeValidatorUptime coverage and uptime", () => {
  it("reports full uptime for a continuous heartbeat run", () => {
    const summary = summarizeValidatorUptime(beats(0, 1, 2, 3, 4), { startBlock: 0, endBlock: 4 });
    expect(summary).toMatchObject({
      status: "ok",
      startBlock: 0,
      endBlock: 4,
      windowBlocks: 5,
      heartbeatCount: 5,
      heartbeatBlocks: [0, 1, 2, 3, 4],
      firstHeartbeatBlock: 0,
      lastHeartbeatBlock: 4,
      blocksSinceLastHeartbeat: 0,
      expectedInterval: 1,
      uptimeRatio: 1,
      coveredBlocks: 5,
      uncoveredBlocks: 0,
      downtimeMs: 0,
      longestGap: null,
      gaps: [],
      flags: [],
    });
    expect(summary.interval).toEqual({ min: 1, max: 1, mean: 1 });
    expect(summary.missedEpochs).toMatchObject({
      tempo: 1,
      epochBlocks: 2,
      epochWindows: 5,
      missedCount: 0,
      longestMissedRun: 0,
      estimated: false,
    });
    expect(summary.missedEpochs.coveredBlocksPerEpoch).toBe(1);
    expect(summary.missedEpochs.expectedUptimeRatio).toBe(0.5);
  });

  it("scores a mixed sample: sparse heartbeats, an outage, then a burst", () => {
    const summary = summarizeValidatorUptime(SAMPLE, { startBlock: 0, endBlock: 79 });
    expect(summary.expectedInterval).toBe(1);
    expect(summary.heartbeatCount).toBe(25);
    expect(summary.coveredBlocks).toBe(25);
    expect(summary.uncoveredBlocks).toBe(55);
    expect(summary.uptimeRatio).toBe(0.3125);
    expect(summary.downtimeMs).toBe(55 * 12_000);
    expect(summary.interval).toEqual({ min: 1, max: 20, mean: 1 });
    expect(summary.longestGap).toEqual({
      startBlock: 46,
      endBlock: 64,
      lengthBlocks: 19,
      blocksUntilWindowEnd: 15,
      open: false,
    });
    expect(summary.gaps.map((gap) => [gap.startBlock, gap.endBlock])).toEqual([
      [1, 4],
      [6, 9],
      [11, 14],
      [16, 19],
      [21, 24],
      [26, 29],
      [31, 34],
      [36, 39],
      [41, 44],
      [46, 64],
    ]);
    expect(summary.gaps.every((gap) => !gap.open)).toBe(true);
    expect(summary.missedEpochs).toMatchObject({
      tempo: 1,
      epochBlocks: 2,
      epochWindows: 80,
      missedCount: 55,
      longestMissedRun: 19,
    });
    expect(summary.flags).toEqual(["low_uptime", "missed_epochs"]);
    expect(summary.status).toBe("warn");
  });

  it("uses the smallest observed gap as the default expected interval", () => {
    // Gaps of 5, then 15: each heartbeat covers 5 blocks, so 30 of 40 blocks are covered.
    const heartbeats = beats(0, 5, 10, 25, 30, 35);
    const summary = summarizeValidatorUptime(heartbeats, { startBlock: 0, endBlock: 39 });
    expect(summary.expectedInterval).toBe(5);
    expect(summary.coveredBlocks).toBe(30);
    expect(summary.uptimeRatio).toBe(0.75);
    expect(summary.interval).toEqual({ min: 5, max: 15, mean: 5 });
    expect(summary.longestGap).toEqual({
      startBlock: 15,
      endBlock: 24,
      lengthBlocks: 10,
      blocksUntilWindowEnd: 15,
      open: false,
    });
    expect(summary.gaps).toEqual([summary.longestGap]);
  });

  it("includes every heartbeat when coverage simply tiles at the observed gap", () => {
    const summary = summarizeValidatorUptime(REGULAR, { startBlock: 0, endBlock: 99 });
    expect(summary.expectedInterval).toBe(10);
    expect(summary.coveredBlocks).toBe(100);
    expect(summary.uptimeRatio).toBe(1);
    expect(summary.longestGap).toBeNull();
    expect(summary.missedEpochs.missedCount).toBe(0);
    expect(summary.flags).toEqual([]);
    expect(summary.status).toBe("ok");
  });

  it("clips coverage to the window edges", () => {
    const summary = summarizeValidatorUptime(REGULAR, { startBlock: 10, endBlock: 45 });
    expect(summary.expectedInterval).toBe(10);
    // 10 covers 10..19, 20 covers 20..29, 30 covers 30..39, 40 covers 40..45 (clipped).
    expect(summary.heartbeatBlocks).toEqual([10, 20, 30, 40]);
    expect(summary.coveredBlocks).toBe(36);
    expect(summary.uptimeRatio).toBe(1);
    expect(summary.longestGap).toBeNull();
  });

  it("interprets an explicit expected interval as the blocks each heartbeat covers", () => {
    const heartbeats = beats(0, 5, 10);
    const summary = summarizeValidatorUptime(
      heartbeats,
      { startBlock: 0, endBlock: 19 },
      { expectedInterval: 8 },
    );
    // [0..7], [5..12] and [10..17] merge into 0..17; only 18 and 19 stay uncovered.
    expect(summary.expectedInterval).toBe(8);
    expect(summary.coveredBlocks).toBe(18);
    expect(summary.uptimeRatio).toBe(0.9);
    expect(summary.downtimeMs).toBe(2 * 12_000);
    expect(summary.gaps).toEqual([
      { startBlock: 18, endBlock: 19, lengthBlocks: 2, blocksUntilWindowEnd: 0, open: true },
    ]);
    expect(summary.flags).toEqual(["low_uptime", "missed_epochs", "offs_interval"]);
    expect(summary.status).toBe("warn");
  });

  it("treats an explicit expected interval as matching when one in-window gap equals it", () => {
    const summary = summarizeValidatorUptime(beats(0, 5, 13), { startBlock: 0, endBlock: 17 }, { expectedInterval: 8 });
    // [0..7], [5..12] and [13..17] (clipped) tile 0..17; the gap 5..13 between heartbeats is 8.
    expect(summary.expectedInterval).toBe(8);
    expect(summary.coveredBlocks).toBe(18);
    expect(summary.uptimeRatio).toBe(1);
    expect(summary.flags).toEqual([]);
    expect(summary.status).toBe("ok");
  });

  it("defaults the window to the earliest and latest heartbeats", () => {
    const summary = summarizeValidatorUptime(beats(12, 10, 11, 13), {});
    expect(summary).toMatchObject({ startBlock: 10, endBlock: 13, windowBlocks: 4, uptimeRatio: 1 });
    expect(resolveUptimeWindow(beats(12, 10, 11, 13), {})).toEqual({
      startBlock: 10,
      endBlock: 13,
      windowBlocks: 4,
    });
  });

  it("applies partial defaults when only one bound is given", () => {
    const heartbeats = beats(10, 20, 30);
    expect(resolveUptimeWindow(heartbeats, { startBlock: 15 })).toEqual({
      startBlock: 15,
      endBlock: 30,
      windowBlocks: 16,
    });
    expect(resolveUptimeWindow(heartbeats, { endBlock: 25 })).toEqual({
      startBlock: 10,
      endBlock: 25,
      windowBlocks: 16,
    });
  });

  it("rejects a lone startBlock after every heartbeat", () => {
    expect(() => resolveUptimeWindow(beats(10, 20, 30), { startBlock: 40 })).toThrow(RangeError);
  });

  it("scores a window whose explicit bounds sit between heartbeats", () => {
    const summary = summarizeValidatorUptime(beats(0, 2), { startBlock: 0, endBlock: 4 });
    expect(summary.heartbeatBlocks).toEqual([0, 2]);
    expect(summary.coveredBlocks).toBe(4);
    expect(summary.uptimeRatio).toBe(0.8);
    expect(summary.longestGap).toEqual({
      startBlock: 4,
      endBlock: 4,
      lengthBlocks: 1,
      blocksUntilWindowEnd: 0,
      open: true,
    });
  });

  it("ignores heartbeats outside the requested window", () => {
    const heartbeats = beats(0, 5, 10, 15, 20, 25, 30);
    const summary = summarizeValidatorUptime(heartbeats, { startBlock: 9, endBlock: 16 });
    expect(summary.heartbeatCount).toBe(2);
    expect(summary.heartbeatBlocks).toEqual([10, 15]);
    expect(summary.expectedInterval).toBe(5);
    // 10 covers 10..14 and 15 covers 15..16, so 7 of the 8 blocks are covered.
    expect(summary.coveredBlocks).toBe(7);
    expect(summary.uptimeRatio).toBe(0.875);
    expect(summary.gaps).toEqual([
      { startBlock: 9, endBlock: 9, lengthBlocks: 1, blocksUntilWindowEnd: 7, open: false },
    ]);
  });

  it("reports a window with no heartbeats", () => {
    const summary = summarizeValidatorUptime(beats(0, 10), { startBlock: 100, endBlock: 109 });
    expect(summary).toMatchObject({
      status: "warn",
      heartbeatCount: 0,
      heartbeatBlocks: [],
      firstHeartbeatBlock: null,
      lastHeartbeatBlock: null,
      blocksSinceLastHeartbeat: null,
      uptimeRatio: 0,
      coveredBlocks: 0,
      uncoveredBlocks: 10,
      flags: ["no_heartbeats", "low_uptime", "missed_epochs"],
    });
    expect(summary.longestGap).toEqual({
      startBlock: 100,
      endBlock: 109,
      lengthBlocks: 10,
      blocksUntilWindowEnd: 0,
      open: true,
    });
    expect(summary.gaps).toEqual([summary.longestGap]);
  });

  it("handles an empty heartbeat list and a single-block default window", () => {
    const summary = summarizeValidatorUptime([], {});
    expect(summary).toMatchObject({
      startBlock: 0,
      endBlock: 0,
      windowBlocks: 1,
      heartbeatCount: 0,
      uptimeRatio: 0,
      uncoveredBlocks: 1,
      longestGap: { startBlock: 0, endBlock: 0, lengthBlocks: 1, blocksUntilWindowEnd: 0, open: true },
    });
    expect(summary.flags).toContain("no_heartbeats");
  });

  it("collapses duplicate heartbeats at the same block", () => {
    const summary = summarizeValidatorUptime(beats(5, 5, 5, 6), { startBlock: 5, endBlock: 6 });
    expect(summary.heartbeatCount).toBe(2);
    expect(summary.heartbeatBlocks).toEqual([5, 6]);
    expect(summary.uptimeRatio).toBe(1);
  });

  it("accepts heartbeats that omit the hotkey", () => {
    const summary = summarizeValidatorUptime([{ block: 3 }], { startBlock: 3, endBlock: 3 });
    expect(summary.uptimeRatio).toBe(1);
    expect(summary.heartbeatBlocks).toEqual([3]);
  });

  it("measures the heartbeat interval across the whole list, not only the window", () => {
    // Inside 10..20 the heartbeats are 5 blocks apart; including 0 and 30 they are 5 apart as well.
    const summary = summarizeValidatorUptime(beats(0, 5, 10, 15, 20, 26), { startBlock: 10, endBlock: 24 });
    expect(summary.interval).toEqual({ min: 5, max: 6, mean: 5 });
    expect(summary.heartbeatCount).toBe(3);
    // 10 covers 10..14, 15 covers 15..19, 20 covers 20..24.
    expect(summary.coveredBlocks).toBe(15);
    expect(summary.uptimeRatio).toBe(1);
    expect(summary.expectedInterval).toBe(5);
  });

  it("reports blocks since the last heartbeat and a trailing open gap", () => {
    const summary = summarizeValidatorUptime(beats(0, 1, 2), { startBlock: 0, endBlock: 9 });
    expect(summary.blocksSinceLastHeartbeat).toBe(7);
    expect(summary.longestGap).toEqual({
      startBlock: 3,
      endBlock: 9,
      lengthBlocks: 7,
      blocksUntilWindowEnd: 0,
      open: true,
    });
    expect(summary.gaps).toHaveLength(1);
    expect(summary.gaps[0].open).toBe(true);
  });

  it("breaks ties on gap length in favour of the earliest gap", () => {
    const wide = summarizeValidatorUptime(beats(0, 4, 8), { startBlock: 0, endBlock: 8 }, { expectedInterval: 2 });
    // Heartbeats cover 0..1, 4..5 and 8..8; gaps 2..3 and 6..7 both have length 2.
    expect(wide.gaps.map((gap) => gap.lengthBlocks)).toEqual([2, 2]);
    expect(wide.longestGap?.startBlock).toBe(2);
    expect(wide.longestGap?.open).toBe(false);
  });

  it("rounds the uptime ratio to six decimals", () => {
    // Heartbeats four blocks apart cover 4 blocks each: 0..3 and 4..5 inside a 0..5 window,
    // and 3 of 10 blocks with an explicit interval of 1 over a 0..9 window.
    const summary = summarizeValidatorUptime(
      beats(0, 4),
      { startBlock: 0, endBlock: 9 },
      { expectedInterval: 1 },
    );
    expect(summary.expectedInterval).toBe(1);
    expect(summary.coveredBlocks).toBe(2);
    expect(summary.uncoveredBlocks).toBe(8);
    expect(summary.uptimeRatio).toBe(0.2);
    const third = summarizeValidatorUptime(
      beats(0, 1, 2),
      { startBlock: 0, endBlock: 2 },
      { expectedInterval: 1 },
    );
    expect(third.uptimeRatio).toBe(1);
  });

  it("honours a custom block time for downtime", () => {
    const summary = summarizeValidatorUptime(
      beats(0, 1, 2),
      { startBlock: 0, endBlock: 3 },
      { blockTimeMs: 1_000 },
    );
    expect(summary.thresholds).toEqual({ minUptimeRatio: 0.99, blockTimeMs: 1_000 });
    expect(summary.uncoveredBlocks).toBe(1);
    expect(summary.downtimeMs).toBe(1_000);
  });

  it("honours a custom minUptimeRatio threshold", () => {
    // Heartbeats at 0, 1 and 3 with interval 1 cover 3 of the 4 blocks in 0..3: ratio 0.75.
    const heartbeats = beats(0, 1, 3);
    const strict = summarizeValidatorUptime(heartbeats, { startBlock: 0, endBlock: 3 }, { minUptimeRatio: 0.8 });
    expect(strict.uptimeRatio).toBe(0.75);
    expect(strict.flags).toContain("low_uptime");
    const lenient = summarizeValidatorUptime(heartbeats, { startBlock: 0, endBlock: 3 }, { minUptimeRatio: 0.75 });
    expect(lenient.flags).not.toContain("low_uptime");
    expect(lenient.status).toBe("warn");
  });

  it("reaches status ok at a ratio of exactly the threshold", () => {
    // Heartbeats at 0, 1 and 3 with interval 1 cover 3 of 4 blocks: ratio 0.75.
    const equal = summarizeValidatorUptime(
      beats(0, 1, 3),
      { startBlock: 0, endBlock: 3 },
      { minUptimeRatio: 0.75 },
    );
    expect(equal.uptimeRatio).toBe(0.75);
    expect(equal.flags).not.toContain("low_uptime");
    const above = summarizeValidatorUptime(
      beats(0, 1, 3),
      { startBlock: 0, endBlock: 3 },
      { minUptimeRatio: 0.750001 },
    );
    expect(above.flags).toContain("low_uptime");
  });
});

describe("summarizeValidatorUptime missed epochs", () => {
  it("counts uncovered blocks as missed epochs at the default tempo", () => {
    const summary = summarizeValidatorUptime(SPARSE, { startBlock: 0, endBlock: 8 });
    // Covered: 0, 1, 5 and 8; missed blocks: 2, 3, 4, 6 and 7.
    expect(summary.coveredBlocks).toBe(4);
    expect(summary.uptimeRatio).toBe(0.444444);
    expect(summary.gaps.map((gap) => gap.startBlock)).toEqual([2, 6]);
    expect(summary.missedEpochs).toMatchObject({
      tempo: 1,
      epochBlocks: 2,
      epochWindows: 9,
      missedCount: 5,
      longestMissedRun: 3,
      estimated: false,
    });
    expect(summary.missedEpochs.coveredBlocksPerEpoch).toBe(0.444444);
    expect(summary.missedEpochs.expectedUptimeRatio).toBe(0.222222);
  });

  it("counts Finney epoch windows that hold no heartbeat for tempo > 1", () => {
    // netuid 0, tempo 9: epoch blocks are 8, 18, 28; epoch windows 0..8, 9..17, 18..27, 28..30 (clipped).
    const summary = summarizeValidatorUptime(
      beats(2, 20, 30),
      { startBlock: 0, endBlock: 30 },
      { tempo: 9, netuid: 0, expectedInterval: 10 },
    );
    // 2 covers 2..11, 20 covers 20..29 and 30 covers 30: 21 blocks, leaving 12..19 (which holds the end of
    // epoch 9..17) uncovered. 18..27 holds 20 and the clipped 28..30 holds 30.
    expect(summary.coveredBlocks).toBe(21);
    expect(summary.missedEpochs).toMatchObject({
      tempo: 9,
      epochBlocks: 10,
      epochWindows: 4,
      missedCount: 1,
      longestMissedRun: 1,
      estimated: false,
    });
  });

  it("reports missed Finney epochs when a heartbeat misses an epoch window", () => {
    const summary = summarizeValidatorUptime(
      beats(0, 25),
      { startBlock: 0, endBlock: 30 },
      { tempo: 9, netuid: 0, expectedInterval: 10 },
    );
    // 0 covers 0..9 (epoch 0..8); 25 covers 25..30 (the tail of epoch 18..27 and the clipped 28..30).
    // Epoch 9..17 and the clipped 28..30 hold no heartbeat; 18..27 holds 25.
    expect(summary.missedEpochs.epochWindows).toBe(4);
    expect(summary.missedEpochs.missedCount).toBe(2);
    expect(summary.missedEpochs.longestMissedRun).toBe(1);
    expect(summary.missedEpochs.estimated).toBe(false);
    expect(summary.flags).toContain("missed_epochs");
  });

  it("marks every epoch missed when the window has no heartbeat", () => {
    // netuid 0, tempo 2: period 3, epoch blocks satisfy (block + 1) % 3 === 2, i.e. 1, 4, 7...
    // Window 0..6 holds epoch windows 0..1, 2..4 and 5..6 (clipped at the window end).
    const summary = summarizeValidatorUptime([], { startBlock: 0, endBlock: 6 }, { tempo: 2, netuid: 0 });
    expect(summary.missedEpochs.epochWindows).toBe(3);
    expect(summary.missedEpochs.missedCount).toBe(3);
    // Epoch 5..6 is clipped at the window end, so only the two full epoch windows extend the run.
    expect(summary.missedEpochs.longestMissedRun).toBe(2);
    expect(summary.missedEpochs.estimated).toBe(false);
    expect(summary.flags).toContain("missed_epochs");
    expect(summary.flags).toContain("no_heartbeats");
  });

  it("ignores partial epoch windows at the window edges when measuring the longest run", () => {
    // Window 1..4 with tempo 2, netuid 0: windows 0..1 (clipped, partial) and 2..4 (full).
    const summary = summarizeValidatorUptime([], { startBlock: 1, endBlock: 4 }, { tempo: 2, netuid: 0 });
    expect(summary.missedEpochs.epochWindows).toBe(2);
    expect(summary.missedEpochs.missedCount).toBe(2);
    expect(summary.missedEpochs.longestMissedRun).toBe(1);
  });

  it("estimates epoch statistics for very long Finney windows", () => {
    const summary = summarizeValidatorUptime(
      beats(0),
      { startBlock: 0, endBlock: 2_000_000 },
      { tempo: 9, netuid: 0, expectedInterval: 1 },
    );
    expect(summary.missedEpochs.estimated).toBe(true);
    expect(summary.missedEpochs.epochWindows).toBe(200_001);
    expect(summary.missedEpochs.missedCount).toBe(200_000);
    expect(summary.missedEpochs.longestMissedRun).toBe(200_000);
    expect(summary.coveredBlocks).toBe(1);
    expect(summary.uncoveredBlocks).toBe(2_000_000);
  });

  it("keeps enumerating a long window at the default tempo", () => {
    const summary = summarizeValidatorUptime(
      beats(0),
      { startBlock: 0, endBlock: 1_000_000 },
    );
    expect(summary.missedEpochs.tempo).toBe(1);
    expect(summary.missedEpochs.estimated).toBe(false);
    // With a single heartbeat the inferred interval is tempo + 1, so it covers blocks 0 and 1.
    expect(summary.expectedInterval).toBe(2);
    expect(summary.coveredBlocks).toBe(2);
    expect(summary.missedEpochs.missedCount).toBe(999_999);
    expect(summary.missedEpochs.epochWindows).toBe(1_000_001);
  });

  it("defaults the expected interval to tempo + 1 without any heartbeat gap", () => {
    const summary = summarizeValidatorUptime(beats(10), { startBlock: 0, endBlock: 29 }, { tempo: 9 });
    expect(summary.expectedInterval).toBe(10);
    expect(summary.coveredBlocks).toBe(10);
    expect(summary.uptimeRatio).toBe(0.333333);
    expect(summary.gaps.map((gap) => [gap.startBlock, gap.endBlock])).toEqual([
      [0, 9],
      [20, 29],
    ]);
    expect(summary.gaps[1].open).toBe(true);
  });

  it("treats tempo 1 as one epoch per block", () => {
    const summary = summarizeValidatorUptime(beats(0, 1), { startBlock: 0, endBlock: 3 }, { tempo: 1 });
    expect(summary.missedEpochs).toMatchObject({ tempo: 1, epochBlocks: 2, epochWindows: 4, missedCount: 2 });
  });
});

describe("summarizeValidatorUptime validation", () => {
  it("rejects malformed heartbeats", () => {
    expect(() => summarizeValidatorUptime([{ block: -1 }], {})).toThrow(RangeError);
    expect(() => summarizeValidatorUptime([{ block: 1.5 }], {})).toThrow(RangeError);
    expect(() => summarizeValidatorUptime([{ block: Number.NaN }], {})).toThrow(RangeError);
    expect(() => summarizeValidatorUptime([{ block: 2 ** 33 }], {})).toThrow(RangeError);
    expect(() => summarizeValidatorUptime([null as unknown as ValidatorHeartbeat], {})).toThrow(TypeError);
    expect(() => summarizeValidatorUptime([{ block: 1, hotkey: 9 } as unknown as ValidatorHeartbeat], {})).toThrow(
      TypeError,
    );
    expect(() => summarizeValidatorUptime("not-an-array" as unknown as ValidatorHeartbeat[], {})).toThrow(TypeError);
  });

  it("rejects malformed windows and option values", () => {
    expect(() => summarizeValidatorUptime(beats(1), { startBlock: -1 })).toThrow(RangeError);
    expect(() => summarizeValidatorUptime(beats(1), { startBlock: 5, endBlock: 4 })).toThrow(RangeError);
    expect(() => summarizeValidatorUptime(beats(1), { startBlock: 1.5, endBlock: 4 })).toThrow(RangeError);
    expect(() => summarizeValidatorUptime(beats(1), null as unknown as {})).toThrow(TypeError);
    expect(() => summarizeValidatorUptime(beats(1), { extra: 1 } as unknown as object)).toThrow(TypeError);
    expect(() => summarizeValidatorUptime(beats(1), {}, null as unknown as object)).toThrow(TypeError);
    expect(() => summarizeValidatorUptime(beats(1), {}, { expectedInterval: 0 })).toThrow(RangeError);
    expect(() => summarizeValidatorUptime(beats(1), {}, { expectedInterval: 1.5 })).toThrow(RangeError);
    expect(() => summarizeValidatorUptime(beats(1), {}, { tempo: 0 })).toThrow(RangeError);
    expect(() => summarizeValidatorUptime(beats(1), {}, { netuid: 70_000 })).toThrow(RangeError);
    expect(() => summarizeValidatorUptime(beats(1), {}, { minUptimeRatio: 1.5 })).toThrow(RangeError);
    expect(() => summarizeValidatorUptime(beats(1), {}, { minUptimeRatio: Number.NaN })).toThrow(RangeError);
    expect(() => summarizeValidatorUptime(beats(1), {}, { blockTimeMs: 0 })).toThrow(RangeError);
    expect(() => summarizeValidatorUptime(beats(1), {}, { bogus: 1 } as unknown as object)).toThrow(TypeError);
  });

  it("accepts the boundary values 0 and 2^32 - 1 for blocks", () => {
    const summary = summarizeValidatorUptime(beats(0, 0xffff_ffff), { startBlock: 0, endBlock: 0xffff_ffff });
    expect(summary.heartbeatCount).toBe(2);
    expect(summary.windowBlocks).toBe(0x1_0000_0000);
  });

  it("returns a plain JSON-serialisable summary", () => {
    const summary = summarizeValidatorUptime(SAMPLE, { startBlock: 0, endBlock: 79 });
    expect(() => JSON.stringify(summary)).not.toThrow();
    expect(JSON.parse(JSON.stringify(summary))).toEqual(summary);
    expect(Array.isArray(summary.flags)).toBe(true);
  });
});

describe("validator_uptime_window handler", () => {
  it("rejects mutating and unknown arguments", () => {
    const { handlers } = setup(SAMPLE);
    const handler = handlers[VALIDATOR_UPTIME_WINDOW_TOOL];
    expect(() => handler({ submit: "x" })).toThrow(/read-only/);
    expect(() => handler({ seed: "x" })).toThrow(/read-only/);
    expect(() => handler({ unexpected: 1 })).toThrow(TypeError);
    expect(() => handler({ minUptimeRatio: 2 })).toThrow(RangeError);
    expect(() => handler({ tempo: 0 })).toThrow(RangeError);
  });

  it("reports handler failures as JSON-RPC tool errors", () => {
    const { definition, handlers } = setup(SAMPLE);
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: VALIDATOR_UPTIME_WINDOW_TOOL, arguments: { startBlock: 9, endBlock: 0 } },
      },
      [definition],
      handlers,
    );
    expect(response.error?.code).toBe(INTERNAL_ERROR);
    expect(response.error?.message).toMatch(/startBlock/);
  });

  it("reports guard rejections as JSON-RPC tool errors", () => {
    const { definition, handlers } = setup(SAMPLE, { ...openPolicy, allowedNetuids: [7] });
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: VALIDATOR_UPTIME_WINDOW_TOOL, arguments: { startBlock: 0, endBlock: 5 } },
      },
      [definition],
      handlers,
    );
    expect(response.error?.code).toBe(INTERNAL_ERROR);
    expect(response.error?.message).toMatch(/guard rejected/);
  });

  it("enforces the guard rate limit", () => {
    const { handlers } = setup(SAMPLE, { ...openPolicy, maxCallsPerMinute: 1 });
    const handler = handlers[VALIDATOR_UPTIME_WINDOW_TOOL];
    expect(() => handler({ startBlock: 0, endBlock: 5 })).not.toThrow();
    expect(() => handler({ startBlock: 0, endBlock: 5 })).toThrow(/guard rejected/);
  });

  it("enforces the guard payload limit", () => {
    const { handlers } = setup(SAMPLE, { ...openPolicy, maxPayloadBytes: 4 });
    expect(() => handlers[VALIDATOR_UPTIME_WINDOW_TOOL]({ startBlock: 0, endBlock: 5 })).toThrow(/guard rejected/);
  });

  it("passes subnet-qualified calls through an allowed-netuid guard", () => {
    const { handlers } = setup(SAMPLE, { ...openPolicy, allowedNetuids: [0] });
    expect(() => handlers[VALIDATOR_UPTIME_WINDOW_TOOL]({ startBlock: 0, endBlock: 5, netuid: 0 })).not.toThrow();
    expect(() => handlers[VALIDATOR_UPTIME_WINDOW_TOOL]({ startBlock: 0, endBlock: 5, netuid: 7 })).toThrow(
      /guard rejected/,
    );
  });

  it("defaults the window to the injected heartbeats and forwards options", () => {
    const { handlers } = setup(REGULAR);
    const summary = handlers[VALIDATOR_UPTIME_WINDOW_TOOL]({ expectedInterval: 10, blockTimeMs: 500 }) as
      ValidatorUptimeWindowSummary;
    expect(summary).toMatchObject({
      startBlock: 0,
      endBlock: 90,
      windowBlocks: 91,
      expectedInterval: 10,
      coveredBlocks: 91,
      uptimeRatio: 1,
      thresholds: { blockTimeMs: 500, minUptimeRatio: 0.99 },
    });
    expect(summary.status).toBe("ok");
  });

  it("lets the heartbeats come from any injected reader, once per call", () => {
    let reads = 0;
    const heartbeats = beats(0, 1, 2);
    const tool = buildValidatorUptimeWindowTool({
      reader: {
        heartbeats: () => {
          reads += 1;
          return heartbeats;
        },
      },
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    tool.handlers[VALIDATOR_UPTIME_WINDOW_TOOL]({ startBlock: 0, endBlock: 2 });
    expect(reads).toBe(1);
  });
});
