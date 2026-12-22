import { describe, expect, it } from "vitest";
import { BLOCKS_PER_YEAR } from "../src/delegation_apr_breakdown_tool.js";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildValidatorDividendYieldTool,
  computeDividendYield,
  DIVIDEND_YIELD_UNITS,
  VALIDATOR_DIVIDEND_YIELD_TOOL,
  type DividendYieldInput,
  type DividendYieldSnapshot,
  type ValidatorDividendYieldReport,
} from "../src/validator_dividend_yield_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

/** 1000 TAO staked, 100_000 rao/block emission, 41_000 rao/block dividends. */
const INPUT: DividendYieldInput = {
  stakeRao: 1_000_000_000_000n,
  emissionRaoPerBlock: 100_000n,
  dividendRaoPerBlock: 41_000n,
};

const SNAPSHOT: DividendYieldSnapshot = { ...INPUT, block: 4_200 };

function setup(snap: DividendYieldSnapshot = SNAPSHOT, policy: Partial<GuardPolicy> = {}) {
  const reads: [number, string][] = [];
  const tool = buildValidatorDividendYieldTool({
    reader: {
      dividendYieldInputs: (netuid, hotkey) => {
        reads.push([netuid, hotkey]);
        return netuid === 5 && hotkey === "5Alice" ? snap : undefined;
      },
    },
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[VALIDATOR_DIVIDEND_YIELD_TOOL], reads };
}

describe("computeDividendYield", () => {
  it("computes annual dividend and emission yield with units", () => {
    expect(computeDividendYield(INPUT)).toEqual({
      stakeRao: "1000000000000",
      stakeTao: "1000",
      emissionRaoPerBlock: "100000",
      dividendRaoPerBlock: "41000",
      blocksPerYear: 2_628_000,
      annualEmissionRao: "262800000000",
      annualDividendRao: "107748000000",
      dividendShare: 0.41,
      emissionYield: 0.2628,
      dividendYield: 0.107748,
      emissionYieldPercent: 26.28,
      dividendYieldPercent: 10.7748,
      units: {
        amounts: "rao",
        perBlockAmounts: "rao/block",
        annualizedAmounts: "rao/year",
        stakeTao: "tao",
        yields: "fraction/year",
        yieldPercents: "percent/year",
        dividendShare: "fraction",
      },
    });
  });

  it("is deterministic and does not mutate its input", () => {
    const input = { ...INPUT };
    const first = computeDividendYield(input);
    expect(computeDividendYield(input)).toEqual(first);
    expect(input).toEqual(INPUT);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });

  it("reports a full dividend share when dividends equal emission", () => {
    const record = computeDividendYield({ ...INPUT, dividendRaoPerBlock: 100_000n });
    expect(record.dividendShare).toBe(1);
    expect(record.dividendYield).toBe(record.emissionYield);
    expect(record.dividendYieldPercent).toBe(record.emissionYieldPercent);
  });

  it("reports zero yields and share when there is no emission", () => {
    const record = computeDividendYield({ ...INPUT, emissionRaoPerBlock: 0n, dividendRaoPerBlock: 0n });
    expect(record).toMatchObject({
      annualEmissionRao: "0",
      annualDividendRao: "0",
      dividendShare: 0,
      emissionYield: 0,
      dividendYield: 0,
      emissionYieldPercent: 0,
      dividendYieldPercent: 0,
    });
  });

  it("reports zero dividend yield when emission earns no dividends", () => {
    const record = computeDividendYield({ ...INPUT, dividendRaoPerBlock: 0n });
    expect(record).toMatchObject({ dividendShare: 0, dividendYield: 0, emissionYield: 0.2628 });
  });

  it("rounds repeating fractions to fixed decimals", () => {
    const record = computeDividendYield({
      stakeRao: 3n * BigInt(BLOCKS_PER_YEAR),
      emissionRaoPerBlock: 2n,
      dividendRaoPerBlock: 1n,
    });
    expect(record).toMatchObject({
      stakeTao: "0.007884",
      dividendShare: 0.5,
      emissionYield: 0.666667,
      dividendYield: 0.333333,
      emissionYieldPercent: 66.6667,
      dividendYieldPercent: 33.3333,
    });
  });

  it("rounds exact halves up", () => {
    const record = computeDividendYield({
      stakeRao: 2_000_000n * BigInt(BLOCKS_PER_YEAR),
      emissionRaoPerBlock: 1n,
      dividendRaoPerBlock: 1n,
    });
    expect(record.dividendYield).toBe(0.000001);
    expect(record.dividendYieldPercent).toBe(0.0001);

    const share = computeDividendYield({ stakeRao: 1n, emissionRaoPerBlock: 2_000_000n, dividendRaoPerBlock: 1n });
    expect(share.dividendShare).toBe(0.000001);
  });

  it("rounds amounts below half a unit down to zero", () => {
    const record = computeDividendYield({
      stakeRao: 10n ** 18n,
      emissionRaoPerBlock: 1n,
      dividendRaoPerBlock: 1n,
    });
    expect(record.annualDividendRao).toBe("2628000");
    expect(record.dividendYield).toBe(0);
    expect(record.dividendYieldPercent).toBe(0);
  });

  it("stays exact for yields above 100% and very large amounts", () => {
    const record = computeDividendYield({
      stakeRao: 1n,
      emissionRaoPerBlock: 10n ** 15n,
      dividendRaoPerBlock: 10n ** 15n,
    });
    expect(record.annualDividendRao).toBe("2628000000000000000000");
    expect(record.dividendYield).toBe(2.628e21);
    expect(Number.isFinite(record.dividendYieldPercent)).toBe(true);
  });

  it("shares one frozen units object across records", () => {
    expect(computeDividendYield(INPUT).units).toBe(DIVIDEND_YIELD_UNITS);
  });

  it("rejects non-positive stake", () => {
    expect(() => computeDividendYield({ ...INPUT, stakeRao: 0n })).toThrow("stakeRao must be positive, got 0");
    expect(() => computeDividendYield({ ...INPUT, stakeRao: -1n })).toThrow("stakeRao must be non-negative, got -1");
  });

  it("rejects negative emission and dividends", () => {
    expect(() => computeDividendYield({ ...INPUT, emissionRaoPerBlock: -1n })).toThrow(RangeError);
    expect(() => computeDividendYield({ ...INPUT, dividendRaoPerBlock: -1n })).toThrow(
      "dividendRaoPerBlock must be non-negative, got -1",
    );
  });

  it("rejects dividends that exceed emission", () => {
    expect(() => computeDividendYield({ ...INPUT, dividendRaoPerBlock: 100_001n })).toThrow(
      "dividendRaoPerBlock 100001 exceeds emissionRaoPerBlock 100000",
    );
  });

  it("rejects non-bigint amounts and non-object input", () => {
    const numeric = { ...INPUT, stakeRao: 1_000 } as unknown as DividendYieldInput;
    expect(() => computeDividendYield(numeric)).toThrow("stakeRao must be a bigint rao amount, got 1000");
    const missing = { stakeRao: 1n, emissionRaoPerBlock: 1n } as unknown as DividendYieldInput;
    expect(() => computeDividendYield(missing)).toThrow(TypeError);
    expect(() => computeDividendYield(null as unknown as DividendYieldInput)).toThrow(
      "dividend yield input must be an object",
    );
  });
});

describe("buildValidatorDividendYieldTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(VALIDATOR_DIVIDEND_YIELD_TOOL).toBe("sn0_validator_dividend_yield");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "validator_dividend_yield",
      qualifiedName: "sn0_validator_dividend_yield",
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_validator_dividend_yield"]);
  });

  it("reports the dividend yield of the requested validator", () => {
    const { handler, reads } = setup();
    const report = handler({ netuid: 5, hotkey: "5Alice" }) as ValidatorDividendYieldReport;
    expect(reads).toEqual([[5, "5Alice"]]);
    expect(report).toEqual({ netuid: 5, hotkey: "5Alice", block: 4_200, ...computeDividendYield(INPUT) });
  });

  it("is deterministic across repeated calls", () => {
    const { handler } = setup();
    expect(handler({ netuid: 5, hotkey: "5Alice" })).toEqual(handler({ netuid: 5, hotkey: "5Alice" }));
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_validator_dividend_yield", arguments: { netuid: 5, hotkey: "5Alice" } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({
      netuid: 5,
      hotkey: "5Alice",
      dividendYield: 0.107748,
      units: { yields: "fraction/year" },
    });
  });

  it("rejects invalid arguments", () => {
    const { handler, reads } = setup();
    expect(() => handler({ hotkey: "5Alice" })).toThrow(RangeError);
    expect(() => handler({ netuid: -1, hotkey: "5Alice" })).toThrow("netuid must be an integer");
    expect(() => handler({ netuid: 1.5, hotkey: "5Alice" })).toThrow(RangeError);
    expect(() => handler({ netuid: 65_536, hotkey: "5Alice" })).toThrow(RangeError);
    expect(() => handler({ netuid: 5 })).toThrow("hotkey must be a non-empty string");
    expect(() => handler({ netuid: 5, hotkey: "" })).toThrow(TypeError);
    expect(() => handler({ netuid: 5, hotkey: "5Alice", verbose: true })).toThrow('unknown argument "verbose"');
    expect(reads).toEqual([]);
  });

  it("refuses extrinsic-style arguments without reading inputs", () => {
    const { handler, reads } = setup();
    expect(() => handler({ netuid: 5, hotkey: "5Alice", submit: true })).toThrow(
      'refusing mutating/extrinsic call: "sn0_validator_dividend_yield" is read-only (argument "submit")',
    );
    expect(() => handler({ netuid: 5, hotkey: "5Alice", stake: 1 })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler({ netuid: 5, hotkey: "5Alice", mnemonic: "hunter2" })).toThrow(
      "refusing mutating/extrinsic call",
    );
    expect(reads).toEqual([]);
  });

  it("errors when no inputs are available", () => {
    expect(() => setup().handler({ netuid: 5, hotkey: "5Bob" })).toThrow(
      'no dividend yield inputs for hotkey "5Bob" on netuid 5',
    );
  });

  it("rejects invalid injected inputs", () => {
    const bad = { ...SNAPSHOT, dividendRaoPerBlock: 200_000n };
    expect(() => setup(bad).handler({ netuid: 5, hotkey: "5Alice" })).toThrow(RangeError);
  });

  it("honours the guard netuid allow-list and rate limit", () => {
    const denied = setup(SNAPSHOT, { allowedNetuids: [1] });
    expect(() => denied.handler({ netuid: 5, hotkey: "5Alice" })).toThrow(
      "guard rejected call: netuid 5 is not in the allowed netuids",
    );
    expect(denied.reads).toEqual([]);

    const limited = setup(SNAPSHOT, { maxCallsPerMinute: 1 }).handler;
    limited({ netuid: 5, hotkey: "5Alice" });
    expect(() => limited({ netuid: 5, hotkey: "5Alice" })).toThrow("guard rejected call");
  });

  it("reports handler failures as tool errors over MCP", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_validator_dividend_yield", arguments: { netuid: 6, hotkey: "5Alice" } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: 'Tool sn0_validator_dividend_yield failed: no dividend yield inputs for hotkey "5Alice" on netuid 6',
    });
  });
});
