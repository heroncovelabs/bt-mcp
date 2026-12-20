import { describe, expect, it } from "vitest";
import {
  buildEmissionSplitReconcilerTool,
  EMISSION_SPLIT_DRIFT_THRESHOLD_PERCENT,
  EMISSION_SPLIT_RECONCILER_DISCLAIMER,
  EMISSION_SPLIT_RECONCILER_QUALIFIED_NAME,
  EMISSION_SPLIT_RECONCILER_TOOL_NAME,
  emissionSplitReconcilerToolDefinition,
  type EmissionSplitRecord,
  reconcileEmissionSplits,
  type UidCreditRecord,
} from "../src/emission_split_reconciler_tool.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";

/** Build per-UID credits from `[uid, role, credit]` tuples, in the given order. */
function credits(...tuples: Array<[number, UidCreditRecord["role"], number]>): UidCreditRecord[] {
  return tuples.map(([uid, role, credit]) => ({ uid, role, credit }));
}

function split(netuid: number, validatorWeight: number, minerWeight: number, uids: UidCreditRecord[]): EmissionSplitRecord {
  return { netuid, validatorWeight, minerWeight, credits: uids };
}

/**
 * Three subnets, deliberately unordered:
 * - SN3: 41/59 split (expected 1.18), observed 45/55 (1.1): drift -8%, flagged;
 * - SN1: 18/82 split (expected 1.64), observed 18/82: no drift;
 * - SN2: symmetric 1/1 split (expected 1), observed 49.5/50.5 (1.01): drift exactly 1%, not flagged.
 */
const SPLITS: EmissionSplitRecord[] = [
  split(3, 41, 59, credits([4, "miner", 55], [0, "validator", 45])),
  split(1, 18, 82, credits([0, "validator", 10], [1, "validator", 8], [2, "miner", 50], [3, "miner", 32])),
  split(2, 1, 1, credits([7, "miner", 50.5], [9, "validator", 49.5])),
];

