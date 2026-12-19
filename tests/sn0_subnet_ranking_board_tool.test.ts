import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetRankingBoardTool,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  rankSubnets,
  SORT_KEYS,
  SUBNET_RANKING_BOARD_QUALIFIED_NAME,
  subnetRankingBoardToolDefinition,
  type SubnetMetrics,
  type SubnetRankingReader,
} from "../src/sn0_subnet_ranking_board_tool.js";

const SUBNETS: SubnetMetrics[] = [
  { netuid: 8, emissionShare: 0.2, alphaPrice: 0.05, poolTao: 900, activeValidators: 30, minerUtilization: 0.5 },
  { netuid: 1, emissionShare: 0.1, alphaPrice: 0.3, poolTao: 5_000, activeValidators: 64, minerUtilization: 1 },
  { netuid: 19, emissionShare: 0.2, alphaPrice: 0.12, poolTao: 2_500, activeValidators: 12, minerUtilization: 0.75 },
  { netuid: 3, emissionShare: 0.05, alphaPrice: 0.3, poolTao: 100, activeValidators: 64, minerUtilization: 0 },
  { netuid: 64, emissionShare: 0.45, alphaPrice: 1.5, poolTao: 20_000, activeValidators: 5, minerUtilization: 0.9 },
];

const netuids = (board: { subnets: Array<{ netuid: number }> }): number[] => board.subnets.map((s) => s.netuid);

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function makeReader(subnets: readonly SubnetMetrics[] = SUBNETS): SubnetRankingReader {
  return { subnetMetrics: () => subnets };
}

