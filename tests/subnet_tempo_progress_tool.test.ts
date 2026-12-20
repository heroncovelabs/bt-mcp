import { describe, expect, it } from "vitest";
import { MEV_MORTAL_ERA_PERIOD } from "../src/epoch_math.js";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetTempoProgressTool,
  computeSubnetTempoProgress,
  computeTempoProgress,
  SUBNET_TEMPO_PROGRESS_QUALIFIED_NAME,
  SUBNET_TEMPO_PROGRESS_TOOL,
  SUBNET_TEMPO_PROGRESS_TOOL_NAME,
  subnetTempoProgressToolDefinition,
  tempoProgressPhase,
  type SubnetTempoProgressRecord,
  type SubnetTempoProgressToolDeps,
} from "../src/subnet_tempo_progress_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };
const MAX_BLOCK = 0xffff_ffff;
const MAX_TEMPO = 65_535;

/** Injected records shared by the tool tests, deliberately not sorted by netuid or height. */
const records: SubnetTempoProgressRecord[] = [
  { block: 1000 },
  { netuid: 4, tempo: 99 },
  { netuid: 1, tempo: 360 },
  { netuid: 1, tempo: 100, block: 800 },
  { netuid: 2, tempo: 0 },
];

function setup(overrides: Partial<SubnetTempoProgressToolDeps> = {}) {
  const tool = buildSubnetTempoProgressTool({
    records,
    guard: new CallGuard(openPolicy),
    now: () => 0,
    ...overrides,
  });
  const handler = tool.handlers[tool.definition.qualifiedName];
  return { tool, handler };
}

function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
  return handleMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool.definition.qualifiedName, arguments: args },
    },
    [tool.definition],
    tool.handlers,
  );
}

/** First epoch block at or after `from` on the schedule of subnet `netuid` with `tempo`. */
function firstEpochBlockAtOrAfter(from: number, netuid: number, tempo: number): number {
  for (let block = from; ; block += 1) {
    if ((block + netuid + 1) % (tempo + 1) === tempo) return block;
  }
}