describe("reconcileEmissionSplits", () => {
  it("reconciles asymmetric splits by ascending netuid and flags drift greater than 1%", () => {
    expect(reconcileEmissionSplits({ splits: SPLITS })).toEqual({
      driftThresholdPercent: 1,
      subnetCount: 3,
      flaggedCount: 1,
      flaggedNetuids: [3],
      subnets: [
        {
          netuid: 1,
          validatorWeight: 18,
          minerWeight: 82,
          expectedRatio: 1.64,
          uidCount: 4,
          validatorCredits: 18,
          minerCredits: 82,
          totalCredits: 100,
          observedRatio: 1.64,
          driftPercent: 0,
          flagged: false,
        },
        {
          netuid: 2,
          validatorWeight: 1,
          minerWeight: 1,
          expectedRatio: 1,
          uidCount: 2,
          validatorCredits: 49.5,
          minerCredits: 50.5,
          totalCredits: 100,
          observedRatio: 1.01,
          driftPercent: 1,
          flagged: false,
        },
        {
          netuid: 3,
          validatorWeight: 41,
          minerWeight: 59,
          expectedRatio: 1.18,
          uidCount: 2,
          validatorCredits: 45,
          minerCredits: 55,
          totalCredits: 100,
          observedRatio: 1.1,
          driftPercent: -8,
          flagged: true,
        },
      ],
      summary: "Reconciled 3 subnet emission splits: 1 with drift greater than 1% (SN3)",
      disclaimer: EMISSION_SPLIT_RECONCILER_DISCLAIMER,
    });
  });

  it.each([
    // [validatorWeight, minerWeight, expectedRatio]
    [18, 82, 1.64],
    [82, 18, 0.36],
    [1, 3, 1.5],
    [3, 1, 0.5],
    [1, 1, 1],
    [0, 5, 2],
    [5, 0, 0],
    [1, 2, 1.333333],
  ])("computes the asymmetric ratio 2*miner/(val+miner) for %d/%d", (validatorWeight, minerWeight, expected) => {
    const [subnet] = reconcileEmissionSplits({ splits: [split(1, validatorWeight, minerWeight, [])] }).subnets;
    expect(subnet.expectedRatio).toBe(expected);
  });

  it("compares weights as a ratio, so their scale does not matter", () => {
    const uids = credits([0, "validator", 18], [1, "miner", 82]);
    const small = reconcileEmissionSplits({ splits: [split(1, 0.18, 0.82, uids)] }).subnets[0];
    const large = reconcileEmissionSplits({ splits: [split(1, 18_000, 82_000, uids)] }).subnets[0];
    expect(small).toEqual({ ...large, validatorWeight: 0.18, minerWeight: 0.82 });
    expect(large.driftPercent).toBe(0);
  });

  it.each([
    // [validatorCredit, minerCredit, driftPercent, flagged]
    [49.5, 50.5, 1, false],
    [50.5, 49.5, -1, false],
    [49.4, 50.6, 1.2, true],
    [50.6, 49.4, -1.2, true],
    [49.995, 50.005, 0.01, false],
    [49.49, 50.51, 1.02, true],
    [0, 100, 100, true],
    [100, 0, -100, true],
  ])("flags drift strictly greater than 1%% (credits %d/%d)", (validatorCredit, minerCredit, driftPercent, flagged) => {
    const uids = credits([0, "validator", validatorCredit], [1, "miner", minerCredit]);
    const [subnet] = reconcileEmissionSplits({ splits: [split(1, 1, 1, uids)] }).subnets;
    expect(subnet.driftPercent).toBe(driftPercent);
    expect(subnet.flagged).toBe(flagged);
    expect(Math.abs(driftPercent) > EMISSION_SPLIT_DRIFT_THRESHOLD_PERCENT).toBe(flagged);
  });

  it("matches one-sided splits when credits go only to the weighted role", () => {
    const result = reconcileEmissionSplits({
      splits: [
        split(1, 0, 1, credits([0, "miner", 7], [1, "validator", 0])),
        split(2, 1, 0, credits([0, "validator", 7])),
      ],
    });
    expect(result.subnets.map((s) => [s.expectedRatio, s.observedRatio, s.driftPercent, s.flagged])).toEqual([
      [2, 2, 0, false],
      [0, 0, 0, false],
    ]);
  });

  it("reports null drift and never flags subnets without observed credit", () => {
    const result = reconcileEmissionSplits({
      splits: [split(4, 1, 3, []), split(5, 1, 3, credits([0, "miner", 0], [1, "validator", 0]))],
    });
    expect(result.subnets).toEqual([
      {
        netuid: 4,
        validatorWeight: 1,
        minerWeight: 3,
        expectedRatio: 1.5,
        uidCount: 0,
        validatorCredits: 0,
        minerCredits: 0,
        totalCredits: 0,
        observedRatio: null,
        driftPercent: null,
        flagged: false,
      },
      {
        netuid: 5,
        validatorWeight: 1,
        minerWeight: 3,
        expectedRatio: 1.5,
        uidCount: 2,
        validatorCredits: 0,
        minerCredits: 0,
        totalCredits: 0,
        observedRatio: null,
        driftPercent: null,
        flagged: false,
      },
    ]);
    expect(result.flaggedNetuids).toEqual([]);
    expect(result.summary).toBe("Reconciled 2 subnet emission splits: no drift greater than 1%");
  });

  it("returns an empty reconciliation for no splits", () => {
    expect(reconcileEmissionSplits({ splits: [] })).toEqual({
      driftThresholdPercent: 1,
      subnetCount: 0,
      flaggedCount: 0,
      flaggedNetuids: [],
      subnets: [],
      summary: "Reconciled 0 subnet emission splits: no drift greater than 1%",
      disclaimer: EMISSION_SPLIT_RECONCILER_DISCLAIMER,
    });
  });

  it("lists every flagged subnet in ascending netuid order", () => {
    const skewed = credits([0, "validator", 90], [1, "miner", 10]);
    const result = reconcileEmissionSplits({ splits: [split(9, 1, 1, skewed), split(6, 1, 1, skewed), ...SPLITS] });
    expect(result.flaggedNetuids).toEqual([3, 6, 9]);
    expect(result.flaggedCount).toBe(3);
    expect(result.summary).toBe("Reconciled 5 subnet emission splits: 3 with drift greater than 1% (SN3, SN6, SN9)");
  });

  it("is deterministic and independent of split and credit order", () => {
    const reordered = [...SPLITS].reverse().map((s) => ({ ...s, credits: [...s.credits].reverse() }));
    expect(reconcileEmissionSplits({ splits: reordered })).toEqual(reconcileEmissionSplits({ splits: SPLITS }));
    expect(JSON.stringify(reconcileEmissionSplits({ splits: SPLITS }))).toBe(
      JSON.stringify(reconcileEmissionSplits({ splits: SPLITS })),
    );
  });

  it("does not mutate its input", () => {
    const snapshot = structuredClone(SPLITS);
    reconcileEmissionSplits({ splits: SPLITS });
    expect(SPLITS).toEqual(snapshot);
  });

  it("always carries the non-advisory disclaimer", () => {
    expect(reconcileEmissionSplits({ splits: SPLITS }).disclaimer).toBe(EMISSION_SPLIT_RECONCILER_DISCLAIMER);
    expect(EMISSION_SPLIT_RECONCILER_DISCLAIMER).toContain("read-only informational analytics");
    expect(EMISSION_SPLIT_RECONCILER_DISCLAIMER).toContain("not financial, tax, or investment advice");
  });

  it.each([
    [null, /input\.splits must be an array/],
    [{}, /input\.splits must be an array/],
    [{ splits: "nope" }, /input\.splits must be an array/],
    [{ splits: [null] }, /splits\[0\] must be an object/],
    [{ splits: [{ netuid: -1, validatorWeight: 1, minerWeight: 1, credits: [] }] }, /splits\[0\]\.netuid/],
    [{ splits: [{ netuid: 65_536, validatorWeight: 1, minerWeight: 1, credits: [] }] }, /splits\[0\]\.netuid/],
    [{ splits: [{ netuid: 1.5, validatorWeight: 1, minerWeight: 1, credits: [] }] }, /splits\[0\]\.netuid/],
    [{ splits: [{ netuid: 1, validatorWeight: -1, minerWeight: 1, credits: [] }] }, /splits\[0\]\.validatorWeight/],
    [{ splits: [{ netuid: 1, validatorWeight: 1, minerWeight: NaN, credits: [] }] }, /splits\[0\]\.minerWeight/],
    [{ splits: [{ netuid: 1, validatorWeight: 1, minerWeight: Infinity, credits: [] }] }, /splits\[0\]\.minerWeight/],
    [{ splits: [{ netuid: 1, validatorWeight: "1", minerWeight: 1, credits: [] }] }, /splits\[0\]\.validatorWeight/],
    [{ splits: [{ netuid: 1, validatorWeight: 0, minerWeight: 0, credits: [] }] }, /must not both be 0/],
    [{ splits: [{ netuid: 1, validatorWeight: 1, minerWeight: 1 }] }, /splits\[0\]\.credits must be an array/],
    [{ splits: [split(1, 1, 1, [null as unknown as UidCreditRecord])] }, /splits\[0\]\.credits\[0\] must be an object/],
    [{ splits: [split(1, 1, 1, credits([65_536, "miner", 1]))] }, /splits\[0\]\.credits\[0\]\.uid/],
    [{ splits: [split(1, 1, 1, credits([0, "owner" as "miner", 1]))] }, /splits\[0\]\.credits\[0\]\.role/],
    [{ splits: [split(1, 1, 1, credits([0, "miner", -1]))] }, /splits\[0\]\.credits\[0\]\.credit/],
    [{ splits: [split(1, 1, 1, credits([0, "miner", 1], [0, "validator", 1]))] }, /more than one credit record for uid 0/],
    [{ splits: [split(1, 1, 1, []), split(1, 2, 1, [])] }, /duplicate emission split record for subnet 1/],
  ])("rejects invalid input %#", (input, error) => {
    expect(() => reconcileEmissionSplits(input as never)).toThrow(error);
  });
});

