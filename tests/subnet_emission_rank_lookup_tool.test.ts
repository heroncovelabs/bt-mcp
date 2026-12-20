import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetEmissionRankLookupTool,
  rankSubnetEmission,
  SUBNET_EMISSION_RANK_LOOKUP_TOOL,
  type SubnetEmissionRankLookupResult,
} from "../src/subnet_emission_rank_lookup_tool.js";
import type { SubnetEmissionRecord } from "../src/subnet_emission_rank_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

const EMISSIONS: SubnetEmissionRecord[] = [
  { netuid: 3, emission: 10 },
  { netuid: 1, emission: 40 },
  { netuid: 7, emission: 25 },
  { netuid: 2, emission: 25 },
  { netuid: 0, emission: 0 },
];

function setup(emissions: readonly SubnetEmissionRecord[] = EMISSIONS, policy: Partial<GuardPolicy> = {}) {
  const tool = buildSubnetEmissionRankLookupTool({
    emissions,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[SUBNET_EMISSION_RANK_LOOKUP_TOOL] };
}

function callOverMcp(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
  return handleMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: SUBNET_EMISSION_RANK_LOOKUP_TOOL, arguments: args } },
    [tool.definition],
    tool.handlers,
  );
}

describe("rankSubnetEmission", () => {
  it("ranks subnets by emission share, breaking ties by ascending netuid", () => {
    expect(rankSubnetEmission({ emissions: EMISSIONS })).toEqual({
      totalEmission: 100,
      total: 5,
      ranks: [
        { rank: 1, netuid: 1, emission: 40, emissionShare: 0.4 },
        { rank: 2, netuid: 2, emission: 25, emissionShare: 0.25 },
        { rank: 3, netuid: 7, emission: 25, emissionShare: 0.25 },
        { rank: 4, netuid: 3, emission: 10, emissionShare: 0.1 },
        { rank: 5, netuid: 0, emission: 0, emissionShare: 0 },
      ],
    });
  });

  it("is independent of input order", () => {
    const expected = rankSubnetEmission({ emissions: EMISSIONS });
    expect(rankSubnetEmission({ emissions: [...EMISSIONS].reverse() })).toEqual(expected);
    expect(rankSubnetEmission({ emissions: [...EMISSIONS].sort((a, b) => a.netuid - b.netuid) })).toEqual(expected);
  });

  it("looks up the rank of a single netuid", () => {
    expect(rankSubnetEmission({ emissions: EMISSIONS, netuid: 7 })).toEqual({
      totalEmission: 100,
      total: 5,
      ranks: [{ rank: 3, netuid: 7, emission: 25, emissionShare: 0.25 }],
    });
  });

  it("returns no rank records for an unknown netuid", () => {
    expect(rankSubnetEmission({ emissions: EMISSIONS, netuid: 65_535 })).toEqual({
      totalEmission: 100,
      total: 5,
      ranks: [],
    });
  });

  it("returns only the top subnets when a limit is given", () => {
    const result = rankSubnetEmission({ emissions: EMISSIONS, limit: 2 });
    expect(result.total).toBe(5);
    expect(result.totalEmission).toBe(100);
    expect(result.ranks.map((r) => r.netuid)).toEqual([1, 2]);
  });

  it("rounds shares to 6 decimals", () => {
    const { ranks } = rankSubnetEmission({
      emissions: [
        { netuid: 1, emission: 1 },
        { netuid: 2, emission: 2 },
      ],
    });
    expect(ranks.map((r) => r.emissionShare)).toEqual([0.666667, 0.333333]);
  });

  it("reports zero shares when total emission is zero", () => {
    const { ranks, totalEmission } = rankSubnetEmission({
      emissions: [
        { netuid: 9, emission: 0 },
        { netuid: 4, emission: 0 },
      ],
    });
    expect(totalEmission).toBe(0);
    expect(ranks).toEqual([
      { rank: 1, netuid: 4, emission: 0, emissionShare: 0 },
      { rank: 2, netuid: 9, emission: 0, emissionShare: 0 },
    ]);
  });

  it("handles empty input", () => {
    expect(rankSubnetEmission({ emissions: [] })).toEqual({ totalEmission: 0, total: 0, ranks: [] });
    expect(rankSubnetEmission({ emissions: [], netuid: 1 })).toEqual({ totalEmission: 0, total: 0, ranks: [] });
  });

  it("does not mutate the input", () => {
    const emissions = structuredClone(EMISSIONS);
    rankSubnetEmission({ emissions });
    expect(emissions).toEqual(EMISSIONS);
  });

  it("rejects invalid emission inputs", () => {
    expect(() => rankSubnetEmission({ emissions: [...EMISSIONS, { netuid: 1, emission: 5 }] })).toThrow(
      "duplicate emission record for subnet 1",
    );
    expect(() => rankSubnetEmission({ emissions: [{ netuid: 1, emission: -1 }] })).toThrow(RangeError);
    expect(() => rankSubnetEmission({ emissions: [{ netuid: 1, emission: Number.NaN }] })).toThrow(RangeError);
    expect(() => rankSubnetEmission({ emissions: [{ netuid: 65_536, emission: 1 }] })).toThrow(RangeError);
  });

  it("rejects invalid netuid and limit options", () => {
    for (const netuid of [-1, 1.5, 65_536, Number.NaN]) {
      expect(() => rankSubnetEmission({ emissions: EMISSIONS, netuid })).toThrow(
        "netuid must be an integer between 0 and 65535",
      );
    }
    for (const limit of [0, 1.5, 257]) {
      expect(() => rankSubnetEmission({ emissions: EMISSIONS, limit })).toThrow(RangeError);
    }
    expect(() => rankSubnetEmission({ emissions: EMISSIONS, netuid: 1, limit: 1 })).toThrow(
      "netuid and limit cannot be combined",
    );
  });
});

describe("buildSubnetEmissionRankLookupTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(SUBNET_EMISSION_RANK_LOOKUP_TOOL).toBe("sn0_subnet_emission_rank_lookup");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "subnet_emission_rank_lookup",
      qualifiedName: "sn0_subnet_emission_rank_lookup",
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_emission_rank_lookup"]);
  });

  it("ranks all subnets, looks up one netuid, and applies limits", () => {
    const { handler } = setup();
    expect(handler({})).toEqual(rankSubnetEmission({ emissions: EMISSIONS }));
    expect(handler({ netuid: 2 })).toEqual(rankSubnetEmission({ emissions: EMISSIONS, netuid: 2 }));
    expect(handler({ limit: 3 })).toEqual(rankSubnetEmission({ emissions: EMISSIONS, limit: 3 }));
  });

  it("is deterministic across repeated calls", () => {
    const { handler } = setup();
    expect(handler({})).toEqual(handler({}));
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool } = setup();
    const response = callOverMcp(tool, { netuid: 3 });
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    const result = JSON.parse(content[0].text) as SubnetEmissionRankLookupResult;
    expect(result.ranks).toEqual([{ rank: 4, netuid: 3, emission: 10, emissionShare: 0.1 }]);
  });

  it("rejects invalid and unknown arguments", () => {
    const { handler } = setup();
    expect(() => handler({ netuid: -1 })).toThrow("netuid must be an integer");
    expect(() => handler({ netuid: "1" })).toThrow(RangeError);
    expect(() => handler({ limit: 0 })).toThrow(RangeError);
    expect(() => handler({ limit: "2" })).toThrow(RangeError);
    expect(() => handler({ netuid: 1, limit: 1 })).toThrow("netuid and limit cannot be combined");
    expect(() => handler({ verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses extrinsic-style arguments", () => {
    const { handler } = setup();
    expect(() => handler({ submit: true })).toThrow(
      'refusing mutating/extrinsic call: "sn0_subnet_emission_rank_lookup" is read-only (argument "submit")',
    );
    expect(() => handler({ mnemonic: "hunter2" })).toThrow("refusing mutating/extrinsic call");
  });

  it("honours the guard netuid allow-list and rate limit", () => {
    const denied = setup(EMISSIONS, { allowedNetuids: [0] }).handler;
    expect(() => denied({ netuid: 1 })).toThrow("guard rejected call: netuid 1 is not in the allowed netuids");
    expect(denied({})).toMatchObject({ total: 5 });

    const limited = setup(EMISSIONS, { maxCallsPerMinute: 1 }).handler;
    limited({});
    expect(() => limited({})).toThrow("guard rejected call: rate limit");
  });

  it("reports invalid injected emissions as tool errors over MCP", () => {
    const { tool } = setup([EMISSIONS[0], EMISSIONS[0]]);
    expect(callOverMcp(tool, {}).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_emission_rank_lookup failed: duplicate emission record for subnet 3",
    });
  });
});
