import { describe, expect, it } from "vitest";
import {
  buildMinerDeregistrationRiskTool,
  MINER_DEREGISTRATION_RISK_DISCLAIMER,
  MINER_DEREGISTRATION_RISK_QUALIFIED_NAME,
  MINER_DEREGISTRATION_RISK_TOOL_NAME,
  rankMinerDeregistrationRisk,
  type MinerDeregistrationRiskInput,
} from "../src/miner_deregistration_risk_tool.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";

function snapshot(overrides: Partial<MinerDeregistrationRiskInput> = {}): MinerDeregistrationRiskInput {
  return {
    netuid: 7,
    currentBlock: 10_000,
    immunityPeriod: 1_000,
    burnRao: "1500000000",
    minBurnRao: "1000000000",
    maxBurnRao: "3000000000",
    registrationsThisInterval: 2,
    targetRegistrationsPerInterval: 4,
    neurons: [
      { uid: 0, registeredAtBlock: 1_000, incentive: 0.4 },
      { uid: 1, registeredAtBlock: 9_500, incentive: 0 },
      { uid: 2, registeredAtBlock: 2_000, incentive: 0.05 },
      { uid: 3, registeredAtBlock: 8_000, incentive: 0.05 },
      { uid: 4, registeredAtBlock: 9_900, incentive: 0.2 },
      { uid: 5, registeredAtBlock: 500, incentive: 0.3 },
    ],
    ...overrides,
  };
}

function call(args: Record<string, unknown>) {
  const tool = buildMinerDeregistrationRiskTool();
  return handleMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool.definition.qualifiedName, arguments: args } },
    [tool.definition],
    tool.handlers,
  );
}

