import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildHotkeyStakeDeltaTool,
  diffHotkeyStakes,
  HOTKEY_STAKE_DELTA_TOOL,
  type HotkeyStakeDeltaReport,
  type HotkeyStakeSnapshot,
  type HotkeyStakeSnapshotReader,
} from "../src/hotkey_stake_delta_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 100_000 };

/** Build a snapshot from `[hotkey, stake]` entries. */
function snapshot(block: number, stakes: ReadonlyArray<readonly [string, number]>): HotkeyStakeSnapshot {
  return { block, stakes: stakes.map(([hotkey, stake]) => ({ hotkey, stake })) };
}

const BEFORE = snapshot(100, [
  ["alice", 10],
  ["bob", 5.5],
  ["carol", 3],
  ["dave", 1],
]);
const AFTER = snapshot(110, [
  ["alice", 12.25],
  ["bob", 5.5],
  ["carol", 0.5],
  ["erin", 4],
]);

const reader: HotkeyStakeSnapshotReader = {
  snapshots: (netuid) => (netuid === 7 ? { before: BEFORE, after: AFTER } : undefined),
};

function setup(policy: Partial<GuardPolicy> = {}) {
  const guard = new CallGuard({ ...openPolicy, ...policy });
  const tool = buildHotkeyStakeDeltaTool({ reader, guard, now: () => 0 });
  return { tool, guard, handler: tool.handlers[HOTKEY_STAKE_DELTA_TOOL] };
}

