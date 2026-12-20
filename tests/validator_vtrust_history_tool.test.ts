import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildValidatorVtrustHistoryTool,
  listValidatorVtrustHistoryToolDefinitions,
  summarizeValidatorVtrustHistory,
  VALIDATOR_VTRUST_HISTORY_TOOL,
  type ValidatorVtrustHistory,
  type VtrustSnapshot,
} from "../src/validator_vtrust_history_tool.js";

function snap(hotkey: string, block: number, vtrust: number): VtrustSnapshot {
  return { hotkey, block, vtrust };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 4096 };

function setup(snapshots: readonly VtrustSnapshot[], policy: GuardPolicy = openPolicy) {
  return buildValidatorVtrustHistoryTool({
    reader: { snapshots: () => snapshots },
    guard: new CallGuard(policy),
    now: () => 1_000,
  });
}

/** Two validators, deliberately shuffled: hk-b rises then falls, hk-a rises then holds. */
const SAMPLE: readonly VtrustSnapshot[] = [
  snap("hk-b", 200, 0.5),
  snap("hk-a", 100, 0.8),
  snap("hk-b", 100, 0.4),
  snap("hk-a", 300, 0.9),
  snap("hk-b", 300, 0.45),
  snap("hk-a", 200, 0.9),
];

describe("validator_vtrust_history tool definition", () => {
  it("is registered read-only under the hub netuid", () => {
    const { definition, handlers } = setup(SAMPLE);
    expect(VALIDATOR_VTRUST_HISTORY_TOOL).toBe("sn0_validator_vtrust_history");
    expect(definition).toMatchObject({
      subnetUid: 0,
      name: "validator_vtrust_history",
      qualifiedName: "sn0_validator_vtrust_history",
    });
    expect(definition.description).toMatch(/Never signs or submits extrinsics/);
    expect(Object.keys(handlers)).toEqual(["sn0_validator_vtrust_history"]);
    expect(listValidatorVtrustHistoryToolDefinitions()).toEqual([definition]);
  });

  it("publishes a closed JSON schema", () => {
    const schema = setup(SAMPLE).definition.inputSchema as {
      additionalProperties: boolean;
      properties: Record<string, { type: string; minimum?: number; maximum?: number }>;
    };
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual(["endBlock", "hotkey", "startBlock"]);
    expect(schema.properties.startBlock).toMatchObject({ type: "integer", minimum: 0, maximum: 0xffff_ffff });
    expect(schema.properties.hotkey).toMatchObject({ type: "string" });
  });
});

