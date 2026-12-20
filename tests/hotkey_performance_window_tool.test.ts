import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import {
  buildHotkeyPerformanceWindowTool,
  HOTKEY_PERFORMANCE_WINDOW_TOOL,
  listHotkeyPerformanceWindowToolDefinitions,
  summarizeHotkeyPerformanceWindow,
  type HotkeyPerformanceRecord,
  type HotkeyPerformanceWindowSummary,
  type PerformanceWindow,
} from "../src/hotkey_performance_window_tool.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";

function rec(hotkey: string, block: number, incentive: number, emission: number): HotkeyPerformanceRecord {
  return { hotkey, block, incentive, emission };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 4096 };

function setup(records: readonly HotkeyPerformanceRecord[], policy: GuardPolicy = openPolicy) {
  return buildHotkeyPerformanceWindowTool({
    reader: { records: () => records },
    guard: new CallGuard(policy),
    now: () => 1_000,
  });
}

/** Two hotkeys inside 100..200 plus records just outside the window on both sides. */
const SAMPLE: readonly HotkeyPerformanceRecord[] = [
  rec("hk-b", 150, 0.2, 1),
  rec("hk-a", 100, 0.1, 2),
  rec("hk-a", 200, 0.4, 4),
  rec("hk-a", 120, 0.3, 2),
  rec("hk-b", 99, 0.9, 50),
  rec("hk-c", 201, 0.5, 50),
];

const WINDOW: PerformanceWindow = { startBlock: 100, endBlock: 200 };

describe("hotkey_performance_window tool definition", () => {
  it("is registered under the hub netuid with a closed schema", () => {
    const { definition, handlers } = setup(SAMPLE);
    expect(HOTKEY_PERFORMANCE_WINDOW_TOOL).toBe("sn0_hotkey_performance_window");
    expect(definition).toMatchObject({
      subnetUid: 0,
      name: "hotkey_performance_window",
      qualifiedName: "sn0_hotkey_performance_window",
    });
    expect(definition.description).toMatch(/Never signs or submits extrinsics/);
    expect(definition.inputSchema).toMatchObject({
      type: "object",
      required: ["startBlock", "endBlock"],
      additionalProperties: false,
    });
    expect(Object.keys(handlers)).toEqual(["sn0_hotkey_performance_window"]);
    expect(listHotkeyPerformanceWindowToolDefinitions()).toEqual([definition]);
  });
});

