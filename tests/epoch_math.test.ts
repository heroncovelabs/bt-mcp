import { describe, expect, it } from "vitest";
import {
  computeFinneyEpoch,
  isNearEpochBoundary,
  MEV_MORTAL_ERA_PERIOD,
  mevMortalEra,
} from "../src/epoch_math.js";

/** Subtensor's `blocks_until_next_epoch`, evaluated with BigInt as a reference. */
function referenceBlocksUntilNextEpoch(block: number, netuid: number, tempo: number): number {
  const remainder = (BigInt(block) + BigInt(netuid) + 1n) % (BigInt(tempo) + 1n);
  return Number(BigInt(tempo) - remainder);
}

describe("computeFinneyEpoch", () => {
  it("describes a block before the first epoch", () => {
    expect(computeFinneyEpoch(0, 1, 360)).toEqual({
      block: 0,
      netuid: 1,
      tempo: 360,
      epochIndex: 0,
      blocksSinceLastEpoch: 3,
      blocksUntilNextEpoch: 358,
      lastEpochBlock: null,
      nextEpochBlock: 358,
    });
  });

  it("reports zero distance on an epoch block", () => {
    expect(computeFinneyEpoch(358, 1, 360)).toEqual({
      block: 358,
      netuid: 1,
      tempo: 360,
      epochIndex: 1,
      blocksSinceLastEpoch: 0,
      blocksUntilNextEpoch: 0,
      lastEpochBlock: 358,
      nextEpochBlock: 358,
    });
  });

  it("starts a full interval on the block after an epoch", () => {
    expect(computeFinneyEpoch(359, 1, 360)).toMatchObject({
      epochIndex: 1,
      blocksSinceLastEpoch: 1,
      blocksUntilNextEpoch: 360,
      lastEpochBlock: 358,
      nextEpochBlock: 719,
    });
  });

  it("offsets the schedule by netuid", () => {
    expect(computeFinneyEpoch(98, 0, 99).blocksUntilNextEpoch).toBe(0);
    expect(computeFinneyEpoch(97, 1, 99).blocksUntilNextEpoch).toBe(0);
    expect(computeFinneyEpoch(98, 1, 99).blocksUntilNextEpoch).toBe(99);
  });

  it("runs an epoch every other block with tempo 1", () => {
    const untils = [0, 1, 2, 3, 4, 5].map((block) => computeFinneyEpoch(block, 0, 1));

    expect(untils.map((info) => info.blocksUntilNextEpoch)).toEqual([0, 1, 0, 1, 0, 1]);
    expect(untils.map((info) => info.epochIndex)).toEqual([1, 1, 2, 2, 3, 3]);
  });

  it.each([
    [0, 360],
    [1, 360],
    [7, 99],
    [64, 1],
    [65_535, 2],
    [3, 65_535],
  ])("matches subtensor and brute force for netuid %s, tempo %s", (netuid, tempo) => {
    for (let block = 0; block < 800; block += 1) {
      const info = computeFinneyEpoch(block, netuid, tempo);
      expect(info.blocksUntilNextEpoch).toBe(referenceBlocksUntilNextEpoch(block, netuid, tempo));

      expect(referenceBlocksUntilNextEpoch(info.nextEpochBlock, netuid, tempo)).toBe(0);
      expect(info.nextEpochBlock - block).toBe(info.blocksUntilNextEpoch);
      expect(info.blocksSinceLastEpoch).toBeLessThanOrEqual(tempo);

      if (info.lastEpochBlock === null) {
        expect(info.blocksSinceLastEpoch).toBeGreaterThan(block);
        expect(info.epochIndex).toBe(0);
      } else {
        expect(info.epochIndex).toBeGreaterThan(0);
        expect(referenceBlocksUntilNextEpoch(info.lastEpochBlock, netuid, tempo)).toBe(0);
        expect(block - info.lastEpochBlock).toBe(info.blocksSinceLastEpoch);
      }
      const onEpoch = info.blocksUntilNextEpoch === 0;
      expect(info.blocksSinceLastEpoch + info.blocksUntilNextEpoch).toBe(onEpoch ? 0 : tempo + 1);
    }
  });

  it("counts no epochs before the first epoch block when netuid exceeds tempo", () => {
    expect(computeFinneyEpoch(0, 5, 1)).toMatchObject({ epochIndex: 0, lastEpochBlock: null });
    expect(computeFinneyEpoch(1, 5, 1)).toMatchObject({ epochIndex: 1, lastEpochBlock: 1 });
  });

  it("increments epochIndex exactly on epoch blocks", () => {
    let previous = computeFinneyEpoch(0, 5, 10).epochIndex;
    for (let block = 1; block < 200; block += 1) {
      const info = computeFinneyEpoch(block, 5, 10);
      const expected = info.blocksUntilNextEpoch === 0 ? previous + 1 : previous;
      expect(info.epochIndex).toBe(expected);
      previous = info.epochIndex;
    }
  });

  it("stays exact at the largest u32 block and u16 parameters", () => {
    const block = 0xffff_ffff;
    const info = computeFinneyEpoch(block, 65_535, 65_535);

    expect(info.blocksUntilNextEpoch).toBe(
      referenceBlocksUntilNextEpoch(block, 65_535, 65_535),
    );
    expect(info.nextEpochBlock).toBe(block + info.blocksUntilNextEpoch);
    expect(info.lastEpochBlock).toBe(block - info.blocksSinceLastEpoch);
    expect(info.epochIndex).toBe(Number((BigInt(block) + 65_537n) / 65_536n) - 1);
  });

  it("is deterministic for identical inputs", () => {
    expect(computeFinneyEpoch(4_321_987, 76, 360)).toEqual(
      computeFinneyEpoch(4_321_987, 76, 360),
    );
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x1_0000_0000])(
    "rejects invalid block %s",
    (block) => {
      expect(() => computeFinneyEpoch(block, 1, 360)).toThrow(/block/);
    },
  );

  it.each([-1, 0.5, Number.NaN, 65_536])("rejects invalid netuid %s", (netuid) => {
    expect(() => computeFinneyEpoch(100, netuid, 360)).toThrow(/netuid/);
  });

  it.each([0, -1, 2.5, Number.NaN, 65_536])("rejects invalid tempo %s", (tempo) => {
    expect(() => computeFinneyEpoch(100, 1, tempo)).toThrow(/tempo/);
  });

  it("throws RangeError for out-of-range inputs", () => {
    expect(() => computeFinneyEpoch(-1, 1, 360)).toThrow(RangeError);
  });
});

