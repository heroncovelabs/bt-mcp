import { describe, expect, it } from "vitest";
import {
  BLOCK_WINDOW_EVENT_QUERY_QUALIFIED_NAME,
  buildBlockWindowEventQueryTool,
  queryBlockWindowEvents,
  type SubtensorEvent,
  type SubtensorEventReader,
} from "../src/block_window_event_query_tool.js";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";

/** Deliberately unordered: the query sorts matches by block, then index. */
const EVENTS: readonly SubtensorEvent[] = [
  { block: 120, index: 1, kind: "StakeAdded", data: { netuid: 1 } },
  { block: 90, index: 0, kind: "StakeAdded" },
  { block: 100, index: 2, kind: "NeuronRegistered", data: { netuid: 3, uid: 7 } },
  { block: 110, index: 0, kind: "StakeAdded" },
  { block: 100, index: 0, kind: "StakeAdded" },
  { block: 120, index: 0, kind: "NeuronRegistered" },
  { block: 121, index: 0, kind: "StakeAdded" },
];

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}, events: SubtensorEventReader = { subtensorEvents: () => EVENTS }) {
  const tool = buildBlockWindowEventQueryTool({
    events,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[BLOCK_WINDOW_EVENT_QUERY_QUALIFIED_NAME] };
}

function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
  return handleMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: BLOCK_WINDOW_EVENT_QUERY_QUALIFIED_NAME, arguments: args },
    },
    [tool.definition],
    tool.handlers,
  );
}

describe("queryBlockWindowEvents", () => {
  it("returns events of one kind inside the inclusive window, sorted, with boundary counts", () => {
    expect(queryBlockWindowEvents(EVENTS, { fromBlock: 100, toBlock: 120, kind: "StakeAdded" })).toEqual({
      fromBlock: 100,
      toBlock: 120,
      kind: "StakeAdded",
      matchCount: 3,
      events: [
        { block: 100, index: 0, kind: "StakeAdded" },
        { block: 110, index: 0, kind: "StakeAdded" },
        { block: 120, index: 1, kind: "StakeAdded", data: { netuid: 1 } },
      ],
      boundaryCounts: { beforeWindow: 1, atFromBlock: 1, atToBlock: 1, afterWindow: 1 },
    });
  });

  it("matches every kind when kind is omitted, ordering same-block events by index", () => {
    const result = queryBlockWindowEvents(EVENTS, { fromBlock: 100, toBlock: 120 });
    expect(result.kind).toBeNull();
    expect(result.events.map((e) => [e.block, e.index, e.kind])).toEqual([
      [100, 0, "StakeAdded"],
      [100, 2, "NeuronRegistered"],
      [110, 0, "StakeAdded"],
      [120, 0, "NeuronRegistered"],
      [120, 1, "StakeAdded"],
    ]);
    expect(result.boundaryCounts).toEqual({ beforeWindow: 1, atFromBlock: 2, atToBlock: 2, afterWindow: 1 });
  });

  it("counts a single-block window at both boundaries", () => {
    const result = queryBlockWindowEvents(EVENTS, { fromBlock: 120, toBlock: 120 });
    expect(result.matchCount).toBe(2);
    expect(result.boundaryCounts).toEqual({ beforeWindow: 4, atFromBlock: 2, atToBlock: 2, afterWindow: 1 });
  });

  it("returns no matches for a window without events or an unknown kind", () => {
    expect(queryBlockWindowEvents(EVENTS, { fromBlock: 101, toBlock: 109 })).toEqual({
      fromBlock: 101,
      toBlock: 109,
      kind: null,
      matchCount: 0,
      events: [],
      boundaryCounts: { beforeWindow: 3, atFromBlock: 0, atToBlock: 0, afterWindow: 4 },
    });
    expect(queryBlockWindowEvents(EVENTS, { fromBlock: 0, toBlock: 1_000, kind: "Transfer" })).toMatchObject({
      matchCount: 0,
      boundaryCounts: { beforeWindow: 0, atFromBlock: 0, atToBlock: 0, afterWindow: 0 },
    });
  });

  it("handles an empty event list", () => {
    expect(queryBlockWindowEvents([], { fromBlock: 0, toBlock: 0 })).toMatchObject({ matchCount: 0, events: [] });
  });

  it("does not mutate its input", () => {
    const events = [...EVENTS];
    queryBlockWindowEvents(events, { fromBlock: 0, toBlock: 1_000 });
    expect(events).toEqual(EVENTS);
  });

  it.each([
    [{ fromBlock: -1, toBlock: 5 }, /fromBlock must be a non-negative integer/],
    [{ fromBlock: 1.5, toBlock: 5 }, /fromBlock must be a non-negative integer/],
    [{ fromBlock: 0, toBlock: Number.NaN }, /toBlock must be a non-negative integer/],
    [{ fromBlock: 6, toBlock: 5 }, /fromBlock 6 must not exceed toBlock 5/],
    [{ fromBlock: 0, toBlock: 5, kind: "" }, /kind must be a non-empty string/],
  ])("rejects invalid query %j", (query, error) => {
    expect(() => queryBlockWindowEvents(EVENTS, query)).toThrow(error);
  });

  it("rejects malformed events", () => {
    const query = { fromBlock: 0, toBlock: 10 };
    expect(() => queryBlockWindowEvents([{ block: -1, index: 0, kind: "A" }], query)).toThrow(
      /events\[0\]\.block/,
    );
    expect(() => queryBlockWindowEvents([{ block: 1, index: 0.5, kind: "A" }], query)).toThrow(
      /events\[0\]\.index/,
    );
    expect(() => queryBlockWindowEvents([{ block: 1, index: 0, kind: "" }], query)).toThrow(/events\[0\]\.kind/);
  });
});

