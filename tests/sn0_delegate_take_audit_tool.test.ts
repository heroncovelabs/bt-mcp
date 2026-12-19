import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  auditDelegateTakes,
  buildDelegateTakeAuditTool,
  DELEGATE_TAKE_AUDIT_TOOL,
  type DelegateTakeReader,
  type DelegateTakeSnapshot,
  type DelegateValidator,
} from "../src/sn0_delegate_take_audit_tool.js";

const BLOCK = 10_000;
const TAO = 1_000_000_000n;

function validator(
  uid: number,
  take: number,
  nominatorCount: number,
  stakeTao: bigint,
  grossApy: number,
): DelegateValidator {
  return { uid, hotkey: `hk${uid}`, take, nominatorCount, delegatedStakeRao: stakeTao * TAO, grossApy };
}

/** Each validator leads a different metric so every ranking differs. */
function sampleSnapshot(validators?: DelegateValidator[]): DelegateTakeSnapshot {
  return {
    validators: validators ?? [
      validator(0, 0.18, 50, 1_000n, 0.2),
      validator(1, 0.09, 10, 2_000n, 0.15),
      validator(2, 0, 5, 500n, 0.12),
      validator(3, 0.05, 120, 300n, 0.2),
    ],
  };
}

function makeReader(snapshots: Map<number, DelegateTakeSnapshot>, block = BLOCK): DelegateTakeReader {
  return {
    currentBlock: () => block,
    delegateSnapshot: (netuid) => snapshots.get(netuid),
  };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(snapshot = sampleSnapshot(), guard = new CallGuard(openPolicy)) {
  return buildDelegateTakeAuditTool({
    reader: makeReader(new Map([[5, snapshot]])),
    guard,
    now: () => 0,
  });
}

function order(snapshot: DelegateTakeSnapshot, sortBy?: Parameters<typeof auditDelegateTakes>[3]) {
  return auditDelegateTakes(5, BLOCK, snapshot, sortBy).validators.map((v) => v.uid);
}

describe("delegate take audit tool definition", () => {
  it("registers sn0_delegate_take_audit under the hub netuid", () => {
    const { definition, handlers } = setup();
    expect(DELEGATE_TAKE_AUDIT_TOOL).toBe("sn0_delegate_take_audit");
    expect(definition).toMatchObject({ qualifiedName: "sn0_delegate_take_audit", subnetUid: 0 });
    expect(definition.inputSchema).toMatchObject({ required: ["netuid"], additionalProperties: false });
    expect(Object.keys(handlers)).toEqual(["sn0_delegate_take_audit"]);
  });
});

describe("auditDelegateTakes", () => {
  it("ranks validators by net APY by default with per-metric ranks", () => {
    expect(auditDelegateTakes(5, BLOCK, sampleSnapshot())).toEqual({
      netuid: 5,
      block: BLOCK,
      sortBy: "net_apy",
      validatorCount: 4,
      totalNominators: 185,
      totalDelegatedStakeTao: "3800.000000000",
      validators: [
        {
          uid: 3,
          hotkey: "hk3",
          rank: 1,
          takePercent: 5,
          nominatorCount: 120,
          delegatedStakeTao: "300.000000000",
          grossApyPercent: 20,
          netApyPercent: 19,
          apyImpactPercent: 1,
          ranks: { take: 2, nominators: 1, stake: 4, netApy: 1 },
        },
        {
          uid: 0,
          hotkey: "hk0",
          rank: 2,
          takePercent: 18,
          nominatorCount: 50,
          delegatedStakeTao: "1000.000000000",
          grossApyPercent: 20,
          netApyPercent: 16.4,
          apyImpactPercent: 3.6,
          ranks: { take: 4, nominators: 2, stake: 2, netApy: 2 },
        },
        {
          uid: 1,
          hotkey: "hk1",
          rank: 3,
          takePercent: 9,
          nominatorCount: 10,
          delegatedStakeTao: "2000.000000000",
          grossApyPercent: 15,
          netApyPercent: 13.65,
          apyImpactPercent: 1.35,
          ranks: { take: 3, nominators: 3, stake: 1, netApy: 3 },
        },
        {
          uid: 2,
          hotkey: "hk2",
          rank: 4,
          takePercent: 0,
          nominatorCount: 5,
          delegatedStakeTao: "500.000000000",
          grossApyPercent: 12,
          netApyPercent: 12,
          apyImpactPercent: 0,
          ranks: { take: 1, nominators: 4, stake: 3, netApy: 4 },
        },
      ],
    });
  });

  it("orders validators by each sort key", () => {
    const snapshot = sampleSnapshot();
    expect(order(snapshot, "take")).toEqual([2, 3, 1, 0]);
    expect(order(snapshot, "nominators")).toEqual([3, 0, 1, 2]);
    expect(order(snapshot, "stake")).toEqual([1, 0, 2, 3]);
    expect(order(snapshot, "net_apy")).toEqual([3, 0, 1, 2]);
  });

  it("keeps per-metric ranks independent of the sort key", () => {
    const byTake = auditDelegateTakes(5, BLOCK, sampleSnapshot(), "take");
    expect(byTake.sortBy).toBe("take");
    expect(byTake.validators.map((v) => [v.uid, v.rank, v.ranks.take, v.ranks.stake])).toEqual([
      [2, 1, 1, 3],
      [3, 2, 2, 4],
      [1, 3, 3, 1],
      [0, 4, 4, 2],
    ]);
  });

  it("truncates the list to the limit but keeps totals over every validator", () => {
    const audit = auditDelegateTakes(5, BLOCK, sampleSnapshot(), "stake", 2);
    expect(audit.validators.map((v) => v.uid)).toEqual([1, 0]);
    expect(audit.validatorCount).toBe(4);
    expect(audit.totalNominators).toBe(185);
    expect(audit.totalDelegatedStakeTao).toBe("3800.000000000");
    expect(auditDelegateTakes(5, BLOCK, sampleSnapshot(), "stake", 10).validators).toHaveLength(4);
  });

  it("breaks ties on every metric by ascending uid", () => {
    const tied = sampleSnapshot([9, 2, 5].map((uid) => validator(uid, 0.1, 7, 100n, 0.1)));
    for (const key of ["take", "nominators", "stake", "net_apy"] as const) {
      expect(order(tied, key)).toEqual([2, 5, 9]);
    }
    expect(auditDelegateTakes(5, BLOCK, tied).validators.map((v) => v.ranks)).toEqual([
      { take: 1, nominators: 1, stake: 1, netApy: 1 },
      { take: 2, nominators: 2, stake: 2, netApy: 2 },
      { take: 3, nominators: 3, stake: 3, netApy: 3 },
    ]);
  });

  it("compares delegated stake exactly in rao", () => {
    const snapshot = sampleSnapshot([
      { ...validator(0, 0, 0, 0n, 0), delegatedStakeRao: 2n ** 60n },
      { ...validator(1, 0, 0, 0n, 0), delegatedStakeRao: 2n ** 60n + 1n },
    ]);
    expect(order(snapshot, "stake")).toEqual([1, 0]);
    expect(auditDelegateTakes(5, BLOCK, snapshot).totalDelegatedStakeTao).toBe("2305843009.213693953");
  });

  it("accounts for a 100% take as a full loss of APY", () => {
    const audit = auditDelegateTakes(5, BLOCK, sampleSnapshot([validator(0, 1, 3, 10n, 0.25)]));
    expect(audit.validators[0]).toMatchObject({ takePercent: 100, netApyPercent: 0, apyImpactPercent: 25 });
  });

  it("formats fractional rao stakes and rounds percentages to four decimals", () => {
    const snapshot = sampleSnapshot([{ ...validator(0, 1 / 3, 1, 0n, 0.1), delegatedStakeRao: 1_500_000_001n }]);
    const audit = auditDelegateTakes(5, BLOCK, snapshot);
    expect(audit.validators[0]).toMatchObject({
      delegatedStakeTao: "1.500000001",
      takePercent: 33.3333,
      netApyPercent: 6.6667,
      apyImpactPercent: 3.3333,
    });
  });

  it("returns empty rankings for a subnet without validators", () => {
    expect(auditDelegateTakes(5, BLOCK, sampleSnapshot([]))).toEqual({
      netuid: 5,
      block: BLOCK,
      sortBy: "net_apy",
      validatorCount: 0,
      totalNominators: 0,
      totalDelegatedStakeTao: "0.000000000",
      validators: [],
    });
  });

  it("rejects malformed snapshots", () => {
    const audit = (validators: DelegateValidator[]) => () => auditDelegateTakes(5, BLOCK, sampleSnapshot(validators));
    expect(audit([validator(1, 0, 0, 1n, 0), validator(1, 0, 0, 2n, 0)])).toThrow("duplicate validator uid 1");
    expect(audit([validator(1, -0.01, 0, 1n, 0)])).toThrow("validator 1 take must be between 0 and 1");
    expect(audit([validator(1, 1.01, 0, 1n, 0)])).toThrow(RangeError);
    expect(audit([validator(1, Number.NaN, 0, 1n, 0)])).toThrow("take");
    expect(audit([validator(1, 0, -1, 1n, 0)])).toThrow("nominatorCount");
    expect(audit([validator(1, 0, 1.5, 1n, 0)])).toThrow("nominatorCount");
    expect(audit([{ ...validator(1, 0, 0, 0n, 0), delegatedStakeRao: -1n }])).toThrow(
      "validator 1 has negative delegated stake",
    );
    expect(audit([validator(1, 0, 0, 1n, -0.1)])).toThrow("grossApy");
    expect(audit([validator(1, 0, 0, 1n, Number.POSITIVE_INFINITY)])).toThrow("grossApy");
  });

  it("is deterministic, independent of validator order, and does not mutate its input", () => {
    const snapshot = sampleSnapshot();
    const before = structuredClone(snapshot);
    const reversed = sampleSnapshot([...snapshot.validators].reverse());
    const first = auditDelegateTakes(5, BLOCK, snapshot);
    expect(auditDelegateTakes(5, BLOCK, snapshot)).toEqual(first);
    expect(auditDelegateTakes(5, BLOCK, reversed)).toEqual(first);
    expect(snapshot).toEqual(before);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });
});

describe("sn0_delegate_take_audit handler", () => {
  it("serves the tool through handleMcpRequest", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_delegate_take_audit", arguments: { netuid: 5, sortBy: "take", limit: 2 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    const audit = JSON.parse(content[0].text);
    expect(audit).toMatchObject({ netuid: 5, block: BLOCK, sortBy: "take", validatorCount: 4 });
    expect(audit.validators.map((v: { uid: number }) => v.uid)).toEqual([2, 3]);
  });

  it("asks the guard to approve a non-mutating call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    setup(sampleSnapshot(), guard).handlers[DELEGATE_TAKE_AUDIT_TOOL]({ netuid: 5 });
    expect(seen).toEqual([
      {
        toolName: "sn0_delegate_take_audit",
        netuid: 5,
        mutatesState: false,
        payloadBytes: JSON.stringify({ netuid: 5 }).length,
        timestampMs: 0,
      },
    ]);
  });

  it("rejects invalid arguments", () => {
    const handler = setup().handlers[DELEGATE_TAKE_AUDIT_TOOL];
    expect(() => handler({})).toThrow(RangeError);
    expect(() => handler({ netuid: -1 })).toThrow("netuid must be an integer");
    expect(() => handler({ netuid: 65_536 })).toThrow(RangeError);
    expect(() => handler({ netuid: 1.5 })).toThrow(RangeError);
    expect(() => handler({ netuid: 5, sortBy: "apy" })).toThrow("sortBy must be one of take, nominators, stake, net_apy");
    expect(() => handler({ netuid: 5, sortBy: 1 })).toThrow("sortBy");
    expect(() => handler({ netuid: 5, limit: 0 })).toThrow("limit must be an integer between 1 and 256");
    expect(() => handler({ netuid: 5, limit: 257 })).toThrow("limit");
    expect(() => handler({ netuid: 5, limit: 1.5 })).toThrow("limit");
    expect(() => handler({ netuid: 5, limit: "2" })).toThrow("limit");
    expect(() => handler({ netuid: 5, verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses extrinsic-style arguments before consulting the guard", () => {
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 });
    const handler = setup(sampleSnapshot(), guard).handlers[DELEGATE_TAKE_AUDIT_TOOL];
    for (const key of ["submit", "sign", "extrinsic", "stake", "mnemonic"]) {
      expect(() => handler({ netuid: 5, [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_delegate_take_audit" is read-only (argument "${key}")`,
      );
    }
  });

  it("throws when the guard rejects the call", () => {
    const guard = new CallGuard({ ...openPolicy, allowedNetuids: [1] });
    const handler = setup(sampleSnapshot(), guard).handlers[DELEGATE_TAKE_AUDIT_TOOL];
    expect(() => handler({ netuid: 5 })).toThrow("guard rejected call: netuid 5 is not in the allowed netuids");
  });

  it("reports a missing subnet as a tool error", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_delegate_take_audit", arguments: { netuid: 6 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_delegate_take_audit failed: subnet 6 does not exist",
    });
  });
});