describe("isNearEpochBoundary", () => {
  it("uses the 8-block MEV mortal era as the default margin", () => {
    expect(MEV_MORTAL_ERA_PERIOD).toBe(8);
    expect(isNearEpochBoundary(350, 1, 360)).toBe(false);
    expect(isNearEpochBoundary(351, 1, 360)).toBe(true);
    expect(isNearEpochBoundary(358, 1, 360)).toBe(true);
    expect(isNearEpochBoundary(359, 1, 360)).toBe(false);
  });

  it("is true exactly when the mortal era window contains an epoch block", () => {
    for (let block = 0; block < 1_000; block += 1) {
      const era = mevMortalEra(block);
      let containsEpoch = false;
      for (let b = era.birthBlock; b < era.deathBlock; b += 1) {
        if (computeFinneyEpoch(b, 1, 360).blocksUntilNextEpoch === 0) containsEpoch = true;
      }
      expect(isNearEpochBoundary(block, 1, 360)).toBe(containsEpoch);
    }
  });

  it("honours a custom margin", () => {
    expect(isNearEpochBoundary(338, 1, 360, 20)).toBe(false);
    expect(isNearEpochBoundary(339, 1, 360, 20)).toBe(true);
    expect(isNearEpochBoundary(357, 1, 360, 1)).toBe(false);
    expect(isNearEpochBoundary(358, 1, 360, 1)).toBe(true);
  });

  it("is never near with a zero margin and always near with a full-period margin", () => {
    for (let block = 0; block < 400; block += 1) {
      expect(isNearEpochBoundary(block, 1, 360, 0)).toBe(false);
      expect(isNearEpochBoundary(block, 1, 360, 361)).toBe(true);
    }
  });

  it.each([-1, 1.5, Number.NaN, 65_536])("rejects invalid marginBlocks %s", (margin) => {
    expect(() => isNearEpochBoundary(100, 1, 360, margin)).toThrow(/marginBlocks/);
  });

  it("propagates epoch input validation", () => {
    expect(() => isNearEpochBoundary(100, 1, 0)).toThrow(/tempo/);
  });
});

describe("mevMortalEra", () => {
  it("covers the signing block and the next seven blocks", () => {
    expect(mevMortalEra(1_000)).toEqual({
      period: 8,
      phase: 0,
      birthBlock: 1_000,
      deathBlock: 1_008,
    });
    expect(mevMortalEra(1_005)).toEqual({
      period: 8,
      phase: 5,
      birthBlock: 1_005,
      deathBlock: 1_013,
    });
  });

  it("handles the genesis and largest blocks", () => {
    expect(mevMortalEra(0)).toEqual({ period: 8, phase: 0, birthBlock: 0, deathBlock: 8 });
    expect(mevMortalEra(0xffff_ffff)).toMatchObject({ phase: 7, deathBlock: 0x1_0000_0007 });
  });

  it.each([-1, 2.5, Number.NaN, 0x1_0000_0000])("rejects invalid block %s", (block) => {
    expect(() => mevMortalEra(block)).toThrow(RangeError);
  });
});