describe("computeTempoProgress", () => {
  it("reports the progress of SN1 (tempo 360) at block 1000", () => {
    // SN1 with tempo 360 runs epochs at blocks 358, 719, 1080, ...
    expect(computeTempoProgress(1, 1000, 360)).toEqual({
      netuid: 1,
      block: 1000,
      tempo: 360,
      epochLengthBlocks: 361,
      epochIndex: 2,
      blocksElapsed: 281,
      blocksRemaining: 80,
      lastEpochBlock: 719,
      nextEpochBlock: 1080,
      epochProgress: 0.778393,
      progressPercent: "77.84",
      remainingFraction: 0.221607,
      estimatedSecondsRemaining: 960,
      commitWindow: "same-epoch",
      phase: "open",
      isEpochBlock: false,
      summary:
        "SN1 at block #1000 (tempo 360, open phase): 281/361 blocks elapsed (77.84%), " +
        "80 blocks until epoch at #1080 (same-epoch)",
    });
  });

  it("starts a fresh epoch on an epoch block", () => {
    expect(computeTempoProgress(1, 719, 360)).toEqual({
      netuid: 1,
      block: 719,
      tempo: 360,
      epochLengthBlocks: 361,
      epochIndex: 2,
      blocksElapsed: 0,
      blocksRemaining: 361,
      lastEpochBlock: 719,
      nextEpochBlock: 1080,
      epochProgress: 0,
      progressPercent: "0",
      remainingFraction: 1,
      estimatedSecondsRemaining: 4332,
      commitWindow: "same-epoch",
      phase: "epoch",
      isEpochBlock: true,
      summary:
        "SN1 at block #719 (tempo 360, epoch phase): 0/361 blocks elapsed (0%), " +
        "361 blocks until epoch at #1080 (same-epoch)",
    });
  });

  it("reports one block remaining and the closing phase right before an epoch block", () => {
    expect(computeTempoProgress(1, 718, 360)).toEqual({
      netuid: 1,
      block: 718,
      tempo: 360,
      epochLengthBlocks: 361,
      epochIndex: 1,
      blocksElapsed: 360,
      blocksRemaining: 1,
      lastEpochBlock: 358,
      nextEpochBlock: 719,
      epochProgress: 0.99723,
      progressPercent: "99.72",
      remainingFraction: 0.00277,
      estimatedSecondsRemaining: 12,
      commitWindow: "crosses-epoch",
      phase: "closing",
      isEpochBlock: false,
      summary:
        "SN1 at block #718 (tempo 360, closing phase): 360/361 blocks elapsed (99.72%), " +
        "1 block until epoch at #719 (crosses-epoch)",
    });
  });

  it("starts the next epoch one block after an epoch block", () => {
    expect(computeTempoProgress(1, 720, 360)).toMatchObject({
      epochIndex: 2,
      blocksElapsed: 1,
      blocksRemaining: 360,
      lastEpochBlock: 719,
      nextEpochBlock: 1080,
      epochProgress: 0.00277,
      progressPercent: "0.28",
      remainingFraction: 0.99723,
      estimatedSecondsRemaining: 4320,
      phase: "open",
      isEpochBlock: false,
    });
  });

  it("reports no previous epoch block at genesis", () => {
    // SN1 runs its first epoch at block 358: blocks 0..357 are epoch 0.
    expect(computeTempoProgress(1, 0, 360)).toMatchObject({
      epochIndex: 0,
      blocksElapsed: 3,
      blocksRemaining: 358,
      lastEpochBlock: null,
      nextEpochBlock: 358,
      epochProgress: 0.00831,
      progressPercent: "0.83",
      remainingFraction: 0.99169,
      estimatedSecondsRemaining: 4296,
      phase: "open",
      isEpochBlock: false,
    });
    // SN4 with tempo 99 has an epoch length of 100 blocks: block 0 is 6/100 through epoch 0.
    expect(computeTempoProgress(4, 0, 99)).toMatchObject({
      epochLengthBlocks: 100,
      epochIndex: 0,
      blocksElapsed: 6,
      blocksRemaining: 94,
      lastEpochBlock: null,
      nextEpochBlock: 94,
      epochProgress: 0.06,
      progressPercent: "6",
      phase: "open",
    });
  });

  it("handles tempo 1, where epochs run every other block", () => {
    expect(computeTempoProgress(0, 0, 1)).toEqual({
      netuid: 0,
      block: 0,
      tempo: 1,
      epochLengthBlocks: 2,
      epochIndex: 1,
      blocksElapsed: 0,
      blocksRemaining: 2,
      lastEpochBlock: 0,
      nextEpochBlock: 2,
      epochProgress: 0,
      progressPercent: "0",
      remainingFraction: 1,
      estimatedSecondsRemaining: 24,
      commitWindow: "crosses-epoch",
      phase: "epoch",
      isEpochBlock: true,
      summary:
        "SN0 at block #0 (tempo 1, epoch phase): 0/2 blocks elapsed (0%), " +
        "2 blocks until epoch at #2 (crosses-epoch)",
    });
    expect(computeTempoProgress(0, 1, 1)).toMatchObject({
      epochIndex: 1,
      blocksElapsed: 1,
      blocksRemaining: 1,
      lastEpochBlock: 0,
      nextEpochBlock: 2,
      epochProgress: 0.5,
      progressPercent: "50",
      remainingFraction: 0.5,
      estimatedSecondsRemaining: 12,
      commitWindow: "crosses-epoch",
      phase: "closing",
      isEpochBlock: false,
    });
  });

  it("classifies the phase and commit window by the distance to the next epoch block", () => {
    // SN1 tempo 360 runs its next epoch at 1080 from block 720 through 1080.
    const beforeEpoch = MEV_MORTAL_ERA_PERIOD - 1;
    const atEpoch = 1080;
    const lastOpen = computeTempoProgress(1, atEpoch - MEV_MORTAL_ERA_PERIOD, 360);
    expect(lastOpen).toMatchObject({
      blocksRemaining: 8,
      phase: "open",
      commitWindow: "same-epoch",
      isEpochBlock: false,
    });
    const firstClosing = computeTempoProgress(1, atEpoch - beforeEpoch, 360);
    expect(firstClosing).toMatchObject({
      blocksRemaining: 7,
      phase: "closing",
      commitWindow: "crosses-epoch",
      isEpochBlock: false,
    });
    const oneBefore = computeTempoProgress(1, atEpoch - 1, 360);
    expect(oneBefore).toMatchObject({
      blocksRemaining: 1,
      phase: "closing",
      commitWindow: "crosses-epoch",
      nextEpochBlock: atEpoch,
    });
    const onEpoch = computeTempoProgress(1, atEpoch, 360);
    expect(onEpoch).toMatchObject({
      blocksElapsed: 0,
      blocksRemaining: 361,
      phase: "epoch",
      commitWindow: "same-epoch",
      isEpochBlock: true,
      nextEpochBlock: atEpoch + 361,
    });
  });

  it("matches tempoProgressPhase for every block of several small subnets", () => {
    for (const [netuid, tempo] of [
      [0, 1],
      [1, 2],
      [3, 7],
      [12, 10],
      [65_535, 3],
    ]) {
      const length = tempo + 1;
      for (let block = 0; block <= 60; block += 1) {
        const progress = computeTempoProgress(netuid, block, tempo);
        expect(tempoProgressPhase(block, netuid, tempo)).toBe(progress.phase);
        expect(progress.epochLengthBlocks).toBe(length);
        expect(progress.blocksElapsed + progress.blocksRemaining).toBe(length);
        expect(progress.blocksElapsed).toBeGreaterThanOrEqual(0);
        expect(progress.blocksElapsed).toBeLessThan(length);
        expect(progress.epochProgress).toBeGreaterThanOrEqual(0);
        expect(progress.epochProgress).toBeLessThanOrEqual(1);
        expect(progress.remainingFraction).toBeGreaterThanOrEqual(0);
        expect(progress.remainingFraction).toBeLessThanOrEqual(1);
        expect(progress.estimatedSecondsRemaining).toBe(progress.blocksRemaining * 12);
        expect(progress.isEpochBlock).toBe(progress.phase === "epoch");
        if (progress.lastEpochBlock === null) {
          // Before the subnet's first epoch block, the elapsed blocks include the prefix that
          // precedes the first scheduled epoch block; they are always fewer than one epoch length.
          const first = firstEpochBlockAtOrAfter(0, netuid, tempo);
          expect(block).toBeLessThan(first);
          expect(progress.blocksElapsed).toBe(length - (first - block));
        } else {
          expect(progress.lastEpochBlock).toBe(block - progress.blocksElapsed);
        }
        expect((progress.nextEpochBlock + netuid + 1) % length).toBe(tempo);
        if (progress.phase === "epoch") {
          expect((block + netuid + 1) % length).toBe(tempo);
        } else {
          expect((block + netuid + 1) % length).not.toBe(tempo);
        }
        expect(progress.nextEpochBlock).toBeGreaterThan(block);
        expect(progress.nextEpochBlock - block).toBeLessThanOrEqual(length);
        if (progress.phase === "closing") {
          expect(progress.blocksRemaining).toBeGreaterThan(0);
          expect(progress.blocksRemaining).toBeLessThan(MEV_MORTAL_ERA_PERIOD);
          expect(progress.commitWindow).toBe("crosses-epoch");
        } else if (progress.phase === "epoch") {
          expect(progress.blocksRemaining).toBe(length);
          expect(progress.epochProgress).toBe(0);
        } else {
          expect(progress.blocksRemaining).toBeGreaterThanOrEqual(MEV_MORTAL_ERA_PERIOD);
          expect(progress.commitWindow).toBe("same-epoch");
        }
      }
    }
  });

  it("agrees with a brute-force walk over the epoch schedule", () => {
    const HORIZON = 200;
    for (const [netuid, tempo] of [
      [0, 1],
      [1, 2],
      [3, 7],
      [12, 10],
      [42, 16],
    ]) {
      const length = tempo + 1;
      const epochBlocks: number[] = [];
      for (let block = 0; block <= HORIZON + length; block += 1) {
        if ((block + netuid + 1) % length === tempo) epochBlocks.push(block);
      }
      for (let block = 0; block <= HORIZON; block += 1) {
        const progress = computeTempoProgress(netuid, block, tempo);
        const upToBlock = epochBlocks.filter((candidate) => candidate <= block);
        const last = upToBlock.length === 0 ? null : upToBlock[upToBlock.length - 1];
        const next = epochBlocks.find((candidate) => candidate > block) as number;
        expect(progress.lastEpochBlock).toBe(last);
        expect(progress.nextEpochBlock).toBe(next);
        expect(progress.epochIndex).toBe(upToBlock.length);
        expect(progress.isEpochBlock).toBe(last === block);
        expect(progress.blocksRemaining).toBe(next - block);
        expect(progress.blocksElapsed + progress.blocksRemaining).toBe(length);
        if (last === null) {
          // Before the first epoch block the elapsed blocks include the prefix before the schedule start.
          const first = firstEpochBlockAtOrAfter(0, netuid, tempo);
          expect(block).toBeLessThan(first);
          expect(next).toBe(first);
          expect(progress.blocksElapsed).toBe(length - (first - block));
        } else {
          expect(progress.blocksElapsed).toBe(block - last);
        }
      }
    }
  });

  it("rounds progress half up to 6 decimals and keeps the exact percentage", () => {
    // Tempo 127 gives an epoch length of 128 blocks. For SN1 the epoch blocks satisfy
    // (b + 2) % 128 === 127, i.e. b = 125 + 128k: block 125 runs an epoch and block 126 is 1/128 through.
    expect(computeTempoProgress(1, 125, 127)).toMatchObject({ blocksElapsed: 0, isEpochBlock: true });
    const tie = computeTempoProgress(1, 126, 127);
    expect(tie.blocksElapsed).toBe(1);
    expect(tie.epochProgress).toBe(0.007813); // 0.0078125 rounded half up
    expect(tie.progressPercent).toBe("0.78");
    expect(tie.remainingFraction).toBe(0.992188); // 0.9921875 rounded half up
    expect(tie.remainingFraction).toBe(0.992188);
    // 3/128 = 0.0234375; 5/128 = 0.0390625; 7/128 = 0.0546875; 9/128 = 0.0703125.
    expect(computeTempoProgress(1, 128, 127)).toMatchObject({ blocksElapsed: 3, epochProgress: 0.023438 });
    expect(computeTempoProgress(1, 130, 127)).toMatchObject({ blocksElapsed: 5, epochProgress: 0.039063 });
    expect(computeTempoProgress(1, 132, 127)).toMatchObject({ blocksElapsed: 7, epochProgress: 0.054688 });
    expect(computeTempoProgress(1, 134, 127)).toMatchObject({ blocksElapsed: 9, epochProgress: 0.070313 });
    // 3/11 = 0.2727272... rounds down; 8/11 = 0.7272727... rounds up.
    expect(computeTempoProgress(2, 1000, 10)).toMatchObject({
      epochLengthBlocks: 11,
      blocksElapsed: 3,
      blocksRemaining: 8,
      epochProgress: 0.272727,
      progressPercent: "27.27",
      remainingFraction: 0.727273,
    });
  });

  it("rounds the reported fraction half up for every elapsed count of short tempos", () => {
    for (let tempo = 1; tempo <= 40; tempo += 1) {
      const length = tempo + 1;
      for (let elapsed = 0; elapsed < length; elapsed += 1) {
        // Pick a netuid that puts `elapsed` blocks after its epoch block at `block`.
        const netuid = tempo;
        const epochBlock = firstEpochBlockAtOrAfter(1, netuid, tempo);
        const progress = computeTempoProgress(netuid, epochBlock + elapsed, tempo);
        expect(progress.blocksElapsed).toBe(elapsed);
        const decimals = 1_000_000n;
        const expected = Number(
          (BigInt(elapsed) * decimals * 2n + BigInt(length)) / (BigInt(length) * 2n),
        ) / Number(decimals);
        expect(progress.epochProgress).toBe(expected);
        const remaining = length - elapsed;
        const expectedRemaining = Number(
          (BigInt(remaining) * decimals * 2n + BigInt(length)) / (BigInt(length) * 2n),
        ) / Number(decimals);
        expect(progress.remainingFraction).toBe(expectedRemaining);
      }
    }
  });

  it("formats percentages with up to 2 decimals", () => {
    const percentOf = (blocksElapsed: number, tempo: number): string =>
      computeTempoProgress(3, firstEpochBlockAtOrAfter(1, 3, tempo) + blocksElapsed, tempo).progressPercent;
    // SN3 tempo 7 has an epoch length of 8: 0/8, 1/8, 2/8, ..., 7/8.
    expect(percentOf(0, 7)).toBe("0");
    expect(percentOf(1, 7)).toBe("12.5");
    expect(percentOf(2, 7)).toBe("25");
    expect(percentOf(3, 7)).toBe("37.5");
    expect(percentOf(4, 7)).toBe("50");
    expect(percentOf(5, 7)).toBe("62.5");
    expect(percentOf(6, 7)).toBe("75");
    expect(percentOf(7, 7)).toBe("87.5");
    // 1/3 of 3 blocks: 33.33 and 66.67; 2/3 of 3 blocks; 1/7 of 7 blocks: 14.29; 1/6 of 6 blocks: 16.67.
    expect(percentOf(1, 2)).toBe("33.33");
    expect(percentOf(2, 2)).toBe("66.67");
    expect(percentOf(1, 6)).toBe("14.29");
    expect(percentOf(1, 5)).toBe("16.67");
    // An exact half rounds up: 1/200 of 200 blocks is 0.5%, 1/400 of 400 is 0.25%.
    expect(percentOf(1, 199)).toBe("0.5");
    expect(percentOf(1, 399)).toBe("0.25");
  });

  it("handles the largest netuid, tempo and block height", () => {
    const last = computeTempoProgress(MAX_TEMPO, MAX_BLOCK, MAX_TEMPO);
    expect(last).toMatchObject({
      netuid: 65_535,
      block: MAX_BLOCK,
      tempo: MAX_TEMPO,
      epochLengthBlocks: 65_536,
      blocksElapsed: 0,
      blocksRemaining: 65_536,
      lastEpochBlock: MAX_BLOCK,
      epochIndex: 65_536,
      epochProgress: 0,
      progressPercent: "0",
      remainingFraction: 1,
      estimatedSecondsRemaining: 65_536 * 12,
      phase: "epoch",
      isEpochBlock: true,
    });
    // The next epoch block lies one epoch length past the last block; it is reported exactly.
    expect(last.nextEpochBlock).toBe(MAX_BLOCK + 65_536);
    expect(Number.isSafeInteger(last.nextEpochBlock)).toBe(true);
    const oneBefore = computeTempoProgress(MAX_TEMPO, MAX_BLOCK - 1, MAX_TEMPO);
    expect(oneBefore).toMatchObject({
      blocksElapsed: 65_535,
      blocksRemaining: 1,
      lastEpochBlock: MAX_BLOCK - 65_536,
      nextEpochBlock: MAX_BLOCK,
      phase: "closing",
      commitWindow: "crosses-epoch",
    });
    expect(oneBefore.epochProgress).toBe(0.999985);
    // 65535/65536 = 99.99847...%, which rounds half up to 100% at 2 decimals like any other rounding.
    expect(oneBefore.progressPercent).toBe("100");
    expect(computeTempoProgress(MAX_TEMPO, MAX_BLOCK - 2, MAX_TEMPO).progressPercent).toBe("100");
  });

  it("keeps the output plain JSON for extreme inputs", () => {
    const json = JSON.stringify(computeTempoProgress(7, 0, 360));
    expect(JSON.parse(json)).toEqual(computeTempoProgress(7, 0, 360));
    expect(() => JSON.stringify(computeTempoProgress(MAX_TEMPO, MAX_BLOCK, 1))).not.toThrow();
    expect(computeTempoProgress(7, 0, 360).summary).not.toMatch(/NaN|Infinity|undefined/);
  });

  it("is deterministic and returns a fresh object on every call", () => {
    const first = computeTempoProgress(4, 500, 99);
    const second = computeTempoProgress(4, 500, 99);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it.each([
    ["netuid below 0", [(-1), 500, 360], /netuid/],
    ["netuid above u16", [65_536, 500, 360], /netuid/],
    ["fractional netuid", [1.5, 500, 360], /netuid/],
    ["NaN netuid", [Number.NaN, 500, 360], /netuid/],
    ["block below 0", [1, -1, 360], /block/],
    ["fractional block", [1, 1.5, 360], /block/],
    ["NaN block", [1, Number.NaN, 360], /block/],
    ["block above u32", [1, 2 ** 32, 360], /block/],
    ["tempo 0", [1, 500, 0], /tempo/],
    ["tempo above u16", [1, 500, 65_536], /tempo/],
    ["fractional tempo", [1, 500, 1.5], /tempo/],
    ["negative tempo", [1, 500, -1], /tempo/],
  ])("rejects %s", (_label, [netuid, block, tempo], error) => {
    expect(() => computeTempoProgress(netuid, block, tempo)).toThrow(RangeError);
    expect(() => computeTempoProgress(netuid, block, tempo)).toThrow(error);
  });

  it("rejects non-numeric inputs with a TypeError", () => {
    expect(() => computeTempoProgress("1" as unknown as number, 500, 360)).toThrow(TypeError);
    expect(() => computeTempoProgress(1, null as unknown as number, 360)).toThrow(TypeError);
    expect(() => computeTempoProgress(1, 500, undefined as unknown as number)).toThrow(TypeError);
  });
});

describe("computeSubnetTempoProgress", () => {
  it("computes the progress of a subnet from injected block and tempo records", () => {
    // SN1 at block 1000: the tempo recorded at block 800 (100) is in force; tempo 360 has no block.
    expect(computeSubnetTempoProgress(records, 1)).toEqual(computeTempoProgress(1, 1000, 100));
    expect(computeSubnetTempoProgress(records, 1)).toMatchObject({
      netuid: 1,
      block: 1000,
      tempo: 100,
      epochLengthBlocks: 101,
      blocksElapsed: 94,
      blocksRemaining: 7,
      lastEpochBlock: 906,
      nextEpochBlock: 1007,
      phase: "closing",
      commitWindow: "crosses-epoch",
    });
  });

  it("uses the tempo record without an observation block when it is the only one", () => {
    expect(computeSubnetTempoProgress(records, 4)).toEqual(computeTempoProgress(4, 1000, 99));
    expect(computeSubnetTempoProgress(records, 4)).toMatchObject({
      tempo: 99,
      blocksElapsed: 6,
      blocksRemaining: 94,
      lastEpochBlock: 994,
      nextEpochBlock: 1094,
      phase: "open",
      commitWindow: "same-epoch",
    });
  });

  it("does not depend on the order of the records", () => {
    const reversed = [...records].reverse();
    const shuffled = [
      records[3],
      records[4],
      records[1],
      records[0],
      records[2],
      { netuid: 7, tempo: 12 },
    ];
    expect(shuffled.every((record) => record !== undefined)).toBe(true);
    for (const netuid of [1, 4]) {
      const expected = JSON.stringify(computeSubnetTempoProgress(records, netuid));
      expect(JSON.stringify(computeSubnetTempoProgress(reversed, netuid))).toBe(expected);
      expect(JSON.stringify(computeSubnetTempoProgress(shuffled, netuid))).toBe(expected);
    }
  });

  it("does not mutate the injected records", () => {
    const frozen: readonly SubnetTempoProgressRecord[] = Object.freeze([
      Object.freeze({ block: 1000 }),
      Object.freeze({ netuid: 1, tempo: 360 }),
      Object.freeze({ netuid: 1, tempo: 100, block: 800 }),
    ]);
    const before = JSON.stringify(frozen);
    expect(computeSubnetTempoProgress(frozen, 1).tempo).toBe(100);
    expect(JSON.stringify(frozen)).toBe(before);
  });

  it("selects the highest tempo record at or before the block and ignores later ones", () => {
    const withFuture: SubnetTempoProgressRecord[] = [
      { block: 1000 },
      { netuid: 1, tempo: 50, block: 1500 },
      { netuid: 1, tempo: 360, block: 0 },
      { netuid: 1, tempo: 100, block: 800 },
    ];
    // At block 1000 the records at 0 and 800 apply; the record at 1500 does not yet.
    expect(computeSubnetTempoProgress(withFuture, 1).tempo).toBe(100);
    // A record at exactly the evaluated block is in force.
    const atBlock: SubnetTempoProgressRecord[] = [
      { block: 1000 },
      { netuid: 1, tempo: 360, block: 1000 },
      { netuid: 1, tempo: 100, block: 800 },
    ];
    expect(computeSubnetTempoProgress(atBlock, 1).tempo).toBe(360);
    // A record observed after the block is never selected, even when it is the only match.
    const futureOnly: SubnetTempoProgressRecord[] = [{ block: 1000 }, { netuid: 1, tempo: 360, block: 1001 }];
    expect(() => computeSubnetTempoProgress(futureOnly, 1)).toThrow(/no tempo record for subnet 1 at block 1000/);
  });

  it("treats a null observation block like an omitted one", () => {
    const viaNull: SubnetTempoProgressRecord[] = [{ block: 1000 }, { netuid: 1, tempo: 100, block: null }];
    expect(computeSubnetTempoProgress(viaNull, 1)).toEqual(computeTempoProgress(1, 1000, 100));
    // A null observation block and an omitted one are both unbounded, so together they are ambiguous.
    const bothUnbounded: SubnetTempoProgressRecord[] = [
      { block: 1000 },
      { netuid: 1, tempo: 100, block: null },
      { netuid: 1, tempo: 360 },
    ];
    expect(() => computeSubnetTempoProgress(bothUnbounded, 1)).toThrow(
      /multiple tempo records for subnet 1 at block 1000/,
    );
    // Two null observation heights are ambiguous in the same way.
    const twoNulls: SubnetTempoProgressRecord[] = [
      { block: 1000 },
      { netuid: 1, tempo: 100, block: null },
      { netuid: 1, tempo: 360, block: null },
    ];
    expect(() => computeSubnetTempoProgress(twoNulls, 1)).toThrow(
      /multiple tempo records for subnet 1 at block 1000/,
    );
    // A tempo recorded at block 0 supersedes an unbounded one, which has no observation height.
    const superseded: SubnetTempoProgressRecord[] = [
      { block: 1000 },
      { netuid: 1, tempo: 100, block: null },
      { netuid: 1, tempo: 360, block: 0 },
    ];
    expect(computeSubnetTempoProgress(superseded, 1).tempo).toBe(360);
  });

  it("applies a tempo change from the block it was recorded at", () => {
    const beforeChange: SubnetTempoProgressRecord[] = [
      { block: 1000 },
      { netuid: 1, tempo: 360 },
      { netuid: 1, tempo: 100, block: 1001 },
    ];
    expect(computeSubnetTempoProgress(beforeChange, 1)).toEqual(computeTempoProgress(1, 1000, 360));
    const afterChange: SubnetTempoProgressRecord[] = [
      { block: 1001 },
      { netuid: 1, tempo: 360 },
      { netuid: 1, tempo: 100, block: 1001 },
    ];
    expect(computeSubnetTempoProgress(afterChange, 1)).toEqual(computeTempoProgress(1, 1001, 100));
  });

  it("accepts a block record listed after the tempo records", () => {
    const blockLast: SubnetTempoProgressRecord[] = [{ netuid: 4, tempo: 99 }, { netuid: 1, tempo: 360 }, { block: 1080 }];
    expect(computeSubnetTempoProgress(blockLast, 1)).toEqual(computeTempoProgress(1, 1080, 360));
    expect(computeSubnetTempoProgress(blockLast, 1)).toMatchObject({ isEpochBlock: true, phase: "epoch" });
  });

  it("handles a block record at block zero", () => {
    const genesis: SubnetTempoProgressRecord[] = [{ block: 0 }, { netuid: 4, tempo: 99 }];
    expect(computeSubnetTempoProgress(genesis, 4)).toEqual(computeTempoProgress(4, 0, 99));
    expect(computeSubnetTempoProgress(genesis, 4).lastEpochBlock).toBeNull();
  });

  it("reports a subnet whose tempo in force disables epochs", () => {
    // SN2 has tempo 0: epochs are disabled, so no progress is computed for it.
    expect(() => computeSubnetTempoProgress(records, 2)).toThrow(/subnet 2 has epochs disabled \(tempo 0\)/);
  });

  it("ignores a tempo 0 record of another subnet", () => {
    const mixed: SubnetTempoProgressRecord[] = [
      { block: 1000 },
      { netuid: 99, tempo: 0 },
      { netuid: 1, tempo: 360 },
    ];
    expect(computeSubnetTempoProgress(mixed, 1)).toEqual(computeTempoProgress(1, 1000, 360));
  });

  it.each([
    ["netuid below 0", -1, /netuid/],
    ["netuid above u16", 65_536, /netuid/],
    ["fractional netuid", 1.5, /netuid/],
    ["string netuid", "1", /netuid/],
    ["NaN netuid", Number.NaN, /netuid/],
  ])("rejects a %s even before reading the records", (_label, netuid, error) => {
    expect(() => computeSubnetTempoProgress(records, netuid as number)).toThrow(RangeError);
    expect(() => computeSubnetTempoProgress(records, netuid as number)).toThrow(error);
    expect(() => computeSubnetTempoProgress(null as unknown as SubnetTempoProgressRecord[], netuid as number)).toThrow(error);
  });

  it("requires exactly one block record", () => {
    expect(() => computeSubnetTempoProgress([{ netuid: 1, tempo: 360 }], 1)).toThrow(/no block record provided/);
    expect(() => computeSubnetTempoProgress([{ block: 1000 }, { netuid: 1, tempo: 360 }, { block: 1000 }], 1)).toThrow(
      /multiple block records provided \(records\[0, 2\]\); exactly one is required/,
    );
  });

  it("reports missing and ambiguous tempo records for the subnet", () => {
    expect(() => computeSubnetTempoProgress(records, 7)).toThrow(/no tempo record for subnet 7 at block 1000/);
    // A tempo record observed in the future is not in force at the block.
    expect(() =>
      computeSubnetTempoProgress([{ block: 1000 }, { netuid: 1, tempo: 360, block: 1001 }], 1),
    ).toThrow(/no tempo record for subnet 1 at block 1000/);
    const duplicates: SubnetTempoProgressRecord[] = [
      { block: 1000 },
      { netuid: 1, tempo: 360 },
      { netuid: 1, tempo: 99 },
    ];
    expect(() => computeSubnetTempoProgress(duplicates, 1)).toThrow(/multiple tempo records for subnet 1 at block 1000/);
    const sameHeight: SubnetTempoProgressRecord[] = [
      { block: 1000 },
      { netuid: 1, tempo: 360, block: 800 },
      { netuid: 1, tempo: 99, block: 800 },
    ];
    expect(() => computeSubnetTempoProgress(sameHeight, 1)).toThrow(/multiple tempo records for subnet 1 at block 1000/);
    // Two duplicates do not block a subnet with a single unambiguous newer record.
    const superseded: SubnetTempoProgressRecord[] = [
      { block: 1000 },
      { netuid: 1, tempo: 360, block: 100 },
      { netuid: 1, tempo: 99, block: 100 },
      { netuid: 1, tempo: 50, block: 900 },
    ];
    expect(computeSubnetTempoProgress(superseded, 1).tempo).toBe(50);
  });

  it("rejects malformed records", () => {
    expect(() => computeSubnetTempoProgress(null as unknown as SubnetTempoProgressRecord[], 1)).toThrow(TypeError);
    expect(() => computeSubnetTempoProgress("records" as unknown as SubnetTempoProgressRecord[], 1)).toThrow(
      /records must be an array/,
    );
    expect(() => computeSubnetTempoProgress([{ block: 1000 }, null as unknown as SubnetTempoProgressRecord], 1)).toThrow(
      /records\[1\] must be an object/,
    );
    expect(() => computeSubnetTempoProgress([{ block: 1000 }, [] as unknown as SubnetTempoProgressRecord], 1)).toThrow(
      /records\[1\] must be an object/,
    );
    // A sparse array has a hole, not a record.
    const sparse = new Array(2) as SubnetTempoProgressRecord[];
    sparse[0] = { block: 1000 };
    expect(() => computeSubnetTempoProgress(sparse, 1)).toThrow(/records\[1\] must be an object/);
    // Every record is either a block record (no netuid) or a tempo record (netuid and tempo), never both.
    // A record carrying `block` next to `netuid` and `tempo` is a tempo record observed at that block.
    expect(computeSubnetTempoProgress([{ block: 1000 }, { netuid: 1, tempo: 360, block: 500 }], 1)).toEqual(
      computeTempoProgress(1, 1000, 360),
    );
    // A record with a non-plain prototype is not a record.
    const withPrototype = Object.assign(Object.create({ tempo: 360 }), { netuid: 1 });
    expect(() => computeSubnetTempoProgress([{ block: 1000 }, withPrototype as SubnetTempoProgressRecord], 1)).toThrow(
      /records\[1\] must be an object/,
    );
    expect(() => computeSubnetTempoProgress([{ block: 1000 }, {} as SubnetTempoProgressRecord], 1)).toThrow(
      /records\[1\] must be a block record/,
    );
    expect(() => computeSubnetTempoProgress([{ block: 1000 }, { netuid: 1 } as SubnetTempoProgressRecord], 1)).toThrow(
      /records\[1\] must be a block record/,
    );
    expect(() => computeSubnetTempoProgress([{ block: 1000 }, { tempo: 360 } as SubnetTempoProgressRecord], 1)).toThrow(
      /records\[1\] must be a block record/,
    );
  });

  it.each([
    ["negative block", [{ block: -1 }, { netuid: 1, tempo: 360 }], /records\[0\]\.block must be an integer between 0 and 4294967295/],
    ["fractional block", [{ block: 1.5 }, { netuid: 1, tempo: 360 }], /records\[0\]\.block/],
    ["block above u32", [{ block: 2 ** 32 }, { netuid: 1, tempo: 360 }], /records\[0\]\.block/],
    ["string block", [{ block: "1000" }, { netuid: 1, tempo: 360 }], /records\[0\]\.block/],
    ["null block", [{ block: null }, { netuid: 1, tempo: 360 }], /records\[0\]\.block/],
    ["negative tempo netuid", [{ block: 1000 }, { netuid: -1, tempo: 360 }], /records\[1\]\.netuid/],
    ["netuid string", [{ block: 1000 }, { netuid: "1", tempo: 360 }], /records\[1\]\.netuid/],
    ["tempo netuid above u16", [{ block: 1000 }, { netuid: 65_536, tempo: 360 }], /records\[1\]\.netuid/],
    ["negative tempo", [{ block: 1000 }, { netuid: 1, tempo: -5 }], /records\[1\]\.tempo must be an integer between 0 and 65535/],
    ["fractional tempo", [{ block: 1000 }, { netuid: 1, tempo: 1.5 }], /records\[1\]\.tempo/],
    ["string tempo", [{ block: 1000 }, { netuid: 1, tempo: "360" }], /records\[1\]\.tempo/],
    ["NaN tempo", [{ block: 1000 }, { netuid: 1, tempo: Number.NaN }], /records\[1\]\.tempo/],
    ["tempo block above u32", [{ block: 1000 }, { netuid: 1, tempo: 360, block: 2 ** 32 }], /records\[1\]\.block/],
    ["negative tempo block", [{ block: 1000 }, { netuid: 1, tempo: 360, block: -1 }], /records\[1\]\.block/],
    ["string tempo block", [{ block: 1000 }, { netuid: 1, tempo: 360, block: "800" }], /records\[1\]\.block/],
  ])("rejects a record with a %s", (_label, bad, error) => {
    expect(() => computeSubnetTempoProgress(bad as SubnetTempoProgressRecord[], 1)).toThrow(error);
  });

  it("validates every record, including those of other subnets and future observations", () => {
    expect(() =>
      computeSubnetTempoProgress([{ block: 1000 }, { netuid: 1, tempo: 360 }, { netuid: 9, tempo: -1 }], 1),
    ).toThrow(/records\[2\]\.tempo/);
    expect(() =>
      computeSubnetTempoProgress([{ block: 1000 }, { netuid: 1, tempo: 360 }, { netuid: 9, tempo: 10, block: 2 ** 32 }], 1),
    ).toThrow(/records\[2\]\.block/);
    expect(() =>
      computeSubnetTempoProgress([{ block: 1000 }, { netuid: 1, tempo: 360 }, { netuid: 9, tempo: 10, block: -5 }], 1),
    ).toThrow(/records\[2\]\.block/);
  });

  it("reports a tempo above the u16 maximum with the right hint", () => {
    expect(() =>
      computeSubnetTempoProgress([{ block: 1000 }, { netuid: 1, tempo: 65_536 }], 1),
    ).toThrow(/records\[1\]\.tempo must be an integer between 0 and 65535, got 65536/);
  });
});

describe("buildSubnetTempoProgressTool", () => {
  it("registers subnet_tempo_progress under the hub netuid with a closed schema", () => {
    const { tool } = setup();
    expect(SUBNET_TEMPO_PROGRESS_TOOL_NAME).toBe("subnet_tempo_progress");
    expect(SUBNET_TEMPO_PROGRESS_QUALIFIED_NAME).toBe("sn0_subnet_tempo_progress");
    expect(SUBNET_TEMPO_PROGRESS_TOOL).toBe("sn0_subnet_tempo_progress");
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_tempo_progress");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.description).toMatch(/read-only/i);
    expect(tool.definition.description).toMatch(/never signs or submits extrinsics/i);
    expect(tool.definition.inputSchema).toEqual({
      type: "object",
      properties: {
        netuid: { type: "integer", minimum: 0, maximum: 65_535, description: "Subnet netuid" },
        block: {
          type: "integer",
          minimum: 0,
          maximum: MAX_BLOCK,
          description: "Block height to evaluate; defaults to the injected block record",
        },
      },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_tempo_progress"]);
    expect(subnetTempoProgressToolDefinition()).toEqual(tool.definition);
  });

  it("publishes the tool on tools/list", () => {
    const { tool } = setup();
    const response = handleMcpRequest({ jsonrpc: "2.0", id: 7, method: "tools/list" }, [tool.definition], tool.handlers);
    expect(response.result).toEqual({
      tools: [
        {
          name: "sn0_subnet_tempo_progress",
          description: tool.definition.description,
          inputSchema: tool.definition.inputSchema,
        },
      ],
    });
  });

  it("reports progress from the injected block and tempo records", () => {
    const { handler } = setup();
    expect(handler({ netuid: 1 })).toEqual(computeTempoProgress(1, 1000, 100));
    expect(handler({ netuid: 1 })).toMatchObject({ block: 1000, tempo: 100, blocksElapsed: 94, blocksRemaining: 7 });
    expect(handler({ netuid: 4 })).toEqual(computeTempoProgress(4, 1000, 99));
  });

  it("reports progress for the hub subnet SN0", () => {
    const hub = setup({ records: [{ block: 1000 }, { netuid: 0, tempo: 360 }] });
    expect(hub.handler({ netuid: 0 })).toEqual(computeTempoProgress(0, 1000, 360));
    // SN0 runs epochs where (b + 1) % 361 === 360, i.e. b = 359 + 361k: 720 and 1081 surround block 1000.
    expect(hub.handler({ netuid: 0 })).toMatchObject({
      netuid: 0,
      epochIndex: 2,
      blocksElapsed: 280,
      blocksRemaining: 81,
      lastEpochBlock: 720,
      nextEpochBlock: 1081,
      phase: "open",
    });
  });

  it("lets a per-call block override the injected block", () => {
    const { handler } = setup();
    // At block 719 SN1 runs an epoch under its unbounded tempo 360 record.
    expect(handler({ netuid: 1, block: 719 })).toEqual(computeTempoProgress(1, 719, 360));
    expect(handler({ netuid: 1, block: 719 })).toMatchObject({ isEpochBlock: true, phase: "epoch", epochProgress: 0 });
    // At block 500 the tempo recorded at 800 is not in force yet; the record at 800 wins from 800 on.
    expect(handler({ netuid: 1, block: 500 })).toEqual(computeTempoProgress(1, 500, 360));
    expect(handler({ netuid: 1, block: 800 })).toEqual(computeTempoProgress(1, 800, 100));
    // The override also selects tempos recorded after the injected block.
    expect(handler({ netuid: 4, block: 0 })).toEqual(computeTempoProgress(4, 0, 99));
    expect(handler({ netuid: 4, block: MAX_BLOCK })).toEqual(computeTempoProgress(4, MAX_BLOCK, 99));
  });

  it("returns byte-identical JSON across repeated calls regardless of key order", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 1, block: 1000 });
    const second = call(tool, { block: 1000, netuid: 1 });
    const third = call(tool, { netuid: 1 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(JSON.stringify(third)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toEqual(computeTempoProgress(1, 1000, 100));
  });

  it("is strictly read-only: a permissive guard still gets non-mutating calls and no state is written", () => {
    const seen: boolean[] = [];
    const guard = new CallGuard({ ...openPolicy, readOnly: false });
    const original = guard.check.bind(guard);
    guard.check = (request) => {
      if (request.mutatesState === true) seen.push(true);
      return original(request);
    };
    const { handler } = setup({ guard });
    const before = JSON.stringify(records);
    expect(handler({ netuid: 1 })).toMatchObject({ netuid: 1, block: 1000 });
    expect(seen).toEqual([]);
    expect(JSON.stringify(records)).toBe(before);
  });

  it("returns an independent schema copy from every definition", () => {
    const first = subnetTempoProgressToolDefinition();
    (first.inputSchema as { required: string[] }).required.push("block");
    expect(subnetTempoProgressToolDefinition().inputSchema).toMatchObject({ required: ["netuid"] });
  });

  it.each([
    [{ targetBlock: 2000 }, /unknown argument "targetBlock"; sn0_subnet_tempo_progress is read-only/],
    [{ tempo: 10 }, /unknown argument "tempo"; sn0_subnet_tempo_progress is read-only/],
    [{ netuid: 1, block: 1000, extra: true }, /unknown argument "extra"/],
  ])("rejects unknown arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(TypeError);
    expect(() => handler(args)).toThrow(error);
  });

  it.each(["call", "extrinsic", "mnemonic", "privateKey", "seed", "sign", "signature", "submit"])(
    "refuses the mutating argument name %s",
    (key) => {
      const { handler } = setup();
      expect(() => handler({ netuid: 1, [key]: "x" })).toThrow(
        new RegExp(`refusing mutating/extrinsic call: "sn0_subnet_tempo_progress" is read-only \\(argument "${key}"\\)`),
      );
    },
  );

  it.each([
    [{}, /netuid must be an integer between 0 and 65535, got undefined/],
    [{ netuid: -1 }, /netuid must be an integer between 0 and 65535, got -1/],
    [{ netuid: 65_536 }, /netuid must be an integer between 0 and 65535, got 65536/],
    [{ netuid: 1.5 }, /netuid must be an integer/],
    [{ netuid: "1" }, /netuid must be an integer/],
    [{ netuid: null }, /netuid must be an integer/],
    [{ netuid: 1, block: -1 }, /block must be an integer between 0 and 4294967295, got -1/],
    [{ netuid: 1, block: 2 ** 32 }, /block must be an integer/],
    [{ netuid: 1, block: 1.5 }, /block must be an integer/],
    [{ netuid: 1, block: "1000" }, /block must be an integer/],
    [{ netuid: 1, block: null }, /block must be an integer/],
    [{ netuid: 1, block: Number.NaN }, /block must be an integer/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(RangeError);
    expect(() => handler(args)).toThrow(error);
  });

  it("rejects non-object arguments", () => {
    const { handler } = setup();
    expect(() => handler(null as unknown as Record<string, unknown>)).toThrow(TypeError);
    expect(() => handler([] as unknown as Record<string, unknown>)).toThrow(TypeError);
    expect(() => handler(Object.assign(new Date(0), { netuid: 1 }) as unknown as Record<string, unknown>)).toThrow(
      TypeError,
    );
    expect(() => handler(new Map([["netuid", 1]]) as unknown as Record<string, unknown>)).toThrow(TypeError);
    expect(() => handler(Object.create({ netuid: 1 }) as Record<string, unknown>)).toThrow(TypeError);
  });

  it("reports record failures as tool errors through handleMcpRequest", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 2 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_tempo_progress failed: subnet 2 has epochs disabled (tempo 0) at block 1000",
    });
    expect(call(tool, { netuid: 7 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_tempo_progress failed: no tempo record for subnet 7 at block 1000",
    });
    expect(call(tool, { netuid: 1, block: -1 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_tempo_progress failed: block must be an integer between 0 and 4294967295, got -1",
    });
    expect(call(tool, { netuid: 1, submit: true }).error).toMatchObject({ code: INTERNAL_ERROR });
  });

  it("validates the injected block record even when a block override is given", () => {
    const noBlock = setup({ records: [{ netuid: 1, tempo: 360 }] });
    expect(() => noBlock.handler({ netuid: 1, block: 1000 })).toThrow(/no block record provided/);
    const twoBlocks = setup({ records: [{ block: 1 }, { netuid: 1, tempo: 360 }, { block: 2 }] });
    expect(() => twoBlocks.handler({ netuid: 1, block: 1000 })).toThrow(/multiple block records provided/);
    const invalidBlock = setup({ records: [{ block: -1 }, { netuid: 1, tempo: 360 }] });
    expect(() => invalidBlock.handler({ netuid: 1, block: 1000 })).toThrow(/records\[0\]\.block/);
  });

  it("propagates malformed records thrown by the computation", () => {
    const { handler } = setup({ records: [{ block: 1000 }, { netuid: 1, tempo: 0 }] });
    expect(() => handler({ netuid: 1 })).toThrow(/subnet 1 has epochs disabled \(tempo 0\)/);
    const missingRecords = buildSubnetTempoProgressTool({
      records: undefined as unknown as SubnetTempoProgressRecord[],
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    expect(() => missingRecords.handlers.sn0_subnet_tempo_progress({ netuid: 1 })).toThrow(/records must be an array/);
  });

  it("asks the guard to approve a non-mutating call with the injected timestamp and payload size", () => {
    const seen: {
      toolName: string;
      netuid: number;
      mutatesState: boolean;
      payloadBytes: number;
      timestampMs: number;
    }[] = [];
    const guard = new CallGuard({ ...openPolicy, allowedNetuids: [1] });
    const original = guard.check.bind(guard);
    guard.check = (request) => {
      seen.push({ ...request, mutatesState: request.mutatesState === true });
      return original(request);
    };
    const { handler } = setup({ guard, now: () => 42 });
    expect(() => handler({ netuid: 4 })).toThrow(/guard rejected call: netuid 4 is not in the allowed netuids/);
    expect(handler({ netuid: 1 })).toMatchObject({ tempo: 100 });
    expect(seen).toEqual([
      {
        toolName: "sn0_subnet_tempo_progress",
        netuid: 4,
        mutatesState: false,
        payloadBytes: new TextEncoder().encode(JSON.stringify({ netuid: 4 })).length,
        timestampMs: 42,
      },
      {
        toolName: "sn0_subnet_tempo_progress",
        netuid: 1,
        mutatesState: false,
        payloadBytes: new TextEncoder().encode(JSON.stringify({ netuid: 1 })).length,
        timestampMs: 42,
      },
    ]);
  });

  it("does not invoke the guard for invalid arguments", () => {
    let checks = 0;
    const guard = new CallGuard(openPolicy);
    const original = guard.check.bind(guard);
    guard.check = (request) => {
      checks += 1;
      return original(request);
    };
    const { handler } = setup({ guard });
    expect(() => handler({ netuid: 1, block: -1 })).toThrow(/block/);
    expect(() => handler({ netuid: 1, tempo: 10 })).toThrow(/unknown argument/);
    expect(() => handler({ netuid: 1, submit: true })).toThrow(/refusing mutating/);
    expect(() => handler({ netuid: 65_536 })).toThrow(/netuid/);
    expect(() => handler(null as unknown as Record<string, unknown>)).toThrow(TypeError);
    expect(checks).toBe(0);
  });

  it("enforces the guard payload limit", () => {
    // {"netuid":1} is 12 bytes.
    const tiny = setup({ guard: new CallGuard({ ...openPolicy, maxPayloadBytes: 11 }) });
    expect(() => tiny.handler({ netuid: 1 })).toThrow(/guard rejected call: payload of 12 bytes exceeds the limit of 11 bytes/);
    const exact = setup({ guard: new CallGuard({ ...openPolicy, maxPayloadBytes: 12 }) });
    expect(exact.handler({ netuid: 1 })).toMatchObject({ netuid: 1 });
  });

  it("enforces the guard rate limit", () => {
    const { handler } = setup({ guard: new CallGuard({ ...openPolicy, maxCallsPerMinute: 1 }) });
    handler({ netuid: 1 });
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call: rate limit of 1 calls per minute exceeded/);
  });
});
