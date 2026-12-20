import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildValidatorDividendShareTool,
  computeValidatorDividendShares,
  VALIDATOR_DIVIDEND_SHARE_TOOL,
  type ValidatorDividendRecord,
  type ValidatorDividendShareReport,
  type ValidatorDividendSnapshot,
} from "../src/validator_dividend_share_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

const RECORDS: ValidatorDividendRecord[] = [
  { hotkey: "5Alice", stake: 600, dividends: 30 },
  { hotkey: "5Bob", stake: 300, dividends: 60 },
  { hotkey: "5Carol", stake: 100, dividends: 10 },
];

function snapshot(validators: readonly ValidatorDividendRecord[] = RECORDS, block = 1_000): ValidatorDividendSnapshot {
  return { block, validators };
}

function setup(snap: ValidatorDividendSnapshot = snapshot(), policy: Partial<GuardPolicy> = {}) {
  const reads: number[] = [];
  const tool = buildValidatorDividendShareTool({
    reader: {
      validatorDividends: (netuid) => {
        reads.push(netuid);
        return netuid === 5 ? snap : undefined;
      },
    },
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[VALIDATOR_DIVIDEND_SHARE_TOOL], reads };
}

describe("computeValidatorDividendShares", () => {
  it("computes stake share, dividend share and their delta per validator", () => {
    expect(computeValidatorDividendShares(RECORDS)).toEqual({
      validatorCount: 3,
      totalStake: 1_000,
      totalDividends: 100,
      shares: [
        { hotkey: "5Bob", stake: 300, dividends: 60, stakeShare: 0.3, dividendShare: 0.6, shareDelta: 0.3 },
        { hotkey: "5Alice", stake: 600, dividends: 30, stakeShare: 0.6, dividendShare: 0.3, shareDelta: -0.3 },
        { hotkey: "5Carol", stake: 100, dividends: 10, stakeShare: 0.1, dividendShare: 0.1, shareDelta: 0 },
      ],
    });
  });

  it("is independent of input order", () => {
    const reversed = [...RECORDS].reverse();
    expect(computeValidatorDividendShares(reversed)).toEqual(computeValidatorDividendShares(RECORDS));
  });

  it("breaks dividend share ties by hotkey ascending", () => {
    const summary = computeValidatorDividendShares([
      { hotkey: "c", stake: 1, dividends: 5 },
      { hotkey: "a", stake: 3, dividends: 5 },
      { hotkey: "b", stake: 2, dividends: 5 },
    ]);
    expect(summary.shares.map((s) => s.hotkey)).toEqual(["a", "b", "c"]);
  });

  it("gives a single validator the whole share", () => {
    expect(computeValidatorDividendShares([{ hotkey: "solo", stake: 42, dividends: 7 }])).toEqual({
      validatorCount: 1,
      totalStake: 42,
      totalDividends: 7,
      shares: [{ hotkey: "solo", stake: 42, dividends: 7, stakeShare: 1, dividendShare: 1, shareDelta: 0 }],
    });
  });

  it("handles empty records", () => {
    expect(computeValidatorDividendShares([])).toEqual({
      validatorCount: 0,
      totalStake: 0,
      totalDividends: 0,
      shares: [],
    });
  });

  it("reports zero shares when total stake and dividends are zero", () => {
    const summary = computeValidatorDividendShares([
      { hotkey: "a", stake: 0, dividends: 0 },
      { hotkey: "b", stake: 0, dividends: 0 },
    ]);
    expect(summary.totalStake).toBe(0);
    expect(summary.totalDividends).toBe(0);
    for (const s of summary.shares) {
      expect(s).toMatchObject({ stakeShare: 0, dividendShare: 0, shareDelta: 0 });
      expect(Object.is(s.shareDelta, -0)).toBe(false);
    }
  });

  it("handles staked validators that earned no dividends", () => {
    const summary = computeValidatorDividendShares([
      { hotkey: "a", stake: 1, dividends: 0 },
      { hotkey: "b", stake: 3, dividends: 0 },
    ]);
    expect(summary.shares).toEqual([
      { hotkey: "a", stake: 1, dividends: 0, stakeShare: 0.25, dividendShare: 0, shareDelta: -0.25 },
      { hotkey: "b", stake: 3, dividends: 0, stakeShare: 0.75, dividendShare: 0, shareDelta: -0.75 },
    ]);
  });

  it("rounds amounts and shares to 6 decimals", () => {
    const summary = computeValidatorDividendShares([
      { hotkey: "a", stake: 1, dividends: 1 / 3 },
      { hotkey: "b", stake: 2, dividends: 2 / 3 },
    ]);
    expect(summary.totalDividends).toBe(1);
    expect(summary.shares[0]).toEqual({
      hotkey: "b",
      stake: 2,
      dividends: 0.666667,
      stakeShare: 0.666667,
      dividendShare: 0.666667,
      shareDelta: 0,
    });
  });

  it("ignores extra fields and does not mutate its input", () => {
    const input = [
      { hotkey: "b", stake: 1, dividends: 1, uid: 7 },
      { hotkey: "a", stake: 1, dividends: 3, uid: 2 },
    ];
    const copy = structuredClone(input);
    const summary = computeValidatorDividendShares(input);
    expect(summary.shares[0]).toEqual({
      hotkey: "a",
      stake: 1,
      dividends: 3,
      stakeShare: 0.5,
      dividendShare: 0.75,
      shareDelta: 0.25,
    });
    expect(input).toEqual(copy);
  });

  it("rejects negative or non-finite stake and dividends", () => {
    expect(() => computeValidatorDividendShares([{ hotkey: "a", stake: -1, dividends: 0 }])).toThrow(
      "stake must be a finite non-negative number, got -1",
    );
    expect(() => computeValidatorDividendShares([{ hotkey: "a", stake: Number.NaN, dividends: 0 }])).toThrow(
      RangeError,
    );
    expect(() => computeValidatorDividendShares([{ hotkey: "a", stake: 1, dividends: -0.5 }])).toThrow(
      "dividends must be a finite non-negative number",
    );
    expect(() =>
      computeValidatorDividendShares([{ hotkey: "a", stake: 1, dividends: Number.POSITIVE_INFINITY }]),
    ).toThrow(RangeError);
    const nonNumeric = [{ hotkey: "a", stake: "1", dividends: 0 }] as unknown as ValidatorDividendRecord[];
    expect(() => computeValidatorDividendShares(nonNumeric)).toThrow(RangeError);
  });

  it("rejects missing and duplicate hotkeys", () => {
    expect(() => computeValidatorDividendShares([{ hotkey: "", stake: 1, dividends: 1 }])).toThrow(
      "hotkey must be a non-empty string",
    );
    const missing = [{ stake: 1, dividends: 1 }] as unknown as ValidatorDividendRecord[];
    expect(() => computeValidatorDividendShares(missing)).toThrow(TypeError);
    expect(() =>
      computeValidatorDividendShares([
        { hotkey: "a", stake: 1, dividends: 1 },
        { hotkey: "a", stake: 2, dividends: 2 },
      ]),
    ).toThrow('duplicate hotkey "a"');
  });
});

describe("buildValidatorDividendShareTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(VALIDATOR_DIVIDEND_SHARE_TOOL).toBe("sn0_validator_dividend_share");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "validator_dividend_share",
      qualifiedName: "sn0_validator_dividend_share",
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_validator_dividend_share"]);
  });

  it("reports dividend shares for the requested subnet", () => {
    const { handler, reads } = setup();
    const report = handler({ netuid: 5 }) as ValidatorDividendShareReport;
    expect(reads).toEqual([5]);
    expect(report).toEqual({ netuid: 5, block: 1_000, ...computeValidatorDividendShares(RECORDS) });
  });

  it("is deterministic across repeated calls", () => {
    const { handler } = setup();
    expect(handler({ netuid: 5 })).toEqual(handler({ netuid: 5 }));
  });

  it("handles a subnet without validators", () => {
    const { handler } = setup(snapshot([], 42));
    expect(handler({ netuid: 5 })).toEqual({
      netuid: 5,
      block: 42,
      validatorCount: 0,
      totalStake: 0,
      totalDividends: 0,
      shares: [],
    });
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_validator_dividend_share", arguments: { netuid: 5 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({ netuid: 5, validatorCount: 3, totalDividends: 100 });
  });

  it("rejects invalid arguments", () => {
    const { handler } = setup();
    expect(() => handler({})).toThrow(RangeError);
    expect(() => handler({ netuid: -1 })).toThrow("netuid must be an integer");
    expect(() => handler({ netuid: 1.5 })).toThrow(RangeError);
    expect(() => handler({ netuid: 65_536 })).toThrow(RangeError);
    expect(() => handler({ netuid: "5" })).toThrow(RangeError);
    expect(() => handler({ netuid: 5, verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses extrinsic-style arguments without reading the chain", () => {
    const { handler, reads } = setup();
    expect(() => handler({ netuid: 5, submit: true })).toThrow(
      'refusing mutating/extrinsic call: "sn0_validator_dividend_share" is read-only (argument "submit")',
    );
    expect(() => handler({ netuid: 5, extrinsic: "0x00" })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler({ netuid: 5, mnemonic: "hunter2" })).toThrow("refusing mutating/extrinsic call");
    expect(reads).toEqual([]);
  });

  it("errors on an unknown subnet", () => {
    expect(() => setup().handler({ netuid: 6 })).toThrow("subnet 6 does not exist");
  });

  it("rejects snapshots with invalid records", () => {
    const bad = snapshot([{ hotkey: "a", stake: -1, dividends: 0 }]);
    expect(() => setup(bad).handler({ netuid: 5 })).toThrow(RangeError);
  });

  it("honours the guard netuid allow-list and rate limit", () => {
    const denied = setup(snapshot(), { allowedNetuids: [1] });
    expect(() => denied.handler({ netuid: 5 })).toThrow("guard rejected call: netuid 5 is not in the allowed netuids");
    expect(denied.reads).toEqual([]);

    const limited = setup(snapshot(), { maxCallsPerMinute: 1 }).handler;
    limited({ netuid: 5 });
    expect(() => limited({ netuid: 5 })).toThrow("guard rejected call");
  });

  it("reports handler failures as tool errors over MCP", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_validator_dividend_share", arguments: { netuid: 6 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_validator_dividend_share failed: subnet 6 does not exist",
    });
  });
});
