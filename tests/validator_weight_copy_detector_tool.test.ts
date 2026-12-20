import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest } from "../src/rpc.js";
import {
  buildValidatorWeightCopyDetectorTool,
  DEFAULT_WEIGHT_TOLERANCE,
  detectValidatorWeightCopies,
  MAX_WEIGHT_TOLERANCE,
  normaliseWeightVector,
  parseWeightRecord,
  parseWeightRecords,
  WEIGHT_COPY_DETECTOR_TOOL,
  WEIGHT_COPY_DETECTOR_TOOL_NAME,
  weightCopyDetectorToolDefinition,
  type DetectorOptions,
  type ValidatorWeightRecord,
  type WeightEntry,
} from "../src/validator_weight_copy_detector_tool.js";

function record(
  hotkey: string,
  weights: Array<[number, number]>,
  extra: Partial<ValidatorWeightRecord> = {},
): ValidatorWeightRecord {
  return { hotkey, weights: weights.map(([uid, weight]) => ({ uid, weight })), ...extra };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(records: readonly ValidatorWeightRecord[], guard = new CallGuard(openPolicy)) {
  return {
    guard,
    ...buildValidatorWeightCopyDetectorTool({ records, guard, now: () => 0 }),
  };
}

function detect(records: readonly ValidatorWeightRecord[], options?: DetectorOptions) {
  return detectValidatorWeightCopies(records, options);
}

const EMPTY_VECTOR_ID = "v1-uniform-0-00000000000000";

/** Two exact copies of a weighted vector, a proportional copy, and two singletons. */
function sampleRecords(): ValidatorWeightRecord[] {
  return [
    record("hk_c", [[1, 20], [2, 10], [3, 0]]),
    record("hk_a", [[3, 0], [1, 20], [2, 10]]),
    record("hk_b", [[1, 2], [2, 1]]),
    record("hk_solo", [[1, 20], [2, 11]]),
    record("hk_other", [[4, 5]]),
  ];
}

describe("validator weight copy detector tool definition", () => {
  it("registers sn0_validator_weight_copy_detector under the hub netuid", () => {
    const { definition, handlers } = setup([]);
    expect(WEIGHT_COPY_DETECTOR_TOOL_NAME).toBe("validator_weight_copy_detector");
    expect(WEIGHT_COPY_DETECTOR_TOOL).toBe("sn0_validator_weight_copy_detector");
    expect(definition).toEqual(weightCopyDetectorToolDefinition());
    expect(definition).toMatchObject({ qualifiedName: "sn0_validator_weight_copy_detector", subnetUid: 0 });
    expect(definition.inputSchema).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    expect(Object.keys(handlers)).toEqual(["sn0_validator_weight_copy_detector"]);
  });
});

describe("detectValidatorWeightCopies", () => {
  it("groups hotkeys with identical vectors regardless of entry order", () => {
    const report = detect(sampleRecords());
    expect(report.hotkeyCount).toBe(5);
    expect(report.entryCount).toBe(11);
    expect(report.groups).toHaveLength(1);
    expect(report.copiedHotkeys).toEqual(["hk_a", "hk_b", "hk_c"]);
    expect(report.copiedHotkeyCount).toBe(3);
    expect(report.largestGroupSize).toBe(3);

    const [group] = report.groups;
    expect(group).toMatchObject({
      hotkeys: ["hk_a", "hk_b", "hk_c"],
      memberCount: 3,
      targetCount: 2,
      weights: [
        { uid: 1, weight: 1 },
        { uid: 2, weight: 0.5 },
      ],
      maxRelativeDifference: 0,
    });
    expect(group.vectorId).toMatch(/^v1-weighted-2-[0-9a-f]{14}$/);
  });

  it("reports every copied hotkey once, sorted, and counts the largest group", () => {
    const report = detect([
      ...sampleRecords(),
      record("hk_d", [[2, 1], [1, 2]]),
    ]);
    expect(report.hotkeyCount).toBe(6);
    expect(report.copiedHotkeyCount).toBe(4);
    expect(report.copiedHotkeys).toEqual(["hk_a", "hk_b", "hk_c", "hk_d"]);
    expect(report.largestGroupSize).toBe(4);
    expect(report.groups[0].memberCount).toBe(4);
    expect(report.groups[0].weights).toEqual([
      { uid: 1, weight: 1 },
      { uid: 2, weight: 0.5 },
    ]);
  });

  it("treats proportional vectors, zero weights, and omitted uids as the same vector", () => {
    const exactTenth = detect([
      record("hk_tenth", [[1, 2], [2, 1]]),
      record("hk_scaled", [[1, 20], [2, 10], [3, 0]]),
      record("hk_half", [[2, 0.5], [1, 1]]),
    ]);
    expect(exactTenth.groups).toHaveLength(1);
    expect(exactTenth.groups[0].hotkeys).toEqual(["hk_half", "hk_scaled", "hk_tenth"]);
    expect(exactTenth.groups[0].weights).toEqual([
      { uid: 1, weight: 1 },
      { uid: 2, weight: 0.5 },
    ]);
    expect(exactTenth.groups[0].maxRelativeDifference).toBe(0);

    // With u16 weights the 2:1 pair 100/50 is exact. 65_535 and 32_768 are the
    // closest u16 approximation of 2:1, but their ratio 0.50000763 is further
    // than the default tolerance from 0.5, so they stay in their own bucket.
    expect(normaliseWeightVector([{ uid: 7, weight: 65_535 }, { uid: 8, weight: 32_768 }]).weights).toEqual([
      { uid: 7, weight: 1 },
      { uid: 8, weight: 0.500007629511 },
    ]);
    const exact = detect([
      record("hk_100_50", [[7, 100], [8, 50], [9, 0]]),
      record("hk_double", [[8, 1], [7, 2]]),
      record("hk_u16_pair", [[7, 65_535], [8, 32_768]]),
    ]);
    expect(exact.groups).toHaveLength(1);
    expect(exact.groups[0].hotkeys).toEqual(["hk_100_50", "hk_double"]);
    expect(exact.copiedHotkeys).toEqual(["hk_100_50", "hk_double"]);
    expect(exact.groups[0].maxRelativeDifference).toBe(0);

    // 65_535 / 32_768 differs from 2:1 by 1.5e-5 relative, so a tolerance of
    // 2e-5 brings the pair together and the reported difference records it.
    const near = detect(
      [
        record("hk_65_32", [[1, 65_535], [2, 32_768]]),
        record("hk_2_1", [[1, 2], [2, 1]]),
      ],
      { tolerance: 2e-5 },
    );
    expect(near.groups.map((g) => g.hotkeys)).toEqual([["hk_2_1", "hk_65_32"]]);
    expect(near.groups[0].maxRelativeDifference).toBeGreaterThan(DEFAULT_WEIGHT_TOLERANCE);
    expect(near.groups[0].maxRelativeDifference).toBeLessThanOrEqual(2e-5);
  });

  it("compares copies on their normalised weights, so identical uniform weights always match", () => {
    // [3, 3, 3] and [1, 1, 1] normalise to the same uniform vector, while
    // [3, 3, 1] is a different vector with the same target uids.
    const report = detect([
      record("hk_big", [[1, 3], [2, 3], [3, 3]]),
      record("hk_small", [[1, 1], [2, 1], [3, 1]]),
      record("hk_odd", [[1, 3], [2, 3], [3, 1]]),
    ]);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0].hotkeys).toEqual(["hk_big", "hk_small"]);
    expect(report.groups[0].maxRelativeDifference).toBe(0);
    expect(report.copiedHotkeys).toEqual(["hk_big", "hk_small"]);
  });

  it("returns no groups when every hotkey has a unique vector", () => {
    const report = detect([
      record("hk_1", [[1, 1]]),
      record("hk_2", [[2, 1]]),
      record("hk_3", [[1, 1], [2, 1]]),
      record("hk_4", [[1, 2], [2, 1]]),
    ]);
    expect(report).toEqual({
      hotkeyCount: 4,
      entryCount: 6,
      copiedHotkeyCount: 0,
      largestGroupSize: 0,
      copiedHotkeys: [],
      groups: [],
    });
  });

  it("returns an empty report for an empty record list", () => {
    expect(detect([])).toEqual({
      hotkeyCount: 0,
      entryCount: 0,
      copiedHotkeyCount: 0,
      largestGroupSize: 0,
      copiedHotkeys: [],
      groups: [],
    });
  });

  it("is independent of the order in which records are supplied", () => {
    const records = sampleRecords();
    const forward = detect(records);
    const reversed = detect([...records].reverse());
    const shuffled = detect([records[3], records[1], records[4], records[0], records[2]]);
    expect(reversed).toEqual(forward);
    expect(shuffled).toEqual(forward);
  });

  it("orders groups by size descending, then by first hotkey ascending", () => {
    const report = detect([
      record("hk_z", [[5, 1]]),
      record("hk_y", [[5, 1]]),
      record("hk_c", [[6, 1]]),
      record("hk_b", [[6, 1]]),
      record("hk_a", [[6, 1]]),
    ]);
    expect(report.groups.map((g) => g.hotkeys)).toEqual([
      ["hk_a", "hk_b", "hk_c"],
      ["hk_y", "hk_z"],
    ]);
  });

  it("collapses all-zero vectors into one group without a weighted vector", () => {
    const report = detect([
      record("hk_zero_1", []),
      record("hk_zero_2", [[1, 0], [2, 0]]),
      record("hk_zero_3", [[3, 0]]),
      record("hk_real", [[1, 1], [2, 1]]),
    ]);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({
      hotkeys: ["hk_zero_1", "hk_zero_2", "hk_zero_3"],
      memberCount: 3,
      targetCount: 0,
      weights: [],
      maxRelativeDifference: 0,
    });
    expect(report.groups[0].vectorId).toBe(EMPTY_VECTOR_ID);
    expect(report.copiedHotkeys).toEqual(["hk_zero_1", "hk_zero_2", "hk_zero_3"]);
  });

  it("does not merge all-zero vectors with vectors that have real weights", () => {
    const report = detect([
      record("hk_empty", []),
      record("hk_zero", [[1, 0]]),
      record("hk_one", [[1, 1]]),
    ]);
    expect(report.groups.map((g) => g.hotkeys)).toEqual([["hk_empty", "hk_zero"]]);
  });

  it("merges vectors whose normalised weights are within the default tolerance", () => {
    const report = detect([
      record("hk_a", [[1, 1], [2, 0.5]]),
      record("hk_b", [[1, 1 + 5e-10], [2, 0.5]]),
      record("hk_c", [[1, 1 + 5e-4], [2, 0.5]]),
    ]);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0].hotkeys).toEqual(["hk_a", "hk_b"]);
    expect(report.groups[0].memberCount).toBe(2);
    expect(report.copiedHotkeys).toEqual(["hk_a", "hk_b"]);
    expect(report.groups[0].maxRelativeDifference).toBe(0);
  });

  it("keeps vectors beyond a custom tolerance apart and joins them once the tolerance covers them", () => {
    const records = [
      record("hk_a", [[1, 1000], [2, 500]]),
      record("hk_b", [[1, 1000], [2, 500.5]]),
    ];
    // Relative difference on the second weight is 0.0005 / 0.5005 = 0.000999.
    expect(detect(records)).toMatchObject({ copiedHotkeys: [], groups: [] });
    expect(detect(records, { tolerance: 0.000999 }).groups).toEqual([]);
    expect(detect(records, { tolerance: 0.001 }).groups[0].hotkeys).toEqual(["hk_a", "hk_b"]);
    expect(detect(records, { tolerance: 0 }).groups).toEqual([]);
  });

  it("uses DEFAULT_WEIGHT_TOLERANCE and caps the accepted tolerance", () => {
    expect(DEFAULT_WEIGHT_TOLERANCE).toBe(1e-9);
    expect(MAX_WEIGHT_TOLERANCE).toBe(1e-3);
    const justInside = detect([
      record("hk_a", [[1, 1], [2, 0.5]]),
      record("hk_b", [[1, 1], [2, 0.5 + 4e-10]]),
    ]);
    const justOutside = detect([
      record("hk_a", [[1, 1], [2, 0.5]]),
      record("hk_b", [[1, 1], [2, 0.5 + 2e-9]]),
    ]);
    expect(justInside.groups).toHaveLength(1);
    expect(justOutside.groups).toEqual([]);
    expect(justInside.groups[0].hotkeys).toEqual(["hk_a", "hk_b"]);
    expect(justInside.groups[0].maxRelativeDifference).toBeLessThanOrEqual(DEFAULT_WEIGHT_TOLERANCE);
  });

  it("groups exact copies of uniform vectors and keeps different uniform levels apart", () => {
    const report = detect([
      record("hk_u1", [[1, 1], [2, 1], [3, 1]]),
      record("hk_u2", [[3, 7], [2, 7], [1, 7]]),
      record("hk_u3", [[1, 1], [2, 1]]),
      record("hk_u4", [[1, 1], [2, 1], [3, 1.5]]),
    ]);
    expect(report.groups.map((g) => g.hotkeys)).toEqual([["hk_u1", "hk_u2"]]);
    expect(report.groups[0].weights).toEqual([
      { uid: 1, weight: 1 },
      { uid: 2, weight: 1 },
      { uid: 3, weight: 1 },
    ]);
    expect(report.groups[0].maxRelativeDifference).toBe(0);
    expect(report.groups[0].vectorId).toMatch(/^v1-uniform-3-[0-9a-f]{14}$/);
    expect(report.copiedHotkeys).toEqual(["hk_u1", "hk_u2"]);
  });

  it("keeps different target uids apart even when the weight multiset matches", () => {
    const report = detect([
      record("hk_a", [[1, 1], [2, 0.5]]),
      record("hk_b", [[1, 0.5], [2, 1]]),
      record("hk_c", [[1, 1], [3, 0.5]]),
    ]);
    expect(report.groups).toEqual([]);
  });

  it("sums repeated uids within one record before comparing", () => {
    const report = detect([
      record("hk_a", [[1, 10], [2, 10], [1, 10]]),
      record("hk_b", [[1, 20], [2, 10]]),
    ]);
    expect(report.hotkeyCount).toBe(2);
    expect(report.entryCount).toBe(5);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0].hotkeys).toEqual(["hk_a", "hk_b"]);
    expect(report.groups[0].weights).toEqual([
      { uid: 1, weight: 1 },
      { uid: 2, weight: 0.5 },
    ]);
  });

  it("accepts weightsByUid maps, including Map instances and integer-string keys", () => {
    const report = detect([
      { hotkey: "hk_obj", weightsByUid: { "10": 4, "2": 2 } },
      { hotkey: "hk_map", weightsByUid: new Map([[2, 1], [10, 2]]) },
      record("hk_list", [[10, 2], [2, 1]]),
    ]);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0].hotkeys).toEqual(["hk_list", "hk_map", "hk_obj"]);
    expect(report.groups[0].weights).toEqual([
      { uid: 2, weight: 0.5 },
      { uid: 10, weight: 1 },
    ]);
  });

  it("counts a hotkey that shares a vector with a group below minGroupSize as copied", () => {
    const records = [
      record("hk_a", [[1, 1]]),
      record("hk_b", [[1, 1]]),
      record("hk_c", [[2, 1]]),
      record("hk_d", [[2, 1]]),
      record("hk_e", [[2, 1]]),
    ];
    const filtered = detect(records, { minGroupSize: 3 });
    expect(filtered.groups.map((g) => g.hotkeys)).toEqual([["hk_c", "hk_d", "hk_e"]]);
    expect(filtered.largestGroupSize).toBe(3);
    expect(filtered.copiedHotkeyCount).toBe(5);
    expect(filtered.copiedHotkeys).toEqual(["hk_a", "hk_b", "hk_c", "hk_d", "hk_e"]);

    const everything = detect(records, { minGroupSize: 2 });
    expect(everything.groups).toHaveLength(2);
    expect(everything.groups[0].hotkeys).toEqual(["hk_c", "hk_d", "hk_e"]);
    expect(everything.groups[1].hotkeys).toEqual(["hk_a", "hk_b"]);
  });

  it("merges near-identical vectors into the first matching bucket only", () => {
    // hk_b and hk_c are 8e-10 apart and share an exact bucket; hk_a is 8e-10
    // from the bucket representative, just outside the default tolerance.
    const report = detect([
      record("hk_a", [[1, 1], [2, 0.5]]),
      record("hk_b", [[1, 1], [2, 0.5 + 4e-10]]),
      record("hk_c", [[1, 1], [2, 0.5 + 8e-10]]),
    ]);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0].hotkeys).toEqual(["hk_b", "hk_c"]);
    expect(report.copiedHotkeys).toEqual(["hk_b", "hk_c"]);
    expect(report.groups[0].maxRelativeDifference).toBe(0);

    const pair = [
      record("hk_a", [[1, 1], [2, 0.5]]),
      record("hk_c", [[1, 1], [2, 0.5 + 8e-10]]),
    ];
    expect(detect(pair).groups).toEqual([]);
    // 8e-10 / 0.5000000008 = 1.6e-9, so a tolerance of 2e-9 brings the pair
    // together and the relative difference is reported rounded to 6 decimals.
    const widened = detect(pair, { tolerance: 2e-9 });
    expect(widened.groups).toHaveLength(1);
    expect(widened.groups[0].hotkeys).toEqual(["hk_a", "hk_c"]);
    // The raw difference is 1.6e-9, which rounds to 0 at 6 decimals; a wider
    // pair shows the reported value clearly.
    expect(widened.groups[0].maxRelativeDifference).toBe(0);
    const wider = detect(
      [
        record("hk_a", [[1, 1], [2, 0.5]]),
        record("hk_c", [[1, 1], [2, 0.500002]]),
      ],
      { tolerance: 0.00001 },
    );
    expect(wider.groups[0].maxRelativeDifference).toBe(0.000004);
  });

  it("does not mutate its input records or arrays", () => {
    const entries: WeightEntry[] = [{ uid: 2, weight: 10 }, { uid: 1, weight: 20 }];
    const records: ValidatorWeightRecord[] = [
      { hotkey: "hk_b", weights: entries },
      record("hk_a", [[1, 2], [2, 1]]),
    ];
    const snapshot = JSON.stringify(records);
    const first = detect(records);
    expect(JSON.stringify(records)).toBe(snapshot);
    expect(first.groups).toHaveLength(1);

    // Mutating the first report cannot affect a later call.
    first.groups[0].weights[0].weight = 99;
    first.groups[0].hotkeys.push("hk_zzz");
    first.copiedHotkeys.push("hk_zzz");
    const second = detect(records);
    expect(second.groups[0].weights).toEqual([
      { uid: 1, weight: 1 },
      { uid: 2, weight: 0.5 },
    ]);
    expect(second.groups[0].hotkeys).toEqual(["hk_a", "hk_b"]);
    expect(second.copiedHotkeys).toEqual(["hk_a", "hk_b"]);
  });

  it("produces identical JSON on repeated calls", () => {
    const records = sampleRecords();
    expect(JSON.stringify(detect(records))).toBe(JSON.stringify(detect(records)));
  });

  it("scales to many hotkeys with the same deterministic result", () => {
    const records: ValidatorWeightRecord[] = [];
    for (let i = 0; i < 200; i++) {
      records.push(record(`hk_${String(i).padStart(3, "0")}`, [[1, 10 + (i % 3) * 10], [2, 5 + (i % 3) * 5]]));
    }
    records.push(record("hk_one", [[1, 1], [2, 1], [3, 1]]));
    records.push(record("hk_two", [[1, 1], [2, 1], [3, 1.5]]));
    for (let i = 0; i < 50; i++) {
      records.push(record(`hk_solo_${String(i).padStart(3, "0")}`, [[1, 1], [2, 1 + i + 0.5]]));
    }
    const report = detect(records);
    expect(report.hotkeyCount).toBe(252);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0].memberCount).toBe(200);
    expect(report.copiedHotkeyCount).toBe(200);
    expect(report.largestGroupSize).toBe(200);
    expect(report.groups[0].hotkeys[0]).toBe("hk_000");
    expect(report.groups[0].hotkeys[199]).toBe("hk_199");
    expect(JSON.stringify(detect([...records].reverse()))).toBe(JSON.stringify(report));
  });

  it("rejects invalid options", () => {
    expect(() => detect([], { minGroupSize: 1 })).toThrow(RangeError);
    expect(() => detect([], { minGroupSize: 2.5 })).toThrow(RangeError);
    expect(() => detect([], { tolerance: -1 })).toThrow(RangeError);
    expect(() => detect([], { tolerance: Number.NaN })).toThrow(RangeError);
    expect(() => detect([], { tolerance: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => detect([], { tolerance: MAX_WEIGHT_TOLERANCE + 1e-6 })).toThrow(RangeError);
    expect(detect([], { minGroupSize: 10 })).toMatchObject({ groups: [] });
  });

  it("rejects malformed records", () => {
    expect(() => detectValidatorWeightCopies(null as unknown as ValidatorWeightRecord[])).toThrow(TypeError);
    expect(() => detectValidatorWeightCopies({} as unknown as ValidatorWeightRecord[])).toThrow(TypeError);
    expect(() => detect([null as unknown as ValidatorWeightRecord])).toThrow(TypeError);
    expect(() => detect([[] as unknown as ValidatorWeightRecord])).toThrow(TypeError);
    expect(() => detect([{ hotkey: "" }])).toThrow(TypeError);
    expect(() => detect([{ hotkey: "   " }])).toThrow(TypeError);
    expect(() => detect([{ hotkey: 7 } as unknown as ValidatorWeightRecord])).toThrow(TypeError);
    expect(() => detect([{ hotkey: "hk" }])).toThrow(TypeError);
    expect(() => detect([{ hotkey: "hk", netuid: -1, weights: [] }])).toThrow(RangeError);
    expect(() => detect([{ hotkey: "hk", netuid: 1.5, weights: [] }])).toThrow(RangeError);
    expect(() =>
      detect([{ hotkey: "hk", weights: [], weightsByUid: {} } as ValidatorWeightRecord]),
    ).toThrow(TypeError);
    expect(() =>
      detect([{ hotkey: "hk", weights: [], extra: true } as unknown as ValidatorWeightRecord]),
    ).toThrow(TypeError);
    expect(() =>
      detect([
        { hotkey: "hk", weights: [{ uid: 1, weight: 1, note: "x" }] } as unknown as ValidatorWeightRecord,
      ]),
    ).toThrow(TypeError);
    expect(() => detect([{ hotkey: "hk", weights: [{ uid: -1, weight: 1 }] }])).toThrow(RangeError);
    expect(() => detect([{ hotkey: "hk", weights: [{ uid: 65_536, weight: 1 }] }])).toThrow(RangeError);
    expect(() => detect([{ hotkey: "hk", weights: [{ uid: 1.5, weight: 1 }] }])).toThrow(RangeError);
    expect(() => detect([{ hotkey: "hk", weights: [{ uid: 1, weight: -1 }] }])).toThrow(RangeError);
    expect(() => detect([{ hotkey: "hk", weights: [{ uid: 1, weight: 65_536 }] }])).toThrow(RangeError);
    expect(() =>
      detect([{ hotkey: "hk", weights: [{ uid: 1, weight: Number.POSITIVE_INFINITY }] }]),
    ).toThrow(RangeError);
    expect(() => detect([{ hotkey: "hk", weights: [{ uid: 1, weight: Number.NaN }] }])).toThrow(RangeError);
    expect(() => detect([{ hotkey: "hk", weights: "nope" as unknown as WeightEntry[] }])).toThrow(TypeError);
    expect(() => detect([{ hotkey: "hk", weights: [null as unknown as WeightEntry] }])).toThrow(TypeError);
    expect(() => detect([{ hotkey: "hk", weightsByUid: { abc: 1 } }])).toThrow(TypeError);
    expect(() => detect([{ hotkey: "hk", weightsByUid: { "01": 1 } }])).toThrow(TypeError);
    expect(() => detect([{ hotkey: "hk", weightsByUid: { "1": -2 } }])).toThrow(RangeError);
    expect(() =>
      detect([{ hotkey: "hk", weightsByUid: [] as unknown as Record<string, number> }]),
    ).toThrow(TypeError);
    expect(() => detect([{ hotkey: "hk", weightsByUid: new Map([[1.5, 1]]) }])).toThrow(RangeError);
  });

  it("rejects duplicate hotkeys and isolates records by hotkey across subnets", () => {
    expect(() => detect([record("hk_dup", [[1, 1]]), record("hk_dup", [[2, 1]])])).toThrow(
      /duplicate hotkey "hk_dup"/,
    );
    const report = detect([
      record("hk_a", [[1, 1]], { netuid: 1 }),
      record("hk_b", [[1, 1]], { netuid: 2 }),
    ]);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0].hotkeys).toEqual(["hk_a", "hk_b"]);
  });
});

