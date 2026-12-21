import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildValidatorTakeComparatorTool,
  compareValidatorTakes,
  takeRawToBps,
  VALIDATOR_TAKE_COMPARATOR_TOOL,
  type ValidatorTake,
  type ValidatorTakeReader,
} from "../src/validator_take_comparator_tool.js";

const BLOCK = 4_200;
const TAO = 1_000_000_000n;

/** Nearest u16 take for a basis-point take. */
function bpsToRaw(bps: number): number {
  return Math.round((bps * 65_535) / 10_000);
}

function validator(uid: number, takeBps: number, stakeTao: bigint): ValidatorTake {
  return { uid, hotkey: `hk${uid}`, takeRaw: bpsToRaw(takeBps), stakeRao: stakeTao * TAO };
}

/** Median take is 900 bps; uid 2 is a low outlier and uid 0 a high one. */
function sampleValidators(): ValidatorTake[] {
  return [
    validator(0, 1_800, 1_000n),
    validator(1, 900, 2_000n),
    validator(2, 0, 500n),
    validator(3, 900, 3_000n),
    validator(4, 1_000, 0n),
  ];
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function makeReader(subnets: Map<number, readonly ValidatorTake[]>): ValidatorTakeReader {
  return {
    currentBlock: () => BLOCK,
    validatorTakes: (netuid) => subnets.get(netuid),
  };
}

function setup(validators: readonly ValidatorTake[] = sampleValidators(), guard = new CallGuard(openPolicy)) {
  return buildValidatorTakeComparatorTool({
    reader: makeReader(new Map([[7, validators]])),
    guard,
    now: () => 0,
  });
}

describe("validator take comparator tool definition", () => {
  it("registers sn0_validator_take_comparator under the hub netuid", () => {
    const { definition, handlers } = setup();
    expect(VALIDATOR_TAKE_COMPARATOR_TOOL).toBe("sn0_validator_take_comparator");
    expect(definition).toMatchObject({ qualifiedName: "sn0_validator_take_comparator", subnetUid: 0 });
    expect(definition.inputSchema).toMatchObject({ required: ["netuid"], additionalProperties: false });
    expect(Object.keys(handlers)).toEqual(["sn0_validator_take_comparator"]);
  });
});

describe("takeRawToBps", () => {
  it("converts on-chain u16 takes to whole basis points", () => {
    expect(takeRawToBps(0)).toBe(0);
    expect(takeRawToBps(11_796)).toBe(1_800);
    expect(takeRawToBps(32_768)).toBe(5_000);
    expect(takeRawToBps(65_535)).toBe(10_000);
  });

  it("round-trips every basis-point value", () => {
    for (let bps = 0; bps <= 10_000; bps++) {
      expect(takeRawToBps(bpsToRaw(bps))).toBe(bps);
    }
  });
});

describe("compareValidatorTakes", () => {
  it("ranks takes with effective take at stake, summary and outlier flags", () => {
    expect(compareValidatorTakes(sampleValidators())).toEqual({
      validatorCount: 5,
      outlierThresholdBps: 500,
      totalStakeTao: "6500.000000000",
      totalEffectiveTakeTao: "630.000000000",
      summary: {
        minTakeBps: 0,
        maxTakeBps: 1_800,
        medianTakeBps: 900,
        meanTakeBps: 920,
        stakeWeightedTakeBps: 969,
      },
      validators: [
        {
          uid: 2,
          hotkey: "hk2",
          rank: 1,
          takeBps: 0,
          takePercent: 0,
          stakeTao: "500.000000000",
          effectiveTakeTao: "0.000000000",
          deviationBps: -900,
          outlier: "low",
        },
        {
          uid: 3,
          hotkey: "hk3",
          rank: 2,
          takeBps: 900,
          takePercent: 9,
          stakeTao: "3000.000000000",
          effectiveTakeTao: "270.000000000",
          deviationBps: 0,
          outlier: null,
        },
        {
          uid: 1,
          hotkey: "hk1",
          rank: 3,
          takeBps: 900,
          takePercent: 9,
          stakeTao: "2000.000000000",
          effectiveTakeTao: "180.000000000",
          deviationBps: 0,
          outlier: null,
        },
        {
          uid: 4,
          hotkey: "hk4",
          rank: 4,
          takeBps: 1_000,
          takePercent: 10,
          stakeTao: "0.000000000",
          effectiveTakeTao: "0.000000000",
          deviationBps: 100,
          outlier: null,
        },
        {
          uid: 0,
          hotkey: "hk0",
          rank: 5,
          takeBps: 1_800,
          takePercent: 18,
          stakeTao: "1000.000000000",
          effectiveTakeTao: "180.000000000",
          deviationBps: 900,
          outlier: "high",
        },
      ],
    });
  });

  it("breaks take ties by larger stake, then ascending uid", () => {
    const tied = [validator(9, 500, 10n), validator(2, 500, 10n), validator(5, 500, 20n), validator(1, 500, 10n)];
    expect(compareValidatorTakes(tied).validators.map((v) => [v.uid, v.rank])).toEqual([
      [5, 1],
      [1, 2],
      [2, 3],
      [9, 4],
    ]);
  });

  it("compares stakes exactly in rao when breaking ties", () => {
    const tied: ValidatorTake[] = [
      { uid: 0, hotkey: "hk0", takeRaw: 1_000, stakeRao: 2n ** 60n },
      { uid: 1, hotkey: "hk1", takeRaw: 1_000, stakeRao: 2n ** 60n + 1n },
    ];
    expect(compareValidatorTakes(tied).validators.map((v) => v.uid)).toEqual([1, 0]);
  });

  it("applies the outlier threshold strictly and honours a custom threshold", () => {
    const flags = (threshold?: number) =>
      compareValidatorTakes(sampleValidators(), threshold).validators.map((v) => [v.uid, v.outlier]);
    expect(flags(900)).toEqual([
      [2, null],
      [3, null],
      [1, null],
      [4, null],
      [0, null],
    ]);
    expect(flags(0)).toEqual([
      [2, "low"],
      [3, null],
      [1, null],
      [4, "high"],
      [0, "high"],
    ]);
    expect(compareValidatorTakes(sampleValidators(), 899).validators.map((v) => v.outlier)).toEqual([
      "low",
      null,
      null,
      null,
      "high",
    ]);
  });

  it("averages the two middle takes for an even validator count", () => {
    const report = compareValidatorTakes([
      validator(0, 100, 1n),
      validator(1, 200, 1n),
      validator(2, 400, 1n),
      validator(3, 2_000, 1n),
    ]);
    expect(report.summary).toMatchObject({ medianTakeBps: 300, meanTakeBps: 675, stakeWeightedTakeBps: 675 });
    expect(report.validators.map((v) => [v.uid, v.deviationBps, v.outlier])).toEqual([
      [0, -200, null],
      [1, -100, null],
      [2, 100, null],
      [3, 1_700, "high"],
    ]);
  });

  it("handles 0% and 100% takes at the u16 bounds", () => {
    const report = compareValidatorTakes([
      { uid: 0, hotkey: "hk0", takeRaw: 0, stakeRao: 5n * TAO },
      { uid: 1, hotkey: "hk1", takeRaw: 65_535, stakeRao: 5n * TAO },
    ]);
    expect(report.validators.map((v) => [v.uid, v.takeBps, v.takePercent, v.effectiveTakeTao])).toEqual([
      [0, 0, 0, "0.000000000"],
      [1, 10_000, 100, "5.000000000"],
    ]);
    expect(report.summary.stakeWeightedTakeBps).toBe(5_000);
  });

  it("floors effective take to whole rao", () => {
    const report = compareValidatorTakes([{ uid: 0, hotkey: "hk0", takeRaw: bpsToRaw(1), stakeRao: 9_999n }]);
    expect(report.validators[0].effectiveTakeTao).toBe("0.000000000");
    expect(report.totalStakeTao).toBe("0.000009999");
  });

  it("reports a null stake-weighted take when no validator has stake", () => {
    const report = compareValidatorTakes([validator(0, 100, 0n), validator(1, 300, 0n)]);
    expect(report.summary).toEqual({
      minTakeBps: 100,
      maxTakeBps: 300,
      medianTakeBps: 200,
      meanTakeBps: 200,
      stakeWeightedTakeBps: null,
    });
  });

  it("returns an empty comparison for a snapshot without validators", () => {
    expect(compareValidatorTakes([])).toEqual({
      validatorCount: 0,
      outlierThresholdBps: 500,
      totalStakeTao: "0.000000000",
      totalEffectiveTakeTao: "0.000000000",
      summary: {
        minTakeBps: null,
        maxTakeBps: null,
        medianTakeBps: null,
        meanTakeBps: null,
        stakeWeightedTakeBps: null,
      },
      validators: [],
    });
  });

  it("rejects malformed validators and thresholds", () => {
    const compare = (validators: ValidatorTake[], threshold?: number) => () =>
      compareValidatorTakes(validators, threshold);
    expect(compare([validator(1, 0, 1n), validator(1, 10, 2n)])).toThrow("duplicate validator uid 1");
    expect(compare([{ ...validator(1, 0, 1n), takeRaw: -1 }])).toThrow(
      "validator 1 takeRaw must be an integer between 0 and 65535",
    );
    expect(compare([{ ...validator(1, 0, 1n), takeRaw: 65_536 }])).toThrow(RangeError);
    expect(compare([{ ...validator(1, 0, 1n), takeRaw: 1.5 }])).toThrow("takeRaw");
    expect(compare([{ ...validator(1, 0, 1n), takeRaw: Number.NaN }])).toThrow("takeRaw");
    expect(compare([{ ...validator(1, 0, 1n), stakeRao: -1n }])).toThrow("validator 1 has negative stake");
    expect(compare([], -1)).toThrow("outlierThresholdBps must be an integer between 0 and 10000");
    expect(compare([], 10_001)).toThrow(RangeError);
    expect(compare([], 2.5)).toThrow("outlierThresholdBps");
  });

  it("is deterministic, independent of input order, and does not mutate its input", () => {
    const validators = sampleValidators();
    const before = structuredClone(validators);
    const first = compareValidatorTakes(validators);
    expect(compareValidatorTakes(validators)).toEqual(first);
    expect(compareValidatorTakes([...validators].reverse())).toEqual(first);
    expect(validators).toEqual(before);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });
});

describe("sn0_validator_take_comparator handler", () => {
  it("serves the tool through handleMcpRequest", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_validator_take_comparator", arguments: { netuid: 7, outlierThresholdBps: 950 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    const result = JSON.parse(content[0].text);
    expect(result).toMatchObject({ netuid: 7, block: BLOCK, validatorCount: 5, outlierThresholdBps: 950 });
    expect(result.validators.map((v: { uid: number }) => v.uid)).toEqual([2, 3, 1, 4, 0]);
    expect(result.validators.every((v: { outlier: unknown }) => v.outlier === null)).toBe(true);
  });

  it("asks the guard to approve a non-mutating call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    setup(sampleValidators(), guard).handlers[VALIDATOR_TAKE_COMPARATOR_TOOL]({ netuid: 7 });
    expect(seen).toEqual([
      {
        toolName: "sn0_validator_take_comparator",
        netuid: 7,
        mutatesState: false,
        payloadBytes: JSON.stringify({ netuid: 7 }).length,
        timestampMs: 0,
      },
    ]);
  });

  it("rejects invalid arguments", () => {
    const handler = setup().handlers[VALIDATOR_TAKE_COMPARATOR_TOOL];
    expect(() => handler({})).toThrow(RangeError);
    expect(() => handler({ netuid: -1 })).toThrow("netuid must be an integer");
    expect(() => handler({ netuid: 65_536 })).toThrow(RangeError);
    expect(() => handler({ netuid: 1.5 })).toThrow(RangeError);
    expect(() => handler({ netuid: 7, outlierThresholdBps: "500" })).toThrow("outlierThresholdBps");
    expect(() => handler({ netuid: 7, outlierThresholdBps: 10_001 })).toThrow("outlierThresholdBps");
    expect(() => handler({ netuid: 7, verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses extrinsic-style arguments before consulting the guard", () => {
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 });
    const handler = setup(sampleValidators(), guard).handlers[VALIDATOR_TAKE_COMPARATOR_TOOL];
    for (const key of ["submit", "sign", "extrinsic", "setTake", "mnemonic"]) {
      expect(() => handler({ netuid: 7, [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_validator_take_comparator" is read-only (argument "${key}")`,
      );
    }
  });

  it("throws when the guard rejects the call", () => {
    const guard = new CallGuard({ ...openPolicy, allowedNetuids: [1] });
    const handler = setup(sampleValidators(), guard).handlers[VALIDATOR_TAKE_COMPARATOR_TOOL];
    expect(() => handler({ netuid: 7 })).toThrow("guard rejected call: netuid 7 is not in the allowed netuids");
  });

  it("reports a missing subnet as a tool error", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_validator_take_comparator", arguments: { netuid: 8 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_validator_take_comparator failed: subnet 8 does not exist",
    });
  });
});
