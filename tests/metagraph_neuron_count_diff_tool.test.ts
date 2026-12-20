import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildMetagraphNeuronCountDiffTool,
  diffMetagraphNeuronCounts,
  METAGRAPH_NEURON_COUNT_DIFF_TOOL,
  type MetagraphNeuronCountDiff,
  type MetagraphNeuronSnapshot,
} from "../src/metagraph_neuron_count_diff_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 100_000 };

/** Build a snapshot from `[netuid, (uid | [uid, hotkey])[]]` entries; bare uids get hotkey `hk<uid>`. */
function snapshot(
  subnets: ReadonlyArray<readonly [number, ReadonlyArray<number | readonly [number, string]>]>,
): MetagraphNeuronSnapshot {
  return {
    subnets: subnets.map(([netuid, neurons]) => ({
      netuid,
      neurons: neurons.map((entry) =>
        typeof entry === "number" ? { uid: entry, hotkey: `hk${entry}` } : { uid: entry[0], hotkey: entry[1] },
      ),
    })),
  };
}

const BEFORE = snapshot([
  [1, [0, 1, 2]],
  [3, [0, 1]],
  [7, [5]],
]);
const AFTER = snapshot([
  [1, [0, 2, 3, 4]],
  [3, [0, [1, "fresh"]]],
  [9, [0]],
]);

function setup(policy: Partial<GuardPolicy> = {}) {
  const guard = new CallGuard({ ...openPolicy, ...policy });
  const tool = buildMetagraphNeuronCountDiffTool({ guard, now: () => 0 });
  return { tool, guard, handler: tool.handlers[METAGRAPH_NEURON_COUNT_DIFF_TOOL] };
}