describe("parseWeightRecords and normaliseWeightVector", () => {
  it("parses untrusted records into plain entries", () => {
    expect(parseWeightRecord({ hotkey: "hk", weightsByUid: { "2": 3 } }, 4)).toEqual({
      hotkey: "hk",
      netuid: 0,
      weights: [{ uid: 2, weight: 3 }],
    });
    expect(parseWeightRecords([{ hotkey: "hk", netuid: 5, weights: [{ uid: 1, weight: 2 }] }])).toEqual([
      { hotkey: "hk", netuid: 5, weights: [{ uid: 1, weight: 2 }] },
    ]);
    expect(parseWeightRecord({ hotkey: "hk", weightsByUid: new Map([[3, 4]]) }, 0).weights).toEqual([
      { uid: 3, weight: 4 },
    ]);
  });

  it("normalises to ascending uids scaled by the largest weight", () => {
    expect(normaliseWeightVector([{ uid: 3, weight: 0 }, { uid: 2, weight: 5 }, { uid: 1, weight: 10 }])).toEqual({
      vectorId: expect.stringMatching(/^v1-weighted-2-[0-9a-f]{14}$/),
      weights: [
        { uid: 1, weight: 1 },
        { uid: 2, weight: 0.5 },
      ],
      totalMaxWeight: 10,
      uniform: false,
    });
  });

  it("normalises an empty vector to a zero-weight uniform vector", () => {
    expect(normaliseWeightVector([])).toEqual({
      vectorId: EMPTY_VECTOR_ID,
      weights: [],
      totalMaxWeight: 0,
      uniform: true,
    });
  });

  it("gives identical vector ids to vectors that differ only by scale or order", () => {
    const a = normaliseWeightVector([{ uid: 1, weight: 30 }, { uid: 2, weight: 10 }]);
    const b = normaliseWeightVector([{ uid: 2, weight: 1 }, { uid: 1, weight: 3 }]);
    const c = normaliseWeightVector([{ uid: 1, weight: 30 }, { uid: 2, weight: 11 }]);
    expect(a.vectorId).toBe(b.vectorId);
    expect(a.vectorId).not.toBe(c.vectorId);
    expect(a.weights).toEqual(b.weights);
  });

  it("gives distinct vector ids to distinct vectors", () => {
    const vectors: WeightEntry[][] = [
      [],
      [{ uid: 1, weight: 1 }],
      [{ uid: 1, weight: 1 }, { uid: 2, weight: 1 }],
      [{ uid: 1, weight: 1 }, { uid: 2, weight: 0.5 }],
      [{ uid: 1, weight: 0.5 }, { uid: 2, weight: 1 }],
      [{ uid: 1, weight: 1 }, { uid: 2, weight: 1 }, { uid: 3, weight: 1 }],
      [{ uid: 1, weight: 1 }, { uid: 2, weight: 1 }, { uid: 3, weight: 0.5 }],
    ];
    const ids = vectors.map((weights) => normaliseWeightVector(weights).vectorId);
    expect(new Set(ids).size).toBe(vectors.length);
    // Zero weights and omitted uids share the empty vector.
    expect(normaliseWeightVector([{ uid: 1, weight: 0 }]).vectorId).toBe(EMPTY_VECTOR_ID);
  });
});

