import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildMetagraphUidChurnTool,
  computeUidChurn,
  DEFAULT_CHURN_LIMIT,
  MAX_CHURN_LIMIT,
  METAGRAPH_UID_CHURN_TOOL,
  parseUidChurnLimit,
  type MetagraphUidChurn,
  type MetagraphUidSnapshot,
  type UidChurnEntry,
} from "../src/metagraph_uid_churn_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 100_000 };

/** Build a snapshot from `[uid, hotkey]` entries, or bare uids that get hotkey `hk<uid>`. */
function snapshot(entries: ReadonlyArray<number | readonly [number, string]>, block = 100): MetagraphUidSnapshot {
  return {
    block,
    neurons: entries.map((entry) =>
      typeof entry === "number" ? { uid: entry, hotkey: `hk${entry}` } : { uid: entry[0], hotkey: entry[1] },
    ),
  };
}

/**
 * uid 0 keeps its hotkey, 1 is replaced, 2 is reused by the hotkey that left
 * uid 3 (so both are `moved`), 3 is removed, 4 and 5 are added.
 */
const BEFORE = snapshot([
  [0, "hk-keep"],
  [1, "hk-old"],
  [2, "hk-x"],
  [3, "hk-y"],
]);

const AFTER = snapshot([
  [0, "hk-keep"],
  [1, "hk-new"],
  [2, "hk-y"],
  [4, "hk-4"],
  [5, "hk-5"],
]);

function setup(policy: Partial<GuardPolicy> = {}, before: MetagraphUidSnapshot = BEFORE, after = AFTER) {
  const guard = new CallGuard({ ...openPolicy, ...policy });
  const tool = buildMetagraphUidChurnTool({ before, after, guard, now: () => 0 });
  return { tool, guard, handler: tool.handlers[METAGRAPH_UID_CHURN_TOOL] };
}

function entry(uid: number, beforeHotkey: string | null, afterHotkey: string | null, kind: UidChurnEntry["kind"]) {
  return { uid, beforeHotkey, afterHotkey, kind };
}

/** Every churn field except `uidChanges` and `limit`, for limit-focused assertions. */
function withoutChanges(churn: MetagraphUidChurn) {
  const { uidChanges: _uidChanges, limit: _limit, ...rest } = churn;
  return rest;
}