describe("diffMetagraphNeuronCounts", () => {
  it("reports per-subnet counts, additions and removals ordered by netuid", () => {
    expect(diffMetagraphNeuronCounts(BEFORE, AFTER)).toEqual({
      subnets: [
        {
          netuid: 1,
          beforeCount: 3,
          afterCount: 4,
          delta: 1,
          added: [
            { uid: 3, hotkey: "hk3" },
            { uid: 4, hotkey: "hk4" },
          ],
          removed: [{ uid: 1, hotkey: "hk1" }],
        },
        {
          netuid: 3,
          beforeCount: 2,
          afterCount: 2,
          delta: 0,
          added: [{ uid: 1, hotkey: "fresh" }],
          removed: [{ uid: 1, hotkey: "hk1" }],
        },
        { netuid: 7, beforeCount: 1, afterCount: 0, delta: -1, added: [], removed: [{ uid: 5, hotkey: "hk5" }] },
        { netuid: 9, beforeCount: 0, afterCount: 1, delta: 1, added: [{ uid: 0, hotkey: "hk0" }], removed: [] },
      ],
      totals: { beforeCount: 6, afterCount: 7, delta: 1, added: 4, removed: 3 },
      summary: "4 added, 3 removed across 4 of 4 subnets",
    });
  });

  it("reports identical snapshots as unchanged", () => {
    const diff = diffMetagraphNeuronCounts(BEFORE, BEFORE);
    expect(diff.subnets.map((s) => [s.netuid, s.beforeCount, s.afterCount, s.delta])).toEqual([
      [1, 3, 3, 0],
      [3, 2, 2, 0],
      [7, 1, 1, 0],
    ]);
    expect(diff.subnets.every((s) => s.added.length === 0 && s.removed.length === 0)).toBe(true);
    expect(diff.totals).toEqual({ beforeCount: 6, afterCount: 6, delta: 0, added: 0, removed: 0 });
    expect(diff.summary).toBe("No neuron count changes");
  });

  it("handles empty snapshots and empty subnets", () => {
    expect(diffMetagraphNeuronCounts({ subnets: [] }, { subnets: [] })).toEqual({
      subnets: [],
      totals: { beforeCount: 0, afterCount: 0, delta: 0, added: 0, removed: 0 },
      summary: "No neuron count changes",
    });
    const diff = diffMetagraphNeuronCounts(snapshot([[4, []]]), snapshot([[4, [2]]]));
    expect(diff.subnets).toEqual([
      { netuid: 4, beforeCount: 0, afterCount: 1, delta: 1, added: [{ uid: 2, hotkey: "hk2" }], removed: [] },
    ]);
    expect(diff.summary).toBe("1 added, 0 removed across 1 of 1 subnet");
  });

  it("counts only changed subnets in the summary", () => {
    const diff = diffMetagraphNeuronCounts(snapshot([[1, [0]], [2, [0]]]), snapshot([[1, [0]], [2, []]]));
    expect(diff.summary).toBe("0 added, 1 removed across 1 of 2 subnets");
  });

  it("treats a hotkey change on a reused uid as a removal and an addition", () => {
    const diff = diffMetagraphNeuronCounts(snapshot([[2, [[8, "old"]]]]), snapshot([[2, [[8, "new"]]]]));
    expect(diff.subnets).toEqual([
      {
        netuid: 2,
        beforeCount: 1,
        afterCount: 1,
        delta: 0,
        added: [{ uid: 8, hotkey: "new" }],
        removed: [{ uid: 8, hotkey: "old" }],
      },
    ]);
  });

  it("is independent of subnet and neuron order", () => {
    const reorder = (snap: MetagraphNeuronSnapshot): MetagraphNeuronSnapshot => ({
      subnets: [...snap.subnets].reverse().map((s) => ({ netuid: s.netuid, neurons: [...s.neurons].reverse() })),
    });
    const expected = diffMetagraphNeuronCounts(BEFORE, AFTER);
    expect(diffMetagraphNeuronCounts(reorder(BEFORE), reorder(AFTER))).toEqual(expected);
    expect(JSON.stringify(diffMetagraphNeuronCounts(reorder(BEFORE), AFTER))).toBe(JSON.stringify(expected));
  });

  it("is symmetric: swapping snapshots swaps additions and removals", () => {
    const forward = diffMetagraphNeuronCounts(BEFORE, AFTER);
    const backward = diffMetagraphNeuronCounts(AFTER, BEFORE);
    expect(backward.subnets.map((s) => [s.netuid, s.added, s.removed, s.delta])).toEqual(
      forward.subnets.map((s) => [s.netuid, s.removed, s.added, -s.delta + 0]),
    );
  });

  it("ignores additional neuron fields and does not mutate inputs", () => {
    const before = {
      subnets: [{ netuid: 1, neurons: [{ uid: 0, hotkey: "hk0", stake: 10, incentive: 0.5 }] }],
    } as unknown as MetagraphNeuronSnapshot;
    const after = snapshot([[1, [0, 1]]]);
    const copies = structuredClone([before, after]);
    const diff = diffMetagraphNeuronCounts(before, after);
    expect(diff.subnets[0].added).toEqual([{ uid: 1, hotkey: "hk1" }]);
    expect(diff.subnets[0].removed).toEqual([]);
    expect([before, after]).toEqual(copies);
  });

  it("accepts boundary netuids and uids and normalizes negative zero", () => {
    const diff = diffMetagraphNeuronCounts(
      { subnets: [{ netuid: -0, neurons: [{ uid: -0, hotkey: "a" }] }] },
      snapshot([[65_535, [65_535]]]),
    );
    expect(diff.subnets.map((s) => s.netuid)).toEqual([0, 65_535]);
    expect(Object.is(diff.subnets[0].netuid, -0)).toBe(false);
    expect(Object.is(diff.subnets[0].removed[0].uid, -0)).toBe(false);
    expect(diff.subnets[1].added).toEqual([{ uid: 65_535, hotkey: "hk65535" }]);
  });

  it("rejects malformed snapshots", () => {
    const empty = { subnets: [] };
    const bad = (value: unknown) => () => diffMetagraphNeuronCounts(value as MetagraphNeuronSnapshot, empty);
    expect(bad(null)).toThrow("before must be an object");
    expect(bad([])).toThrow("before must be an object");
    expect(bad({})).toThrow("before.subnets must be an array");
    expect(bad({ subnets: [], block: 1 })).toThrow('before has unknown field "block"');
    expect(bad({ subnets: [7] })).toThrow("before.subnets[0] must be an object");
    expect(bad({ subnets: [{ netuid: 1, neurons: [], name: "x" }] })).toThrow(
      'before.subnets[0] has unknown field "name"',
    );
    expect(bad({ subnets: [{ netuid: 1 }] })).toThrow("before.subnets[0].neurons must be an array");
    expect(bad({ subnets: [{ netuid: 1, neurons: [null] }] })).toThrow(
      "before.subnets[0].neurons[0] must be an object",
    );
    expect(() => diffMetagraphNeuronCounts(empty, null as unknown as MetagraphNeuronSnapshot)).toThrow(
      "after must be an object",
    );
  });

  it("rejects invalid netuids, uids and hotkeys", () => {
    const empty = { subnets: [] };
    const withNetuid = (netuid: unknown) => () =>
      diffMetagraphNeuronCounts({ subnets: [{ netuid, neurons: [] }] } as MetagraphNeuronSnapshot, empty);
    const withNeuron = (neuron: Record<string, unknown>) => () =>
      diffMetagraphNeuronCounts(empty, {
        subnets: [{ netuid: 1, neurons: [{ uid: 0, hotkey: "hk0", ...neuron }] }],
      } as MetagraphNeuronSnapshot);

    for (const netuid of [-1, 65_536, 1.5, "1", Number.NaN, undefined]) {
      expect(withNetuid(netuid)).toThrow("before.subnets[0].netuid must be an integer between 0 and 65535");
    }
    for (const uid of [-1, 65_536, 2.5, "0", Number.POSITIVE_INFINITY, null]) {
      expect(withNeuron({ uid })).toThrow("after.subnets[0].neurons[0].uid must be an integer between 0 and 65535");
    }
    for (const hotkey of ["", 5, null, undefined]) {
      expect(withNeuron({ hotkey })).toThrow("after.subnets[0].neurons[0].hotkey must be a non-empty string");
    }
  });

  it("rejects duplicate netuids and duplicate uids within a subnet", () => {
    expect(() => diffMetagraphNeuronCounts(snapshot([[3, [0]], [3, [1]]]), { subnets: [] })).toThrow(
      "before.subnets has duplicate netuid 3",
    );
    expect(() => diffMetagraphNeuronCounts({ subnets: [] }, snapshot([[3, [0, [0, "other"]]]]))).toThrow(
      "after.subnets[0].neurons has duplicate uid 0",
    );
    // The same uid on different subnets is fine.
    expect(diffMetagraphNeuronCounts(snapshot([[1, [0]], [2, [0]]]), snapshot([[1, [0]], [2, [0]]])).totals).toEqual({
      beforeCount: 2,
      afterCount: 2,
      delta: 0,
      added: 0,
      removed: 0,
    });
  });
});

describe("buildMetagraphNeuronCountDiffTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(METAGRAPH_NEURON_COUNT_DIFF_TOOL).toBe("sn0_metagraph_neuron_count_diff");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "metagraph_neuron_count_diff",
      qualifiedName: "sn0_metagraph_neuron_count_diff",
    });
    expect(tool.definition.inputSchema).toMatchObject({
      type: "object",
      required: ["before", "after"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_metagraph_neuron_count_diff"]);
  });

  it("diffs the provided snapshots deterministically", () => {
    const { handler } = setup();
    const first = handler({ before: BEFORE, after: AFTER });
    expect(first).toEqual(diffMetagraphNeuronCounts(BEFORE, AFTER));
    expect(handler({ before: BEFORE, after: AFTER })).toEqual(first);
  });

  it("rejects unknown and missing arguments", () => {
    const { handler } = setup();
    expect(() => handler({ before: BEFORE, after: AFTER, top: 3 })).toThrow('unknown argument "top"');
    expect(() => handler({ after: AFTER })).toThrow("before must be an object");
    expect(() => handler({ before: BEFORE })).toThrow("after must be an object");
  });

  it("refuses extrinsic-style arguments without consulting the guard", () => {
    const guard = new CallGuard(openPolicy);
    let checks = 0;
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      checks += 1;
      return check(req);
    };
    const handler = buildMetagraphNeuronCountDiffTool({ guard, now: () => 0 }).handlers[
      METAGRAPH_NEURON_COUNT_DIFF_TOOL
    ];
    for (const key of ["call", "extrinsic", "mnemonic", "privateKey", "seed", "sign", "signature", "submit"]) {
      expect(() => handler({ before: BEFORE, after: AFTER, [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_metagraph_neuron_count_diff" is read-only (argument "${key}")`,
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
    const args = { before: BEFORE, after: AFTER };
    buildMetagraphNeuronCountDiffTool({ guard, now: () => 123 }).handlers[METAGRAPH_NEURON_COUNT_DIFF_TOOL](args);
    expect(seen).toEqual([
      {
        toolName: "sn0_metagraph_neuron_count_diff",
        netuid: 0,
        mutatesState: false,
        payloadBytes: JSON.stringify(args).length,
        timestampMs: 123,
      },
    ]);
  });

  it("honours the guard netuid allow-list, payload limit and rate limit", () => {
    const args = { before: BEFORE, after: AFTER };
    expect(() => setup({ allowedNetuids: [1] }).handler(args)).toThrow(
      "guard rejected call: netuid 0 is not in the allowed netuids",
    );
    expect(() => setup({ maxPayloadBytes: 10 }).handler(args)).toThrow("guard rejected call");

    const limited = setup({ maxCallsPerMinute: 1 }).handler;
    limited(args);
    expect(() => limited(args)).toThrow("guard rejected call");
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_metagraph_neuron_count_diff", arguments: { before: BEFORE, after: AFTER } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    const diff = JSON.parse(content[0].text) as MetagraphNeuronCountDiff;
    expect(diff.totals).toEqual({ beforeCount: 6, afterCount: 7, delta: 1, added: 4, removed: 3 });
    expect(diff.subnets.map((s) => s.netuid)).toEqual([1, 3, 7, 9]);
  });

  it("reports invalid snapshots as tool errors over MCP", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "sn0_metagraph_neuron_count_diff",
          arguments: { before: snapshot([[3, [0]], [3, [1]]]), after: { subnets: [] } },
        },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_metagraph_neuron_count_diff failed: before.subnets has duplicate netuid 3",
    });
  });
});