describe("summarizeValidatorVtrustHistory", () => {
  it("orders rows by hotkey then block with per-hotkey deltas", () => {
    const history = summarizeValidatorVtrustHistory(SAMPLE);
    expect(history).toMatchObject({ startBlock: null, endBlock: null, hotkey: null, rowCount: 6, hotkeyCount: 2 });
    expect(history.rows).toEqual([
      { hotkey: "hk-a", block: 100, vtrust: 0.8, delta: null, blocksSincePrevious: null, direction: "first" },
      { hotkey: "hk-a", block: 200, vtrust: 0.9, delta: 0.1, blocksSincePrevious: 100, direction: "up" },
      { hotkey: "hk-a", block: 300, vtrust: 0.9, delta: 0, blocksSincePrevious: 100, direction: "flat" },
      { hotkey: "hk-b", block: 100, vtrust: 0.4, delta: null, blocksSincePrevious: null, direction: "first" },
      { hotkey: "hk-b", block: 200, vtrust: 0.5, delta: 0.1, blocksSincePrevious: 100, direction: "up" },
      { hotkey: "hk-b", block: 300, vtrust: 0.45, delta: -0.05, blocksSincePrevious: 100, direction: "down" },
    ]);
  });

  it("aggregates each validator over the window", () => {
    const history = summarizeValidatorVtrustHistory(SAMPLE);
    expect(history.validators).toEqual([
      {
        hotkey: "hk-a",
        snapshotCount: 3,
        firstBlock: 100,
        lastBlock: 300,
        firstVtrust: 0.8,
        lastVtrust: 0.9,
        minVtrust: 0.8,
        maxVtrust: 0.9,
        netDelta: 0.1,
      },
      {
        hotkey: "hk-b",
        snapshotCount: 3,
        firstBlock: 100,
        lastBlock: 300,
        firstVtrust: 0.4,
        lastVtrust: 0.45,
        minVtrust: 0.4,
        maxVtrust: 0.5,
        netDelta: 0.05,
      },
    ]);
  });

  it("is independent of input order and does not mutate the input", () => {
    const input = [...SAMPLE];
    const snapshot = JSON.stringify(input);
    const forward = summarizeValidatorVtrustHistory(input);
    const reversed = summarizeValidatorVtrustHistory([...SAMPLE].reverse());
    expect(reversed).toEqual(forward);
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(JSON.parse(JSON.stringify(forward))).toEqual(forward);
  });

  it("filters by hotkey", () => {
    const history = summarizeValidatorVtrustHistory(SAMPLE, { hotkey: "hk-b" });
    expect(history.hotkey).toBe("hk-b");
    expect(history.rows.map((row) => row.hotkey)).toEqual(["hk-b", "hk-b", "hk-b"]);
    expect(history.validators.map((v) => v.hotkey)).toEqual(["hk-b"]);
  });

  it("applies inclusive block bounds before computing deltas", () => {
    const history = summarizeValidatorVtrustHistory(SAMPLE, { startBlock: 200, endBlock: 300 });
    expect(history).toMatchObject({ startBlock: 200, endBlock: 300, rowCount: 4 });
    expect(history.rows.filter((row) => row.delta === null).map((row) => [row.hotkey, row.block])).toEqual([
      ["hk-a", 200],
      ["hk-b", 200],
    ]);
    expect(history.validators.map((v) => [v.hotkey, v.netDelta])).toEqual([
      ["hk-a", 0],
      ["hk-b", -0.05],
    ]);
  });

  it("supports a single-sided bound", () => {
    expect(summarizeValidatorVtrustHistory(SAMPLE, { startBlock: 300 }).rowCount).toBe(2);
    expect(summarizeValidatorVtrustHistory(SAMPLE, { endBlock: 100 }).rowCount).toBe(2);
  });

  it("returns an empty history without snapshots or matches", () => {
    const empty = { startBlock: null, endBlock: null, hotkey: null, rowCount: 0, hotkeyCount: 0, rows: [], validators: [] };
    expect(summarizeValidatorVtrustHistory([])).toEqual(empty);
    expect(summarizeValidatorVtrustHistory(SAMPLE, { hotkey: "hk-missing" })).toMatchObject({ rowCount: 0, rows: [] });
    expect(summarizeValidatorVtrustHistory(SAMPLE, { startBlock: 400 })).toMatchObject({ rowCount: 0, validators: [] });
  });

  it("reports a single snapshot as a first row with zero net delta", () => {
    const history = summarizeValidatorVtrustHistory([snap("hk", 7, 0.25)]);
    expect(history.rows).toEqual([
      { hotkey: "hk", block: 7, vtrust: 0.25, delta: null, blocksSincePrevious: null, direction: "first" },
    ]);
    expect(history.validators[0]).toMatchObject({ snapshotCount: 1, netDelta: 0, minVtrust: 0.25, maxVtrust: 0.25 });
  });

  it("collapses identical duplicates and rejects conflicting ones", () => {
    const history = summarizeValidatorVtrustHistory([snap("hk", 1, 0.5), snap("hk", 1, 0.5), snap("hk", 2, 0.6)]);
    expect(history.rowCount).toBe(2);
    expect(() => summarizeValidatorVtrustHistory([snap("hk", 1, 0.5), snap("hk", 1, 0.6)])).toThrow(/conflicts/);
  });

  it("rounds vtrust and deltas to six decimals without floating-point noise", () => {
    const history = summarizeValidatorVtrustHistory([snap("hk", 1, 0.1), snap("hk", 2, 0.3), snap("hk", 3, 1 / 3)]);
    expect(history.rows.map((row) => row.delta)).toEqual([null, 0.2, 0.033333]);
    expect(history.rows[2].vtrust).toBe(0.333333);
  });

  it("treats a sub-rounding change as flat", () => {
    const history = summarizeValidatorVtrustHistory([snap("hk", 1, 0.5), snap("hk", 2, 0.5 + 1e-9)]);
    expect(history.rows[1]).toMatchObject({ delta: 0, direction: "flat" });
  });

  it("accepts the vtrust and block boundaries", () => {
    const history = summarizeValidatorVtrustHistory([snap("hk", 0, 0), snap("hk", 0xffff_ffff, 1)]);
    expect(history.rows[1]).toMatchObject({ delta: 1, blocksSincePrevious: 0xffff_ffff, direction: "up" });
  });

  it("rejects malformed snapshots", () => {
    const bad = (record: unknown) => summarizeValidatorVtrustHistory([record as VtrustSnapshot]);
    expect(() => bad(null)).toThrow(TypeError);
    expect(() => bad({ hotkey: "", block: 1, vtrust: 0.5 })).toThrow(TypeError);
    expect(() => bad({ hotkey: 7, block: 1, vtrust: 0.5 })).toThrow(TypeError);
    expect(() => bad({ hotkey: "hk", block: -1, vtrust: 0.5 })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", block: 1.5, vtrust: 0.5 })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", block: 2 ** 33, vtrust: 0.5 })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", block: 1, vtrust: 1.01 })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", block: 1, vtrust: -0.1 })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", block: 1, vtrust: Number.NaN })).toThrow(RangeError);
    expect(() => bad({ hotkey: "hk", block: 1, vtrust: "0.5" })).toThrow(RangeError);
    expect(() => summarizeValidatorVtrustHistory("nope" as unknown as VtrustSnapshot[])).toThrow(TypeError);
  });

  it("rejects malformed queries", () => {
    expect(() => summarizeValidatorVtrustHistory(SAMPLE, null as unknown as object)).toThrow(TypeError);
    expect(() => summarizeValidatorVtrustHistory(SAMPLE, { extra: 1 } as unknown as object)).toThrow(TypeError);
    expect(() => summarizeValidatorVtrustHistory(SAMPLE, { hotkey: "" })).toThrow(TypeError);
    expect(() => summarizeValidatorVtrustHistory(SAMPLE, { startBlock: -1 })).toThrow(RangeError);
    expect(() => summarizeValidatorVtrustHistory(SAMPLE, { endBlock: 1.5 })).toThrow(RangeError);
    expect(() => summarizeValidatorVtrustHistory(SAMPLE, { startBlock: 5, endBlock: 4 })).toThrow(RangeError);
  });
});

