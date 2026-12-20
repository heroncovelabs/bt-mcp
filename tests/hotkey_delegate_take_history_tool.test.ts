import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildHotkeyDelegateTakeHistoryTool,
  HOTKEY_DELEGATE_TAKE_HISTORY_TOOL,
  listHotkeyDelegateTakeHistoryToolDefinitions,
  summarizeTakeHistory,
  type DelegateTakeRecord,
  type HotkeyDelegateTakeHistory,
} from "../src/hotkey_delegate_take_history_tool.js";

function rec(hotkey: string, netuid: number, block: number, take: number): DelegateTakeRecord {
  return { hotkey, netuid, block, take };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 4096 };

function setup(records: readonly DelegateTakeRecord[], policy: GuardPolicy = openPolicy) {
  return buildHotkeyDelegateTakeHistoryTool({
    reader: { snapshots: () => records },
    guard: new CallGuard(policy),
    now: () => 1_000,
  });
}

/** Two hotkeys across two subnets, deliberately shuffled. */
const SAMPLE: readonly DelegateTakeRecord[] = [
  rec("hk-b", 1, 200, 0.2),
  rec("hk-a", 0, 100, 0.18),
  rec("hk-b", 1, 100, 0.15),
  rec("hk-a", 1, 100, 0.1),
  rec("hk-a", 0, 300, 0.2),
  rec("hk-b", 1, 300, 0.2),
  rec("hk-a", 0, 200, 0.18),
];

describe("hotkey_delegate_take_history tool definition", () => {
  it("is registered read-only under the hub netuid", () => {
    const { definition, handlers } = setup(SAMPLE);
    expect(HOTKEY_DELEGATE_TAKE_HISTORY_TOOL).toBe("sn0_hotkey_delegate_take_history");
    expect(definition).toMatchObject({
      subnetUid: 0,
      name: "hotkey_delegate_take_history",
      qualifiedName: "sn0_hotkey_delegate_take_history",
    });
    expect(definition.description).toMatch(/Never signs or submits extrinsics/);
    expect(Object.keys(handlers)).toEqual(["sn0_hotkey_delegate_take_history"]);
    expect(listHotkeyDelegateTakeHistoryToolDefinitions()).toEqual([definition]);
  });

  it("publishes a closed JSON schema", () => {
    const schema = setup(SAMPLE).definition.inputSchema as {
      additionalProperties: boolean;
      required?: string[];
      properties: Record<string, { type: string; minimum?: number; maximum?: number; default?: unknown }>;
    };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toBeUndefined();
    expect(Object.keys(schema.properties).sort()).toEqual(["endBlock", "hotkey", "netuid", "perSubnet", "startBlock"]);
    expect(schema.properties.startBlock).toMatchObject({ type: "integer", minimum: 0, maximum: 0xffff_ffff });
    expect(schema.properties.endBlock).toMatchObject({ type: "integer", minimum: 0, maximum: 0xffff_ffff });
    expect(schema.properties.netuid).toMatchObject({ type: "integer", minimum: 0, maximum: 65_535 });
    expect(schema.properties.hotkey).toMatchObject({ type: "string" });
    expect(schema.properties.perSubnet).toMatchObject({ type: "boolean", default: false });
  });
});

