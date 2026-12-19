import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  aggregateRootWeights,
  buildRootWeightsBreakdownTool,
  ROOT_WEIGHTS_BREAKDOWN_TOOL,
  type RootValidatorWeights,
  type RootWeightsBreakdownReport,
  type RootWeightsSnapshot,
} from "../src/sn0_root_weights_breakdown_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

function validator(uid: number, stake: number, weights: Record<number, number>): RootValidatorWeights {
  return {
    uid,
    hotkey: `hk${uid}`,
    stake,
    weights: Object.entries(weights).map(([netuid, weight]) => ({ netuid: Number(netuid), weight })),
  };
}

// uid 0 splits 100 evenly over subnets 1 and 2; uid 1 puts 225 on subnet 1 and
// 75 on subnet 3; uid 2 sets no weights and allocates nothing.
const VALIDATORS: RootValidatorWeights[] = [
  validator(0, 100, { 1: 1, 2: 1 }),
  validator(1, 300, { 1: 3, 3: 1 }),
  validator(2, 50, {}),
];

function setup(snap: RootWeightsSnapshot = { block: 4_200, validators: VALIDATORS }, policy: Partial<GuardPolicy> = {}) {
  let reads = 0;
  const tool = buildRootWeightsBreakdownTool({
    reader: {
      rootWeights: () => {
        reads += 1;
        return snap;
      },
    },
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[ROOT_WEIGHTS_BREAKDOWN_TOOL], reads: () => reads };
}

describe("aggregateRootWeights", () => {
  it("aggregates stake-weighted allocations by subnet", () => {
    expect(aggregateRootWeights(VALIDATORS)).toEqual({
      validatorCount: 3,
      totalStake: 450,
      allocatedStake: 400,
      // 0.6875² + 0.1875² + 0.125²
      herfindahl: 0.523438,
      subnets: [
        {
          netuid: 1,
          allocation: 275,
          share: 0.6875,
          validatorCount: 2,
          topContributors: [
            { uid: 1, hotkey: "hk1", allocation: 225, shareOfSubnet: 0.818182 },
            { uid: 0, hotkey: "hk0", allocation: 50, shareOfSubnet: 0.181818 },
          ],
        },
        {
          netuid: 3,
          allocation: 75,
          share: 0.1875,
          validatorCount: 1,
          topContributors: [{ uid: 1, hotkey: "hk1", allocation: 75, shareOfSubnet: 1 }],
        },
        {
          netuid: 2,
          allocation: 50,
          share: 0.125,
          validatorCount: 1,
          topContributors: [{ uid: 0, hotkey: "hk0", allocation: 50, shareOfSubnet: 1 }],
        },
      ],
    });
  });

  it("normalises raw u16 weights per validator", () => {
    const raw = aggregateRootWeights([validator(0, 10, { 1: 65_535, 2: 0 }), validator(1, 10, { 2: 1_000 })]);
    expect(raw.subnets.map((s) => [s.netuid, s.allocation, s.share])).toEqual([
      [1, 10, 0.5],
      [2, 10, 0.5],
    ]);
    expect(raw.herfindahl).toBe(0.5);
  });

  it("reports maximal concentration for a single subnet", () => {
    const result = aggregateRootWeights([validator(0, 5, { 7: 1 }), validator(1, 15, { 7: 0.2 })]);
    expect(result.herfindahl).toBe(1);
    expect(result.subnets).toHaveLength(1);
    expect(result.subnets[0]).toMatchObject({ netuid: 7, allocation: 20, share: 1, validatorCount: 2 });
  });

  it("reports 1/n concentration for an even spread", () => {
    const result = aggregateRootWeights([validator(0, 40, { 1: 1, 2: 1, 3: 1, 4: 1 })]);
    expect(result.herfindahl).toBe(0.25);
    expect(result.subnets.map((s) => s.share)).toEqual([0.25, 0.25, 0.25, 0.25]);
  });

  it("breaks ties by netuid and uid ascending", () => {
    const result = aggregateRootWeights([
      validator(9, 10, { 5: 1, 2: 1 }),
      validator(3, 10, { 2: 1, 5: 1 }),
    ]);
    expect(result.subnets.map((s) => s.netuid)).toEqual([2, 5]);
    expect(result.subnets[0].topContributors.map((c) => c.uid)).toEqual([3, 9]);
  });

  it("limits the number of top contributors per subnet", () => {
    const validators = [10, 40, 20, 30].map((stake, uid) => validator(uid, stake, { 1: 1 }));
    const result = aggregateRootWeights(validators, 2);
    expect(result.subnets[0].validatorCount).toBe(4);
    expect(result.subnets[0].topContributors).toEqual([
      { uid: 1, hotkey: "hk1", allocation: 40, shareOfSubnet: 0.4 },
      { uid: 3, hotkey: "hk3", allocation: 30, shareOfSubnet: 0.3 },
    ]);
  });

  it("is independent of validator and weight order", () => {
    const reordered = [...VALIDATORS].reverse().map((v) => ({ ...v, weights: [...v.weights].reverse() }));
    expect(aggregateRootWeights(reordered)).toEqual(aggregateRootWeights(VALIDATORS));
  });

  it("ignores zero weights and validators without stake", () => {
    const result = aggregateRootWeights([validator(0, 0, { 1: 1 }), validator(1, 10, { 2: 1, 3: 0 })]);
    expect(result).toMatchObject({ validatorCount: 2, totalStake: 10, allocatedStake: 10, herfindahl: 1 });
    expect(result.subnets.map((s) => s.netuid)).toEqual([2]);
  });

  it("handles an empty validator set", () => {
    expect(aggregateRootWeights([])).toEqual({
      validatorCount: 0,
      totalStake: 0,
      allocatedStake: 0,
      herfindahl: 0,
      subnets: [],
    });
  });

  it("handles validators that set no positive weights", () => {
    expect(aggregateRootWeights([validator(0, 10, {}), validator(1, 5, { 1: 0 })])).toEqual({
      validatorCount: 2,
      totalStake: 15,
      allocatedStake: 0,
      herfindahl: 0,
      subnets: [],
    });
  });

  it("does not mutate its input", () => {
    const validators = [validator(2, 1, { 3: 1, 1: 2 }), validator(1, 2, { 2: 1 })];
    const copy = structuredClone(validators);
    aggregateRootWeights(validators);
    expect(validators).toEqual(copy);
  });

  it("rejects invalid stakes, weights, and netuids", () => {
    expect(() => aggregateRootWeights([validator(0, -1, { 1: 1 })])).toThrow(RangeError);
    expect(() => aggregateRootWeights([validator(0, Number.NaN, { 1: 1 })])).toThrow("stake must be");
    expect(() => aggregateRootWeights([validator(0, 1, { 1: -0.5 })])).toThrow("weight must be");
    expect(() => aggregateRootWeights([validator(0, 1, { 1: Number.POSITIVE_INFINITY })])).toThrow(RangeError);
    expect(() => aggregateRootWeights([validator(0, 1, { 65_536: 1 })])).toThrow("netuid must be an integer");
    const fractional = { uid: 0, hotkey: "hk0", stake: 1, weights: [{ netuid: 1.5, weight: 1 }] };
    expect(() => aggregateRootWeights([fractional])).toThrow(RangeError);
  });

  it("rejects duplicate validator uids and duplicate subnet weights", () => {
    expect(() => aggregateRootWeights([validator(4, 1, { 1: 1 }), validator(4, 2, { 2: 1 })])).toThrow(
      "duplicate validator uid 4",
    );
    const duplicate = {
      uid: 0,
      hotkey: "hk0",
      stake: 1,
      weights: [
        { netuid: 1, weight: 1 },
        { netuid: 1, weight: 2 },
      ],
    };
    expect(() => aggregateRootWeights([duplicate])).toThrow("validator 0 sets duplicate weight for netuid 1");
  });
});

describe("buildRootWeightsBreakdownTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(ROOT_WEIGHTS_BREAKDOWN_TOOL).toBe("sn0_root_weights_breakdown");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "root_weights_breakdown",
      qualifiedName: "sn0_root_weights_breakdown",
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_root_weights_breakdown"]);
  });

  it("reports the breakdown of the root weights snapshot", () => {
    const { handler, reads } = setup();
    const report = handler({}) as RootWeightsBreakdownReport;
    expect(reads()).toBe(1);
    expect(report).toEqual({ block: 4_200, ...aggregateRootWeights(VALIDATORS) });
  });

  it("honours the topContributors argument", () => {
    const { handler } = setup();
    const report = handler({ topContributors: 1 }) as RootWeightsBreakdownReport;
    expect(report.subnets[0].topContributors).toEqual([
      { uid: 1, hotkey: "hk1", allocation: 225, shareOfSubnet: 0.818182 },
    ]);
  });

  it("is deterministic across repeated calls", () => {
    const { handler } = setup();
    expect(handler({ topContributors: 2 })).toEqual(handler({ topContributors: 2 }));
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_root_weights_breakdown", arguments: {} },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({ block: 4_200, validatorCount: 3, herfindahl: 0.523438 });
  });

  it("rejects invalid arguments", () => {
    const { handler, reads } = setup();
    expect(() => handler({ topContributors: 0 })).toThrow("topContributors must be an integer");
    expect(() => handler({ topContributors: 65 })).toThrow(RangeError);
    expect(() => handler({ topContributors: 1.5 })).toThrow(RangeError);
    expect(() => handler({ topContributors: "3" })).toThrow(RangeError);
    expect(() => handler({ netuid: 1 })).toThrow('unknown argument "netuid"');
    expect(reads()).toBe(0);
  });

  it("refuses extrinsic-style arguments without reading the chain", () => {
    const { handler, reads } = setup();
    expect(() => handler({ submit: true })).toThrow(
      'refusing mutating/extrinsic call: "sn0_root_weights_breakdown" is read-only (argument "submit")',
    );
    expect(() => handler({ extrinsic: "0x00" })).toThrow("refusing mutating/extrinsic call");
    expect(reads()).toBe(0);
  });

  it("rejects snapshots with invalid weights", () => {
    const { handler } = setup({ block: 1, validators: [validator(0, 1, { 1: -1 })] });
    expect(() => handler({})).toThrow(RangeError);
  });

  it("honours the guard netuid allow-list and rate limit", () => {
    const denied = setup(undefined, { allowedNetuids: [1] });
    expect(() => denied.handler({})).toThrow("guard rejected call: netuid 0 is not in the allowed netuids");
    expect(denied.reads()).toBe(0);

    const limited = setup(undefined, { maxCallsPerMinute: 1 }).handler;
    limited({});
    expect(() => limited({})).toThrow("guard rejected call");
  });

  it("reports handler failures as tool errors over MCP", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_root_weights_breakdown", arguments: { topContributors: 0 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_root_weights_breakdown failed: topContributors must be an integer between 1 and 64",
    });
  });
});