describe("validator_vtrust_history handler", () => {
  it("runs through handleMcpRequest and returns the summary as JSON text", () => {
    const { definition, handlers } = setup(SAMPLE);
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: VALIDATOR_VTRUST_HISTORY_TOOL, arguments: { hotkey: "hk-a", startBlock: 150 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const content = (response.result as { content: Array<{ type: string; text: string }> }).content;
    const history = JSON.parse(content[0].text) as ValidatorVtrustHistory;
    expect(history).toEqual(summarizeValidatorVtrustHistory(SAMPLE, { hotkey: "hk-a", startBlock: 150 }));
  });

  it("repeats the same answer and reads the injected snapshots once per call", () => {
    let reads = 0;
    const tool = buildValidatorVtrustHistoryTool({
      reader: {
        snapshots: () => {
          reads += 1;
          return SAMPLE;
        },
      },
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    const handler = tool.handlers[VALIDATOR_VTRUST_HISTORY_TOOL];
    expect(handler({})).toEqual(handler({}));
    expect(reads).toBe(2);
  });

  it("rejects mutating, unknown and invalid arguments", () => {
    const handler = setup(SAMPLE).handlers[VALIDATOR_VTRUST_HISTORY_TOOL];
    expect(() => handler({ submit: "x" })).toThrow(/read-only/);
    expect(() => handler({ mnemonic: "hunter2" })).toThrow(/read-only/);
    expect(() => handler({ unexpected: 1 })).toThrow(TypeError);
    expect(() => handler({ hotkey: 5 })).toThrow(TypeError);
    expect(() => handler({ startBlock: -1 })).toThrow(RangeError);
  });

  it("reports invalid windows and guard rejections as JSON-RPC tool errors", () => {
    const call = (policy: GuardPolicy, args: Record<string, unknown>) => {
      const { definition, handlers } = setup(SAMPLE, policy);
      return handleMcpRequest(
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: VALIDATOR_VTRUST_HISTORY_TOOL, arguments: args } },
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
    const limited = setup(SAMPLE, { ...openPolicy, maxCallsPerMinute: 1 }).handlers[VALIDATOR_VTRUST_HISTORY_TOOL];
    expect(() => limited({})).not.toThrow();
    expect(() => limited({})).toThrow(/guard rejected/);
    const small = setup(SAMPLE, { ...openPolicy, maxPayloadBytes: 4 }).handlers[VALIDATOR_VTRUST_HISTORY_TOOL];
    expect(() => small({ hotkey: "hk-a" })).toThrow(/guard rejected/);
  });
});