describe("summarizeTakeHistory", () => {
  it("orders rows by block, then netuid, then hotkey", () => {
    const history = summarizeTakeHistory(SAMPLE);
    expect(history).toMatchObject({
      hotkey: null,
      netuid: null,
      startBlock: null,
      endBlock: null,
      perSubnet: false,
      rowCount: 7,
    });
    expect(history.rows.map((row) => [row.block, row.netuid, row.hotkey])).toEqual([
      [100, 0, "hk-a"],
      [100, 1, "hk-a"],
      [100, 1, "hk-b"],
      [200, 0, "hk-a"],
      [200, 1, "hk-b"],
      [300, 0, "hk-a"],
      [300, 1, "hk-b"],
    ]);
  });

  it("computes deltas, directions and change flags per hotkey", () => {
    const history = summarizeTakeHistory(SAMPLE, { hotkey: "hk-a" });
    expect(history.rows).toEqual([
      { hotkey: "hk-a", netuid: 0, block: 100, take: 0.18, takeDelta: null, blocksSincePrevious: null, direction: "first", changed: false },
      { hotkey: "hk-a", netuid: 1, block: 100, take: 0.1, takeDelta: -0.08, blocksSincePrevious: 0, direction: "down", changed: true },
      { hotkey: "hk-a", netuid: 0, block: 200, take: 0.18, takeDelta: 0.08, blocksSincePrevious: 100, direction: "up", changed: true },
      { hotkey: "hk-a", netuid: 0, block: 300, take: 0.2, takeDelta: 0.02, blocksSincePrevious: 100, direction: "up", changed: true },
    ]);
  });

  it("treats an unchanged take as flat and not changed", () => {
    const history = summarizeTakeHistory([rec("hk", 0, 1, 0.1), rec("hk", 0, 2, 0.1)]);
    expect(history.rows[1]).toEqual({
      hotkey: "hk",
      netuid: 0,
      block: 2,
      take: 0.1,
      takeDelta: 0,
      blocksSincePrevious: 1,
      direction: "flat",
      changed: false,
    });
    expect(history.summary.changeCount).toBe(0);
  });

  it("aggregates the summary across the selected rows", () => {
    const history = summarizeTakeHistory(SAMPLE, { hotkey: "hk-a" });
    expect(history.summary).toEqual({
      snapshotCount: 4,
      firstBlock: 100,
      lastBlock: 300,
      subnetCount: 2,
      hotkeyCount: 1,
      changeCount: 3,
    });
  });

  it("compares only within the same subnet when perSubnet is true", () => {
    const history = summarizeTakeHistory(SAMPLE, { hotkey: "hk-a", perSubnet: true });
    expect(history.perSubnet).toBe(true);
    expect(history.rows.map((row) => [row.block, row.netuid, row.takeDelta, row.direction, row.changed])).toEqual([
      [100, 0, null, "first", false],
      [100, 1, null, "first", false],
      [200, 0, 0, "flat", false],
      [300, 0, 0.02, "up", true],
    ]);
  });

  it("tracks per-subnet history independently for each hotkey", () => {
    const history = summarizeTakeHistory(SAMPLE, { perSubnet: true });
    const hkA = history.rows.filter((row) => row.hotkey === "hk-a");
    const hkB = history.rows.filter((row) => row.hotkey === "hk-b");
    expect(hkA.map((row) => row.direction)).toEqual(["first", "first", "flat", "up"]);
    expect(hkB.map((row) => row.direction)).toEqual(["first", "up", "flat"]);
    expect(history.summary).toMatchObject({ snapshotCount: 7, hotkeyCount: 2, subnetCount: 2, changeCount: 2 });
  });

  it("is independent of input order and does not mutate the input", () => {
    const input = [...SAMPLE];
    const snapshot = JSON.stringify(input);
    const forward = summarizeTakeHistory(input);
    const reversed = summarizeTakeHistory([...SAMPLE].reverse());
    expect(reversed).toEqual(forward);
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(JSON.parse(JSON.stringify(forward))).toEqual(forward);
  });

  it("filters by hotkey, netuid and inclusive block bounds", () => {
    expect(summarizeTakeHistory(SAMPLE, { netuid: 1 }).rows.map((r) => r.hotkey)).toEqual(["hk-a", "hk-b", "hk-b", "hk-b"]);
    expect(summarizeTakeHistory(SAMPLE, { hotkey: "hk-b", netuid: 0 }).rowCount).toBe(0);
    const windowed = summarizeTakeHistory(SAMPLE, { hotkey: "hk-b", startBlock: 200, endBlock: 300 });
    expect(windowed.rows.map((row) => [row.block, row.takeDelta, row.direction])).toEqual([
      [200, null, "first"],
      [300, 0, "flat"],
    ]);
    expect(windowed.summary).toMatchObject({ firstBlock: 200, lastBlock: 300, snapshotCount: 2 });
  });

  it("supports single-sided block bounds", () => {
    expect(summarizeTakeHistory(SAMPLE, { startBlock: 300 }).rowCount).toBe(2);
    expect(summarizeTakeHistory(SAMPLE, { endBlock: 100 }).rowCount).toBe(3);
  });

  it("returns an empty history without records or matches", () => {
    expect(summarizeTakeHistory([])).toEqual({
      hotkey: null,
      netuid: null,
      startBlock: null,
      endBlock: null,
      perSubnet: false,
      rowCount: 0,
      summary: { snapshotCount: 0, firstBlock: null, lastBlock: null, subnetCount: 0, hotkeyCount: 0, changeCount: 0 },
      rows: [],
    });
    expect(summarizeTakeHistory(SAMPLE, { hotkey: "hk-missing" })).toMatchObject({
      rowCount: 0,
      rows: [],
      summary: { firstBlock: null, lastBlock: null },
    });
    expect(summarizeTakeHistory(SAMPLE, { startBlock: 400 }).rows).toEqual([]);
    expect(summarizeTakeHistory(SAMPLE, { netuid: 65_535 }).rowCount).toBe(0);
  });

  it("reports a single record as a first row without change", () => {
    const history = summarizeTakeHistory([rec("hk", 3, 7, 0.25)]);
    expect(history.rows).toEqual([
      {
        hotkey: "hk",
        netuid: 3,
        block: 7,
        take: 0.25,
        takeDelta: null,
        blocksSincePrevious: null,
        direction: "first",
        changed: false,
      },
    ]);
    expect(history.summary).toMatchObject({ snapshotCount: 1, firstBlock: 7, lastBlock: 7, changeCount: 0 });
  });

  it("collapses identical duplicates and rejects conflicting ones", () => {
    const history = summarizeTakeHistory([
      rec("hk", 0, 1, 0.1),
      rec("hk", 0, 1, 0.1),
      rec("hk", 0, 2, 0.2),
    ]);
    expect(history.rowCount).toBe(2);
    expect(() => summarizeTakeHistory([rec("hk", 0, 1, 0.1), rec("hk", 0, 1, 0.2)])).toThrow(/conflicts/);
  });

  it("keeps records of one hotkey at one block on different subnets apart", () => {
    const history = summarizeTakeHistory([rec("hk", 0, 1, 0.1), rec("hk", 1, 1, 0.2)]);
    expect(history.rowCount).toBe(2);
    expect(history.summary).toMatchObject({ subnetCount: 2, changeCount: 1 });
  });

  it("rounds takes and deltas to six decimals without floating-point noise", () => {
    const history = summarizeTakeHistory([rec("hk", 0, 1, 0.1), rec("hk", 0, 2, 0.3), rec("hk", 0, 3, 1 / 3)]);
    expect(history.rows.map((row) => row.take)).toEqual([0.1, 0.3, 0.333333]);
    expect(history.rows.map((row) => row.takeDelta)).toEqual([null, 0.2, 0.033333]);
    expect(history.rows[2].direction).toBe("up");
    expect(history.rows[2].changed).toBe(true);
  });

  it("treats a sub-rounding change as flat", () => {
    const history = summarizeTakeHistory([rec("hk", 0, 1, 0.5), rec("hk", 0, 2, 0.5 + 1e-9)]);
    expect(history.rows[1]).toMatchObject({ takeDelta: 0, direction: "flat", changed: false });
    expect(history.summary.changeCount).toBe(0);
  });

  it("never emits negative zero", () => {
    const history = summarizeTakeHistory([rec("hk", 0, 1, 0), rec("hk", 0, 2, 0)]);
    expect(Object.is(history.rows[1].takeDelta, 0)).toBe(true);
  });

  it("accepts the take, netuid and block boundaries", () => {
    const history = summarizeTakeHistory([
      rec("hk", 0, 0, 0),
      rec("hk", 65_535, 0xffff_ffff, 1),
    ]);
    expect(history.rows[0]).toMatchObject({ netuid: 0, block: 0, take: 0, direction: "first" });
    expect(history.rows[1]).toMatchObject({
      netuid: 65_535,
      block: 0xffff_ffff,
      take: 1,
      takeDelta: 1,
      blocksSincePrevious: 0xffff_ffff,
      direction: "up",
      changed: true,
    });
  });

  it("rejects malformed records", () => {
    const bad = (record: unknown) => summarizeTakeHistory([record as DelegateTakeRecord]);
    expect(() => bad(null)).toThrow(TypeError);
    expect(() => bad({ hotkey: "", netuid: 0, block: 1, take: 0.5 })).toThrow(TypeError);
    expect(() => bad({ hotkey: 7, netuid: 0, block: 1, take: 0.5 })).toThrow(TypeError);
    expect(() => bad({ hotkey: "hk", netuid: -1, block: 1, take: 0.5 })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", netuid: 1.5, block: 1, take: 0.5 })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", netuid: 65_536, block: 1, take: 0.5 })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", netuid: 0, block: -1, take: 0.5 })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", netuid: 0, block: 1.5, take: 0.5 })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", netuid: 0, block: 2 ** 33, take: 0.5 })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", netuid: 0, block: 1, take: 1.01 })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", netuid: 0, block: 1, take: -0.1 })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", netuid: 0, block: 1, take: Number.NaN })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", netuid: 0, block: 1, take: "0.5" })).toThrow(RangeError);
    expect(() => summarizeTakeHistory("nope" as unknown as DelegateTakeRecord[])).toThrow(TypeError);
  });

  it("rejects malformed queries", () => {
    expect(() => summarizeTakeHistory(SAMPLE, null as unknown as object)).toThrow(TypeError);
    expect(() => summarizeTakeHistory(SAMPLE, { extra: 1 } as unknown as object)).toThrow(TypeError);
    expect(() => summarizeTakeHistory(SAMPLE, { hotkey: "" })).toThrow(TypeError);
    expect(() => summarizeTakeHistory(SAMPLE, { netuid: -1 })).toThrow(RangeError);
    expect(() => summarizeTakeHistory(SAMPLE, { netuid: 65_536 })).toThrow(RangeError);
    expect(() => summarizeTakeHistory(SAMPLE, { startBlock: -1 })).toThrow(RangeError);
    expect(() => summarizeTakeHistory(SAMPLE, { endBlock: 1.5 })).toThrow(RangeError);
    expect(() => summarizeTakeHistory(SAMPLE, { startBlock: 5, endBlock: 4 })).toThrow(RangeError);
    expect(() => summarizeTakeHistory(SAMPLE, { perSubnet: "yes" as unknown as boolean })).toThrow(TypeError);
  });
});

