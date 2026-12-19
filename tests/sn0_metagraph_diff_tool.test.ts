import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  DEFAULT_TOP_MOVERS,
  METAGRAPH_DIFF_QUALIFIED_NAME,
  buildMetagraphDiffTool,
  diffMetagraphs,
  parseMetagraphSnapshot,
  parseTopMovers,
  type MetagraphNeuron,
  type MetagraphSnapshot,
} from "../src/sn0_metagraph_diff_tool.js";

function neuron(uid: number, hotkey: string, stake = 100, incentive = 0.25): MetagraphNeuron {
  return { uid, hotkey, stake, incentive };
}

const BEFORE: MetagraphSnapshot = {
  neurons: [neuron(0, "hk-a", 1_000, 0.5), neuron(1, "hk-b", 200, 0.25), neuron(2, "hk-c", 50, 0.125), neuron(3, "hk-d")],
};

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 4096 };

function setup(policy: Partial<GuardPolicy> = {}) {
  const tool = buildMetagraphDiffTool({ guard: new CallGuard({ ...openPolicy, ...policy }), now: () => 0 });
  return tool.handlers[METAGRAPH_DIFF_QUALIFIED_NAME];
}

describe("diffMetagraphs", () => {
  it("reports no changes for identical snapshots", () => {
    expect(diffMetagraphs(BEFORE, { neurons: [...BEFORE.neurons] })).toEqual({
      registered: [],
      deregistered: [],
      hotkeyReplacements: [],
      topStakeMovers: [],
      topIncentiveMovers: [],
      summary: "No metagraph changes",
    });
  });

  it("handles empty snapshots", () => {
    expect(diffMetagraphs({ neurons: [] }, { neurons: [] }).summary).toBe("No metagraph changes");
    const result = diffMetagraphs({ neurons: [] }, { neurons: [neuron(4, "hk-x"), neuron(1, "hk-y")] });
    expect(result.registered).toEqual([
      { uid: 1, hotkey: "hk-y" },
      { uid: 4, hotkey: "hk-x" },
    ]);
    expect(diffMetagraphs(BEFORE, { neurons: [] }).deregistered.map((n) => n.uid)).toEqual([0, 1, 2, 3]);
  });

  it("reports registrations, deregistrations and hotkey replacements in uid order", () => {
    const after: MetagraphSnapshot = {
      neurons: [neuron(7, "hk-new2"), neuron(2, "hk-c", 50, 0.125), neuron(5, "hk-new1"), neuron(0, "hk-a", 1_000, 0.5), neuron(1, "hk-z", 0, 0)],
    };
    const result = diffMetagraphs(BEFORE, after);
    expect(result.registered).toEqual([
      { uid: 5, hotkey: "hk-new1" },
      { uid: 7, hotkey: "hk-new2" },
    ]);
    expect(result.deregistered).toEqual([{ uid: 3, hotkey: "hk-d" }]);
    expect(result.hotkeyReplacements).toEqual([{ uid: 1, beforeHotkey: "hk-b", afterHotkey: "hk-z" }]);
    expect(result.topStakeMovers).toEqual([]);
    expect(result.topIncentiveMovers).toEqual([]);
    expect(result.summary).toBe(
      "2 registered, 1 deregistered, 1 hotkey replacement, 0 top stake movers, 0 top incentive movers",
    );
  });

  it("ranks stake and incentive movers by absolute delta with uid tie-breaks", () => {
    const after: MetagraphSnapshot = {
      neurons: [
        neuron(0, "hk-a", 900, 0.25),
        neuron(1, "hk-b", 300, 0.5),
        neuron(2, "hk-c", 150, 0),
        neuron(3, "hk-d", 100, 0.25),
      ],
    };
    const result = diffMetagraphs(BEFORE, after);
    expect(result.topStakeMovers).toEqual([
      { uid: 0, hotkey: "hk-a", before: 1_000, after: 900, delta: -100 },
      { uid: 1, hotkey: "hk-b", before: 200, after: 300, delta: 100 },
      { uid: 2, hotkey: "hk-c", before: 50, after: 150, delta: 100 },
    ]);
    expect(result.topIncentiveMovers).toEqual([
      { uid: 0, hotkey: "hk-a", before: 0.5, after: 0.25, delta: -0.25 },
      { uid: 1, hotkey: "hk-b", before: 0.25, after: 0.5, delta: 0.25 },
      { uid: 2, hotkey: "hk-c", before: 0.125, after: 0, delta: -0.125 },
    ]);
    expect(result.summary).toBe(
      "0 registered, 0 deregistered, 0 hotkey replacements, 3 top stake movers, 3 top incentive movers",
    );
  });

  it("limits movers to top and defaults to DEFAULT_TOP_MOVERS", () => {
    const many = (bump: number): MetagraphSnapshot => ({
      neurons: Array.from({ length: 10 }, (_, uid) => neuron(uid, `hk-${uid}`, 100 + bump * uid, 0)),
    });
    const defaults = diffMetagraphs(many(0), many(1));
    expect(defaults.topStakeMovers.map((m) => m.uid)).toEqual([9, 8, 7, 6, 5]);
    expect(defaults.topStakeMovers).toHaveLength(DEFAULT_TOP_MOVERS);
    expect(diffMetagraphs(many(0), many(1), { top: 2 }).topStakeMovers.map((m) => m.uid)).toEqual([9, 8]);
    const none = diffMetagraphs(many(0), many(1), { top: 0 });
    expect(none.topStakeMovers).toEqual([]);
    expect(none.summary).toBe("No metagraph changes");
  });

  it("excludes replaced hotkeys from movers", () => {
    const result = diffMetagraphs(
      { neurons: [neuron(0, "hk-old", 10, 0)] },
      { neurons: [neuron(0, "hk-new", 5_000, 1)] },
    );
    expect(result.hotkeyReplacements).toEqual([{ uid: 0, beforeHotkey: "hk-old", afterHotkey: "hk-new" }]);
    expect(result.topStakeMovers).toEqual([]);
    expect(result.topIncentiveMovers).toEqual([]);
  });

  it("treats a hotkey moving to a different uid as a deregistration plus registration", () => {
    const result = diffMetagraphs({ neurons: [neuron(0, "hk-a")] }, { neurons: [neuron(9, "hk-a")] });
    expect(result.registered).toEqual([{ uid: 9, hotkey: "hk-a" }]);
    expect(result.deregistered).toEqual([{ uid: 0, hotkey: "hk-a" }]);
    expect(result.hotkeyReplacements).toEqual([]);
  });

  it("is deterministic regardless of neuron order and does not mutate inputs", () => {
    const after: MetagraphSnapshot = {
      neurons: [neuron(3, "hk-d", 400), neuron(6, "hk-n"), neuron(1, "hk-q"), neuron(0, "hk-a", 1_100, 0.5)],
    };
    const reversed: MetagraphSnapshot = { neurons: [...after.neurons].reverse() };
    const snapshotBefore = JSON.stringify(BEFORE);
    const snapshotAfter = JSON.stringify(after);
    const first = diffMetagraphs(BEFORE, after);
    expect(JSON.stringify(diffMetagraphs({ neurons: [...BEFORE.neurons].reverse() }, reversed))).toBe(
      JSON.stringify(first),
    );
    expect(diffMetagraphs(BEFORE, after)).toEqual(first);
    expect(JSON.stringify(BEFORE)).toBe(snapshotBefore);
    expect(JSON.stringify(after)).toBe(snapshotAfter);
  });
});