function setup(policy: Partial<GuardPolicy> = {}, subnets: readonly SubnetMetrics[] = SUBNETS) {
  const handlers = buildSubnetRankingBoardTool({
    metrics: makeReader(subnets),
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return handlers[SUBNET_RANKING_BOARD_QUALIFIED_NAME];
}

describe("rankSubnets", () => {
  it("ranks by emission share descending by default, ties broken by netuid", () => {
    const board = rankSubnets(SUBNETS);
    expect(board).toMatchObject({
      sortKey: "emission_share",
      order: "desc",
      total: 5,
      offset: 0,
      limit: DEFAULT_PAGE_LIMIT,
      nextOffset: null,
    });
    expect(netuids(board)).toEqual([64, 8, 19, 1, 3]);
    expect(board.subnets.map((s) => s.rank)).toEqual([1, 2, 3, 4, 5]);
    expect(board.subnets[0]).toEqual({ rank: 1, ...SUBNETS[4], value: 0.45 });
  });

  it.each([
    ["emission_share", [64, 8, 19, 1, 3], [0.45, 0.2, 0.2, 0.1, 0.05]],
    ["alpha_price", [64, 1, 3, 19, 8], [1.5, 0.3, 0.3, 0.12, 0.05]],
    ["pool_tao", [64, 1, 19, 8, 3], [20_000, 5_000, 2_500, 900, 100]],
    ["active_validators", [1, 3, 8, 19, 64], [64, 64, 30, 12, 5]],
    ["miner_utilization", [1, 64, 19, 8, 3], [1, 0.9, 0.75, 0.5, 0]],
  ] as const)("ranks by %s descending", (sortKey, expected, values) => {
    const board = rankSubnets(SUBNETS, { sortKey });
    expect(board.sortKey).toBe(sortKey);
    expect(netuids(board)).toEqual(expected);
    expect(board.subnets.map((s) => s.value)).toEqual(values);
  });

  it("keeps ascending netuid tie-breaking in ascending order", () => {
    expect(netuids(rankSubnets(SUBNETS, { sortKey: "alpha_price", order: "asc" }))).toEqual([8, 19, 1, 3, 64]);
    expect(netuids(rankSubnets(SUBNETS, { sortKey: "active_validators", order: "asc" }))).toEqual([64, 19, 8, 1, 3]);
  });

  it("orders fully tied subnets by netuid", () => {
    const tied = [42, 7, 300, 0].map((netuid) => ({
      netuid,
      emissionShare: 0.25,
      alphaPrice: 1,
      poolTao: 10,
      activeValidators: 1,
      minerUtilization: 0.5,
    }));
    for (const sortKey of SORT_KEYS) {
      expect(netuids(rankSubnets(tied, { sortKey }))).toEqual([0, 7, 42, 300]);
      expect(netuids(rankSubnets(tied, { sortKey, order: "asc" }))).toEqual([0, 7, 42, 300]);
    }
  });

  it("is independent of input order and does not mutate the input", () => {
    const snapshot = structuredClone(SUBNETS);
    const reversed = [...SUBNETS].reverse();
    for (const sortKey of SORT_KEYS) {
      expect(rankSubnets(reversed, { sortKey })).toEqual(rankSubnets(SUBNETS, { sortKey }));
    }
    expect(SUBNETS).toEqual(snapshot);
  });

  it("paginates with ranks from the full board and a next offset", () => {
    const first = rankSubnets(SUBNETS, { limit: 2 });
    expect(netuids(first)).toEqual([64, 8]);
    expect(first.nextOffset).toBe(2);

    const second = rankSubnets(SUBNETS, { limit: 2, offset: 2 });
    expect(netuids(second)).toEqual([19, 1]);
    expect(second.subnets.map((s) => s.rank)).toEqual([3, 4]);
    expect(second.nextOffset).toBe(4);

    const last = rankSubnets(SUBNETS, { limit: 2, offset: 4 });
    expect(netuids(last)).toEqual([3]);
    expect(last.nextOffset).toBeNull();
  });

  it("returns no next page when the page ends exactly at the last subnet", () => {
    expect(rankSubnets(SUBNETS, { limit: 5 }).nextOffset).toBeNull();
    expect(rankSubnets(SUBNETS, { limit: 4 }).nextOffset).toBe(4);
  });

  it("returns an empty page past the end and for no subnets", () => {
    expect(rankSubnets(SUBNETS, { offset: 99 })).toMatchObject({ total: 5, subnets: [], nextOffset: null });
    expect(rankSubnets([])).toMatchObject({ total: 0, subnets: [], nextOffset: null });
  });

  it.each([
    [{ sortKey: "stake" }, "sortKey must be one of"],
    [{ order: "up" }, 'order must be "asc" or "desc"'],
    [{ offset: -1 }, "offset must be an integer"],
    [{ offset: 1.5 }, "offset must be an integer"],
    [{ limit: 0 }, "limit must be an integer between 1 and 256"],
    [{ limit: MAX_PAGE_LIMIT + 1 }, "limit must be an integer"],
    [{ limit: Number.NaN }, "limit must be an integer"],
  ])("rejects invalid options %j", (options, message) => {
    expect(() => rankSubnets(SUBNETS, options as never)).toThrow(RangeError);
    expect(() => rankSubnets(SUBNETS, options as never)).toThrow(message);
  });

  it("accepts the largest page size", () => {
    expect(rankSubnets(SUBNETS, { limit: MAX_PAGE_LIMIT }).limit).toBe(MAX_PAGE_LIMIT);
  });

  it("rejects duplicate and out-of-range netuids", () => {
    expect(() => rankSubnets([SUBNETS[0], SUBNETS[0]])).toThrow("duplicate metrics for subnet 8");
    expect(() => rankSubnets([{ ...SUBNETS[0], netuid: -1 }])).toThrow("invalid netuid -1");
    expect(() => rankSubnets([{ ...SUBNETS[0], netuid: 65_536 }])).toThrow(RangeError);
    expect(() => rankSubnets([{ ...SUBNETS[0], netuid: 2.5 }])).toThrow(RangeError);
  });

  it.each([
    ["emissionShare", 1.01, "between 0 and 1"],
    ["minerUtilization", 2, "between 0 and 1"],
    ["alphaPrice", -0.1, "finite non-negative"],
    ["poolTao", Number.POSITIVE_INFINITY, "finite non-negative"],
    ["poolTao", Number.NaN, "finite non-negative"],
    ["activeValidators", 1.5, "must be an integer"],
    ["alphaPrice", "1", "finite non-negative"],
  ])("rejects corrupt metric %s = %s", (field, value, message) => {
    expect(() => rankSubnets([{ ...SUBNETS[0], [field]: value }])).toThrow(message);
  });
});

describe("buildSubnetRankingBoardTool", () => {
  it("registers sn0_subnet_ranking_board with a closed schema", () => {
    const def = subnetRankingBoardToolDefinition();
    expect(SUBNET_RANKING_BOARD_QUALIFIED_NAME).toBe("sn0_subnet_ranking_board");
    expect(def.qualifiedName).toBe("sn0_subnet_ranking_board");
    expect(def.subnetUid).toBe(0);
    expect(def.inputSchema).toMatchObject({
      type: "object",
      required: [],
      additionalProperties: false,
      properties: { sortKey: { enum: [...SORT_KEYS] } },
    });
  });

  it("exposes exactly one handler under the qualified name", () => {
    const handlers = buildSubnetRankingBoardTool({ metrics: makeReader(), guard: new CallGuard(openPolicy), now: () => 0 });
    expect(Object.keys(handlers)).toEqual(["sn0_subnet_ranking_board"]);
  });

  it("returns the default board without arguments", () => {
    expect(setup()({})).toEqual(rankSubnets(SUBNETS));
  });

  it("passes sort and pagination arguments through", () => {
    const args = { sortKey: "pool_tao", order: "asc", offset: 1, limit: 2 } as const;
    expect(setup()(args)).toEqual(rankSubnets(SUBNETS, args));
  });

  it.each([{ sortKey: "Emission_Share" }, { order: "DESC" }, { offset: "1" }, { limit: 1_000 }, { limit: null }])(
    "rejects invalid arguments %j",
    (args) => {
      expect(() => setup()(args)).toThrow(RangeError);
    },
  );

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

  it("never reads metrics when the guard rejects the call", () => {
    let reads = 0;
    const handlers = buildSubnetRankingBoardTool({
      metrics: { subnetMetrics: () => (reads++, SUBNETS) },
      guard: new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 }),
      now: () => 0,
    });
    expect(() => handlers[SUBNET_RANKING_BOARD_QUALIFIED_NAME]({})).toThrow("rate limit");
    expect(reads).toBe(0);
  });

  it("plugs into handleMcpRequest as one JSON text response", () => {
    const tools = [subnetRankingBoardToolDefinition()];
    const handlers = buildSubnetRankingBoardTool({ metrics: makeReader(), guard: new CallGuard(openPolicy), now: () => 0 });
    const ok = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_subnet_ranking_board", arguments: { sortKey: "alpha_price", limit: 1 } },
      },
      tools,
      handlers,
    );
    const result = ok.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      sortKey: "alpha_price",
      total: 5,
      nextOffset: 1,
      subnets: [{ rank: 1, netuid: 64, value: 1.5 }],
    });

    const bad = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_subnet_ranking_board", arguments: { sortKey: "stake" } },
      },
      tools,
      handlers,
    );
    expect(bad.error?.code).toBe(INTERNAL_ERROR);
    expect(bad.error?.message).toContain("Tool sn0_subnet_ranking_board failed: sortKey must be one of");
  });
});