describe("hotkey_delegate_take_history handler", () => {
  it("runs through handleMcpRequest and returns the summary as JSON text", () => {
    const { definition, handlers } = setup(SAMPLE);
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: HOTKEY_DELEGATE_TAKE_HISTORY_TOOL,
          arguments: { hotkey: "hk-b", startBlock: 150, perSubnet: true },
        },
      },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const content = (response.result as { content: Array<{ type: string; text: string }> }).content;
    const history = JSON.parse(content[0].text) as HotkeyDelegateTakeHistory;
    expect(history).toEqual(summarizeTakeHistory(SAMPLE, { hotkey: "hk-b", startBlock: 150, perSubnet: true }));
  });

  it("defaults to the full history without query arguments", () => {
    const handler = setup(SAMPLE).handlers[HOTKEY_DELEGATE_TAKE_HISTORY_TOOL];
    expect(handler({})).toEqual(summarizeTakeHistory(SAMPLE));
  });

  it("repeats the same answer and reads the injected snapshots once per call", () => {
    let reads = 0;
    const tool = buildHotkeyDelegateTakeHistoryTool({
      reader: {
        snapshots: () => {
          reads += 1;
          return SAMPLE;
        },
      },
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    const handler = tool.handlers[HOTKEY_DELEGATE_TAKE_HISTORY_TOOL];
    expect(handler({})).toEqual(handler({}));
    expect(reads).toBe(2);
  });

  it("rejects mutating, unknown and invalid arguments", () => {
    const handler = setup(SAMPLE).handlers[HOTKEY_DELEGATE_TAKE_HISTORY_TOOL];
    expect(() => handler({ submit: "x" })).toThrow(/read-only/);
    expect(() => handler({ mnemonic: "hunter2" })).toThrow(/read-only/);
    expect(() => handler({ setDelegateTake: 0.1 })).toThrow(/read-only/);
    expect(() => handler({ unexpected: 1 })).toThrow(TypeError);
    expect(() => handler({ hotkey: 5 })).toThrow(TypeError);
    expect(() => handler({ netuid: -1 })).toThrow(RangeError);
    expect(() => handler({ startBlock: -1 })).toThrow(RangeError);
    expect(() => handler({ perSubnet: 1 })).toThrow(TypeError);
  });

  it("does not read snapshots or spend guard budget on rejected arguments", () => {
    let reads = 0;
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 1 });
    const tool = buildHotkeyDelegateTakeHistoryTool({
      reader: {
        snapshots: () => {
          reads += 1;
          return SAMPLE;
        },
      },
      guard,
      now: () => 0,
    });
    const handler = tool.handlers[HOTKEY_DELEGATE_TAKE_HISTORY_TOOL];
    expect(() => handler({ submit: "x" })).toThrow(/read-only/);
    expect(() => handler({ hotkey: "" })).toThrow(TypeError);
    expect(reads).toBe(0);
    expect(() => handler({})).not.toThrow();
    expect(reads).toBe(1);
  });

  it("reports invalid windows and guard rejections as JSON-RPC tool errors", () => {
    const call = (policy: GuardPolicy, args: Record<string, unknown>) => {
      const { definition, handlers } = setup(SAMPLE, policy);
      return handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: HOTKEY_DELEGATE_TAKE_HISTORY_TOOL, arguments: args },
        },
        [definition],
        handlers,
      );
    };
    const window = call(openPolicy, { startBlock: 9, endBlock: 0 });
    expect(window.error?.code).toBe(INTERNAL_ERROR);
    expect(window.error?.message).toMatch(/startBlock/);
    const guarded = call({ ...openPolicy, allowedNetuids: [7] }, {});
    expect(guarded.error?.code).toBe(INTERNAL_ERROR);
    expect(guarded.error?.message).toMatch(/guard rejected/);
  });

  it("enforces the guard rate and payload limits", () => {
    const limited = setup(SAMPLE, { ...openPolicy, maxCallsPerMinute: 1 }).handlers[HOTKEY_DELEGATE_TAKE_HISTORY_TOOL];
    expect(() => limited({})).not.toThrow();
    expect(() => limited({})).toThrow(/guard rejected/);
    const small = setup(SAMPLE, { ...openPolicy, maxPayloadBytes: 4 }).handlers[HOTKEY_DELEGATE_TAKE_HISTORY_TOOL];
    expect(() => small({ hotkey: "hk-a" })).toThrow(/guard rejected/);
  });
});
