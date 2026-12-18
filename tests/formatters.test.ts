import { describe, expect, it } from "vitest";
import {
  formatBlockAge,
  formatRaoToTao,
  formatSubnetLabel,
} from "../src/formatters.js";

describe("formatRaoToTao", () => {
  it.each([
    [0n, "0"],
    [1n, "0.000000001"],
    [10n, "0.00000001"],
    [999_999_999n, "0.999999999"],
    [1_000_000_000n, "1"],
    [1_500_000_000n, "1.5"],
    [1_000_000_001n, "1.000000001"],
    [123_456_789_012n, "123.456789012"],
    [21_000_000_000_000_000n, "21000000"],
  ])("formats %s rao as %s TAO", (rao, expected) => {
    expect(formatRaoToTao(rao)).toBe(expected);
  });

  it("formats negative amounts with a leading minus", () => {
    expect(formatRaoToTao(-1n)).toBe("-0.000000001");
    expect(formatRaoToTao(-2_500_000_000n)).toBe("-2.5");
    expect(formatRaoToTao(-0n)).toBe("0");
  });

  it("accepts decimal integer strings", () => {
    expect(formatRaoToTao("0")).toBe("0");
    expect(formatRaoToTao("1500000000")).toBe("1.5");
    expect(formatRaoToTao("-1")).toBe("-0.000000001");
    expect(formatRaoToTao("000042")).toBe("0.000000042");
  });

  it("is exact far beyond Number.MAX_SAFE_INTEGER", () => {
    const rao = 123_456_789_012_345_678_901_234_567_891n;

    expect(formatRaoToTao(rao)).toBe("123456789012345678901.234567891");
    expect(formatRaoToTao(rao.toString())).toBe("123456789012345678901.234567891");
    expect(formatRaoToTao(9_007_199_254_740_993n)).toBe("9007199.254740993");
  });

  it("gives the same result for bigint and string inputs", () => {
    for (const rao of [0n, 7n, 1_000_000_000n, 98_765_432_123n, -5n]) {
      expect(formatRaoToTao(rao.toString())).toBe(formatRaoToTao(rao));
    }
  });

  it.each(["", " 1", "1 ", "1.5", "1e9", "0x10", "+1", "-", "--1", "abc", "1_000"])(
    "rejects malformed string %j",
    (rao) => {
      expect(() => formatRaoToTao(rao)).toThrow(TypeError);
    },
  );

  it("rejects non-bigint, non-string inputs", () => {
    expect(() => formatRaoToTao(1 as unknown as bigint)).toThrow(TypeError);
    expect(() => formatRaoToTao(undefined as unknown as bigint)).toThrow(TypeError);
  });
});

describe("formatBlockAge", () => {
  it.each([
    [0, "just now"],
    [1, "12s ago"],
    [5, "1m ago"],
    [6, "1m 12s ago"],
    [100, "20m ago"],
    [300, "1h ago"],
    [306, "1h 1m ago"],
    [301, "1h ago"],
    [7_200, "1d ago"],
    [7_500, "1d 1h ago"],
    [216_000, "30d ago"],
  ])("formats %s blocks at the default 12s block time as %s", (blocks, expected) => {
    expect(formatBlockAge(blocks)).toBe(expected);
  });

  it("honours a custom block time", () => {
    expect(formatBlockAge(1, 1)).toBe("1s ago");
    expect(formatBlockAge(90, 1)).toBe("1m 30s ago");
    expect(formatBlockAge(3, 6)).toBe("18s ago");
    expect(formatBlockAge(1, 86_400)).toBe("1d ago");
  });

  it("stays exact when blocks * blockTimeS exceeds Number.MAX_SAFE_INTEGER", () => {
    // 9007199254740991 * 12 s = 108086391056891892 s
    expect(formatBlockAge(Number.MAX_SAFE_INTEGER)).toBe("1250999896491d 19h ago");
  });

  it("is deterministic for identical inputs", () => {
    expect(formatBlockAge(12_345, 12)).toBe(formatBlockAge(12_345, 12));
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid blocks %s",
    (blocks) => {
      expect(() => formatBlockAge(blocks)).toThrow(/blocks/);
    },
  );

  it.each([0, -12, 0.5, 12.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid blockTimeS %s",
    (blockTimeS) => {
      expect(() => formatBlockAge(10, blockTimeS)).toThrow(RangeError);
    },
  );
});

describe("formatSubnetLabel", () => {
  it("formats a bare netuid", () => {
    expect(formatSubnetLabel(0)).toBe("SN0");
    expect(formatSubnetLabel(76)).toBe("SN76");
    expect(formatSubnetLabel(65_535)).toBe("SN65535");
  });

  it("appends a name in parentheses", () => {
    expect(formatSubnetLabel(76, "Prepare PR")).toBe("SN76 (Prepare PR)");
    expect(formatSubnetLabel(1, "apex")).toBe("SN1 (apex)");
  });

  it("trims and collapses whitespace in the name", () => {
    expect(formatSubnetLabel(3, "  Templar \t subnet\n")).toBe("SN3 (Templar subnet)");
  });

  it("omits blank or missing names", () => {
    expect(formatSubnetLabel(8, "")).toBe("SN8");
    expect(formatSubnetLabel(8, "   ")).toBe("SN8");
    expect(formatSubnetLabel(8, undefined)).toBe("SN8");
  });

  it("preserves non-ASCII names", () => {
    expect(formatSubnetLabel(19, "τ-nineteen")).toBe("SN19 (τ-nineteen)");
  });

  it.each([-1, 1.5, 65_536, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid netuid %s",
    (netuid) => {
      expect(() => formatSubnetLabel(netuid, "x")).toThrow(RangeError);
    },
  );
});