describe("buildBlockWindowEventQueryTool", () => {
  it("registers sn0_block_window_event_query with a closed schema", () => {
    const { tool } = setup();
    expect(BLOCK_WINDOW_EVENT_QUERY_QUALIFIED_NAME).toBe("sn0_block_window_event_query");
    expect(tool.definition.qualifiedName).toBe("sn0_block_window_event_query");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.inputSchema).toMatchObject({
      type: "object",
      properties: {
        fromBlock: { type: "integer", minimum: 0 },
        toBlock: { type: "integer", minimum: 0 },
        kind: { type: "string", minLength: 1 },
      },
      required: ["fromBlock", "toBlock"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_block_window_event_query"]);
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const { tool } = setup();
    const args = { fromBlock: 100, toBlock: 120, kind: "NeuronRegistered" };
    const first = call(tool, args);
    const second = call(tool, args);
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toEqual(queryBlockWindowEvents(EVENTS, args));
  });

  it.each([
    [{ toBlock: 5 }, /fromBlock must be a non-negative integer/],
    [{ fromBlock: 0 }, /toBlock must be a non-negative integer/],
    [{ fromBlock: "0", toBlock: 5 }, /fromBlock must be a non-negative integer/],
    [{ fromBlock: 0, toBlock: 5, kind: 3 }, /kind must be a non-empty string/],
    [{ fromBlock: 0, toBlock: 5, submit: true }, /unknown argument "submit"; sn0_block_window_event_query is read-only/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(error);
  });

  it("reports handler failures as tool errors", () => {
    const { tool } = setup();
    expect(call(tool, { fromBlock: 9, toBlock: 1 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_block_window_event_query failed: fromBlock 9 must not exceed toBlock 1",
    });
  });

  it("checks the guard as a non-mutating call before reading events", () => {
    let reads = 0;
    const events: SubtensorEventReader = {
      subtensorEvents: () => {
        reads += 1;
        return EVENTS;
      },
    };
    const rejected = setup({ allowedNetuids: [] }, events);
    expect(() => rejected.handler({ fromBlock: 0, toBlock: 1 })).toThrow(
      /guard rejected call: netuid 0 is not in the allowed netuids/,
    );
    expect(reads).toBe(0);
    expect(setup({}, events).handler({ fromBlock: 0, toBlock: 1 })).toMatchObject({ matchCount: 0 });
    expect(reads).toBe(1);
  });

  it("enforces the guard rate limit", () => {
    const { handler } = setup({ maxCallsPerMinute: 1 });
    handler({ fromBlock: 0, toBlock: 1 });
    expect(() => handler({ fromBlock: 0, toBlock: 1 })).toThrow(/guard rejected call/);
  });
});
