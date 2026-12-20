import { describe, expect, it } from "vitest";
import {
  buildColdkeyPortfolioSummaryTool,
  COLDKEY_PORTFOLIO_SUMMARY_QUALIFIED_NAME,
  coldkeyPortfolioSummaryToolDefinition,
  type PortfolioHolding,
  summarizeColdkeyPortfolio,
} from "../src/coldkey_portfolio_summary_tool.js";
import { handleMcpRequest, INTERNAL_ERROR, METHOD_NOT_FOUND } from "../src/rpc.js";

const TAO = 1_000_000_000n;

/** Build holdings from `[netuid, hotkey, stakeRao]` tuples, in the given order. */
function hold(...tuples: Array<[number, string, bigint | string]>): PortfolioHolding[] {
  return tuples.map(([netuid, hotkey, stakeRao]) => ({ netuid, hotkey, stakeRao }));
}

/**
 * One coldkey's holdings, deliberately unordered:
 * - SN1: 3 TAO to hk-a, 2 TAO to hk-b (5 TAO);
 * - SN3: 4 TAO to hk-a (4 TAO);
 * - SN2: 1 TAO to hk-c (1 TAO).
 * Total staked: 10 TAO over 3 distinct hotkeys.
 */
const HOLDINGS = hold([3, "hk-a", 4n * TAO], [1, "hk-b", 2n * TAO], [2, "hk-c", 1n * TAO], [1, "hk-a", 3n * TAO]);

