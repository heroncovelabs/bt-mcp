import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetIncentiveDistributionTool,
  SUBNET_INCENTIVE_DISTRIBUTION_TOOL,
  summarizeSubnetIncentiveDistribution,
  type DeclaredParticipant,
  type IncentiveVectorSnapshot,
  type SubnetIncentiveDistributionReport,
} from "../src/subnet_incentive_distribution_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

const INCENTIVES: readonly number[] = [10, 20, 30, 0, 40];
const PARTICIPANTS: readonly DeclaredParticipant[] = [
  { name: "bob", uids: [4, 3] },
  { name: "alice", uids: [2, 0] },
];

function setup(
  snap: IncentiveVectorSnapshot = { block: 1_000, incentives: INCENTIVES },
  policy: Partial<GuardPolicy> = {},
) {
  const reads: number[] = [];
  const tool = buildSubnetIncentiveDistributionTool({
    reader: {
      incentiveVector: (netuid) => {
        reads.push(netuid);
        return netuid === 5 ? snap : undefined;
      },
    },
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[SUBNET_INCENTIVE_DISTRIBUTION_TOOL], reads };
}

describe("summarizeSubnetIncentiveDistribution", () => {
  it("attributes incentive to declared participants and the undeclared remainder", () => {
    expect(summarizeSubnetIncentiveDistribution(INCENTIVES, PARTICIPANTS)).toEqual({
      uidCount: 5,
      totalIncentive: 100,
      declaredIncentive: 80,
      declaredShare: 0.8,
      undeclaredIncentive: 20,
      undeclaredShare: 0.2,
      undeclaredUids: [1],
      participants: [
        { name: "alice", uids: [0, 2], incentive: 40, share: 0.4, zeroIncentiveUids: [] },
        { name: "bob", uids: [3, 4], incentive: 40, share: 0.4, zeroIncentiveUids: [3] },
      ],
    });
  });

  it("orders participants by share descending, then name", () => {
    const summary = summarizeSubnetIncentiveDistribution(
      [1, 2, 3, 3],
      [
        { name: "c", uids: [0] },
        { name: "b", uids: [3] },
        { name: "a", uids: [2] },
        { name: "d", uids: [1] },
      ],
    );
    expect(summary.participants.map((p) => [p.name, p.share])).toEqual([
      ["a", 0.333333],
      ["b", 0.333333],
      ["d", 0.222222],
      ["c", 0.111111],
    ]);
    expect(summary.undeclaredUids).toEqual([]);
    expect(summary.declaredShare).toBe(1);
    expect(summary.undeclaredShare).toBe(0);
  });

  it("is independent of participant and uid order", () => {
    const reordered = [
      { name: "alice", uids: [0, 2] },
      { name: "bob", uids: [3, 4] },
    ];
    expect(summarizeSubnetIncentiveDistribution(INCENTIVES, reordered)).toEqual(
      summarizeSubnetIncentiveDistribution(INCENTIVES, PARTICIPANTS),
    );
  });

  it("rounds fractional incentives to 6 decimals", () => {
    const summary = summarizeSubnetIncentiveDistribution([0.1, 0.2, 0.3], [{ name: "x", uids: [0, 1] }]);
    expect(summary.totalIncentive).toBe(0.6);
    expect(summary.participants[0]).toMatchObject({ incentive: 0.3, share: 0.5 });
    expect(summary.undeclaredIncentive).toBe(0.3);
  });

  it("reports everything as undeclared when no participants are declared", () => {
    expect(summarizeSubnetIncentiveDistribution([1, 3], [])).toEqual({
      uidCount: 2,
      totalIncentive: 4,
      declaredIncentive: 0,
      declaredShare: 0,
      undeclaredIncentive: 4,
      undeclaredShare: 1,
      undeclaredUids: [0, 1],
      participants: [],
    });
  });

  it("allows a participant declaring no uids", () => {
    const summary = summarizeSubnetIncentiveDistribution([1], [{ name: "idle", uids: [] }]);
    expect(summary.participants).toEqual([{ name: "idle", uids: [], incentive: 0, share: 0, zeroIncentiveUids: [] }]);
  });

  it("handles an empty incentive vector", () => {
    expect(summarizeSubnetIncentiveDistribution([], [])).toEqual({
      uidCount: 0,
      totalIncentive: 0,
      declaredIncentive: 0,
      declaredShare: 0,
      undeclaredIncentive: 0,
      undeclaredShare: 0,
      undeclaredUids: [],
      participants: [],
    });
  });

  it("reports zero shares when no uid earns incentive", () => {
    const summary = summarizeSubnetIncentiveDistribution([0, 0, 0], [{ name: "x", uids: [1, 0] }]);
    expect(summary).toMatchObject({ totalIncentive: 0, declaredShare: 0, undeclaredShare: 0, undeclaredUids: [2] });
    expect(summary.participants[0]).toEqual({ name: "x", uids: [0, 1], incentive: 0, share: 0, zeroIncentiveUids: [0, 1] });
  });

  it("does not mutate its inputs", () => {
    const incentives = [3, 1, 2];
    const participants = [{ name: "x", uids: [2, 0] }];
    summarizeSubnetIncentiveDistribution(incentives, participants);
    expect(incentives).toEqual([3, 1, 2]);
    expect(participants).toEqual([{ name: "x", uids: [2, 0] }]);
  });

  it("rejects negative or non-finite incentives", () => {
    expect(() => summarizeSubnetIncentiveDistribution([1, -0.1], [])).toThrow(RangeError);
    expect(() => summarizeSubnetIncentiveDistribution([Number.NaN], [])).toThrow("finite non-negative");
    expect(() => summarizeSubnetIncentiveDistribution([Number.POSITIVE_INFINITY], [])).toThrow(RangeError);
  });

  it("rejects invalid participant declarations", () => {
    const summarize = (participants: unknown[]) =>
      summarizeSubnetIncentiveDistribution([1, 2], participants as DeclaredParticipant[]);
    expect(() => summarize([{ name: "", uids: [] }])).toThrow("non-empty string");
    expect(() => summarize([{ uids: [] }])).toThrow(TypeError);
    expect(() => summarize([{ name: "a", uids: [] }, { name: "a", uids: [] }])).toThrow('duplicate participant "a"');
    expect(() => summarize([{ name: "a", uids: 0 }])).toThrow('uids of participant "a" must be an array');
    expect(() => summarize([{ name: "a", uids: [2] }])).toThrow('uid 2 of participant "a" is not in the incentive vector');
    expect(() => summarize([{ name: "a", uids: [-1] }])).toThrow(RangeError);
    expect(() => summarize([{ name: "a", uids: [0.5] }])).toThrow(RangeError);
    expect(() => summarize([{ name: "a", uids: ["0"] }])).toThrow(RangeError);
    expect(() => summarize([{ name: "a", uids: [1, 1] }])).toThrow('uid 1 is declared by both "a" and "a"');
    expect(() => summarize([{ name: "a", uids: [0] }, { name: "b", uids: [0] }])).toThrow(
      'uid 0 is declared by both "a" and "b"',
    );
  });
});

describe("buildSubnetIncentiveDistributionTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(SUBNET_INCENTIVE_DISTRIBUTION_TOOL).toBe("sn0_subnet_incentive_distribution");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "subnet_incentive_distribution",
      qualifiedName: "sn0_subnet_incentive_distribution",
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_incentive_distribution"]);
  });

  it("reports the distribution for the requested subnet", () => {
    const { handler, reads } = setup();
    const report = handler({ netuid: 5, participants: PARTICIPANTS }) as SubnetIncentiveDistributionReport;
    expect(reads).toEqual([5]);
    expect(report).toEqual({
      netuid: 5,
      block: 1_000,
      ...summarizeSubnetIncentiveDistribution(INCENTIVES, PARTICIPANTS),
    });
  });

  it("is deterministic across repeated calls", () => {
    const { handler } = setup();
    expect(handler({ netuid: 5, participants: PARTICIPANTS })).toEqual(
      handler({ netuid: 5, participants: PARTICIPANTS }),
    );
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_subnet_incentive_distribution", arguments: { netuid: 5, participants: PARTICIPANTS } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({ netuid: 5, uidCount: 5, undeclaredUids: [1] });
  });

  it("rejects invalid arguments", () => {
    const { handler, reads } = setup();
    expect(() => handler({ participants: [] })).toThrow(RangeError);
    expect(() => handler({ netuid: -1, participants: [] })).toThrow("netuid must be an integer");
    expect(() => handler({ netuid: 1.5, participants: [] })).toThrow(RangeError);
    expect(() => handler({ netuid: 65_536, participants: [] })).toThrow(RangeError);
    expect(() => handler({ netuid: "5", participants: [] })).toThrow(RangeError);
    expect(() => handler({ netuid: 5 })).toThrow("participants must be an array");
    expect(() => handler({ netuid: 5, participants: [null] })).toThrow("each participant must be an object");
    expect(() => handler({ netuid: 5, participants: [{ name: "a", uids: [], stake: 1 }] })).toThrow(
      'unknown participant field "stake"',
    );
    expect(() => handler({ netuid: 5, participants: [], verbose: true })).toThrow('unknown argument "verbose"');
    expect(reads).toEqual([]);
  });

  it("refuses extrinsic-style arguments without reading the chain", () => {
    const { handler, reads } = setup();
    expect(() => handler({ netuid: 5, participants: [], submit: true })).toThrow(
      'refusing mutating/extrinsic call: "sn0_subnet_incentive_distribution" is read-only (argument "submit")',
    );
    expect(() => handler({ netuid: 5, participants: [], extrinsic: "0x00" })).toThrow(
      "refusing mutating/extrinsic call",
    );
    expect(reads).toEqual([]);
  });

  it("errors on an unknown subnet", () => {
    expect(() => setup().handler({ netuid: 6, participants: [] })).toThrow("subnet 6 does not exist");
  });

  it("rejects declarations that do not fit the subnet's incentive vector", () => {
    expect(() => setup().handler({ netuid: 5, participants: [{ name: "a", uids: [5] }] })).toThrow(
      'uid 5 of participant "a" is not in the incentive vector',
    );
    const invalid = setup({ block: 1, incentives: [1, -1] });
    expect(() => invalid.handler({ netuid: 5, participants: [] })).toThrow(RangeError);
  });

  it("honours the guard netuid allow-list, payload limit and rate limit", () => {
    const denied = setup(undefined, { allowedNetuids: [1] });
    expect(() => denied.handler({ netuid: 5, participants: [] })).toThrow(
      "guard rejected call: netuid 5 is not in the allowed netuids",
    );
    expect(denied.reads).toEqual([]);

    const tight = setup(undefined, { maxPayloadBytes: 40 });
    expect(() => tight.handler({ netuid: 5, participants: PARTICIPANTS })).toThrow("guard rejected call");
    expect(tight.reads).toEqual([]);

    const limited = setup(undefined, { maxCallsPerMinute: 1 }).handler;
    limited({ netuid: 5, participants: [] });
    expect(() => limited({ netuid: 5, participants: [] })).toThrow("guard rejected call");
  });

  it("reports handler failures as tool errors over MCP", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_subnet_incentive_distribution", arguments: { netuid: 6, participants: [] } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_incentive_distribution failed: subnet 6 does not exist",
    });
  });
});