describe("diffHotkeyStakes", () => {
  it("reports per-hotkey deltas ordered by absolute change, then hotkey", () => {
    expect(diffHotkeyStakes(BEFORE, AFTER)).toEqual({
      beforeBlock: 100,
      afterBlock: 110,
      deltas: [
        { hotkey: "erin", presence: "added", beforeStake: 0, afterStake: 4, delta: 4, direction: "increase" },
        { hotkey: "carol", presence: "both", beforeStake: 3, afterStake: 0.5, delta: -2.5, direction: "decrease" },
        { hotkey: "alice", presence: "both", beforeStake: 10, afterStake: 12.25, delta: 2.25, direction: "increase" },
        { hotkey: "dave", presence: "removed", beforeStake: 1, afterStake: 0, delta: -1, direction: "decrease" },
        { hotkey: "bob", presence: "both", beforeStake: 5.5, afterStake: 5.5, delta: 0, direction: "unchanged" },
      ],
      totals: { beforeStake: 19.5, afterStake: 22.25, delta: 2.75, direction: "increase" },
      counts: { increase: 2, decrease: 2, unchanged: 1 },
    });
  });

  it("breaks ties in absolute delta by ascending hotkey regardless of sign", () => {
    const diff = diffHotkeyStakes(
      snapshot(1, [["b", 2], ["a", 0], ["c", 5], ["B", 1]]),
      snapshot(1, [["b", 0], ["a", 2], ["c", 5], ["B", 1]]),
    );
    // Code-unit order puts uppercase before lowercase.
    expect(diff.deltas.map((d) => [d.hotkey, d.delta])).toEqual([
      ["a", 2],
      ["b", -2],
      ["B", 0],
      ["c", 0],
    ]);
  });

  it("handles empty snapshots", () => {
    expect(diffHotkeyStakes(snapshot(5, []), snapshot(5, []))).toEqual({
      beforeBlock: 5,
      afterBlock: 5,
      deltas: [],
      totals: { beforeStake: 0, afterStake: 0, delta: 0, direction: "unchanged" },
      counts: { increase: 0, decrease: 0, unchanged: 0 },
    });
    const diff = diffHotkeyStakes(snapshot(5, []), snapshot(6, [["x", 0]]));
    expect(diff.deltas).toEqual([
      { hotkey: "x", presence: "added", beforeStake: 0, afterStake: 0, delta: 0, direction: "unchanged" },
    ]);
  });

  it("rounds stakes to 6 decimals half away from zero before diffing", () => {
    const diff = diffHotkeyStakes(
      snapshot(1, [["half", 0.0000015], ["tiny", 1], ["over", 1]]),
      snapshot(2, [["half", 2.0000025], ["tiny", 1.0000004], ["over", 1.0000006]]),
    );
    expect(diff.deltas).toEqual([
      { hotkey: "half", presence: "both", beforeStake: 0.000002, afterStake: 2.000003, delta: 2.000001, direction: "increase" },
      { hotkey: "over", presence: "both", beforeStake: 1, afterStake: 1.000001, delta: 0.000001, direction: "increase" },
      { hotkey: "tiny", presence: "both", beforeStake: 1, afterStake: 1, delta: 0, direction: "unchanged" },
    ]);
  });

  it("removes floating-point noise from deltas and totals", () => {
    const diff = diffHotkeyStakes(snapshot(1, [["a", 0.1], ["b", 0.2]]), snapshot(1, [["a", 0.3], ["b", 0.1]]));
    expect(diff.deltas.map((d) => [d.hotkey, d.delta])).toEqual([
      ["a", 0.2],
      ["b", -0.1],
    ]);
    expect(diff.totals).toEqual({ beforeStake: 0.3, afterStake: 0.4, delta: 0.1, direction: "increase" });
  });

  it("never emits negative zero", () => {
    const diff = diffHotkeyStakes(snapshot(-0, [["a", -0], ["b", 0.0000004]]), snapshot(0, [["a", 0], ["b", 0]]));
    expect(Object.is(diff.beforeBlock, -0)).toBe(false);
    for (const record of diff.deltas) {
      expect(Object.is(record.beforeStake, -0)).toBe(false);
      expect(Object.is(record.delta, -0)).toBe(false);
      expect(record.direction).toBe("unchanged");
    }
    expect(Object.is(diff.totals.delta, -0)).toBe(false);
    expect(JSON.stringify(diff)).not.toContain("-0");
  });

  it("is antisymmetric: swapping snapshots negates every delta exactly", () => {
    const before = snapshot(1, [["a", 1.2345675], ["b", 0.0000015], ["c", 7]]);
    const after = snapshot(1, [["a", 3.0000005], ["c", 6.9999995], ["d", 0.1]]);
    const forward = diffHotkeyStakes(before, after);
    const backward = diffHotkeyStakes(after, before);
    const flip = { increase: "decrease", decrease: "increase", unchanged: "unchanged" } as const;
    const swapPresence = { added: "removed", removed: "added", both: "both" } as const;
    expect(backward.deltas).toEqual(
      forward.deltas.map((d) => ({
        hotkey: d.hotkey,
        presence: swapPresence[d.presence],
        beforeStake: d.afterStake,
        afterStake: d.beforeStake,
        delta: -d.delta + 0,
        direction: flip[d.direction],
      })),
    );
  });

  it("is independent of input order and deterministic across calls", () => {
    const reverse = (snap: HotkeyStakeSnapshot): HotkeyStakeSnapshot => ({
      block: snap.block,
      stakes: [...snap.stakes].reverse(),
    });
    const expected = JSON.stringify(diffHotkeyStakes(BEFORE, AFTER));
    expect(JSON.stringify(diffHotkeyStakes(reverse(BEFORE), reverse(AFTER)))).toBe(expected);
    expect(JSON.stringify(diffHotkeyStakes(BEFORE, AFTER))).toBe(expected);
  });

  it("ignores additional stake fields and does not mutate inputs", () => {
    const before = {
      block: 1,
      stakes: [{ hotkey: "a", stake: 1, coldkey: "ck", uid: 3 }],
    } as unknown as HotkeyStakeSnapshot;
    const after = snapshot(2, [["a", 2]]);
    const copies = structuredClone([before, after]);
    expect(diffHotkeyStakes(before, after).deltas).toEqual([
      { hotkey: "a", presence: "both", beforeStake: 1, afterStake: 2, delta: 1, direction: "increase" },
    ]);
    expect([before, after]).toEqual(copies);
  });

  it("rejects malformed snapshots", () => {
    const empty = snapshot(0, []);
    const bad = (value: unknown) => () => diffHotkeyStakes(value as HotkeyStakeSnapshot, empty);
    expect(bad(null)).toThrow("before must be an object");
    expect(bad([])).toThrow("before must be an object");
    for (const block of [undefined, -1, 1.5, "1", Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(bad({ block, stakes: [] })).toThrow("before.block must be a non-negative integer");
    }
    expect(bad({ block: 0 })).toThrow("before.stakes must be an array");
    expect(bad({ block: 0, stakes: [7] })).toThrow("before.stakes[0] must be an object");
    expect(() => diffHotkeyStakes(empty, undefined as unknown as HotkeyStakeSnapshot)).toThrow(
      "after must be an object",
    );
  });

  it("rejects invalid hotkeys and stakes", () => {
    const withEntry = (entry: Record<string, unknown>) => () =>
      diffHotkeyStakes(snapshot(0, []), {
        block: 0,
        stakes: [{ hotkey: "a", stake: 1, ...entry }],
      } as HotkeyStakeSnapshot);
    for (const hotkey of ["", 5, null, undefined]) {
      expect(withEntry({ hotkey })).toThrow("after.stakes[0].hotkey must be a non-empty string");
    }
    for (const stake of [-0.000001, Number.NaN, Number.POSITIVE_INFINITY, "1", null, undefined]) {
      expect(withEntry({ stake })).toThrow("after.stakes[0].stake must be a finite non-negative number");
    }
  });

  it("rejects duplicate hotkeys and an after snapshot older than before", () => {
    expect(() => diffHotkeyStakes(snapshot(0, [["a", 1], ["a", 2]]), snapshot(0, []))).toThrow(
      'before.stakes has duplicate hotkey "a"',
    );
    expect(() => diffHotkeyStakes(snapshot(10, []), snapshot(9, []))).toThrow(
      "after.block 9 precedes before.block 10",
    );
  });
});

describe("buildHotkeyStakeDeltaTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(HOTKEY_STAKE_DELTA_TOOL).toBe("sn0_hotkey_stake_delta");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "hotkey_stake_delta",
      qualifiedName: "sn0_hotkey_stake_delta",
    });
    expect(tool.definition.inputSchema).toMatchObject({
      type: "object",
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_hotkey_stake_delta"]);
  });

  it("diffs the injected snapshots of the subnet deterministically", () => {
    const { handler } = setup();
    const first = handler({ netuid: 7 });
    expect(first).toEqual({ netuid: 7, ...diffHotkeyStakes(BEFORE, AFTER) });
    expect(handler({ netuid: 7 })).toEqual(first);
  });

  it("reports subnets without snapshots", () => {
    expect(() => setup().handler({ netuid: 8 })).toThrow("no stake snapshots for subnet 8");
  });

  it("validates the netuid and rejects unknown arguments", () => {
    const { handler } = setup();
    for (const netuid of [-1, 65_536, 1.5, "7", undefined]) {
      expect(() => handler({ netuid })).toThrow("netuid must be an integer between 0 and 65535");
    }
    expect(() => handler({})).toThrow("netuid must be an integer between 0 and 65535");
    expect(() => handler({ netuid: 7, top: 3 })).toThrow('unknown argument "top"');
  });

  it("refuses extrinsic-style arguments without consulting the guard", () => {
    const guard = new CallGuard(openPolicy);
    let checks = 0;
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      checks += 1;
      return check(req);
    };
    const handler = buildHotkeyStakeDeltaTool({ reader, guard, now: () => 0 }).handlers[HOTKEY_STAKE_DELTA_TOOL];
    for (const key of ["call", "extrinsic", "mnemonic", "privateKey", "seed", "sign", "signature", "submit"]) {
      expect(() => handler({ netuid: 7, [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_hotkey_stake_delta" is read-only (argument "${key}")`,
      );
    }
    expect(checks).toBe(0);
  });

  it("asks the guard to approve a non-mutating call for the subnet", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    buildHotkeyStakeDeltaTool({ reader, guard, now: () => 123 }).handlers[HOTKEY_STAKE_DELTA_TOOL]({ netuid: 7 });
    expect(seen).toEqual([
      {
        toolName: "sn0_hotkey_stake_delta",
        netuid: 7,
        mutatesState: false,
        payloadBytes: JSON.stringify({ netuid: 7 }).length,
        timestampMs: 123,
      },
    ]);
  });

  it("honours the guard netuid allow-list, payload limit and rate limit", () => {
    expect(() => setup({ allowedNetuids: [1] }).handler({ netuid: 7 })).toThrow(
      "guard rejected call: netuid 7 is not in the allowed netuids",
    );
    expect(() => setup({ maxPayloadBytes: 5 }).handler({ netuid: 7 })).toThrow("guard rejected call");

    const limited = setup({ maxCallsPerMinute: 1 }).handler;
    limited({ netuid: 7 });
    expect(() => limited({ netuid: 7 })).toThrow("guard rejected call");
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_hotkey_stake_delta", arguments: { netuid: 7 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    const report = JSON.parse(content[0].text) as HotkeyStakeDeltaReport;
    expect(report.netuid).toBe(7);
    expect(report.deltas.map((d) => d.hotkey)).toEqual(["erin", "carol", "alice", "dave", "bob"]);
    expect(report.totals).toEqual({ beforeStake: 19.5, afterStake: 22.25, delta: 2.75, direction: "increase" });
  });

  it("reports missing snapshots as tool errors over MCP", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_hotkey_stake_delta", arguments: { netuid: 3 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_hotkey_stake_delta failed: no stake snapshots for subnet 3",
    });
  });
});