describe("computeUidChurn", () => {
  it("reports added, removed, replaced and moved uids with counts", () => {
    expect(computeUidChurn(BEFORE, AFTER)).toEqual({
      beforeCount: 4,
      afterCount: 5,
      delta: 1,
      addedUids: [4, 5],
      removedUids: [3],
      changedUids: [1, 2],
      churnedUids: [1, 2, 3, 4, 5],
      churnCount: 5,
      churnRate: 1,
      limit: DEFAULT_CHURN_LIMIT,
      uidChanges: [
        entry(1, "hk-old", "hk-new", "replaced"),
        entry(2, "hk-x", "hk-y", "moved"),
        entry(3, "hk-y", null, "removed"),
        entry(4, null, "hk-4", "added"),
        entry(5, null, "hk-5", "added"),
      ],
      summary: "5 churned uids of 5 (100%): 2 added, 1 removed, 1 replaced hotkey, 1 moved hotkey",
    });
  });

  it("splits churn kinds into separate uid lists", () => {
    const churn = computeUidChurn(
      snapshot([[0, "a"], [1, "b"], [2, "c"], [3, "d"]]),
      snapshot([[0, "a"], [1, "e"], [2, "c"], [4, "f"]]),
    );
    expect(churn.addedUids).toEqual([4]);
    expect(churn.removedUids).toEqual([3]);
    expect(churn.changedUids).toEqual([1]);
    expect(churn.churnedUids).toEqual([1, 3, 4]);
    expect(churn.uidChanges).toEqual([
      entry(1, "b", "e", "replaced"),
      entry(3, "d", null, "removed"),
      entry(4, null, "f", "added"),
    ]);
    expect(churn.churnCount).toBe(3);
    expect(churn.churnRate).toBe(0.75);
    expect(churn.summary).toBe("3 churned uids of 4 (75%): 1 added, 1 removed, 1 replaced hotkey, 0 moved hotkeys");
  });

  it("reports identical snapshots as no churn", () => {
    const churn = computeUidChurn(BEFORE, snapshot(BEFORE.neurons.map((n) => [n.uid, n.hotkey] as const)));
    expect(churn).toEqual({
      beforeCount: 4,
      afterCount: 4,
      delta: 0,
      addedUids: [],
      removedUids: [],
      changedUids: [],
      churnedUids: [],
      churnCount: 0,
      churnRate: 0,
      limit: DEFAULT_CHURN_LIMIT,
      uidChanges: [],
      summary: "No uid hotkey churn (0 added, 0 removed, 0 replaced hotkeys, 0 moved hotkeys)",
    });
    expect(withoutChanges(churn)).toEqual(withoutChanges(computeUidChurn(BEFORE, BEFORE)));
  });

  it("handles empty snapshots", () => {
    const empty = snapshot([], 0);
    expect(computeUidChurn(empty, empty)).toMatchObject({
      beforeCount: 0,
      afterCount: 0,
      delta: 0,
      churnCount: 0,
      churnRate: 0,
      uidChanges: [],
      summary: "No uid hotkey churn (0 added, 0 removed, 0 replaced hotkeys, 0 moved hotkeys)",
    });

    const filled = computeUidChurn(empty, snapshot([4, 1]));
    expect(filled).toMatchObject({
      beforeCount: 0,
      afterCount: 2,
      delta: 2,
      addedUids: [1, 4],
      removedUids: [],
      changedUids: [],
      churnedUids: [1, 4],
      churnCount: 2,
      churnRate: 1,
    });
    expect(filled.uidChanges).toEqual([entry(1, null, "hk1", "added"), entry(4, null, "hk4", "added")]);
    expect(filled.summary).toBe("2 churned uids of 2 (100%): 2 added, 0 removed, 0 replaced hotkeys, 0 moved hotkeys");

    const drained = computeUidChurn(BEFORE, empty);
    expect(drained).toMatchObject({
      beforeCount: 4,
      afterCount: 0,
      delta: -4,
      addedUids: [],
      removedUids: [0, 1, 2, 3],
      changedUids: [],
      churnedUids: [0, 1, 2, 3],
      churnCount: 4,
      churnRate: 0,
    });
    expect(drained.uidChanges.map((c) => [c.uid, c.afterHotkey, c.kind])).toEqual([
      [0, null, "removed"],
      [1, null, "removed"],
      [2, null, "removed"],
      [3, null, "removed"],
    ]);
    expect(drained.summary).toBe("4 churned uids of 0 (0%): 0 added, 4 removed, 0 replaced hotkeys, 0 moved hotkeys");
  });

  it("rounds the churn rate to 6 decimals", () => {
    const after = snapshot([0, 1, 2].map((uid) => [uid, "hk"] as const));
    const churn = computeUidChurn(snapshot([0, 1, 2].map((uid) => [uid, `old-${uid}`] as const)), after);
    expect(churn.churnCount).toBe(3);
    expect(churn.churnRate).toBe(1);
    expect(churn.uidChanges.every((c) => c.kind === "replaced")).toBe(true);

    const threeUids = snapshot([[0, "old-0"], [1, "old-1"], [2, "old-2"]]);
    const oneOfThree = computeUidChurn(threeUids, snapshot([[0, "old-0"], [1, "old-1"], [2, "fresh"]]));
    expect(oneOfThree.churnCount).toBe(1);
    expect(oneOfThree.churnRate).toBe(0.333333);
    expect(oneOfThree.summary).toBe("1 churned uid of 3 (33.3333%): 0 added, 0 removed, 1 replaced hotkey, 0 moved hotkeys");
  });

  it("caps uidChanges and the summary at limit while counts cover every churned uid", () => {
    const churn = computeUidChurn(BEFORE, AFTER, { limit: 2 });
    expect(churn.churnCount).toBe(5);
    expect(churn.churnRate).toBe(1);
    expect(churn.churnedUids).toEqual([1, 2, 3, 4, 5]);
    expect(churn.changedUids).toEqual([1, 2]);
    expect(churn.limit).toBe(2);
    expect(churn.uidChanges).toEqual([entry(1, "hk-old", "hk-new", "replaced"), entry(2, "hk-x", "hk-y", "moved")]);
    expect(churn.summary).toBe(
      "5 churned uids of 5 (100%): 2 added, 1 removed, 1 replaced hotkey, 1 moved hotkey",
    );
    expect(withoutChanges(churn)).toEqual(withoutChanges(computeUidChurn(BEFORE, AFTER)));
  });

  it("reports no details when limit is zero", () => {
    const churn = computeUidChurn(BEFORE, AFTER, { limit: 0 });
    expect(churn.uidChanges).toEqual([]);
    expect(churn.limit).toBe(0);
    expect(churn.churnCount).toBe(5);
    expect(churn.churnedUids).toEqual([1, 2, 3, 4, 5]);
  });

  it("accepts a limit equal to MAX_CHURN_LIMIT and rejects out-of-range limits", () => {
    expect(computeUidChurn(BEFORE, AFTER, { limit: MAX_CHURN_LIMIT }).limit).toBe(MAX_CHURN_LIMIT);
    for (const limit of [-1, 1.5, MAX_CHURN_LIMIT + 1, Number.NaN, Number.POSITIVE_INFINITY, "3"]) {
      expect(() => computeUidChurn(BEFORE, AFTER, { limit } as { limit?: number })).toThrow(
        `limit must be an integer between 0 and ${MAX_CHURN_LIMIT}`,
      );
    }
    // An omitted or undefined limit falls back to the default; null is rejected.
    expect(computeUidChurn(BEFORE, AFTER, { limit: undefined }).limit).toBe(DEFAULT_CHURN_LIMIT);
    expect(() => computeUidChurn(BEFORE, AFTER, { limit: null } as unknown as { limit?: number })).toThrow(
      `limit must be an integer between 0 and ${MAX_CHURN_LIMIT}`,
    );
  });

  it("depends on hotkeys and uids only, regardless of order and extra fields", () => {
    const before = snapshot([
      [3, "hk-c"],
      [1, "hk-b"],
      [0, "hk-keep"],
      [2, "hk-a"],
    ]);
    const after = snapshot([
      [4, "hk-4"],
      [0, "hk-keep"],
      [3, "hk-4"],
      [2, "hk-z"],
    ]);
    const expected = computeUidChurn(before, after);
    const reorder = (snap: MetagraphUidSnapshot): MetagraphUidSnapshot => ({ ...snap, neurons: [...snap.neurons].reverse() });
    expect(computeUidChurn(reorder(before), reorder(after))).toEqual(expected);
    expect(JSON.stringify(computeUidChurn(reorder(before), reorder(after)))).toBe(JSON.stringify(expected));
  });

  it("ignores additional neuron fields and does not mutate its inputs", () => {
    const before = {
      block: 10,
      neurons: [{ uid: 0, hotkey: "hk0", stake: 10, incentive: 0.5, validatorPermit: true }],
    } as unknown as MetagraphUidSnapshot;
    const after = {
      block: 11,
      neurons: [{ uid: 0, hotkey: "hk0", stake: 999 }],
    } as unknown as MetagraphUidSnapshot;
    const copies = structuredClone([before, after]);
    const churn = computeUidChurn(before, after);
    expect(churn.churnedUids).toEqual([]);
    expect(churn.beforeCount).toBe(1);
    expect(churn.afterCount).toBe(1);
    expect([before, after]).toEqual(copies);
  });

  it("accepts boundary uids and normalizes negative zero", () => {
    const churn = computeUidChurn(
      { block: 0, neurons: [{ uid: -0, hotkey: "a" }] } as MetagraphUidSnapshot,
      snapshot([[65_535, "b"]]),
    );
    expect(churn.removedUids).toEqual([0]);
    expect(Object.is(churn.removedUids[0], -0)).toBe(false);
    expect(churn.addedUids).toEqual([65_535]);
    expect(churn.uidChanges).toEqual([entry(0, "a", null, "removed"), entry(65_535, null, "b", "added")]);
  });

  it("rejects malformed snapshots", () => {
    const empty = snapshot([]);
    const bad = (value: unknown) => () => computeUidChurn(value as MetagraphUidSnapshot, empty);
    for (const value of [undefined, null, 5, "x", []]) {
      expect(bad(value)).toThrow("before must be an object");
    }
    expect(bad({})).toThrow("before.neurons must be an array");
    expect(bad({ block: 1, neurons: [null] })).toThrow("before.neurons[0] must be an object");
    expect(bad({ block: 1, neurons: [7] })).toThrow("before.neurons[0] must be an object");
    expect(() => computeUidChurn(empty, null as unknown as MetagraphUidSnapshot)).toThrow("after must be an object");
    expect(() => computeUidChurn(empty, {} as unknown as MetagraphUidSnapshot)).toThrow("after.neurons must be an array");
  });

  it("rejects invalid uids and hotkeys", () => {
    const empty = snapshot([]);
    const withNeuron = (neuron: Record<string, unknown>) => () =>
      computeUidChurn(empty, { block: 1, neurons: [{ uid: 0, hotkey: "hk0", ...neuron }] } as MetagraphUidSnapshot);

    for (const uid of [-1, 65_536, 1.5, "0", Number.NaN, undefined, { value: 0 }]) {
      expect(withNeuron({ uid })).toThrow("after.neurons[0].uid must be an integer between 0 and 65535");
    }
    for (const hotkey of ["", 5, null, undefined, ["hk0"]]) {
      expect(withNeuron({ hotkey })).toThrow("after.neurons[0].hotkey must be a non-empty string");
    }
  });

  it("rejects duplicate uids within either snapshot", () => {
    expect(() => computeUidChurn(snapshot([3]), snapshot([1, [6, "hk6"], [6, "other"]]))).toThrow(
      "after.neurons has duplicate uid 6",
    );
    expect(() => computeUidChurn(snapshot([2, [2, "hk2"]]), snapshot([]))).toThrow("before.neurons has duplicate uid 2");
    // The same hotkey registered at two uids is allowed; only the moved uids are flagged.
    const churn = computeUidChurn(snapshot([[0, "hk"], [1, "hk"]]), snapshot([[0, "hk"], [1, "hk"], [2, "hk"]]));
    expect(churn.churnedUids).toEqual([2]);
  });

  it("marks a uid whose new hotkey is held elsewhere in the before snapshot as moved", () => {
    const churn = computeUidChurn(
      snapshot([[0, "a"], [1, "b"]]),
      snapshot([[0, "b"], [1, "c"]]),
    );
    expect(churn.uidChanges).toEqual([
      entry(0, "a", "b", "moved"),
      entry(1, "b", "c", "moved"),
    ]);
    expect(churn.changedUids).toEqual([0, 1]);
    expect(churn.summary).toBe("2 churned uids of 2 (100%): 0 added, 0 removed, 0 replaced hotkeys, 2 moved hotkeys");
  });

  it("marks a uid as replaced when its old hotkey still exists only at the same uid", () => {
    const churn = computeUidChurn(snapshot([[5, "old"]]), snapshot([[5, "new"]]));
    expect(churn.uidChanges).toEqual([entry(5, "old", "new", "replaced")]);
    expect(churn.changedUids).toEqual([5]);
    expect(churn.churnCount).toBe(1);
    expect(churn.churnRate).toBe(1);
  });

  it("is symmetric in the sense that swapping snapshots swaps added and removed", () => {
    const forward = computeUidChurn(BEFORE, AFTER);
    const backward = computeUidChurn(AFTER, BEFORE);
    expect(backward.addedUids).toEqual(forward.removedUids);
    expect(backward.removedUids).toEqual(forward.addedUids);
    expect(backward.changedUids).toEqual(forward.changedUids);
    expect(backward.beforeCount).toBe(forward.afterCount);
    expect(backward.afterCount).toBe(forward.beforeCount);
    expect(backward.delta).toBe(-forward.delta);
    expect(backward.churnCount).toBe(forward.churnCount);
  });
});