describe("validator_weight_copy_detector tool handler", () => {
  it("runs the detector over the injected records with no arguments", () => {
    const records = sampleRecords();
    const { handlers } = setup(records);
    const result = handlers[WEIGHT_COPY_DETECTOR_TOOL]({});
    expect(result).toEqual(detect(records));
  });

  it("never modifies the injected records between calls", () => {
    const records = sampleRecords();
    const snapshot = JSON.stringify(records);
    const { handlers } = setup(records);
    const handler = handlers[WEIGHT_COPY_DETECTOR_TOOL];
    const first = handler({});
    const second = handler({});
    expect(second).toEqual(first);
    expect(JSON.stringify(records)).toBe(snapshot);
  });

  it("reports an empty result when no records were injected", () => {
    const { handlers } = buildValidatorWeightCopyDetectorTool({
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    expect(handlers[WEIGHT_COPY_DETECTOR_TOOL]({})).toEqual({
      hotkeyCount: 0,
      entryCount: 0,
      copiedHotkeyCount: 0,
      largestGroupSize: 0,
      copiedHotkeys: [],
      groups: [],
    });
  });

  it("rejects any argument, naming mutating ones explicitly", () => {
    const { handlers } = setup(sampleRecords());
    const handler = handlers[WEIGHT_COPY_DETECTOR_TOOL];
    expect(() => handler({ netuid: 0 })).toThrow(TypeError);
    for (const key of ["sign", "submit", "extrinsic", "setWeights", "seed", "mnemonic"]) {
      expect(() => handler({ [key]: "payload" })).toThrow(/refusing mutating\/extrinsic call/);
    }
  });

  it("asks the guard for a non-mutating hub call before reading records", () => {
    const calls: ToolCallRequest[] = [];
    const guard = new CallGuard(openPolicy);
    const originalCheck = guard.check.bind(guard);
    guard.check = (request: ToolCallRequest) => {
      calls.push(request);
      return originalCheck(request);
    };
    const { handlers } = setup(sampleRecords(), guard);
    handlers[WEIGHT_COPY_DETECTOR_TOOL]({});
    expect(calls).toEqual([
      {
        toolName: "sn0_validator_weight_copy_detector",
        netuid: 0,
        mutatesState: false,
        payloadBytes: 2,
        timestampMs: 0,
      },
    ]);
    expect(guard.check({ toolName: "probe", netuid: 0, payloadBytes: 0, timestampMs: 0 })).toMatchObject({
      allowed: true,
      remainingCalls: 98,
    });
  });

  it("surfaces guard rejections as thrown errors", () => {
    const rateLimited = new CallGuard({ readOnly: true, maxCallsPerMinute: 0, maxPayloadBytes: 1024 });
    const { handlers } = setup(sampleRecords(), rateLimited);
    expect(() => handlers[WEIGHT_COPY_DETECTOR_TOOL]({})).toThrow(/guard rejected call: rate limit/);

    const payloadLimited = new CallGuard({ readOnly: true, maxCallsPerMinute: 10, maxPayloadBytes: 1 });
    const tiny = setup(sampleRecords(), payloadLimited);
    expect(() => tiny.handlers[WEIGHT_COPY_DETECTOR_TOOL]({})).toThrow(/guard rejected call: payload/);

    const disallowedNetuid = new CallGuard({ ...openPolicy, allowedNetuids: [7] });
    const blocked = setup(sampleRecords(), disallowedNetuid);
    expect(() => blocked.handlers[WEIGHT_COPY_DETECTOR_TOOL]({})).toThrow(
      /guard rejected call: netuid 0 is not in the allowed netuids/,
    );
  });

  it("does not consult the guard when arguments are rejected", () => {
    let checks = 0;
    const guard = new CallGuard(openPolicy);
    const originalCheck = guard.check.bind(guard);
    guard.check = (request: ToolCallRequest) => {
      checks++;
      return originalCheck(request);
    };
    const { handlers } = setup(sampleRecords(), guard);
    expect(() => handlers[WEIGHT_COPY_DETECTOR_TOOL]({ anything: 1 })).toThrow(TypeError);
    expect(checks).toBe(0);
  });

  it("plugs into handleMcpRequest for tools/list and tools/call", () => {
    const records = sampleRecords();
    const { definition, handlers } = setup(records);
    const listed = handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      [definition],
      handlers,
    );
    expect(listed.result).toEqual({
      tools: [
        {
          name: "sn0_validator_weight_copy_detector",
          description: definition.description,
          inputSchema: definition.inputSchema,
        },
      ],
    });

    const called = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: WEIGHT_COPY_DETECTOR_TOOL, arguments: {} },
      },
      [definition],
      handlers,
    );
    expect(called.error).toBeUndefined();
    const content = (called.result as { content: Array<{ type: string; text: string }> }).content;
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe("text");
    expect(JSON.parse(content[0].text)).toEqual(detect(records));

    const rejected = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: WEIGHT_COPY_DETECTOR_TOOL, arguments: { sign: true } },
      },
      [definition],
      handlers,
    );
    expect(rejected.error).toMatchObject({ code: -32603, message: expect.stringContaining("read-only") });
  });
});