describe("summarizeHotkeyPerformanceWindow", () => {
  it("summarises in-window records per hotkey, sorted by hotkey", () => {
    expect(summarizeHotkeyPerformanceWindow(SAMPLE, WINDOW)).toEqual({
      startBlock: 100,
      endBlock: 200,
      windowBlocks: 101,
      recordCount: 4,
      hotkeyCount: 2,
      totalEmission: 9,
      hotkeys: [
        {
          hotkey: "hk-a",
          sampleCount: 3,
          firstBlock: 100,
          lastBlock: 200,
          incentive: { min: 0.1, max: 0.4, mean: 0.266667, first: 0.1, latest: 0.4, delta: 0.3, trend: "rising" },
          emission: { total: 8, mean: 2.666667, share: 0.888889 },
        },
        {
          hotkey: "hk-b",
          sampleCount: 1,
          firstBlock: 150,
          lastBlock: 150,
          incentive: {
            min: 0.2,
            max: 0.2,
            mean: 0.2,
            first: 0.2,
            latest: 0.2,
            delta: 0,
            trend: "insufficient_data",
          },
          emission: { total: 1, mean: 1, share: 0.111111 },
        },
      ],
    } satisfies HotkeyPerformanceWindowSummary);
  });

  it("is independent of record order", () => {
    const reversed = [...SAMPLE].reverse();
    expect(summarizeHotkeyPerformanceWindow(reversed, WINDOW)).toEqual(summarizeHotkeyPerformanceWindow(SAMPLE, WINDOW));
  });

  it("classifies falling and flat trends", () => {
    const records = [rec("down", 1, 0.8, 0), rec("down", 2, 0.5, 0), rec("flat", 1, 0.3, 0), rec("flat", 2, 0.3, 0)];
    const summary = summarizeHotkeyPerformanceWindow(records, { startBlock: 0, endBlock: 10 });
    expect(summary.hotkeys.map((h) => [h.hotkey, h.incentive.trend, h.incentive.delta])).toEqual([
      ["down", "falling", -0.3],
      ["flat", "flat", 0],
    ]);
  });

  it("uses the block order, not the incentive extremes, for first and latest", () => {
    const records = [rec("hk", 3, 0.5, 0), rec("hk", 1, 0.6, 0), rec("hk", 2, 0.9, 0)];
    const [stats] = summarizeHotkeyPerformanceWindow(records, { startBlock: 0, endBlock: 3 }).hotkeys;
    expect(stats.incentive).toMatchObject({ first: 0.6, latest: 0.5, min: 0.5, max: 0.9, trend: "falling" });
  });

  it("includes records exactly on both window bounds", () => {
    const records = [rec("hk", 10, 0.1, 1), rec("hk", 20, 0.2, 1), rec("hk", 9, 0.3, 1), rec("hk", 21, 0.3, 1)];
    const summary = summarizeHotkeyPerformanceWindow(records, { startBlock: 10, endBlock: 20 });
    expect(summary.recordCount).toBe(2);
    expect(summary.hotkeys[0]).toMatchObject({ firstBlock: 10, lastBlock: 20 });
  });

  it("supports a single-block window", () => {
    const summary = summarizeHotkeyPerformanceWindow(SAMPLE, { startBlock: 150, endBlock: 150 });
    expect(summary.windowBlocks).toBe(1);
    expect(summary.hotkeys.map((h) => h.hotkey)).toEqual(["hk-b"]);
  });

  it("returns an empty summary without records in the window", () => {
    expect(summarizeHotkeyPerformanceWindow(SAMPLE, { startBlock: 0, endBlock: 50 })).toEqual({
      startBlock: 0,
      endBlock: 50,
      windowBlocks: 51,
      recordCount: 0,
      hotkeyCount: 0,
      totalEmission: 0,
      hotkeys: [],
    });
    expect(summarizeHotkeyPerformanceWindow([], WINDOW).hotkeys).toEqual([]);
  });

  it("reports a zero emission share when the window earned no emission", () => {
    const summary = summarizeHotkeyPerformanceWindow([rec("hk", 1, 0.5, 0)], { startBlock: 0, endBlock: 1 });
    expect(summary.hotkeys[0].emission).toEqual({ total: 0, mean: 0, share: 0 });
  });

  it("accepts the u32 block bounds", () => {
    const records = [rec("hk", 0, 0, 1), rec("hk", 0xffff_ffff, 1, 1)];
    const summary = summarizeHotkeyPerformanceWindow(records, { startBlock: 0, endBlock: 0xffff_ffff });
    expect(summary.windowBlocks).toBe(0x1_0000_0000);
    expect(summary.hotkeys[0].incentive.delta).toBe(1);
  });

  it("does not mutate the injected records", () => {
    const records = [...SAMPLE];
    const snapshot = JSON.stringify(records);
    summarizeHotkeyPerformanceWindow(records, WINDOW);
    expect(JSON.stringify(records)).toBe(snapshot);
  });

  it("rejects invalid windows", () => {
    expect(() => summarizeHotkeyPerformanceWindow(SAMPLE, { startBlock: 5, endBlock: 4 })).toThrow(RangeError);
    expect(() => summarizeHotkeyPerformanceWindow(SAMPLE, { startBlock: -1, endBlock: 4 })).toThrow(/startBlock/);
    expect(() => summarizeHotkeyPerformanceWindow(SAMPLE, { startBlock: 0, endBlock: 1.5 })).toThrow(/endBlock/);
    expect(() => summarizeHotkeyPerformanceWindow(SAMPLE, { startBlock: 0, endBlock: 0x1_0000_0000 })).toThrow(
      RangeError,
    );
    expect(() => summarizeHotkeyPerformanceWindow(SAMPLE, null as unknown as PerformanceWindow)).toThrow(TypeError);
  });

  it("rejects malformed records even outside the window", () => {
    const window = { startBlock: 0, endBlock: 1 };
    const bad = (record: unknown) => () =>
      summarizeHotkeyPerformanceWindow([record as HotkeyPerformanceRecord], window);
    expect(() => summarizeHotkeyPerformanceWindow("x" as unknown as HotkeyPerformanceRecord[], window)).toThrow(
      TypeError,
    );
    expect(bad(null)).toThrow(TypeError);
    expect(bad({ hotkey: "", block: 1, incentive: 0, emission: 0 })).toThrow(/hotkey/);
    expect(bad({ block: 1, incentive: 0, emission: 0 })).toThrow(/hotkey/);
    expect(bad({ hotkey: "hk", block: -1, incentive: 0, emission: 0 })).toThrow(/block/);
    expect(bad({ hotkey: "hk", block: 50, incentive: 1.5, emission: 0 })).toThrow(/incentive/);
    expect(bad({ hotkey: "hk", block: 50, incentive: Number.NaN, emission: 0 })).toThrow(/incentive/);
    expect(bad({ hotkey: "hk", block: 50, incentive: 0, emission: -1 })).toThrow(/emission/);
    expect(bad({ hotkey: "hk", block: 50, incentive: 0, emission: Number.POSITIVE_INFINITY })).toThrow(/emission/);
  });

  it("rejects duplicate records for one hotkey at one block", () => {
    const records = [rec("hk", 5, 0.1, 1), rec("other", 5, 0.1, 1), rec("hk", 5, 0.2, 1)];
    expect(() => summarizeHotkeyPerformanceWindow(records, WINDOW)).toThrow(/index 2 duplicates hotkey "hk" at block 5/);
  });
});

