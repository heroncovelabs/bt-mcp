import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetEmissionShareComparatorTool,
  compareSubnetEmissionShares,
  SUBNET_EMISSION_SHARE_COMPARATOR_QUALIFIED_NAME,
  SUBNET_EMISSION_SHARE_COMPARATOR_TOOL_NAME,
  subnetEmissionShareComparatorToolDefinition,
  type SubnetEmissionShareRecord,
} from "../src/subnet_emission_share_comparator_tool.js";

const RECORDS: SubnetEmissionShareRecord[] = [
  { netuid: 1, emissionShare: 0.1 },
  { netuid: 5, emissionShare: 0.05 },
  { netuid: 8, emissionShare: 0.2 },
  { netuid: 19, emissionShare: 0.2 },
  { netuid: 64, emissionShare: 0.45 },
];

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 4096 };

function setup(policy: Partial<GuardPolicy> = {}, guard?: CallGuard) {
  return buildSubnetEmissionShareComparatorTool({
    guard: guard ?? new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
}

function handler(policy: Partial<GuardPolicy> = {}) {
  return setup(policy).handlers[SUBNET_EMISSION_SHARE_COMPARATOR_QUALIFIED_NAME];
}

describe("subnetEmissionShareComparatorToolDefinition", () => {
  it("registers sn0_subnet_emission_share_comparator under the hub netuid", () => {
    const def = subnetEmissionShareComparatorToolDefinition();
    expect(SUBNET_EMISSION_SHARE_COMPARATOR_TOOL_NAME).toBe("subnet_emission_share_comparator");
    expect(SUBNET_EMISSION_SHARE_COMPARATOR_QUALIFIED_NAME).toBe("sn0_subnet_emission_share_comparator");
    expect(def.qualifiedName).toBe("sn0_subnet_emission_share_comparator");
    expect(def.subnetUid).toBe(0);
    expect(def.name).toBe("subnet_emission_share_comparator");
    expect(def.description).toContain("Read-only");
  });

  it("describes a closed records schema of netuid and emissionShare pairs", () => {
    const schema = subnetEmissionShareComparatorToolDefinition().inputSchema as {
      type: string;
      properties: Record<string, unknown>;
      required: string[];
      additionalProperties: boolean;
    };
    expect(schema.type).toBe("object");
    expect(schema.required).toEqual(["records"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.records).toMatchObject({
      type: "array",
      items: {
        type: "object",
        required: ["netuid", "emissionShare"],
        additionalProperties: false,
      },
    });
  });

  it("returns an equal definition on every call", () => {
    expect(subnetEmissionShareComparatorToolDefinition()).toEqual(subnetEmissionShareComparatorToolDefinition());
  });
});

describe("compareSubnetEmissionShares", () => {
  it("ranks subnets by emission share descending with ties broken by ascending netuid", () => {
    const result = compareSubnetEmissionShares(RECORDS);
    expect(result.ranked.map((r) => r.netuid)).toEqual([64, 8, 19, 1, 5]);
    expect(result.ranked.map((r) => r.rank)).toEqual([1, 2, 3, 4, 5]);
    expect(result.ranked.map((r) => r.emissionShare)).toEqual([0.45, 0.2, 0.2, 0.1, 0.05]);
  });

  it("computes totals, leader metrics and per-subnet comparisons", () => {
    expect(compareSubnetEmissionShares(RECORDS)).toEqual({
      leader: 64,
      subnetCount: 5,
      totalEmissionShare: 1,
      equalShare: 0.2,
      leaderMultipleOfEqual: 2.25,
      leaderPercentOfCaptured: 45,
      lowestEmissionShare: 0.05,
      spread: 0.4,
      ranked: [
        {
          rank: 1,
          netuid: 64,
          emissionShare: 0.45,
          shareOfTotal: 0.45,
          relativeToLeader: 1,
          gapToLeader: 0,
        },
        {
          rank: 2,
          netuid: 8,
          emissionShare: 0.2,
          shareOfTotal: 0.2,
          relativeToLeader: 0.444444,
          gapToLeader: 0.25,
        },
        {
          rank: 3,
          netuid: 19,
          emissionShare: 0.2,
          shareOfTotal: 0.2,
          relativeToLeader: 0.444444,
          gapToLeader: 0.25,
        },
        {
          rank: 4,
          netuid: 1,
          emissionShare: 0.1,
          shareOfTotal: 0.1,
          relativeToLeader: 0.222222,
          gapToLeader: 0.35,
        },
        {
          rank: 5,
          netuid: 5,
          emissionShare: 0.05,
          shareOfTotal: 0.05,
          relativeToLeader: 0.111111,
          gapToLeader: 0.4,
        },
      ],
      summary:
        "Compared 5 subnets: leader SN64 at share 0.45, 0.45 of captured emission, 2.25x equal share; " +
        "total emission share 1, spread 0.4",
    });
  });

  it("is independent of the input order", () => {
    const expected = compareSubnetEmissionShares(RECORDS);
    expect(compareSubnetEmissionShares([...RECORDS].reverse())).toEqual(expected);
    expect(compareSubnetEmissionShares([RECORDS[2], RECORDS[4], RECORDS[0], RECORDS[3], RECORDS[1]])).toEqual(
      expected,
    );
  });

  it("does not mutate the input records", () => {
    const snapshot = structuredClone(RECORDS);
    const comparison = compareSubnetEmissionShares(RECORDS);
    expect(RECORDS).toEqual(snapshot);
    comparison.ranked[0].emissionShare = 99;
    expect(RECORDS).toEqual(snapshot);
  });

  it("handles a snapshot that does not sum to one", () => {
    const result = compareSubnetEmissionShares([
      { netuid: 4, emissionShare: 0.25 },
      { netuid: 2, emissionShare: 0.25 },
    ]);
    expect(result).toMatchObject({
      leader: 2,
      subnetCount: 2,
      totalEmissionShare: 0.5,
      equalShare: 0.25,
      leaderMultipleOfEqual: 1,
      leaderPercentOfCaptured: 50,
      lowestEmissionShare: 0.25,
      spread: 0,
    });
    expect(result.ranked).toEqual([
      { rank: 1, netuid: 2, emissionShare: 0.25, shareOfTotal: 0.5, relativeToLeader: 1, gapToLeader: 0 },
      { rank: 2, netuid: 4, emissionShare: 0.25, shareOfTotal: 0.5, relativeToLeader: 1, gapToLeader: 0 },
    ]);
  });

  it("compares a single subnet with itself", () => {
    expect(compareSubnetEmissionShares([{ netuid: 7, emissionShare: 0.3 }])).toMatchObject({
      leader: 7,
      subnetCount: 1,
      totalEmissionShare: 0.3,
      equalShare: 0.3,
      leaderMultipleOfEqual: 1,
      leaderPercentOfCaptured: 100,
      lowestEmissionShare: 0.3,
      spread: 0,
      ranked: [{ rank: 1, netuid: 7, emissionShare: 0.3, shareOfTotal: 1, relativeToLeader: 1, gapToLeader: 0 }],
    });
  });

  it("returns an empty ranking for no records", () => {
    expect(compareSubnetEmissionShares([])).toEqual({
      leader: null,
      subnetCount: 0,
      totalEmissionShare: 0,
      equalShare: 0,
      leaderMultipleOfEqual: null,
      leaderPercentOfCaptured: null,
      lowestEmissionShare: 0,
      spread: 0,
      ranked: [],
      summary: "Compared 0 subnets: no emission share records",
    });
  });

  it("reports zero shares when no emission is captured", () => {
    const result = compareSubnetEmissionShares([
      { netuid: 3, emissionShare: 0 },
      { netuid: 1, emissionShare: 0 },
    ]);
    expect(result).toEqual({
      leader: 1,
      subnetCount: 2,
      totalEmissionShare: 0,
      equalShare: 0,
      leaderMultipleOfEqual: null,
      leaderPercentOfCaptured: null,
      lowestEmissionShare: 0,
      spread: 0,
      ranked: [
        { rank: 1, netuid: 1, emissionShare: 0, shareOfTotal: 0, relativeToLeader: 0, gapToLeader: 0 },
        { rank: 2, netuid: 3, emissionShare: 0, shareOfTotal: 0, relativeToLeader: 0, gapToLeader: 0 },
      ],
      summary:
        "Compared 2 subnets: leader SN1 at share 0, 0 of captured emission, nullx equal share; " +
        "total emission share 0, spread 0",
    });
  });

  it("treats a zero share as valid for a subnet that receives no emission", () => {
    const result = compareSubnetEmissionShares([
      { netuid: 0, emissionShare: 0 },
      { netuid: 9, emissionShare: 0.5 },
    ]);
    expect(result.ranked.map((r) => [r.netuid, r.shareOfTotal, r.relativeToLeader, r.gapToLeader])).toEqual([
      [9, 1, 1, 0],
      [0, 0, 0, 0.5],
    ]);
    expect(result).toMatchObject({ leader: 9, totalEmissionShare: 0.5, equalShare: 0.25, leaderMultipleOfEqual: 2 });
  });

  it("accepts the full u16 netuid range and a share of exactly one", () => {
    const result = compareSubnetEmissionShares([{ netuid: 65_535, emissionShare: 1 }]);
    expect(result).toMatchObject({
      leader: 65_535,
      totalEmissionShare: 1,
      leaderPercentOfCaptured: 100,
      ranked: [{ rank: 1, netuid: 65_535, emissionShare: 1, shareOfTotal: 1, relativeToLeader: 1 }],
    });
  });

  it("rounds derived ratios to 6 decimals and the leader percentage to 2 decimals", () => {
    const result = compareSubnetEmissionShares([
      { netuid: 1, emissionShare: 1 / 3 },
      { netuid: 2, emissionShare: 2 / 3 },
    ]);
    expect(result.leaderPercentOfCaptured).toBe(66.67);
    expect(result.ranked).toMatchObject([
      { netuid: 2, shareOfTotal: 0.666667, relativeToLeader: 1, gapToLeader: 0 },
      { netuid: 1, shareOfTotal: 0.333333, relativeToLeader: 0.5, gapToLeader: 0.333333 },
    ]);
  });

  it("caps every subnet's share of captured emission at the leader's percentage", () => {
    const result = compareSubnetEmissionShares(RECORDS);
    expect(result.leaderPercentOfCaptured).toBe(45);
    for (const entry of result.ranked) {
      expect(entry.shareOfTotal).toBeGreaterThanOrEqual(0);
      expect(entry.shareOfTotal).toBeLessThanOrEqual(1);
      expect(entry.relativeToLeader).toBeGreaterThanOrEqual(0);
      expect(entry.relativeToLeader).toBeLessThanOrEqual(1);
      expect(entry.gapToLeader).toBeGreaterThanOrEqual(0);
    }
    expect(result.leaderPercentOfCaptured).toBe(Number((result.ranked[0].shareOfTotal * 100).toFixed(2)));
  });

  it("handles a snapshot of many tiny shares without losing determinism", () => {
    const many = Array.from({ length: 64 }, (_, index) => ({ netuid: 64 - index, emissionShare: 0.001 }));
    const result = compareSubnetEmissionShares(many);
    expect(result.ranked.map((r) => r.netuid)).toEqual(Array.from({ length: 64 }, (_, index) => index + 1));
    expect(result).toMatchObject({
      leader: 1,
      subnetCount: 64,
      totalEmissionShare: 0.064,
      equalShare: 0.001,
      leaderMultipleOfEqual: 1,
      leaderPercentOfCaptured: 1.56,
    });
    expect(result.ranked[63]).toEqual({
      rank: 64,
      netuid: 64,
      emissionShare: 0.001,
      shareOfTotal: 0.015625,
      relativeToLeader: 1,
      gapToLeader: 0,
    });
  });

  it("produces only plain JSON values with no negative zero", () => {
    for (const records of [RECORDS, [], [{ netuid: 1, emissionShare: 0 }]]) {
      const result = compareSubnetEmissionShares(records);
      expect(JSON.parse(JSON.stringify(result))).toEqual(result);
      for (const entry of result.ranked) {
        for (const value of [entry.shareOfTotal, entry.relativeToLeader, entry.gapToLeader]) {
          expect(Object.is(value, -0)).toBe(false);
        }
      }
    }
  });

  it.each([
    [[{ netuid: 1, emissionShare: 0.1 }, { netuid: 1, emissionShare: 0.2 }], "duplicate emission share record for subnet 1"],
    [[{ netuid: -1, emissionShare: 0.1 }], "invalid netuid -1"],
    [[{ netuid: 65_536, emissionShare: 0.1 }], "invalid netuid 65536"],
    [[{ netuid: 1.5, emissionShare: 0.1 }], "invalid netuid 1.5"],
    [[{ netuid: Number.NaN, emissionShare: 0.1 }], "invalid netuid NaN"],
    [[{ netuid: "1", emissionShare: 0.1 }], "invalid netuid 1"],
    [[{ netuid: 1, emissionShare: -0.1 }], "subnet 1 emissionShare must be between 0 and 1"],
    [[{ netuid: 1, emissionShare: 1.01 }], "subnet 1 emissionShare must be between 0 and 1"],
    [[{ netuid: 1, emissionShare: Number.NaN }], "subnet 1 emissionShare must be between 0 and 1"],
    [[{ netuid: 1, emissionShare: Number.POSITIVE_INFINITY }], "subnet 1 emissionShare must be between 0 and 1"],
    [[{ netuid: 1, emissionShare: "0.1" }], "subnet 1 emissionShare must be between 0 and 1"],
    [[{ netuid: 1 }], "subnet 1 emissionShare must be between 0 and 1"],
  ])("rejects a malformed record %j", (records, message) => {
    expect(() => compareSubnetEmissionShares(records as unknown as SubnetEmissionShareRecord[])).toThrow(RangeError);
    expect(() => compareSubnetEmissionShares(records as unknown as SubnetEmissionShareRecord[])).toThrow(message);
  });

  it("rejects records that are not objects and inputs that are not arrays", () => {
    expect(() => compareSubnetEmissionShares([null] as unknown as SubnetEmissionShareRecord[])).toThrow(TypeError);
    expect(() => compareSubnetEmissionShares(["x"] as unknown as SubnetEmissionShareRecord[])).toThrow(
      "records[0] must be an object",
    );
    expect(() => compareSubnetEmissionShares([[1, 2]] as unknown as SubnetEmissionShareRecord[])).toThrow(
      "records[0] must be an object",
    );
    expect(() => compareSubnetEmissionShares(undefined as unknown as SubnetEmissionShareRecord[])).toThrow(TypeError);
    expect(() => compareSubnetEmissionShares({} as unknown as SubnetEmissionShareRecord[])).toThrow(
      "records must be an array",
    );
  });

  it("is deterministic across repeated calls", () => {
    expect(compareSubnetEmissionShares(RECORDS)).toEqual(compareSubnetEmissionShares(RECORDS));
  });
});

describe("buildSubnetEmissionShareComparatorTool", () => {
  it("exposes exactly one handler under the qualified name", () => {
    const tool = setup();
    expect(tool.definition).toEqual(subnetEmissionShareComparatorToolDefinition());
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_emission_share_comparator"]);
  });

  it("returns the comparison for valid records", () => {
    expect(handler()({ records: RECORDS })).toEqual(compareSubnetEmissionShares(RECORDS));
  });

  it("accepts an empty records array", () => {
    expect(handler()({ records: [] })).toEqual(compareSubnetEmissionShares([]));
  });

  it.each([
    {},
    { records: "nope" },
    { records: null },
    { records: [null] },
    { records: [{ netuid: 1, emissionShare: 0.1 }, { netuid: 1, emissionShare: 0.2 }] },
    { records: [{ netuid: 1, emissionShare: 2 }] },
  ])("rejects invalid records %j", (args) => {
    expect(() => handler()(args)).toThrow();
  });

  it("rejects unknown and extrinsic-style arguments", () => {
    expect(() => handler()({ records: RECORDS, limit: 5 })).toThrow('unknown argument "limit"');
    expect(() => handler()({ records: RECORDS, netuid: 1 })).toThrow('unknown argument "netuid"');
    expect(() => handler()({ records: RECORDS, submit: true })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler()({ records: RECORDS, sign: true })).toThrow("refusing mutating/extrinsic call");
  });

  it("validates arguments before consuming the guard budget", () => {
    const callHandler = handler({ maxCallsPerMinute: 1 });
    expect(() => callHandler({})).toThrow(TypeError);
    expect(() => callHandler({ records: [{ netuid: 1, emissionShare: 2 }] })).toThrow(RangeError);
    expect(callHandler({ records: RECORDS })).toEqual(compareSubnetEmissionShares(RECORDS));
  });

  it("passes calls through the guard as non-mutating hub calls", () => {
    expect(() => handler({ allowedNetuids: [1] })({ records: RECORDS })).toThrow(
      "guard rejected call: netuid 0 is not in the allowed netuids",
    );
    expect(handler({ readOnly: true })({ records: RECORDS })).toEqual(compareSubnetEmissionShares(RECORDS));

    const limited = handler({ maxCallsPerMinute: 1 });
    expect(limited({ records: RECORDS })).toEqual(compareSubnetEmissionShares(RECORDS));
    expect(() => limited({ records: RECORDS })).toThrow("rate limit");
  });

  it("reports the tool before the guard as non-mutating with the encoded payload size", () => {
    const requests: ToolCallRequest[] = [];
    const recorder: CallGuard = {
      check: (req: ToolCallRequest) => {
        requests.push(req);
        return CallGuard.prototype.check.call(new CallGuard(openPolicy), req);
      },
      reset: () => {},
    } as CallGuard;
    const callHandler = setup({}, recorder).handlers[SUBNET_EMISSION_SHARE_COMPARATOR_QUALIFIED_NAME];
    const args = { records: [{ netuid: 1, emissionShare: 0.25 }] };
    callHandler(args);
    expect(requests).toEqual([
      {
        toolName: "sn0_subnet_emission_share_comparator",
        netuid: 0,
        mutatesState: false,
        payloadBytes: new TextEncoder().encode(JSON.stringify(args)).length,
        timestampMs: 0,
      },
    ]);
  });

  it("enforces the payload-byte limit through the guard", () => {
    const args = { records: RECORDS };
    const size = new TextEncoder().encode(JSON.stringify(args)).length;
    expect(() => handler({ maxPayloadBytes: size - 1 })(args)).toThrow("exceeds the limit");
    expect(handler({ maxPayloadBytes: size })(args)).toEqual(compareSubnetEmissionShares(RECORDS));
  });

  it("plugs into handleMcpRequest as one JSON text response", () => {
    const tool = setup();
    const ok = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_subnet_emission_share_comparator", arguments: { records: RECORDS } },
      },
      [tool.definition],
      tool.handlers,
    );
    const result = ok.result as { content: Array<{ type: string; text: string }> };
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe("text");
    expect(JSON.parse(result.content[0].text)).toEqual(compareSubnetEmissionShares(RECORDS));

    const bad = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_subnet_emission_share_comparator", arguments: { records: [{ netuid: 1, emissionShare: 2 }] } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(bad.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_emission_share_comparator failed: subnet 1 emissionShare must be between 0 and 1",
    });
  });

  it("lists the tool through tools/list when given the registry definition", () => {
    const tool = setup();
    const listed = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, [tool.definition], tool.handlers);
    const tools = (listed.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual(["sn0_subnet_emission_share_comparator"]);
  });
});
