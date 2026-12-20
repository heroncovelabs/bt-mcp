import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildValidatorWeightSkewTool,
  computeValidatorWeightSkew,
  VALIDATOR_WEIGHT_SKEW_TOOL,
  type ValidatorWeightSkewRecord,
  type ValidatorWeightSkewReport,
  type ValidatorWeightSkewSnapshot,
} from "../src/validator_weight_skew_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

const RECORDS: ValidatorWeightSkewRecord[] = [
  {
    hotkey: "5Alice",
    weights: [
      { uid: 0, weight: 3 },
      { uid: 1, weight: 1 },
    ],
  },
  {
    hotkey: "5Bob",
    weights: [
      { uid: 0, weight: 1 },
      { uid: 1, weight: 3 },
    ],
  },
  {
    hotkey: "5Carol",
    weights: [
      { uid: 1, weight: 2 },
      { uid: 0, weight: 2 },
    ],
  },
  { hotkey: "5Dave", weights: [{ uid: 2, weight: 0 }] },
];

function snapshot(validators: readonly ValidatorWeightSkewRecord[] = RECORDS, block = 1_000): ValidatorWeightSkewSnapshot {
  return { block, validators };
}

function setup(snap: ValidatorWeightSkewSnapshot = snapshot(), policy: Partial<GuardPolicy> = {}) {
  const reads: number[] = [];
  const tool = buildValidatorWeightSkewTool({
    reader: {
      validatorWeights: (netuid) => {
        reads.push(netuid);
        return netuid === 5 ? snap : undefined;
      },
    },
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[VALIDATOR_WEIGHT_SKEW_TOOL], reads };
}

describe("computeValidatorWeightSkew", () => {
  it("measures each validator's skew against the subnet average", () => {
    expect(computeValidatorWeightSkew(RECORDS)).toEqual({
      validatorCount: 4,
      meanSkew: 0.166667,
      maxSkew: 0.25,
      averageWeights: [
        { uid: 0, weight: 0.5 },
        { uid: 1, weight: 0.5 },
      ],
      skews: [
        { hotkey: "5Alice", targetCount: 2, totalWeight: 4, skew: 0.25, maxDeviationUid: 0, maxDeviation: 0.25 },
        { hotkey: "5Bob", targetCount: 2, totalWeight: 4, skew: 0.25, maxDeviationUid: 0, maxDeviation: -0.25 },
        { hotkey: "5Carol", targetCount: 2, totalWeight: 4, skew: 0, maxDeviationUid: 0, maxDeviation: 0 },
      ],
      unweightedHotkeys: ["5Dave"],
    });
  });

  it("is independent of record and entry order", () => {
    const shuffled = [...RECORDS].reverse().map((r) => ({ ...r, weights: [...r.weights].reverse() }));
    expect(computeValidatorWeightSkew(shuffled)).toEqual(computeValidatorWeightSkew(RECORDS));
  });

  it("scores disjoint weight vectors against targets set only by others", () => {
    const summary = computeValidatorWeightSkew([
      { hotkey: "b", weights: [{ uid: 9, weight: 10 }] },
      { hotkey: "a", weights: [{ uid: 4, weight: 1 }] },
    ]);
    expect(summary.averageWeights).toEqual([
      { uid: 4, weight: 0.5 },
      { uid: 9, weight: 0.5 },
    ]);
    expect(summary.skews).toEqual([
      { hotkey: "a", targetCount: 1, totalWeight: 1, skew: 0.5, maxDeviationUid: 4, maxDeviation: 0.5 },
      { hotkey: "b", targetCount: 1, totalWeight: 10, skew: 0.5, maxDeviationUid: 4, maxDeviation: -0.5 },
    ]);
  });

  it("orders by skew descending, then hotkey ascending", () => {
    const summary = computeValidatorWeightSkew([
      { hotkey: "c", weights: [{ uid: 0, weight: 1 }] },
      { hotkey: "b", weights: [{ uid: 0, weight: 1 }] },
      { hotkey: "a", weights: [{ uid: 0, weight: 1 }] },
      { hotkey: "z", weights: [{ uid: 1, weight: 1 }] },
    ]);
    expect(summary.skews.map((s) => [s.hotkey, s.skew])).toEqual([
      ["z", 0.75],
      ["a", 0.25],
      ["b", 0.25],
      ["c", 0.25],
    ]);
    expect(summary.maxSkew).toBe(0.75);
    expect(summary.meanSkew).toBe(0.375);
  });

  it("is scale invariant: proportional weight vectors have identical skew", () => {
    const summary = computeValidatorWeightSkew([
      {
        hotkey: "small",
        weights: [
          { uid: 0, weight: 1 },
          { uid: 1, weight: 2 },
        ],
      },
      {
        hotkey: "large",
        weights: [
          { uid: 0, weight: 1_000 },
          { uid: 1, weight: 2_000 },
        ],
      },
    ]);
    expect(summary.skews.map((s) => s.skew)).toEqual([0, 0]);
    expect(summary.meanSkew).toBe(0);
  });

  it("gives a single validator zero skew", () => {
    expect(computeValidatorWeightSkew([{ hotkey: "solo", weights: [{ uid: 3, weight: 7 }] }])).toEqual({
      validatorCount: 1,
      meanSkew: 0,
      maxSkew: 0,
      averageWeights: [{ uid: 3, weight: 1 }],
      skews: [{ hotkey: "solo", targetCount: 1, totalWeight: 7, skew: 0, maxDeviationUid: 3, maxDeviation: 0 }],
      unweightedHotkeys: [],
    });
  });

  it("handles empty records", () => {
    expect(computeValidatorWeightSkew([])).toEqual({
      validatorCount: 0,
      meanSkew: 0,
      maxSkew: 0,
      averageWeights: [],
      skews: [],
      unweightedHotkeys: [],
    });
  });

  it("excludes validators without positive weights from the average", () => {
    const summary = computeValidatorWeightSkew([
      { hotkey: "zeros", weights: [{ uid: 0, weight: 0 }] },
      { hotkey: "empty", weights: [] },
      { hotkey: "only", weights: [{ uid: 1, weight: 5 }] },
    ]);
    expect(summary.validatorCount).toBe(3);
    expect(summary.unweightedHotkeys).toEqual(["empty", "zeros"]);
    expect(summary.averageWeights).toEqual([{ uid: 1, weight: 1 }]);
    expect(summary.skews.map((s) => s.hotkey)).toEqual(["only"]);
  });

  it("reports no weighted validators when every vector is zero", () => {
    const summary = computeValidatorWeightSkew([
      { hotkey: "b", weights: [] },
      { hotkey: "a", weights: [{ uid: 0, weight: 0 }] },
    ]);
    expect(summary).toEqual({
      validatorCount: 2,
      meanSkew: 0,
      maxSkew: 0,
      averageWeights: [],
      skews: [],
      unweightedHotkeys: ["a", "b"],
    });
  });

  it("rounds outputs to 6 decimals without negative zero", () => {
    const summary = computeValidatorWeightSkew([
      {
        hotkey: "a",
        weights: [
          { uid: 0, weight: 1 },
          { uid: 1, weight: 2 },
        ],
      },
      { hotkey: "b", weights: [{ uid: 2, weight: 1 / 3 }] },
    ]);
    expect(summary.averageWeights).toEqual([
      { uid: 0, weight: 0.166667 },
      { uid: 1, weight: 0.333333 },
      { uid: 2, weight: 0.5 },
    ]);
    expect(summary.skews[0]).toEqual({
      hotkey: "a",
      targetCount: 2,
      totalWeight: 3,
      skew: 0.5,
      maxDeviationUid: 2,
      maxDeviation: -0.5,
    });
    expect(summary.skews[1].totalWeight).toBe(0.333333);
    const zero = computeValidatorWeightSkew([{ hotkey: "x", weights: [{ uid: 0, weight: 0.1 }] }]);
    expect(Object.is(zero.skews[0].maxDeviation, -0)).toBe(false);
  });

  it("ignores extra fields and does not mutate its input", () => {
    const input = [
      { hotkey: "b", coldkey: "5Cold", weights: [{ uid: 1, weight: 1 }] },
      { hotkey: "a", coldkey: "5Cold", weights: [{ uid: 0, weight: 1 }] },
    ];
    const copy = structuredClone(input);
    expect(computeValidatorWeightSkew(input).skews.map((s) => s.hotkey)).toEqual(["a", "b"]);
    expect(input).toEqual(copy);
  });

  it("rejects invalid uids and weights", () => {
    const one = (uid: unknown, weight: unknown) =>
      computeValidatorWeightSkew([{ hotkey: "a", weights: [{ uid, weight }] }] as unknown as ValidatorWeightSkewRecord[]);
    expect(() => one(-1, 1)).toThrow("uid must be an integer between 0 and 65535, got -1");
    expect(() => one(1.5, 1)).toThrow(RangeError);
    expect(() => one(65_536, 1)).toThrow(RangeError);
    expect(() => one("1", 1)).toThrow(RangeError);
    expect(() => one(0, -1)).toThrow("weight must be a finite non-negative number, got -1");
    expect(() => one(0, Number.NaN)).toThrow(RangeError);
    expect(() => one(0, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => one(0, "1")).toThrow(RangeError);
    expect(() =>
      computeValidatorWeightSkew([
        {
          hotkey: "a",
          weights: [
            { uid: 0, weight: 1 },
            { uid: 0, weight: 2 },
          ],
        },
      ]),
    ).toThrow('duplicate uid 0 in weights of "a"');
    const notArray = [{ hotkey: "a", weights: { 0: 1 } }] as unknown as ValidatorWeightSkewRecord[];
    expect(() => computeValidatorWeightSkew(notArray)).toThrow('weights of "a" must be an array');
  });

  it("rejects missing and duplicate hotkeys", () => {
    expect(() => computeValidatorWeightSkew([{ hotkey: "", weights: [] }])).toThrow(
      "hotkey must be a non-empty string",
    );
    const missing = [{ weights: [] }] as unknown as ValidatorWeightSkewRecord[];
    expect(() => computeValidatorWeightSkew(missing)).toThrow(TypeError);
    expect(() =>
      computeValidatorWeightSkew([
        { hotkey: "a", weights: [] },
        { hotkey: "a", weights: [{ uid: 0, weight: 1 }] },
      ]),
    ).toThrow('duplicate hotkey "a"');
  });
});

describe("buildValidatorWeightSkewTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(VALIDATOR_WEIGHT_SKEW_TOOL).toBe("sn0_validator_weight_skew");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "validator_weight_skew",
      qualifiedName: "sn0_validator_weight_skew",
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_validator_weight_skew"]);
  });

  it("reports weight skew for the requested subnet", () => {
    const { handler, reads } = setup();
    const report = handler({ netuid: 5 }) as ValidatorWeightSkewReport;
    expect(reads).toEqual([5]);
    expect(report).toEqual({ netuid: 5, block: 1_000, ...computeValidatorWeightSkew(RECORDS) });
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
      meanSkew: 0,
      maxSkew: 0,
      averageWeights: [],
      skews: [],
      unweightedHotkeys: [],
    });
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_validator_weight_skew", arguments: { netuid: 5 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({ netuid: 5, validatorCount: 4, maxSkew: 0.25 });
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
      'refusing mutating/extrinsic call: "sn0_validator_weight_skew" is read-only (argument "submit")',
    );
    expect(() => handler({ netuid: 5, setWeights: [] })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler({ netuid: 5, mnemonic: "hunter2" })).toThrow("refusing mutating/extrinsic call");
    expect(reads).toEqual([]);
  });

  it("errors on an unknown subnet", () => {
    expect(() => setup().handler({ netuid: 6 })).toThrow("subnet 6 does not exist");
  });

  it("rejects snapshots with invalid records", () => {
    const bad = snapshot([{ hotkey: "a", weights: [{ uid: 0, weight: -1 }] }]);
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
        params: { name: "sn0_validator_weight_skew", arguments: { netuid: 6 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_validator_weight_skew failed: subnet 6 does not exist",
    });
  });
});