describe("parseMetagraphSnapshot", () => {
  it("accepts valid and empty snapshots", () => {
    expect(parseMetagraphSnapshot({ neurons: BEFORE.neurons }, "before")).toEqual(BEFORE);
    expect(parseMetagraphSnapshot({ neurons: [] }, "before")).toEqual({ neurons: [] });
  });

  it("rejects non-object snapshots and missing neurons", () => {
    for (const value of [undefined, null, 5, "x", [1]]) {
      expect(() => parseMetagraphSnapshot(value, "before")).toThrow("before must be an object");
    }
    expect(() => parseMetagraphSnapshot({}, "after")).toThrow("after.neurons must be an array");
    expect(() => parseMetagraphSnapshot({ neurons: [], block: 1 }, "after")).toThrow(
      'after has unknown field "block"',
    );
  });

  it("rejects malformed neurons", () => {
    const bad = (patch: Record<string, unknown>) => () =>
      parseMetagraphSnapshot({ neurons: [{ ...neuron(0, "hk-a"), ...patch }] }, "before");
    expect(() => parseMetagraphSnapshot({ neurons: [null] }, "before")).toThrow("before.neurons[0] must be an object");
    expect(bad({ trust: 1 })).toThrow('before.neurons[0] has unknown field "trust"');
    for (const uid of [-1, 65_536, 1.5, "0"]) {
      expect(bad({ uid })).toThrow("before.neurons[0].uid must be an integer between 0 and 65535");
    }
    for (const hotkey of ["", 7, null]) {
      expect(bad({ hotkey })).toThrow("before.neurons[0].hotkey must be a non-empty string");
    }
    for (const stake of [-1, Number.POSITIVE_INFINITY, Number.NaN, "1"]) {
      expect(bad({ stake })).toThrow("before.neurons[0].stake must be a finite number >= 0");
    }
    for (const incentive of [-0.1, 1.5, Number.NaN, undefined]) {
      expect(bad({ incentive })).toThrow("before.neurons[0].incentive must be a number between 0 and 1");
    }
  });

  it("rejects duplicate uids", () => {
    expect(() => parseMetagraphSnapshot({ neurons: [neuron(2, "hk-a"), neuron(2, "hk-b")] }, "after")).toThrow(
      "after.neurons has duplicate uid 2",
    );
  });
});