describe("summarizeColdkeyPortfolio", () => {
  it("summarizes stake per subnet and in total", () => {
    expect(summarizeColdkeyPortfolio(HOLDINGS)).toEqual({
      subnets: [
        {
          netuid: 1,
          totalStakeRao: "5000000000",
          totalStakeTao: "5",
          shareOfPortfolioPercent: 50,
          hotkeyCount: 2,
          hotkeys: [
            { hotkey: "hk-a", stakeRao: "3000000000" },
            { hotkey: "hk-b", stakeRao: "2000000000" },
          ],
          largestHotkey: { hotkey: "hk-a", stakeRao: "3000000000" },
        },
        {
          netuid: 3,
          totalStakeRao: "4000000000",
          totalStakeTao: "4",
          shareOfPortfolioPercent: 40,
          hotkeyCount: 1,
          hotkeys: [{ hotkey: "hk-a", stakeRao: "4000000000" }],
          largestHotkey: { hotkey: "hk-a", stakeRao: "4000000000" },
        },
        {
          netuid: 2,
          totalStakeRao: "1000000000",
          totalStakeTao: "1",
          shareOfPortfolioPercent: 10,
          hotkeyCount: 1,
          hotkeys: [{ hotkey: "hk-c", stakeRao: "1000000000" }],
          largestHotkey: { hotkey: "hk-c", stakeRao: "1000000000" },
        },
      ],
      totals: {
        subnetCount: 3,
        hotkeyCount: 3,
        holdingCount: 4,
        totalStakeRao: "10000000000",
        totalStakeTao: "10",
        largestNetuid: 1,
      },
      summary: "Portfolio of 4 holdings across 3 subnets: total staked 10 TAO; largest subnet SN1 with 5 TAO (50%)",
    });
  });

  it("returns an empty summary for no holdings", () => {
    expect(summarizeColdkeyPortfolio([])).toEqual({
      subnets: [],
      totals: {
        subnetCount: 0,
        hotkeyCount: 0,
        holdingCount: 0,
        totalStakeRao: "0",
        totalStakeTao: "0",
        largestNetuid: null,
      },
      summary: "Portfolio of 0 holdings across 0 subnets: total staked 0 TAO; no subnet holds stake",
    });
  });

  it("reports null shares and no largest subnet when every stake is zero", () => {
    const report = summarizeColdkeyPortfolio(hold([2, "hk", 0n], [1, "hk", 0n]));
    expect(report.subnets.map((entry) => [entry.netuid, entry.shareOfPortfolioPercent])).toEqual([
      [1, null],
      [2, null],
    ]);
    expect(report.totals).toMatchObject({ totalStakeRao: "0", largestNetuid: null, holdingCount: 2, hotkeyCount: 1 });
    expect(report.summary).toContain("no subnet holds stake");
  });

  it("breaks subnet stake ties by ascending netuid", () => {
    const report = summarizeColdkeyPortfolio(hold([7, "hk", 5n], [2, "hk", 5n], [4, "hk", 9n], [0, "hk", 5n]));
    expect(report.subnets.map((entry) => entry.netuid)).toEqual([4, 0, 2, 7]);
    expect(report.totals.largestNetuid).toBe(4);
  });

  it("orders hotkeys within a subnet by descending stake, then hotkey, independent of locale", () => {
    const [entry] = summarizeColdkeyPortfolio(hold([1, "b", 5n], [1, "B", 5n], [1, "a", 5n], [1, "c", 9n])).subnets;
    // Code-unit order puts upper case before lower case.
    expect(entry.hotkeys.map((h) => h.hotkey)).toEqual(["c", "B", "a", "b"]);
    expect(entry.largestHotkey).toEqual({ hotkey: "c", stakeRao: "9" });
  });

  it("counts a hotkey staked on several subnets once in the totals", () => {
    const report = summarizeColdkeyPortfolio(hold([1, "hk", 1n], [2, "hk", 1n], [3, "hk-2", 1n]));
    expect(report.totals).toMatchObject({ subnetCount: 3, holdingCount: 3, hotkeyCount: 2 });
  });

  it("rounds shares half-up to two decimals", () => {
    // 1 / 3 = 33.333...% -> 33.33; 2 / 3 = 66.666...% -> 66.67.
    const thirds = summarizeColdkeyPortfolio(hold([1, "hk", 1n], [2, "hk", 2n]));
    expect(thirds.subnets.map((entry) => entry.shareOfPortfolioPercent)).toEqual([66.67, 33.33]);
    // 1 / 20,000 = 0.005% sits on the half-way point and rounds up to 0.01; 99.995% rounds up to 100.
    const halfway = summarizeColdkeyPortfolio(hold([1, "hk", 19_999n], [2, "hk", 1n]));
    expect(halfway.subnets.map((entry) => entry.shareOfPortfolioPercent)).toEqual([100, 0.01]);
    // 1 / 40,000 = 0.0025% is below the half-way point and rounds down to 0.
    const below = summarizeColdkeyPortfolio(hold([1, "hk", 39_999n], [2, "hk", 1n]));
    expect(below.subnets.map((entry) => entry.shareOfPortfolioPercent)).toEqual([100, 0]);
  });

  it("accepts decimal integer strings as stake amounts", () => {
    const report = summarizeColdkeyPortfolio(hold([1, "hk-1", "1500000000"], [1, "hk-2", 500_000_000n]));
    expect(report.subnets[0]).toMatchObject({ totalStakeRao: "2000000000", totalStakeTao: "2" });
  });

  it("formats fractional TAO exactly", () => {
    const report = summarizeColdkeyPortfolio(hold([5, "hk", 1n]));
    expect(report.totals.totalStakeTao).toBe("0.000000001");
    expect(report.summary).toBe(
      "Portfolio of 1 holdings across 1 subnets: total staked 0.000000001 TAO; " +
        "largest subnet SN5 with 0.000000001 TAO (100%)",
    );
  });

  it("stays exact for stakes beyond the float-safe range", () => {
    const big = 2n ** 64n;
    const report = summarizeColdkeyPortfolio(hold([1, "hk-1", big], [2, "hk-2", big + 1n]));
    expect(report.totals.totalStakeRao).toBe("36893488147419103233");
    expect(report.subnets.map((entry) => entry.totalStakeRao)).toEqual([(big + 1n).toString(), big.toString()]);
  });

  it("is deterministic and independent of holding order", () => {
    const forwards = summarizeColdkeyPortfolio(HOLDINGS);
    const backwards = summarizeColdkeyPortfolio([...HOLDINGS].reverse());
    expect(backwards).toEqual(forwards);
    expect(JSON.stringify(backwards)).toBe(JSON.stringify(forwards));
    expect(JSON.stringify(summarizeColdkeyPortfolio(HOLDINGS))).toBe(JSON.stringify(forwards));
  });

  it("does not mutate its input and returns plain JSON", () => {
    const holdings = hold([2, "hk", 5n], [1, "hk", 6n]);
    const report = summarizeColdkeyPortfolio(holdings);
    expect(holdings).toEqual(hold([2, "hk", 5n], [1, "hk", 6n]));
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });

  describe("input validation", () => {
    it("rejects a non-array holdings argument", () => {
      expect(() => summarizeColdkeyPortfolio(undefined as unknown as PortfolioHolding[])).toThrow(
        "summarizeColdkeyPortfolio: holdings must be an array",
      );
    });

    it("rejects non-object holdings", () => {
      expect(() => summarizeColdkeyPortfolio([null as unknown as PortfolioHolding])).toThrow(
        "holdings[0] must be a holding object",
      );
      expect(() => summarizeColdkeyPortfolio([[] as unknown as PortfolioHolding])).toThrow(TypeError);
    });

    it("rejects empty or non-string hotkeys", () => {
      expect(() => summarizeColdkeyPortfolio(hold([1, "  ", 1n]))).toThrow(
        "holdings[0].hotkey must be a non-empty string",
      );
      expect(() => summarizeColdkeyPortfolio(hold([1, 7 as unknown as string, 1n]))).toThrow(TypeError);
    });

    it("rejects out-of-range and non-integer netuids", () => {
      expect(() => summarizeColdkeyPortfolio(hold([-1, "hk", 1n]))).toThrow(
        "holdings[0].netuid must be an integer between 0 and 65535, got -1",
      );
      expect(() => summarizeColdkeyPortfolio(hold([65_536, "hk", 1n]))).toThrow(RangeError);
      expect(() => summarizeColdkeyPortfolio(hold([1.5, "hk", 1n]))).toThrow(RangeError);
    });

    it("accepts the boundary netuids 0 and 65535", () => {
      const report = summarizeColdkeyPortfolio(hold([0, "hk", 1n], [65_535, "hk", 1n]));
      expect(report.subnets.map((entry) => entry.netuid)).toEqual([0, 65_535]);
    });

    it("rejects negative, fractional and non-integer stake amounts", () => {
      expect(() => summarizeColdkeyPortfolio(hold([1, "hk", -1n]))).toThrow(
        "holdings[0].stakeRao must be a non-negative integer rao amount, got -1",
      );
      for (const stakeRao of ["-1", "1.5", "", "abc", " 1"]) {
        expect(() => summarizeColdkeyPortfolio(hold([1, "hk", stakeRao]))).toThrow(RangeError);
      }
      expect(() => summarizeColdkeyPortfolio([{ netuid: 1, hotkey: "hk", stakeRao: 5 as unknown as bigint }])).toThrow(
        "holdings[0].stakeRao must be a non-negative integer rao amount, got 5",
      );
    });

    it("rejects two holdings of the same hotkey on the same subnet", () => {
      expect(() => summarizeColdkeyPortfolio(hold([1, "hk", 1n], [1, "hk", 2n]))).toThrow(
        "more than one holding for hotkey hk on subnet 1",
      );
    });

    it("reports the holding index in the error message", () => {
      expect(() => summarizeColdkeyPortfolio(hold([1, "a", 1n], [2, "b", 1n], [-3, "c", 1n]))).toThrow(
        /^holdings\[2\]\.netuid/,
      );
    });
  });
});

