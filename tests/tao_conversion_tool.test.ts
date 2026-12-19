import { describe, expect, it } from "vitest";
import {
  BLOCK_TIME_SECONDS,
  computeEpochTiming,
  RAO_PER_TAO,
  raoToTao,
  taoToRao,
} from "../src/tao_conversion_tool.js";

describe("taoToRao", () => {
  it("converts whole and fractional TAO amounts exactly", () => {
    expect(taoToRao("0")).toBe(0n);
    expect(taoToRao("1")).toBe(RAO_PER_TAO);
    expect(taoToRao("1.5")).toBe(1_500_000_000n);
    expect(taoToRao("0.000000001")).toBe(1n);
    expect(taoToRao("42.123456789")).toBe(42_123_456_789n);
    expect(taoToRao("007.10")).toBe(7_100_000_000n);
  });

  it("handles negative amounts and negative zero", () => {
    expect(taoToRao("-0.000000001")).toBe(-1n);
    expect(taoToRao("-2.25")).toBe(-2_250_000_000n);
    expect(taoToRao("-0")).toBe(0n);
  });

  it("stays exact where floating-point arithmetic drifts", () => {
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(taoToRao("0.1") + taoToRao("0.2")).toBe(taoToRao("0.3"));
    // 2^53 + 1 rao: not representable as a double.
    expect(BigInt(Number("9007199.254740993") * 1e9)).not.toBe(9_007_199_254_740_993n);
    expect(taoToRao("9007199.254740993")).toBe(9_007_199_254_740_993n);
  });

  it("converts amounts beyond the safe-integer range", () => {
    expect(taoToRao("21000000")).toBe(21_000_000n * RAO_PER_TAO);
    expect(taoToRao("123456789012345678901234567890.123456789")).toBe(
      123456789012345678901234567890123456789n,
    );
  });

  it("rejects more than nine fractional digits instead of rounding", () => {
    expect(() => taoToRao("0.0000000001")).toThrow(RangeError);
    expect(() => taoToRao("1.1234567890")).toThrow(/more than 9 fractional digits/);
  });

  it("rejects anything but plain decimal notation", () => {
    for (const bad of ["", " 1", "1 ", "+1", ".5", "1.", "1e9", "1_000", "1,5", "0x10", "--1", "NaN", "Infinity"]) {
      expect(() => taoToRao(bad), bad).toThrow(TypeError);
    }
  });

  it("rejects non-string input at runtime", () => {
    expect(() => taoToRao(1.5 as unknown as string)).toThrow(TypeError);
    expect(() => taoToRao(null as unknown as string)).toThrow(TypeError);
  });
});

describe("raoToTao", () => {
  it("formats rao as an exact TAO string without trailing zeros", () => {
    expect(raoToTao(0n)).toBe("0");
    expect(raoToTao(1n)).toBe("0.000000001");
    expect(raoToTao(1_500_000_000n)).toBe("1.5");
    expect(raoToTao(RAO_PER_TAO)).toBe("1");
    expect(raoToTao("-42123456789")).toBe("-42.123456789");
  });

  it("formats amounts beyond the safe-integer range", () => {
    expect(raoToTao(123456789012345678901234567890123456789n)).toBe(
      "123456789012345678901234567890.123456789",
    );
  });

  it("rejects non-integer rao strings", () => {
    for (const bad of ["1.5", "", "1e3", "abc"]) {
      expect(() => raoToTao(bad), bad).toThrow(TypeError);
    }
  });

  it("round-trips with taoToRao", () => {
    for (const rao of [0n, 1n, -1n, 999_999_999n, RAO_PER_TAO, 1_250_500_000_000n, -7_654_321n, 10n ** 30n + 7n]) {
      expect(taoToRao(raoToTao(rao))).toBe(rao);
    }
    for (const tao of ["0", "1", "1.5", "-0.000000001", "42.123456789", "21000000"]) {
      expect(raoToTao(taoToRao(tao))).toBe(tao);
    }
  });
});

describe("computeEpochTiming", () => {
  it("reports epoch position and time estimates at the default block time", () => {
    expect(BLOCK_TIME_SECONDS).toBe(12);
    expect(computeEpochTiming(1000, 1, 360)).toEqual({
      block: 1000,
      netuid: 1,
      tempo: 360,
      epochIndex: 2,
      blocksSinceLastEpoch: 281,
      blocksUntilNextEpoch: 80,
      lastEpochBlock: 719,
      nextEpochBlock: 1080,
      blockTimeSeconds: 12,
      epochDurationSeconds: 4332,
      secondsUntilNextEpoch: 960,
      secondsSinceLastEpoch: 3372,
    });
  });

  it("reports zero elapsed and remaining time on an epoch block", () => {
    const timing = computeEpochTiming(1080, 1, 360);
    expect(timing.secondsUntilNextEpoch).toBe(0);
    expect(timing.secondsSinceLastEpoch).toBe(0);
    expect(timing.lastEpochBlock).toBe(1080);
    expect(timing.nextEpochBlock).toBe(1080);
  });

  it("uses a custom block time", () => {
    const timing = computeEpochTiming(1000, 1, 360, 6);
    expect(timing.blockTimeSeconds).toBe(6);
    expect(timing.epochDurationSeconds).toBe(2166);
    expect(timing.secondsUntilNextEpoch).toBe(480);
    expect(timing.secondsSinceLastEpoch).toBe(1686);
  });

  it("has no previous epoch before the first epoch block", () => {
    const timing = computeEpochTiming(0, 0, 360);
    expect(timing.lastEpochBlock).toBeNull();
    expect(timing.nextEpochBlock).toBe(359);
    expect(timing.secondsUntilNextEpoch).toBe(359 * 12);
  });

  it("stays exact at the largest chain values", () => {
    const timing = computeEpochTiming(0xffff_ffff, 0xffff, 0xffff, 86_400);
    expect(Number.isSafeInteger(timing.epochDurationSeconds)).toBe(true);
    expect(timing.epochDurationSeconds).toBe(65_536 * 86_400);
    expect(timing.secondsUntilNextEpoch).toBe(timing.blocksUntilNextEpoch * 86_400);
  });

  it("is deterministic across repeated calls", () => {
    expect(computeEpochTiming(5_123_456, 76, 360)).toEqual(computeEpochTiming(5_123_456, 76, 360));
  });

  it("rejects invalid block times", () => {
    for (const bad of [0, -12, 1.5, 86_401, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => computeEpochTiming(1000, 1, 360, bad), String(bad)).toThrow(RangeError);
    }
  });

  it("rejects invalid chain parameters", () => {
    expect(() => computeEpochTiming(-1, 1, 360)).toThrow(RangeError);
    expect(() => computeEpochTiming(1000, 65_536, 360)).toThrow(RangeError);
    expect(() => computeEpochTiming(1000, 1, 0)).toThrow(RangeError);
  });
});
