import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetEmissionRankTool,
  MAX_RANK_LIMIT,
  rankSubnetEmissions,
  SUBNET_EMISSION_RANK_QUALIFIED_NAME,
  subnetEmissionRankToolDefinition,
  type SubnetEmissionRecord,
  type SubnetEmissionRecordReader,
} from "../src/subnet_emission_rank_tool.js";

const RECORDS: SubnetEmissionRecord[] = [
  { netuid: 8, emission: 30 },
  { netuid: 1, emission: 10 },
  { netuid: 19, emission: 30 },
  { netuid: 3, emission: 5 },
  { netuid: 64, emission: 25 },
];

const netuids = (ranking: { subnets: Array<{ netuid: number }> }): number[] => ranking.subnets.map((s) => s.netuid);

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function makeReader(records: readonly SubnetEmissionRecord[] = RECORDS): SubnetEmissionRecordReader {
  return { subnetEmissions: () => records };
}

function setup(policy: Partial<GuardPolicy> = {}, records: readonly SubnetEmissionRecord[] = RECORDS) {
  const handlers = buildSubnetEmissionRankTool({
    records: makeReader(records),
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return handlers[SUBNET_EMISSION_RANK_QUALIFIED_NAME];
}

describe("rankSubnetEmissions", () => {
  it("ranks by emission share descending, ties broken by ascending netuid", () => {
    expect(rankSubnetEmissions(RECORDS)).toEqual({
      totalEmission: 100,
      total: 5,
      subnets: [
        { rank: 1, netuid: 8, emission: 30, emissionShare: 0.3 },
        { rank: 2, netuid: 19, emission: 30, emissionShare: 0.3 },
        { rank: 3, netuid: 64, emission: 25, emissionShare: 0.25 },
        { rank: 4, netuid: 1, emission: 10, emissionShare: 0.1 },
        { rank: 5, netuid: 3, emission: 5, emissionShare: 0.05 },
      ],
    });
  });

  it("rounds shares to 6 decimals", () => {
    const ranking = rankSubnetEmissions([
      { netuid: 1, emission: 1 },
      { netuid: 2, emission: 1 },
      { netuid: 3, emission: 1 },
    ]);
    expect(ranking.subnets.map((s) => s.emissionShare)).toEqual([0.333333, 0.333333, 0.333333]);
  });

  it("orders fully tied subnets by netuid", () => {
    const tied = [42, 7, 300, 0].map((netuid) => ({ netuid, emission: 2 }));
    const ranking = rankSubnetEmissions(tied);
    expect(netuids(ranking)).toEqual([0, 7, 42, 300]);
    expect(ranking.subnets.map((s) => s.emissionShare)).toEqual([0.25, 0.25, 0.25, 0.25]);
  });

  it("is independent of input order and does not mutate the input", () => {
    const snapshot = structuredClone(RECORDS);
    expect(rankSubnetEmissions([...RECORDS].reverse())).toEqual(rankSubnetEmissions(RECORDS));
    expect(RECORDS).toEqual(snapshot);
  });

  it("returns the top subnets when limited, keeping totals of all records", () => {
    const ranking = rankSubnetEmissions(RECORDS, 2);
    expect(ranking.totalEmission).toBe(100);
    expect(ranking.total).toBe(5);
    expect(netuids(ranking)).toEqual([8, 19]);
    expect(ranking.subnets[1].emissionShare).toBe(0.3);
    expect(netuids(rankSubnetEmissions(RECORDS, MAX_RANK_LIMIT))).toEqual([8, 19, 64, 1, 3]);
  });

  it("reports zero shares when no subnet emits", () => {
    const ranking = rankSubnetEmissions([
      { netuid: 5, emission: 0 },
      { netuid: 2, emission: 0 },
    ]);
    expect(ranking).toEqual({
      totalEmission: 0,
      total: 2,
      subnets: [
        { rank: 1, netuid: 2, emission: 0, emissionShare: 0 },
        { rank: 2, netuid: 5, emission: 0, emissionShare: 0 },
      ],
    });
  });

  it("gives a single emitting subnet the full share", () => {
    expect(rankSubnetEmissions([{ netuid: 0, emission: 7.5 }]).subnets).toEqual([
      { rank: 1, netuid: 0, emission: 7.5, emissionShare: 1 },
    ]);
  });

  it("returns an empty ranking for no records", () => {
    expect(rankSubnetEmissions([])).toEqual({ totalEmission: 0, total: 0, subnets: [] });
  });

  it("rejects duplicate and out-of-range netuids", () => {
    expect(() => rankSubnetEmissions([RECORDS[0], RECORDS[0]])).toThrow("duplicate emission record for subnet 8");
    expect(() => rankSubnetEmissions([{ netuid: -1, emission: 1 }])).toThrow("invalid netuid -1");
    expect(() => rankSubnetEmissions([{ netuid: 65_536, emission: 1 }])).toThrow(RangeError);
    expect(() => rankSubnetEmissions([{ netuid: 2.5, emission: 1 }])).toThrow(RangeError);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, "1"])("rejects corrupt emission %s", (emission) => {
    expect(() => rankSubnetEmissions([{ netuid: 1, emission: emission as number }])).toThrow(
      "subnet 1 emission must be a finite non-negative number",
    );
  });

  it.each([0, -1, 1.5, MAX_RANK_LIMIT + 1, Number.NaN])("rejects invalid limit %s", (limit) => {
    expect(() => rankSubnetEmissions(RECORDS, limit)).toThrow("limit must be an integer between 1 and 256");
  });
});

describe("buildSubnetEmissionRankTool", () => {
  it("registers sn0_subnet_emission_rank with a closed schema", () => {
    const def = subnetEmissionRankToolDefinition();
    expect(SUBNET_EMISSION_RANK_QUALIFIED_NAME).toBe("sn0_subnet_emission_rank");
    expect(def.qualifiedName).toBe("sn0_subnet_emission_rank");
    expect(def.subnetUid).toBe(0);
    expect(def.inputSchema).toMatchObject({
      type: "object",
      required: [],
      additionalProperties: false,
      properties: { limit: { type: "integer", minimum: 1, maximum: MAX_RANK_LIMIT } },
    });
  });

  it("exposes exactly one handler under the qualified name", () => {
    const handlers = buildSubnetEmissionRankTool({ records: makeReader(), guard: new CallGuard(openPolicy), now: () => 0 });
    expect(Object.keys(handlers)).toEqual(["sn0_subnet_emission_rank"]);
  });

  it("returns the full ranking without arguments and honours limit", () => {
    expect(setup()({})).toEqual(rankSubnetEmissions(RECORDS));
    expect(setup()({ limit: 3 })).toEqual(rankSubnetEmissions(RECORDS, 3));
  });

  it("returns identical output for repeated calls", () => {
    const handler = setup();
    expect(handler({})).toEqual(handler({}));
  });

  it.each([{ limit: "1" }, { limit: 0 }, { limit: 1_000 }, { limit: null }])("rejects invalid arguments %j", (args) => {
    expect(() => setup()(args)).toThrow(RangeError);
  });

  it("rejects unknown and extrinsic-style arguments", () => {
    expect(() => setup()({ netuid: 1 })).toThrow('unknown argument "netuid"');
    expect(() => setup()({ limit: 1, submit: true })).toThrow('unknown argument "submit"');
  });

  it("validates arguments before consuming the guard budget", () => {
    const handler = setup({ maxCallsPerMinute: 1 });
    expect(() => handler({ limit: 0 })).toThrow(RangeError);
    expect(() => handler({})).not.toThrow();
  });

  it("passes calls through the guard as non-mutating hub calls", () => {
    expect(() => setup({ allowedNetuids: [1] })({})).toThrow(
      "guard rejected call: netuid 0 is not in the allowed netuids",
    );
    expect(() => setup({ readOnly: true })({})).not.toThrow();
    const limited = setup({ maxCallsPerMinute: 1 });
    limited({});
    expect(() => limited({})).toThrow("rate limit");
  });

  it("never reads records when the guard rejects the call", () => {
    let reads = 0;
    const handlers = buildSubnetEmissionRankTool({
      records: { subnetEmissions: () => (reads++, RECORDS) },
      guard: new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 }),
      now: () => 0,
    });
    expect(() => handlers[SUBNET_EMISSION_RANK_QUALIFIED_NAME]({})).toThrow("rate limit");
    expect(reads).toBe(0);
  });

  it("surfaces corrupt injected records as errors", () => {
    expect(() => setup({}, [{ netuid: 1, emission: -5 }])({})).toThrow("finite non-negative");
  });

  it("plugs into handleMcpRequest as one JSON text response", () => {
    const tools = [subnetEmissionRankToolDefinition()];
    const handlers = buildSubnetEmissionRankTool({ records: makeReader(), guard: new CallGuard(openPolicy), now: () => 0 });
    const ok = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_subnet_emission_rank", arguments: { limit: 1 } },
      },
      tools,
      handlers,
    );
    const result = ok.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(result.content[0].text)).toEqual({
      totalEmission: 100,
      total: 5,
      subnets: [{ rank: 1, netuid: 8, emission: 30, emissionShare: 0.3 }],
    });

    const bad = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_subnet_emission_rank", arguments: { limit: 0 } },
      },
      tools,
      handlers,
    );
    expect(bad.error?.code).toBe(INTERNAL_ERROR);
    expect(bad.error?.message).toContain("Tool sn0_subnet_emission_rank failed: limit must be an integer");
  });
});