describe("coldkeyPortfolioSummaryToolDefinition", () => {
  it("registers sn0_coldkey_portfolio_summary with a closed schema", () => {
    const def = coldkeyPortfolioSummaryToolDefinition();
    expect(def.name).toBe("coldkey_portfolio_summary");
    expect(def.qualifiedName).toBe("sn0_coldkey_portfolio_summary");
    expect(COLDKEY_PORTFOLIO_SUMMARY_QUALIFIED_NAME).toBe("sn0_coldkey_portfolio_summary");
    expect(def.subnetUid).toBe(0);
    expect(def.inputSchema).toMatchObject({
      type: "object",
      properties: {
        coldkey: { type: "string" },
        holdings: {
          type: "array",
          items: { type: "object", required: ["netuid", "hotkey", "stakeRao"], additionalProperties: false },
        },
      },
      required: ["coldkey", "holdings"],
      additionalProperties: false,
    });
    expect(def.description).toMatch(/read-only/i);
    expect(coldkeyPortfolioSummaryToolDefinition()).toEqual(def);
  });
});

describe("buildColdkeyPortfolioSummaryTool", () => {
  const tool = buildColdkeyPortfolioSummaryTool();
  const handler = tool.handlers[COLDKEY_PORTFOLIO_SUMMARY_QUALIFIED_NAME];

  function call(args: Record<string, unknown>) {
    return handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: COLDKEY_PORTFOLIO_SUMMARY_QUALIFIED_NAME, arguments: args },
      },
      [tool.definition],
      tool.handlers,
    );
  }

  it("exposes exactly one handler under the qualified name", () => {
    expect(tool.definition.qualifiedName).toBe("sn0_coldkey_portfolio_summary");
    expect(Object.keys(tool.handlers)).toEqual(["sn0_coldkey_portfolio_summary"]);
  });

  it("returns the coldkey with its portfolio summary", () => {
    expect(handler({ coldkey: "ck", holdings: HOLDINGS })).toEqual({
      coldkey: "ck",
      ...summarizeColdkeyPortfolio(HOLDINGS),
    });
    expect(handler({ coldkey: "ck", holdings: [] })).toEqual({ coldkey: "ck", ...summarizeColdkeyPortfolio([]) });
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    // JSON callers send stake as decimal strings.
    const holdings = HOLDINGS.map((holding) => ({ ...holding, stakeRao: holding.stakeRao.toString() }));
    const first = call({ coldkey: "ck", holdings });
    const second = call({ coldkey: "ck", holdings });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toEqual({ coldkey: "ck", ...summarizeColdkeyPortfolio(HOLDINGS) });
  });

  it.each([
    [{ holdings: [] }, /coldkey must be a non-empty string/],
    [{ coldkey: " ", holdings: [] }, /coldkey must be a non-empty string/],
    [{ coldkey: "ck" }, /holdings must be an array of stake holdings/],
    [{ coldkey: "ck", holdings: "nope" }, /holdings must be an array/],
    [{ coldkey: "ck", holdings: [{ netuid: 1, hotkey: "hk", stakeRao: 5 }] }, /holdings\[0\]\.stakeRao/],
    [{ coldkey: "ck", holdings: [], submit: true }, /unknown argument "submit"; sn0_coldkey_portfolio_summary is read-only/],
  ])("rejects invalid arguments %j", (args, error) => {
    expect(() => handler({ ...args })).toThrow(error as RegExp);
  });

  it("rejects unknown arguments before touching the holdings", () => {
    expect(() => handler({ coldkey: "ck", holdings: [null], sign: true })).toThrow(
      'unknown argument "sign"; sn0_coldkey_portfolio_summary is read-only',
    );
  });

  it("reports handler failures as tool errors", () => {
    expect(call({ coldkey: "ck", holdings: hold([1, "hk", 1n], [1, "hk", 2n]) }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_coldkey_portfolio_summary failed: more than one holding for hotkey hk on subnet 1",
    });
  });

  it("is discoverable through tools/list and unknown tools are not found", () => {
    const listed = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, [tool.definition], tool.handlers);
    expect(listed.result).toEqual({
      tools: [
        {
          name: "sn0_coldkey_portfolio_summary",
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