describe("parseUidChurnLimit", () => {
  it("defaults and validates the limit", () => {
    expect(parseUidChurnLimit(undefined)).toBe(DEFAULT_CHURN_LIMIT);
    expect(parseUidChurnLimit(0)).toBe(0);
    expect(parseUidChurnLimit(MAX_CHURN_LIMIT)).toBe(MAX_CHURN_LIMIT);
    for (const limit of [-1, 1.5, MAX_CHURN_LIMIT + 1, "3", null, Number.NaN]) {
      expect(() => parseUidChurnLimit(limit)).toThrow(`limit must be an integer between 0 and ${MAX_CHURN_LIMIT}`);
    }
  });
});

describe("buildMetagraphUidChurnTool", () => {
  it("exposes the qualified sn0 tool definition reading injected snapshots", () => {
    const { tool } = setup();
    expect(METAGRAPH_UID_CHURN_TOOL).toBe("sn0_metagraph_uid_churn");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "metagraph_uid_churn",
      qualifiedName: "sn0_metagraph_uid_churn",
    });
    expect(tool.definition.inputSchema).toMatchObject({
      type: "object",
      required: [],
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 0, maximum: MAX_CHURN_LIMIT, default: DEFAULT_CHURN_LIMIT },
      },
    });
    // Only the optional limit is a call argument: the snapshots are injected via deps.
    expect(Object.keys(tool.definition.inputSchema.properties as Record<string, unknown>)).toEqual(["limit"]);
    expect(Object.keys(tool.handlers)).toEqual(["sn0_metagraph_uid_churn"]);
  });

  it("reports the churn of the injected snapshots stamped with their blocks", () => {
    const { handler } = setup({}, snapshot([[0, "a"]], 100), snapshot([[0, "b"]], 112));
    const first = handler({});
    expect(first).toEqual({
      beforeBlock: 100,
      afterBlock: 112,
      ...computeUidChurn(snapshot([[0, "a"]], 100), snapshot([[0, "b"]], 112)),
    });
    expect(handler({})).toEqual(first);
    expect(handler({ limit: 0 })).toMatchObject({ beforeBlock: 100, afterBlock: 112, limit: 0, uidChanges: [] });
  });

  it("defaults the limit and validates it before consulting the guard", () => {
    const guard = new CallGuard(openPolicy);
    let checks = 0;
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      checks += 1;
      return check(req);
    };
    const handler = buildMetagraphUidChurnTool({ before: BEFORE, after: AFTER, guard, now: () => 0 }).handlers[
      METAGRAPH_UID_CHURN_TOOL
    ];
    expect(handler({})).toMatchObject({ limit: DEFAULT_CHURN_LIMIT });
    expect(checks).toBe(1);
    expect(() => handler({ limit: -1 })).toThrow(`limit must be an integer between 0 and ${MAX_CHURN_LIMIT}`);
    expect(() => handler({ limit: "2" })).toThrow(`limit must be an integer between 0 and ${MAX_CHURN_LIMIT}`);
    expect(checks).toBe(1);
  });

  it("rejects unknown arguments", () => {
    const { handler } = setup();
    expect(() => handler({ top: 3 })).toThrow('unknown argument "top"');
    expect(() => handler({ before: BEFORE })).toThrow('unknown argument "before"');
    expect(() => handler({ after: AFTER })).toThrow('unknown argument "after"');
    expect(() => handler({ limit: 1, apply: true })).toThrow('unknown argument "apply"');
  });

  it("refuses extrinsic-style arguments without consulting the guard", () => {
    const guard = new CallGuard(openPolicy);
    let checks = 0;
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      checks += 1;
      return check(req);
    };
    const handler = buildMetagraphUidChurnTool({ before: BEFORE, after: AFTER, guard, now: () => 0 }).handlers[
      METAGRAPH_UID_CHURN_TOOL
    ];
    for (const key of ["call", "extrinsic", "mnemonic", "privateKey", "seed", "sign", "signature", "submit"]) {
      expect(() => handler({ [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_metagraph_uid_churn" is read-only (argument "${key}")`,
      );
    }
    expect(checks).toBe(0);
  });

  it("asks the guard to approve a non-mutating hub call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    const args = { limit: 3 };
    buildMetagraphUidChurnTool({ before: BEFORE, after: AFTER, guard, now: () => 123 }).handlers[
      METAGRAPH_UID_CHURN_TOOL
    ](args);
    expect(seen).toEqual([
      {
        toolName: "sn0_metagraph_uid_churn",
        netuid: 0,
        mutatesState: false,
        payloadBytes: JSON.stringify(args).length,
        timestampMs: 123,
      },
    ]);
  });

  it("honours the guard netuid allow-list, payload limit and rate limit", () => {
    expect(() => setup({ allowedNetuids: [1] }).handler({})).toThrow(
      "guard rejected call: netuid 0 is not in the allowed netuids",
    );
    expect(() => setup({ maxPayloadBytes: 4 }).handler({ limit: 2 })).toThrow("guard rejected call");
    expect(setup({ maxPayloadBytes: 2 }).handler({})).toMatchObject({ churnCount: 5 });

    const limited = setup({ maxCallsPerMinute: 1 }).handler;
    limited({});
    expect(() => limited({})).toThrow("guard rejected call: rate limit of 1 calls per minute exceeded");
  });

  it("accepts an empty argument object through handleMcpRequest", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sn0_metagraph_uid_churn" } },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(content[0].type).toBe("text");
    expect(JSON.parse(content[0].text)).toEqual({
      beforeBlock: 100,
      afterBlock: 100,
      ...computeUidChurn(BEFORE, AFTER),
    });
  });

  it("serves the tool through handleMcpRequest and tools/list", () => {
    const { tool } = setup();
    const listed = handleMcpRequest({ jsonrpc: "2.0", id: 0, method: "tools/list" }, [tool.definition], tool.handlers);
    expect(listed.result).toEqual({
      tools: [
        {
          name: "sn0_metagraph_uid_churn",
          description: tool.definition.description,
          inputSchema: tool.definition.inputSchema,
        },
      ],
    });

    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_metagraph_uid_churn", arguments: { limit: 1 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    const report = JSON.parse(content[0].text) as MetagraphUidChurn & { beforeBlock: number; afterBlock: number };
    expect(report.churnCount).toBe(5);
    expect(report.churnedUids).toEqual([1, 2, 3, 4, 5]);
    expect(report.uidChanges).toEqual([entry(1, "hk-old", "hk-new", "replaced")]);
    expect(report.limit).toBe(1);
  });

  it("reports invalid arguments as tool errors over MCP", () => {
    const { tool } = setup();
    const bad = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_metagraph_uid_churn", arguments: { sign: true } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(bad.error).toEqual({
      code: INTERNAL_ERROR,
      message: 'Tool sn0_metagraph_uid_churn failed: refusing mutating/extrinsic call: "sn0_metagraph_uid_churn" is read-only (argument "sign")',
    });

    const badLimit = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "sn0_metagraph_uid_churn", arguments: { limit: -1 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(badLimit.error).toEqual({
      code: INTERNAL_ERROR,
      message: `Tool sn0_metagraph_uid_churn failed: limit must be an integer between 0 and ${MAX_CHURN_LIMIT}`,
    });
  });

  it("computes churn from the snapshots captured at build time", () => {
    const before = snapshot([[0, "a"]]);
    const after = snapshot([[0, "b"]]);
    const handler = setup({}, before, after).handler;
    (before.neurons as { uid: number; hotkey: string }[]).push({ uid: 9, hotkey: "late" });
    expect(handler({})).toMatchObject({ beforeCount: 2, afterCount: 1, delta: -1 });
  });

  it("summarizes malformed injected snapshots as tool errors", () => {
    const handler = setup({}, snapshot([1, 1]), snapshot([1])).handler;
    expect(() => handler({ limit: 0 })).toThrow("before.neurons has duplicate uid 1");
  });
});