describe("rankMinerDeregistrationRisk", () => {
  it("ranks UIDs outside immunity by ascending incentive, then immune UIDs by immunity remaining", () => {
    const report = rankMinerDeregistrationRisk(snapshot());
    expect(report.rankings.map((entry) => [entry.riskRank, entry.uid])).toEqual([
      [1, 2],
      [2, 3],
      [3, 5],
      [4, 0],
      [5, 1],
      [6, 4],
    ]);
    expect(report).toMatchObject({
      netuid: 7,
      currentBlock: 10_000,
      immunityPeriod: 1_000,
      neuronCount: 6,
      atRiskCount: 4,
      immuneCount: 2,
      nextDeregistrationUid: 2,
    });
  });

  it("reports immunity and incentive fields for every UID", () => {
    const report = rankMinerDeregistrationRisk(snapshot());
    expect(report.rankings).toEqual([
      { riskRank: 1, uid: 2, registeredAtBlock: 2_000, incentive: 0.05, incentiveRank: 4, inImmunity: false, immunityBlocksRemaining: 0, atRisk: true },
      { riskRank: 2, uid: 3, registeredAtBlock: 8_000, incentive: 0.05, incentiveRank: 5, inImmunity: false, immunityBlocksRemaining: 0, atRisk: true },
      { riskRank: 3, uid: 5, registeredAtBlock: 500, incentive: 0.3, incentiveRank: 2, inImmunity: false, immunityBlocksRemaining: 0, atRisk: true },
      { riskRank: 4, uid: 0, registeredAtBlock: 1_000, incentive: 0.4, incentiveRank: 1, inImmunity: false, immunityBlocksRemaining: 0, atRisk: true },
      { riskRank: 5, uid: 1, registeredAtBlock: 9_500, incentive: 0, incentiveRank: 6, inImmunity: true, immunityBlocksRemaining: 500, atRisk: false },
      { riskRank: 6, uid: 4, registeredAtBlock: 9_900, incentive: 0.2, incentiveRank: 3, inImmunity: true, immunityBlocksRemaining: 900, atRisk: false },
    ]);
  });

  it("orders immune UIDs by fewest immunity blocks remaining", () => {
    const { rankings } = rankMinerDeregistrationRisk(snapshot());
    // uid 1 has 500 blocks left and uid 4 has 900, so uid 1 leaves immunity first.
    expect(rankings.filter((entry) => entry.inImmunity).map((entry) => entry.uid)).toEqual([1, 4]);
  });

  it("is immune one block before immunity ends and at risk exactly at the end block", () => {
    const neurons = [{ uid: 9, registeredAtBlock: 9_000, incentive: 0.1 }];
    expect(rankMinerDeregistrationRisk(snapshot({ neurons, currentBlock: 9_999 })).rankings[0]).toMatchObject({
      inImmunity: true,
      immunityBlocksRemaining: 1,
      atRisk: false,
    });
    expect(rankMinerDeregistrationRisk(snapshot({ neurons, currentBlock: 10_000 })).rankings[0]).toMatchObject({
      inImmunity: false,
      immunityBlocksRemaining: 0,
      atRisk: true,
    });
  });

  it("never grants immunity when the immunity period is zero", () => {
    const report = rankMinerDeregistrationRisk(
      snapshot({ immunityPeriod: 0, neurons: [{ uid: 1, registeredAtBlock: 10_000, incentive: 0.5 }] }),
    );
    expect(report).toMatchObject({ atRiskCount: 1, immuneCount: 0 });
    expect(report.rankings[0]).toMatchObject({ inImmunity: false, immunityBlocksRemaining: 0 });
  });

  it("breaks incentive ties by ascending UID in both rankings", () => {
    const report = rankMinerDeregistrationRisk(
      snapshot({
        neurons: [
          { uid: 8, registeredAtBlock: 0, incentive: 0.25 },
          { uid: 3, registeredAtBlock: 0, incentive: 0.25 },
          { uid: 5, registeredAtBlock: 0, incentive: 0.25 },
        ],
      }),
    );
    expect(report.rankings.map((entry) => [entry.uid, entry.riskRank, entry.incentiveRank])).toEqual([
      [3, 1, 1],
      [5, 2, 2],
      [8, 3, 3],
    ]);
  });

  it("ranks immune UIDs with equal immunity remaining by ascending incentive", () => {
    const report = rankMinerDeregistrationRisk(
      snapshot({
        neurons: [
          { uid: 1, registeredAtBlock: 9_500, incentive: 0.6 },
          { uid: 2, registeredAtBlock: 9_500, incentive: 0.1 },
        ],
      }),
    );
    expect(report.rankings.map((entry) => entry.uid)).toEqual([2, 1]);
    expect(report.atRiskCount).toBe(0);
    // Even with every UID immune, the next registration displaces one of them.
    expect(report.nextDeregistrationUid).toBe(2);
  });

  it("reports registration burn pressure from the burn bounds and registration demand", () => {
    expect(rankMinerDeregistrationRisk(snapshot()).burnPressure).toEqual({
      burnRao: "1500000000",
      burnTao: "1.5",
      minBurnRao: "1000000000",
      maxBurnRao: "3000000000",
      burnPositionPercent: 25,
      registrationsThisInterval: 2,
      targetRegistrationsPerInterval: 4,
      registrationDemandRatio: 0.5,
      level: "moderate",
    });
  });

  it.each([
    [0, 4, 0, "low"],
    [1, 4, 0.25, "low"],
    [2, 4, 0.5, "moderate"],
    [4, 4, 1, "high"],
    [5, 3, 1.6667, "high"],
    [0, 0, null, "low"],
    [1, 0, null, "high"],
  ])("rates %i registrations against a target of %i as %s / %s", (registrations, target, ratio, level) => {
    expect(
      rankMinerDeregistrationRisk(
        snapshot({ registrationsThisInterval: registrations, targetRegistrationsPerInterval: target }),
      ).burnPressure,
    ).toMatchObject({ registrationDemandRatio: ratio, level });
  });

  it("reports burn position at the bounds and null when the bounds are equal", () => {
    expect(rankMinerDeregistrationRisk(snapshot({ burnRao: "1000000000" })).burnPressure.burnPositionPercent).toBe(0);
    expect(rankMinerDeregistrationRisk(snapshot({ burnRao: "3000000000" })).burnPressure.burnPositionPercent).toBe(100);
    expect(
      rankMinerDeregistrationRisk(snapshot({ burnRao: 7n, minBurnRao: 7n, maxBurnRao: 7n })).burnPressure,
    ).toMatchObject({ burnRao: "7", burnTao: "0.000000007", burnPositionPercent: null });
    expect(
      rankMinerDeregistrationRisk(snapshot({ burnRao: "1", minBurnRao: "0", maxBurnRao: "3" })).burnPressure
        .burnPositionPercent,
    ).toBe(33.33);
  });

  it("truncates rankings to the limit without changing the counts", () => {
    const report = rankMinerDeregistrationRisk(snapshot({ limit: 2 }));
    expect(report.rankings.map((entry) => entry.uid)).toEqual([2, 3]);
    expect(report).toMatchObject({ neuronCount: 6, atRiskCount: 4, nextDeregistrationUid: 2 });
    expect(rankMinerDeregistrationRisk(snapshot({ limit: 0 })).rankings).toEqual([]);
    expect(rankMinerDeregistrationRisk(snapshot({ limit: 100 })).rankings).toHaveLength(6);
  });

  it("handles an empty snapshot", () => {
    const report = rankMinerDeregistrationRisk(snapshot({ neurons: [] }));
    expect(report).toMatchObject({
      neuronCount: 0,
      atRiskCount: 0,
      immuneCount: 0,
      nextDeregistrationUid: null,
      rankings: [],
      summary: "SN7 at block #10000: 0 of 0 UIDs outside immunity; burn pressure moderate at 1.5 TAO; no UIDs in snapshot",
    });
  });

  it("includes a summary and the non-advisory disclaimer", () => {
    const report = rankMinerDeregistrationRisk(snapshot());
    expect(report.summary).toBe(
      "SN7 at block #10000: 4 of 6 UIDs outside immunity; burn pressure moderate at 1.5 TAO; " +
        "highest deregistration risk UID 2",
    );
    expect(report.disclaimer).toBe(MINER_DEREGISTRATION_RISK_DISCLAIMER);
    expect(report.disclaimer).toMatch(/read-only informational analytics/);
    expect(report.disclaimer).toMatch(/not financial, tax, or investment advice/);
  });

  it("is deterministic, independent of neuron order and does not mutate the input", () => {
    const input = snapshot();
    const frozen = Object.freeze({ ...input, neurons: Object.freeze(input.neurons.map((n) => Object.freeze({ ...n }))) });
    const first = rankMinerDeregistrationRisk(frozen);
    expect(JSON.stringify(rankMinerDeregistrationRisk(frozen))).toBe(JSON.stringify(first));
    const reversed = rankMinerDeregistrationRisk(snapshot({ neurons: [...input.neurons].reverse() }));
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(first));
    expect(frozen).toEqual(snapshot());
  });

  const neuron = { uid: 1, registeredAtBlock: 100, incentive: 0.5 };
  it.each([
    ["netuid above u16", { netuid: 65_536 }, /netuid must be an integer/],
    ["fractional currentBlock", { currentBlock: 1.5 }, /currentBlock must be an integer/],
    ["negative immunityPeriod", { immunityPeriod: -1 }, /immunityPeriod must be an integer/],
    ["non-numeric burn", { burnRao: "1.5" }, /burnRao must be a non-negative integer rao amount/],
    ["numeric burn", { minBurnRao: 5 as unknown as string }, /minBurnRao must be a non-negative integer rao amount/],
    ["burn below minimum", { burnRao: "999999999" }, /burnRao 999999999 must lie between/],
    ["burn above maximum", { burnRao: "3000000001" }, /burnRao 3000000001 must lie between/],
    ["negative registrations", { registrationsThisInterval: -1 }, /registrationsThisInterval must be an integer/],
    ["fractional target", { targetRegistrationsPerInterval: 0.5 }, /targetRegistrationsPerInterval must be an integer/],
    ["negative limit", { limit: -1 }, /limit must be an integer/],
    ["non-array neurons", { neurons: {} as unknown as [] }, /neurons must be an array/],
    ["non-object neuron", { neurons: [null as unknown as typeof neuron] }, /neurons\[0\] must be a neuron object/],
    ["uid above u16", { neurons: [{ ...neuron, uid: 65_536 }] }, /neurons\[0\]\.uid must be an integer/],
    ["incentive above 1", { neurons: [{ ...neuron, incentive: 1.01 }] }, /neurons\[0\]\.incentive must be a number between 0 and 1/],
    ["NaN incentive", { neurons: [{ ...neuron, incentive: Number.NaN }] }, /neurons\[0\]\.incentive/],
    [
      "registration after current block",
      { neurons: [{ ...neuron, registeredAtBlock: 10_001 }] },
      /neurons\[0\]\.registeredAtBlock 10001 follows currentBlock 10000/,
    ],
    ["duplicate uid", { neurons: [neuron, { ...neuron, incentive: 0.1 }] }, /uid 1 appears more than once/],
  ])("rejects %s", (_label, overrides, error) => {
    expect(() => rankMinerDeregistrationRisk(snapshot(overrides as Partial<MinerDeregistrationRiskInput>))).toThrow(
      error,
    );
  });

  it("rejects a non-object input", () => {
    expect(() => rankMinerDeregistrationRisk(null as unknown as MinerDeregistrationRiskInput)).toThrow(TypeError);
  });
});