describe("emissionSplitReconcilerToolDefinition", () => {
  it("registers sn0_emission_split_reconciler under the hub netuid", () => {
    const def = emissionSplitReconcilerToolDefinition();
    expect(EMISSION_SPLIT_RECONCILER_TOOL_NAME).toBe("emission_split_reconciler");
    expect(EMISSION_SPLIT_RECONCILER_QUALIFIED_NAME).toBe("sn0_emission_split_reconciler");
    expect(def.qualifiedName).toBe("sn0_emission_split_reconciler");
    expect(def.subnetUid).toBe(0);
    expect(def.description).toContain("Read-only");
    expect(def.description).toContain(EMISSION_SPLIT_RECONCILER_DISCLAIMER);
  });

  it("describes a closed splits schema", () => {
    const schema = emissionSplitReconcilerToolDefinition().inputSchema as {
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, unknown>;
    };
    expect(schema.required).toEqual(["splits"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.splits).toMatchObject({
      type: "array",
      items: {
        required: ["netuid", "validatorWeight", "minerWeight", "credits"],
        additionalProperties: false,
        properties: { credits: { items: { required: ["uid", "role", "credit"], additionalProperties: false } } },
      },
    });
  });

  it("returns an equal definition on every call", () => {
    expect(emissionSplitReconcilerToolDefinition()).toEqual(emissionSplitReconcilerToolDefinition());
  });
});

describe("buildEmissionSplitReconcilerTool", () => {
  const tool = buildEmissionSplitReconcilerTool();
  const handler = tool.handlers[EMISSION_SPLIT_RECONCILER_QUALIFIED_NAME];

  function call(args: Record<string, unknown>) {
    return handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: EMISSION_SPLIT_RECONCILER_QUALIFIED_NAME, arguments: args },
      },
      [tool.definition],
      tool.handlers,
    );
  }

  it("exposes exactly one handler under the qualified name", () => {
    expect(tool.definition.qualifiedName).toBe("sn0_emission_split_reconciler");
    expect(Object.keys(tool.handlers)).toEqual(["sn0_emission_split_reconciler"]);
  });

  it("returns the reconciliation for valid splits", () => {
    expect(handler({ splits: SPLITS })).toEqual(reconcileEmissionSplits({ splits: SPLITS }));
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const first = call({ splits: SPLITS });
    const second = call({ splits: SPLITS });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toEqual(reconcileEmissionSplits({ splits: SPLITS }));
  });

  it.each([
    [{}, /input\.splits must be an array/],
    [{ splits: [], submit: true }, /unknown argument "submit"; sn0_emission_split_reconciler is read-only/],
    [{ splits: [null], sign: true }, /unknown argument "sign"/],
  ])("rejects invalid arguments %j", (args, error) => {
    expect(() => handler({ ...args })).toThrow(error);
  });

  it("reports handler failures as tool errors", () => {
    expect(call({ splits: [split(1, 0, 0, [])] }).error).toEqual({
      code: INTERNAL_ERROR,
      message:
        "Tool sn0_emission_split_reconciler failed: splits[0] validatorWeight and minerWeight must not both be 0",
    });
  });
});