describe("parseTopMovers", () => {
  it("defaults and validates the limit", () => {
    expect(parseTopMovers(undefined)).toBe(DEFAULT_TOP_MOVERS);
    expect(parseTopMovers(0)).toBe(0);
    expect(parseTopMovers(65_536)).toBe(65_536);
    for (const top of [-1, 1.5, 65_537, "3", null]) {
      expect(() => parseTopMovers(top)).toThrow("top must be an integer between 0 and 65536");
    }
  });
});

describe("buildMetagraphDiffTool", () => {
  it("registers sn0_metagraph_diff with a closed schema and one handler", () => {
    const { definition, handlers } = buildMetagraphDiffTool({ guard: new CallGuard(openPolicy), now: () => 0 });
    expect(METAGRAPH_DIFF_QUALIFIED_NAME).toBe("sn0_metagraph_diff");
    expect(definition.qualifiedName).toBe("sn0_metagraph_diff");
    expect(definition.subnetUid).toBe(0);
    expect(definition.inputSchema).toMatchObject({
      type: "object",
      required: ["before", "after"],
      additionalProperties: false,
      properties: {
        before: { type: "object", additionalProperties: false },
        after: { type: "object", additionalProperties: false },
        top: { type: "integer" },
      },
    });
    expect(Object.keys(handlers)).toEqual(["sn0_metagraph_diff"]);
  });

  it("returns the same diff as diffMetagraphs", () => {
    const after = { neurons: [neuron(0, "hk-a", 10, 0.5), neuron(8, "hk-x")] };
    expect(setup()({ before: BEFORE, after, top: 1 })).toEqual(diffMetagraphs(BEFORE, after, { top: 1 }));
    expect(setup()({ before: BEFORE, after })).toEqual(diffMetagraphs(BEFORE, after));
  });

  it("rejects unknown arguments as read-only and invalid input", () => {
    const handler = setup();
    expect(() => handler({ before: { neurons: [] }, after: { neurons: [] }, apply: true })).toThrow(
      'unknown argument "apply"; sn0_metagraph_diff is read-only',
    );
    expect(() => handler({ before: { neurons: [] } })).toThrow("after must be an object");
    expect(() => handler({ before: { neurons: [] }, after: { neurons: [] }, top: -1 })).toThrow("top must be");
  });

  it("passes calls through the guard as non-mutating hub calls", () => {
    const empty = { before: { neurons: [] }, after: { neurons: [] } };
    expect(() => setup({ allowedNetuids: [76] })(empty)).toThrow(
      "guard rejected call: netuid 0 is not in the allowed netuids",
    );
    expect(() => setup({ maxPayloadBytes: 10 })(empty)).toThrow("payload");
    const limited = setup({ maxCallsPerMinute: 1 });
    limited(empty);
    expect(() => limited(empty)).toThrow("rate limit");
  });

  it("plugs into handleMcpRequest as a JSON text response", () => {
    const { definition, handlers } = buildMetagraphDiffTool({ guard: new CallGuard(openPolicy), now: () => 0 });
    const ok = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "sn0_metagraph_diff",
          arguments: { before: { neurons: [] }, after: { neurons: [neuron(3, "hk-n")] } },
        },
      },
      [definition],
      handlers,
    );
    const result = ok.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      registered: [{ uid: 3, hotkey: "hk-n" }],
      summary: "1 registered, 0 deregistered, 0 hotkey replacements, 0 top stake movers, 0 top incentive movers",
    });

    const bad = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_metagraph_diff", arguments: { before: { neurons: [] }, after: { neurons: [] }, sign: true } },
      },
      [definition],
      handlers,
    );
    expect(bad.error).toEqual({
      code: INTERNAL_ERROR,
      message: 'Tool sn0_metagraph_diff failed: unknown argument "sign"; sn0_metagraph_diff is read-only',
    });
  });
});