describe("hotkey_performance_window handler", () => {
  it("runs through handleMcpRequest and returns the summary as JSON text", () => {
    const { definition, handlers } = setup(SAMPLE);
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: HOTKEY_PERFORMANCE_WINDOW_TOOL, arguments: { startBlock: 100, endBlock: 200 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const content = (response.result as { content: Array<{ type: string; text: string }> }).content;
    expect(content).toHaveLength(1);
    expect(JSON.parse(content[0].text)).toEqual(summarizeHotkeyPerformanceWindow(SAMPLE, WINDOW));
  });

  it("refuses extrinsic-style arguments and unknown arguments", () => {
    const handler = setup(SAMPLE).handlers[HOTKEY_PERFORMANCE_WINDOW_TOOL];
    expect(() => handler({ startBlock: 0, endBlock: 1, submit: true })).toThrow(/refusing mutating\/extrinsic call/);
    expect(() => handler({ startBlock: 0, endBlock: 1, privateKey: "hunter2" })).toThrow(/read-only/);
    expect(() => handler({ startBlock: 0, endBlock: 1, hotkey: "hk-a" })).toThrow(/unknown argument "hotkey"/);
  });

  it("requires both window bounds", () => {
    const handler = setup(SAMPLE).handlers[HOTKEY_PERFORMANCE_WINDOW_TOOL];
    expect(() => handler({ startBlock: 0 })).toThrow(/endBlock/);
    expect(() => handler({ endBlock: 0 })).toThrow(/startBlock/);
    expect(() => handler({ startBlock: "0", endBlock: 1 })).toThrow(/startBlock/);
  });

  it("reports invalid windows and guard rejections as tool errors", () => {
    const { definition, handlers } = setup(SAMPLE, { ...openPolicy, allowedNetuids: [7] });
    const call = (id: number, args: Record<string, unknown>) =>
      handleMcpRequest(
        { jsonrpc: "2.0", id, method: "tools/call", params: { name: HOTKEY_PERFORMANCE_WINDOW_TOOL, arguments: args } },
        [definition],
        handlers,
      );
    const invalid = call(2, { startBlock: 9, endBlock: 0 });
    expect(invalid.error?.code).toBe(INTERNAL_ERROR);
    expect(invalid.error?.message).toMatch(/startBlock/);
    const rejected = call(3, { startBlock: 0, endBlock: 9 });
    expect(rejected.error?.code).toBe(INTERNAL_ERROR);
    expect(rejected.error?.message).toMatch(/guard rejected/);
  });

  it("checks the guard as a non-mutating hub call before reading records", () => {
    const requests: unknown[] = [];
    let reads = 0;
    const guard = {
      check: (request: unknown) => {
        requests.push(request);
        return { allowed: false, reason: "denied" };
      },
    } as unknown as CallGuard;
    const { handlers } = buildHotkeyPerformanceWindowTool({
      reader: {
        records: () => {
          reads += 1;
          return SAMPLE;
        },
      },
      guard,
      now: () => 42,
    });
    const args = { startBlock: 0, endBlock: 9 };
    expect(() => handlers[HOTKEY_PERFORMANCE_WINDOW_TOOL](args)).toThrow(/guard rejected call: denied/);
    expect(reads).toBe(0);
    expect(requests).toEqual([
      {
        toolName: "sn0_hotkey_performance_window",
        netuid: 0,
        mutatesState: false,
        payloadBytes: JSON.stringify(args).length,
        timestampMs: 42,
      },
    ]);
  });

  it("enforces the guard rate limit", () => {
    const handler = setup(SAMPLE, { ...openPolicy, maxCallsPerMinute: 1 }).handlers[HOTKEY_PERFORMANCE_WINDOW_TOOL];
    expect(() => handler({ startBlock: 0, endBlock: 5 })).not.toThrow();
    expect(() => handler({ startBlock: 0, endBlock: 5 })).toThrow(/guard rejected/);
  });
});