describe("buildMinerDeregistrationRiskTool", () => {
  it("registers miner_deregistration_risk under the hub netuid with a closed schema", () => {
    const tool = buildMinerDeregistrationRiskTool();
    expect(MINER_DEREGISTRATION_RISK_TOOL_NAME).toBe("miner_deregistration_risk");
    expect(MINER_DEREGISTRATION_RISK_QUALIFIED_NAME).toBe("sn0_miner_deregistration_risk");
    expect(tool.definition.qualifiedName).toBe("sn0_miner_deregistration_risk");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.description).toMatch(/read-only/i);
    expect(tool.definition.description).toMatch(/not financial, tax, or investment advice/);
    expect(tool.definition.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_miner_deregistration_risk"]);
  });

  it("returns the ranking for the injected snapshot", () => {
    const tool = buildMinerDeregistrationRiskTool();
    const handler = tool.handlers[MINER_DEREGISTRATION_RISK_QUALIFIED_NAME];
    expect(handler({ ...snapshot() })).toEqual(rankMinerDeregistrationRisk(snapshot()));
  });

  it("returns byte-identical JSON across repeated calls regardless of key order", () => {
    const args = { ...snapshot() } as Record<string, unknown>;
    const reordered = Object.fromEntries(Object.entries(args).reverse());
    const first = call(args);
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(call(reordered))).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({ nextDeregistrationUid: 2, burnPressure: { level: "moderate" } });
  });

  it("reports invalid snapshots as tool errors", () => {
    expect(call({ ...snapshot(), burnRao: "5" }).error).toEqual({
      code: INTERNAL_ERROR,
      message:
        "Tool sn0_miner_deregistration_risk failed: burnRao 5 must lie between minBurnRao 1000000000 and maxBurnRao 3000000000",
    });
  });

  it.each(["submit", "sign", "extrinsic", "transfer", "stake", "privateKey"])(
    "rejects mutating argument %s as read-only",
    (key) => {
      const handler = buildMinerDeregistrationRiskTool().handlers[MINER_DEREGISTRATION_RISK_QUALIFIED_NAME];
      expect(() => handler({ ...snapshot(), [key]: true })).toThrow(
        new RegExp(`unknown argument "${key}"; sn0_miner_deregistration_risk is read-only`),
      );
    },
  );

  it("rejects non-object arguments", () => {
    const handler = buildMinerDeregistrationRiskTool().handlers[MINER_DEREGISTRATION_RISK_QUALIFIED_NAME];
    expect(() => handler(null as unknown as Record<string, unknown>)).toThrow(TypeError);
    expect(() => handler([] as unknown as Record<string, unknown>)).toThrow(TypeError);
  });
});
