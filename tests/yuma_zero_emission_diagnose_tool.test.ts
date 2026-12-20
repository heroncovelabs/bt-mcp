import { describe, expect, it } from "vitest";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildYumaZeroEmissionDiagnoseTool,
  DEFAULT_KAPPA,
  diagnoseYumaZeroEmission,
  type MetagraphNeuron,
  type WeightRow,
  YUMA_ZERO_EMISSION_DIAGNOSE_QUALIFIED_NAME,
  YUMA_ZERO_EMISSION_DISCLAIMER,
  type YumaZeroEmissionInput,
} from "../src/yuma_zero_emission_diagnose_tool.js";

/** Build a weight row from `[uid, weight]` pairs. */
function row(validatorUid: number, ...pairs: Array<[number, number]>): WeightRow {
  return { validatorUid, entries: pairs.map(([uid, weight]) => ({ uid, weight })) };
}

/**
 * Validators 0 (60 TAO) and 1 (40 TAO) hold permits; UIDs 2 and 3 are miners.
 * Both validators weight miner 2; only validator 1 weights miner 3.
 */
const NEURONS: MetagraphNeuron[] = [
  { uid: 0, hotkey: "hk-val-0", stake: 60, validatorPermit: true },
  { uid: 1, hotkey: "hk-val-1", stake: 40, validatorPermit: true },
  { uid: 2, hotkey: "hk-miner-2", stake: 0, validatorPermit: false, axonServing: true },
  { uid: 3, hotkey: "hk-miner-3", stake: 0, validatorPermit: false, axonServing: true },
];

const WEIGHTS: WeightRow[] = [row(0, [2, 1]), row(1, [2, 1], [3, 1])];

function input(overrides: Partial<YumaZeroEmissionInput> = {}): YumaZeroEmissionInput {
  return { netuid: 7, uid: 2, metagraph: { neurons: NEURONS }, weights: WEIGHTS, ...overrides };
}

function codes(diagnosis: ReturnType<typeof diagnoseYumaZeroEmission>): string[] {
  return diagnosis.rootCauses.map((cause) => cause.code);
}

describe("diagnoseYumaZeroEmission", () => {
  it("finds no blocking cause for a miner backed by the stake majority", () => {
    const diagnosis = diagnoseYumaZeroEmission(input());
    expect(diagnosis).toEqual({
      netuid: 7,
      uid: 2,
      kappa: DEFAULT_KAPPA,
      disclaimer: YUMA_ZERO_EMISSION_DISCLAIMER,
      hotkey: "hk-miner-2",
      primaryCause: null,
      rootCauses: [],
      metrics: {
        permittedValidatorCount: 2,
        supportingValidatorCount: 2,
        supportingStakeShare: 1,
        preClipRank: 0.8,
        consensusWeight: 1,
        clippedRank: 0.8,
      },
      summary: "SN7 UID 2: no blocking cause found in the snapshot; the weights imply non-zero incentive",
    });
  });

  it("reports CLIPPED_BY_CONSENSUS when supporters hold less than kappa of the stake", () => {
    const diagnosis = diagnoseYumaZeroEmission(input({ uid: 3 }));
    expect(diagnosis.primaryCause).toBe("CLIPPED_BY_CONSENSUS");
    expect(diagnosis.rootCauses).toEqual([
      {
        code: "CLIPPED_BY_CONSENSUS",
        severity: "blocking",
        evidence: { supportingStakeShare: 0.4, kappa: 0.5, preClipRank: 0.2, consensusWeight: 0 },
        hint: expect.stringContaining("clips every weight"),
      },
    ]);
    expect(diagnosis.metrics).toMatchObject({ supportingValidatorCount: 1, consensusWeight: 0, clippedRank: 0 });
    expect(diagnosis.summary).toBe("SN7 UID 3: zero emission explained by CLIPPED_BY_CONSENSUS");
  });

  it("lets a lower kappa admit a minority-backed miner", () => {
    const diagnosis = diagnoseYumaZeroEmission(input({ uid: 3, kappa: 0.4 }));
    expect(diagnosis.primaryCause).toBeNull();
    expect(diagnosis.metrics?.consensusWeight).toBe(0.5);
    expect(diagnosis.metrics?.clippedRank).toBe(0.2);
  });

  it("reports UID_NOT_REGISTERED without metrics for an unknown UID", () => {
    const diagnosis = diagnoseYumaZeroEmission(input({ uid: 42 }));
    expect(diagnosis).toMatchObject({
      hotkey: null,
      primaryCause: "UID_NOT_REGISTERED",
      metrics: null,
      rootCauses: [{ code: "UID_NOT_REGISTERED", severity: "blocking", evidence: { neuronCount: 4 } }],
    });
  });

  it("reports NO_VALIDATOR_WEIGHTS for a miner nobody weights", () => {
    const neurons = [...NEURONS, { uid: 4, stake: 0, validatorPermit: false }];
    const diagnosis = diagnoseYumaZeroEmission(input({ uid: 4, metagraph: { neurons } }));
    expect(diagnosis.hotkey).toBeNull();
    expect(codes(diagnosis)).toEqual(["NO_VALIDATOR_WEIGHTS"]);
    expect(diagnosis.rootCauses[0].evidence).toEqual({ permittedValidatorCount: 2 });
    expect(diagnosis.metrics).toMatchObject({ supportingValidatorCount: 0, preClipRank: 0, clippedRank: 0 });
  });

  it("treats explicit zero weights as no support", () => {
    const diagnosis = diagnoseYumaZeroEmission(input({ uid: 3, weights: [row(0, [2, 1], [3, 0]), row(1, [2, 1])] }));
    expect(codes(diagnosis)).toEqual(["NO_VALIDATOR_WEIGHTS"]);
  });

  it("reports WEIGHTS_FROM_UNPERMITTED_ONLY when only unpermitted or unstaked validators weight the UID", () => {
    const neurons: MetagraphNeuron[] = [
      ...NEURONS,
      { uid: 5, stake: 10, validatorPermit: false },
      { uid: 6, stake: 0, validatorPermit: true },
    ];
    const weights = [row(0, [2, 1]), row(6, [3, 1]), row(5, [3, 1])];
    const diagnosis = diagnoseYumaZeroEmission(input({ uid: 3, metagraph: { neurons }, weights }));
    expect(diagnosis.primaryCause).toBe("WEIGHTS_FROM_UNPERMITTED_ONLY");
    expect(diagnosis.rootCauses[0].evidence).toEqual({ unpermittedSupporterUids: [5, 6], permittedValidatorCount: 1 });
  });

  it("reports NO_PERMITTED_VALIDATORS when no weight row counts toward consensus", () => {
    const diagnosis = diagnoseYumaZeroEmission(input({ weights: [] }));
    expect(codes(diagnosis)).toEqual(["NO_PERMITTED_VALIDATORS"]);
    expect(diagnosis.rootCauses[0].evidence).toEqual({ weightRowCount: 0 });
    expect(diagnosis.metrics).toEqual({
      permittedValidatorCount: 0,
      supportingValidatorCount: 0,
      supportingStakeShare: 0,
      preClipRank: 0,
      consensusWeight: 0,
      clippedRank: 0,
    });
  });

  it("reports NEURON_INACTIVE as the primary cause ahead of weight findings", () => {
    const neurons = NEURONS.map((n) => (n.uid === 2 ? { ...n, active: false } : n));
    const diagnosis = diagnoseYumaZeroEmission(input({ metagraph: { neurons } }));
    expect(diagnosis.primaryCause).toBe("NEURON_INACTIVE");
    expect(diagnosis.rootCauses[0]).toMatchObject({ severity: "blocking", evidence: { active: false } });
  });

  it("lists contributing causes alongside the blocking one in a fixed order", () => {
    const neurons = [
      ...NEURONS,
      { uid: 4, stake: 5, validatorPermit: true, axonServing: false, registeredAtBlock: 1_000 },
    ];
    const diagnosis = diagnoseYumaZeroEmission(
      input({ uid: 4, metagraph: { neurons, currentBlock: 1_100, immunityPeriod: 4_096 } }),
    );
    expect(codes(diagnosis)).toEqual([
      "VALIDATOR_PERMIT_HELD",
      "AXON_NOT_SERVING",
      "IN_IMMUNITY_PERIOD",
      "NO_VALIDATOR_WEIGHTS",
    ]);
    expect(diagnosis.primaryCause).toBe("NO_VALIDATOR_WEIGHTS");
    expect(diagnosis.rootCauses[2].evidence).toEqual({
      registeredAtBlock: 1_000,
      currentBlock: 1_100,
      immunityPeriod: 4_096,
      blocksSinceRegistration: 100,
    });
    expect(diagnosis.summary).toBe(
      "SN7 UID 4: zero emission explained by NO_VALIDATOR_WEIGHTS; " +
        "contributing: VALIDATOR_PERMIT_HELD, AXON_NOT_SERVING, IN_IMMUNITY_PERIOD",
    );
  });

  it("omits IN_IMMUNITY_PERIOD once immunity has ended or block data is missing", () => {
    const neurons = NEURONS.map((n) => (n.uid === 2 ? { ...n, registeredAtBlock: 1_000 } : n));
    const ended = diagnoseYumaZeroEmission(input({ metagraph: { neurons, currentBlock: 5_096, immunityPeriod: 4_096 } }));
    const missing = diagnoseYumaZeroEmission(input({ metagraph: { neurons, immunityPeriod: 4_096 } }));
    expect(codes(ended)).toEqual([]);
    expect(codes(missing)).toEqual([]);
  });

  it("normalizes weight rows so raw u16 weights and fractions agree", () => {
    const raw = diagnoseYumaZeroEmission(input({ weights: [row(0, [2, 65_535]), row(1, [2, 30_000], [3, 30_000])] }));
    expect(raw.metrics).toEqual(diagnoseYumaZeroEmission(input()).metrics);
  });

  it("is deterministic regardless of row order and never mutates its input", () => {
    const original = input({ uid: 3 });
    const snapshot = JSON.stringify(original);
    const first = diagnoseYumaZeroEmission(original);
    const reversed = diagnoseYumaZeroEmission({ ...original, weights: [...WEIGHTS].reverse() });
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(first));
    expect(JSON.stringify(original)).toBe(snapshot);
  });

  it("always carries the non-advisory disclaimer", () => {
    expect(YUMA_ZERO_EMISSION_DISCLAIMER).toContain("read-only");
    expect(YUMA_ZERO_EMISSION_DISCLAIMER).toContain("not financial, tax, or investment advice");
    expect(diagnoseYumaZeroEmission(input({ uid: 42 })).disclaimer).toBe(YUMA_ZERO_EMISSION_DISCLAIMER);
  });

  it.each<[string, unknown, RegExp]>([
    ["non-object input", null, /input must be an object/],
    ["negative netuid", { ...input(), netuid: -1 }, /netuid must be an integer/],
    ["fractional uid", { ...input(), uid: 1.5 }, /uid must be an integer/],
    ["kappa of 0", { ...input(), kappa: 0 }, /kappa must be a number in \(0, 1\]/],
    ["kappa above 1", { ...input(), kappa: 1.5 }, /kappa must be a number/],
    ["missing neurons", { ...input(), metagraph: {} }, /metagraph must be an object with a neurons array/],
    ["duplicate neuron", { ...input(), metagraph: { neurons: [NEURONS[0], NEURONS[0]] } }, /uid 0 more than once/],
    [
      "negative stake",
      { ...input(), metagraph: { neurons: [{ uid: 0, stake: -1, validatorPermit: true }] } },
      /stake must be a finite non-negative number/,
    ],
    [
      "missing permit",
      { ...input(), metagraph: { neurons: [{ uid: 0, stake: 1 }] } },
      /validatorPermit must be a boolean/,
    ],
    ["non-array weights", { ...input(), weights: {} }, /weights must be an array/],
    ["unknown validator", { ...input(), weights: [row(9, [2, 1])] }, /validatorUid 9 is not in the metagraph/],
    ["duplicate row", { ...input(), weights: [row(0, [2, 1]), row(0, [2, 1])] }, /validator uid 0 more than once/],
    ["duplicate entry", { ...input(), weights: [row(0, [2, 1], [2, 1])] }, /uid 2 more than once/],
    ["NaN weight", { ...input(), weights: [row(0, [2, Number.NaN])] }, /weight must be a finite non-negative number/],
  ])("rejects %s", (_label, bad, message) => {
    expect(() => diagnoseYumaZeroEmission(bad as YumaZeroEmissionInput)).toThrow(message);
  });
});

describe("buildYumaZeroEmissionDiagnoseTool", () => {
  const tool = buildYumaZeroEmissionDiagnoseTool();

  function call(args: Record<string, unknown>) {
    return handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: YUMA_ZERO_EMISSION_DIAGNOSE_QUALIFIED_NAME, arguments: args },
      },
      [tool.definition],
      tool.handlers,
    );
  }

  it("registers one handler under the hub-qualified name", () => {
    expect(YUMA_ZERO_EMISSION_DIAGNOSE_QUALIFIED_NAME).toBe("sn0_yuma_zero_emission_diagnose");
    expect(tool.definition.qualifiedName).toBe(YUMA_ZERO_EMISSION_DIAGNOSE_QUALIFIED_NAME);
    expect(Object.keys(tool.handlers)).toEqual([YUMA_ZERO_EMISSION_DIAGNOSE_QUALIFIED_NAME]);
    expect(tool.definition.description).toContain("read-only");
    expect(tool.definition.inputSchema).toMatchObject({
      required: ["netuid", "uid", "metagraph", "weights"],
      additionalProperties: false,
    });
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const args = { ...input({ uid: 3 }) };
    const first = call(args);
    const second = call(args);
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toEqual(diagnoseYumaZeroEmission(input({ uid: 3 })));
  });

  it.each(["submit", "sign", "extrinsic"])("rejects the mutating-looking argument %s", (key) => {
    const response = call({ ...input(), [key]: true });
    expect(response.result).toBeUndefined();
    expect(response.error?.code).toBe(INTERNAL_ERROR);
    expect(response.error?.message).toContain(`unknown argument "${key}"`);
  });
});
