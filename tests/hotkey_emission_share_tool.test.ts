import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildHotkeyEmissionShareTool,
  computeHotkeyEmissionShare,
  HOTKEY_EMISSION_SHARE_QUALIFIED_NAME,
  HOTKEY_EMISSION_SHARE_TOOL_NAME,
  hotkeyEmissionShareToolDefinition,
  type HotkeyEmissionRecord,
} from "../src/hotkey_emission_share_tool.js";

const RECORDS: HotkeyEmissionRecord[] = [
  { uid: 3, hotkey: "5Alpha", emission: 10 },
  { uid: 1, hotkey: "5Alpha", emission: 30 },
  { uid: 2, hotkey: "5Beta", emission: 60 },
];

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 4096 };

function setup(policy: Partial<GuardPolicy> = {}, guard?: CallGuard) {
  return buildHotkeyEmissionShareTool({
    guard: guard ?? new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
}

function handler(policy: Partial<GuardPolicy> = {}) {
  return setup(policy).handlers[HOTKEY_EMISSION_SHARE_QUALIFIED_NAME];
}

describe("hotkeyEmissionShareToolDefinition", () => {
  it("registers sn0_hotkey_emission_share under the hub netuid", () => {
    const def = hotkeyEmissionShareToolDefinition();
    expect(HOTKEY_EMISSION_SHARE_TOOL_NAME).toBe("hotkey_emission_share");
    expect(HOTKEY_EMISSION_SHARE_QUALIFIED_NAME).toBe("sn0_hotkey_emission_share");
    expect(def.qualifiedName).toBe("sn0_hotkey_emission_share");
    expect(def.subnetUid).toBe(0);
    expect(def.name).toBe("hotkey_emission_share");
    expect(def.description).toContain("Read-only");
  });

  it("describes a closed records schema of uid, hotkey and emission triples", () => {
    const schema = hotkeyEmissionShareToolDefinition().inputSchema as {
      type: string;
      properties: Record<string, unknown>;
      required: string[];
      additionalProperties: boolean;
    };
    expect(schema.type).toBe("object");
    expect(schema.required).toEqual(["records"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.records).toMatchObject({
      type: "array",
      items: {
        type: "object",
        properties: {
          uid: { type: "integer", minimum: 0, maximum: 65_535 },
          hotkey: { type: "string", minLength: 1 },
          emission: { type: "number", minimum: 0 },
        },
        required: ["uid", "hotkey", "emission"],
        additionalProperties: false,
      },
    });
  });

  it("returns an equal definition on every call", () => {
    expect(hotkeyEmissionShareToolDefinition()).toEqual(hotkeyEmissionShareToolDefinition());
  });
});

describe("computeHotkeyEmissionShare", () => {
  it("pools emission per hotkey and lists them by share descending", () => {
    expect(computeHotkeyEmissionShare(RECORDS)).toEqual({
      totalEmission: 100,
      uidCount: 3,
      hotkeyCount: 2,
      shares: [
        { hotkey: "5Beta", emission: 60, emissionShare: 0.6, uids: [2] },
        { hotkey: "5Alpha", emission: 40, emissionShare: 0.4, uids: [1, 3] },
      ],
      summary:
        "Computed emission shares for 2 hotkeys across 3 uids: top hotkey 5Beta at share 0.6 " +
        "(emission 60); total emission 100",
    });
  });

  it("is independent of the input order", () => {
    const expected = computeHotkeyEmissionShare(RECORDS);
    expect(computeHotkeyEmissionShare([...RECORDS].reverse())).toEqual(expected);
    expect(computeHotkeyEmissionShare([RECORDS[1], RECORDS[2], RECORDS[0]])).toEqual(expected);
  });

  it("does not mutate the input records", () => {
    const snapshot = structuredClone(RECORDS);
    const result = computeHotkeyEmissionShare(RECORDS);
    expect(RECORDS).toEqual(snapshot);
    result.shares[0].uids.push(99);
    result.shares[0].emission = 999;
    expect(RECORDS).toEqual(snapshot);
  });

  it("breaks share ties by hotkey ascending", () => {
    const result = computeHotkeyEmissionShare([
      { uid: 4, hotkey: "c", emission: 5 },
      { uid: 1, hotkey: "a", emission: 5 },
      { uid: 2, hotkey: "b", emission: 5 },
      { uid: 3, hotkey: "d", emission: 15 },
    ]);
    expect(result.shares.map((s) => s.hotkey)).toEqual(["d", "a", "b", "c"]);
    expect(result.shares.map((s) => s.emissionShare)).toEqual([0.5, 0.166667, 0.166667, 0.166667]);
  });

  it("lists a hotkey's pooled uids in ascending order", () => {
    const result = computeHotkeyEmissionShare([
      { uid: 9, hotkey: "5Pooled", emission: 1 },
      { uid: 2, hotkey: "5Pooled", emission: 1 },
      { uid: 5, hotkey: "5Pooled", emission: 1 },
    ]);
    expect(result.hotkeyCount).toBe(1);
    expect(result.shares).toEqual([
      { hotkey: "5Pooled", emission: 3, emissionShare: 1, uids: [2, 5, 9] },
    ]);
  });

  it("gives a single uid hotkey the whole share", () => {
    expect(computeHotkeyEmissionShare([{ uid: 7, hotkey: "solo", emission: 42 }])).toEqual({
      totalEmission: 42,
      uidCount: 1,
      hotkeyCount: 1,
      shares: [{ hotkey: "solo", emission: 42, emissionShare: 1, uids: [7] }],
      summary:
        "Computed emission shares for 1 hotkeys across 1 uids: top hotkey solo at share 1 " +
        "(emission 42); total emission 42",
    });
  });

  it("handles an empty record list", () => {
    expect(computeHotkeyEmissionShare([])).toEqual({
      totalEmission: 0,
      uidCount: 0,
      hotkeyCount: 0,
      shares: [],
      summary: "Computed emission shares for 0 hotkeys across 0 uids: no emission records",
    });
  });

  it("reports zero shares when no emission was earned", () => {
    const result = computeHotkeyEmissionShare([
      { uid: 0, hotkey: "b", emission: 0 },
      { uid: 1, hotkey: "a", emission: 0 },
      { uid: 2, hotkey: "a", emission: 0 },
    ]);
    expect(result).toEqual({
      totalEmission: 0,
      uidCount: 3,
      hotkeyCount: 2,
      shares: [
        { hotkey: "a", emission: 0, emissionShare: 0, uids: [1, 2] },
        { hotkey: "b", emission: 0, emissionShare: 0, uids: [0] },
      ],
      summary:
        "Computed emission shares for 2 hotkeys across 3 uids: top hotkey a at share 0 " +
        "(emission 0); total emission 0",
    });
  });

  it("reports zero shares for a hotkey that earned no emission among earners", () => {
    const result = computeHotkeyEmissionShare([
      { uid: 0, hotkey: "zero", emission: 0 },
      { uid: 1, hotkey: "earner", emission: 5 },
    ]);
    expect(result.shares).toEqual([
      { hotkey: "earner", emission: 5, emissionShare: 1, uids: [1] },
      { hotkey: "zero", emission: 0, emissionShare: 0, uids: [0] },
    ]);
  });

  it("accepts the full u16 uid range", () => {
    const result = computeHotkeyEmissionShare([
      { uid: 0, hotkey: "5Low", emission: 1 },
      { uid: 65_535, hotkey: "5High", emission: 3 },
    ]);
    expect(result).toMatchObject({ totalEmission: 4, uidCount: 2, hotkeyCount: 2 });
    expect(result.shares).toEqual([
      { hotkey: "5High", emission: 3, emissionShare: 0.75, uids: [65_535] },
      { hotkey: "5Low", emission: 1, emissionShare: 0.25, uids: [0] },
    ]);
  });

  it("rounds pooled emission and shares to 6 decimals", () => {
    const result = computeHotkeyEmissionShare([
      { uid: 1, hotkey: "a", emission: 1 / 3 },
      { uid: 2, hotkey: "b", emission: 2 / 3 },
      { uid: 3, hotkey: "c", emission: 1 },
    ]);
    expect(result.totalEmission).toBe(2);
    expect(result.shares).toEqual([
      { hotkey: "c", emission: 1, emissionShare: 0.5, uids: [3] },
      // Shares divide the rounded pooled emission by the rounded total: 0.666667 / 2 -> 0.333334.
      { hotkey: "b", emission: 0.666667, emissionShare: 0.333334, uids: [2] },
      { hotkey: "a", emission: 0.333333, emissionShare: 0.166667, uids: [1] },
    ]);
  });

  it("pools raw emission before rounding, so split uids add up to the hotkey total", () => {
    const result = computeHotkeyEmissionShare([
      { uid: 1, hotkey: "a", emission: 0.3333333 },
      { uid: 2, hotkey: "a", emission: 0.3333333 },
      { uid: 3, hotkey: "a", emission: 0.3333334 },
      { uid: 4, hotkey: "b", emission: 1 },
    ]);
    expect(result.totalEmission).toBe(2);
    expect(result.shares).toEqual([
      { hotkey: "a", emission: 1, emissionShare: 0.5, uids: [1, 2, 3] },
      { hotkey: "b", emission: 1, emissionShare: 0.5, uids: [4] },
    ]);
  });

  it("keeps shares within [0, 1] and the top share the largest", () => {
    const result = computeHotkeyEmissionShare(RECORDS);
    for (const entry of result.shares) {
      expect(entry.emissionShare).toBeGreaterThanOrEqual(0);
      expect(entry.emissionShare).toBeLessThanOrEqual(1);
      expect(entry.emissionShare).toBeLessThanOrEqual(result.shares[0].emissionShare);
      expect(entry.uids.length).toBeGreaterThan(0);
    }
    expect(result.shares.reduce((sum, entry) => sum + entry.emissionShare, 0)).toBeCloseTo(1, 10);
  });

  it("handles many tied hotkeys deterministically", () => {
    const many = Array.from({ length: 64 }, (_, index) => ({
      uid: 63 - index,
      hotkey: `5Hotkey${String(index).padStart(2, "0")}`,
      emission: 0.001,
    }));
    const result = computeHotkeyEmissionShare(many);
    expect(result.uidCount).toBe(64);
    expect(result.hotkeyCount).toBe(64);
    expect(result.totalEmission).toBe(0.064);
    expect(result.shares.map((s) => s.hotkey)).toEqual(
      Array.from({ length: 64 }, (_, index) => `5Hotkey${String(index).padStart(2, "0")}`),
    );
    expect(result.shares[0]).toEqual({
      hotkey: "5Hotkey00",
      emission: 0.001,
      emissionShare: 0.015625,
      uids: [63],
    });
    expect(result.shares[63]).toEqual({
      hotkey: "5Hotkey63",
      emission: 0.001,
      emissionShare: 0.015625,
      uids: [0],
    });
  });

  it("ignores extra fields on records", () => {
    const input = [
      { uid: 1, hotkey: "a", emission: 1, netuid: 5, incentive: 0.5 },
      { uid: 2, hotkey: "a", emission: 3, netuid: 5, incentive: 0.25 },
    ];
    expect(computeHotkeyEmissionShare(input)).toMatchObject({
      totalEmission: 4,
      uidCount: 2,
      hotkeyCount: 1,
      shares: [{ hotkey: "a", emission: 4, emissionShare: 1, uids: [1, 2] }],
    });
  });

  it("produces only plain JSON values with no negative zero", () => {
    for (const records of [RECORDS, [], [{ uid: 1, hotkey: "a", emission: 0 }]]) {
      const result = computeHotkeyEmissionShare(records);
      expect(JSON.parse(JSON.stringify(result))).toEqual(result);
      for (const entry of result.shares) {
        for (const value of [entry.emission, entry.emissionShare]) {
          expect(Object.is(value, -0)).toBe(false);
        }
      }
    }
  });

  it.each([
    [[{ uid: 1, hotkey: "a", emission: 1 }, { uid: 1, hotkey: "b", emission: 2 }], "duplicate emission record for uid 1"],
    [[{ uid: 1, hotkey: "a", emission: 1 }, { uid: 1, hotkey: "a", emission: 2 }], "duplicate emission record for uid 1"],
    [[{ uid: -1, hotkey: "a", emission: 1 }], "invalid uid -1"],
    [[{ uid: 65_536, hotkey: "a", emission: 1 }], "invalid uid 65536"],
    [[{ uid: 1.5, hotkey: "a", emission: 1 }], "invalid uid 1.5"],
    [[{ uid: Number.NaN, hotkey: "a", emission: 1 }], "invalid uid NaN"],
    [[{ uid: "1", hotkey: "a", emission: 1 }], "invalid uid 1"],
    [[{ uid: 1, hotkey: "a", emission: -0.5 }], "uid 1 emission must be a finite non-negative number"],
    [[{ uid: 1, hotkey: "a", emission: Number.NaN }], "uid 1 emission must be a finite non-negative number"],
    [[{ uid: 1, hotkey: "a", emission: Number.POSITIVE_INFINITY }], "uid 1 emission must be a finite non-negative number"],
    [[{ uid: 1, hotkey: "a", emission: "1" }], "uid 1 emission must be a finite non-negative number"],
    [[{ uid: 1, hotkey: "a" }], "uid 1 emission must be a finite non-negative number"],
  ])("rejects a malformed record %j", (records, message) => {
    expect(() => computeHotkeyEmissionShare(records as unknown as HotkeyEmissionRecord[])).toThrow(RangeError);
    expect(() => computeHotkeyEmissionShare(records as unknown as HotkeyEmissionRecord[])).toThrow(message);
  });

  it("rejects missing or non-string hotkeys with a TypeError", () => {
    for (const hotkey of [undefined, null, 7, {}, ["a"], ""]) {
      const records = [{ uid: 1, hotkey, emission: 1 }] as unknown as HotkeyEmissionRecord[];
      expect(() => computeHotkeyEmissionShare(records)).toThrow(TypeError);
      expect(() => computeHotkeyEmissionShare(records)).toThrow(
        "record for uid 1 must have a non-empty string hotkey",
      );
    }
    const missing = [{ uid: 1, emission: 1 }] as unknown as HotkeyEmissionRecord[];
    expect(() => computeHotkeyEmissionShare(missing)).toThrow(TypeError);
  });

  it.each([
    [{ uid: -1, hotkey: "a", emission: 1 }, "invalid uid -1; expected an integer between 0 and 65535"],
    [{ uid: 65_536, hotkey: "a", emission: 1 }, "invalid uid 65536; expected an integer between 0 and 65535"],
    [{ uid: 1, hotkey: "a", emission: -0.5 }, "uid 1 emission must be a finite non-negative number"],
    [{ uid: 1, hotkey: "a", emission: Number.NaN }, "uid 1 emission must be a finite non-negative number"],
  ])("rejects out-of-range record %j with a RangeError", (record, message) => {
    expect(() => computeHotkeyEmissionShare([record] as unknown as HotkeyEmissionRecord[])).toThrow(RangeError);
    expect(() => computeHotkeyEmissionShare([record] as unknown as HotkeyEmissionRecord[])).toThrow(message);
  });

  it("rejects records that are not objects and inputs that are not arrays", () => {
    expect(() => computeHotkeyEmissionShare([null] as unknown as HotkeyEmissionRecord[])).toThrow(TypeError);
    expect(() => computeHotkeyEmissionShare(["x"] as unknown as HotkeyEmissionRecord[])).toThrow(
      "records[0] must be an object",
    );
    expect(() => computeHotkeyEmissionShare([[1, 2, 3]] as unknown as HotkeyEmissionRecord[])).toThrow(
      "records[0] must be an object",
    );
    expect(() => computeHotkeyEmissionShare(undefined as unknown as HotkeyEmissionRecord[])).toThrow(TypeError);
    expect(() => computeHotkeyEmissionShare({} as unknown as HotkeyEmissionRecord[])).toThrow(
      "records must be an array",
    );
  });

  it("is deterministic across repeated calls", () => {
    expect(computeHotkeyEmissionShare(RECORDS)).toEqual(computeHotkeyEmissionShare(RECORDS));
  });
});

describe("buildHotkeyEmissionShareTool", () => {
  it("exposes exactly one handler under the qualified name", () => {
    const tool = setup();
    expect(tool.definition).toEqual(hotkeyEmissionShareToolDefinition());
    expect(Object.keys(tool.handlers)).toEqual(["sn0_hotkey_emission_share"]);
  });

  it("returns the emission share report for valid records", () => {
    expect(handler()({ records: RECORDS })).toEqual(computeHotkeyEmissionShare(RECORDS));
  });

  it("accepts an empty records array", () => {
    expect(handler()({ records: [] })).toEqual(computeHotkeyEmissionShare([]));
  });

  it.each([
    {},
    { records: "nope" },
    { records: null },
    { records: [null] },
    { records: [{ uid: 1, hotkey: "a", emission: 1 }, { uid: 1, hotkey: "b", emission: 2 }] },
    { records: [{ uid: 1, hotkey: "a", emission: -1 }] },
    { records: [{ uid: 1, hotkey: "", emission: 1 }] },
  ])("rejects invalid records %j", (args) => {
    expect(() => handler()(args)).toThrow();
  });

  it("rejects unknown and extrinsic-style arguments", () => {
    expect(() => handler()({ records: RECORDS, limit: 5 })).toThrow('unknown argument "limit"');
    expect(() => handler()({ records: RECORDS, netuid: 1 })).toThrow('unknown argument "netuid"');
    expect(() => handler()({ records: RECORDS, submit: true })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler()({ records: RECORDS, sign: true })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler()({ records: RECORDS, extrinsic: "0x00" })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler()({ records: RECORDS, mnemonic: "hunter2" })).toThrow("refusing mutating/extrinsic call");
  });

  it("validates arguments before consuming the guard budget", () => {
    const callHandler = handler({ maxCallsPerMinute: 1 });
    expect(() => callHandler({})).toThrow(TypeError);
    expect(() => callHandler({ records: [{ uid: 1, hotkey: "a", emission: -1 }] })).toThrow(RangeError);
    expect(callHandler({ records: RECORDS })).toEqual(computeHotkeyEmissionShare(RECORDS));
  });

  it("passes calls through the guard as non-mutating hub calls", () => {
    expect(() => handler({ allowedNetuids: [1] })({ records: RECORDS })).toThrow(
      "guard rejected call: netuid 0 is not in the allowed netuids",
    );
    expect(handler({ readOnly: true })({ records: RECORDS })).toEqual(computeHotkeyEmissionShare(RECORDS));

    const limited = handler({ maxCallsPerMinute: 1 });
    expect(limited({ records: RECORDS })).toEqual(computeHotkeyEmissionShare(RECORDS));
    expect(() => limited({ records: RECORDS })).toThrow("rate limit");
  });

  it("reports the tool before the guard as non-mutating with the encoded payload size", () => {
    const requests: ToolCallRequest[] = [];
    const recorder: CallGuard = {
      check: (req: ToolCallRequest) => {
        requests.push(req);
        return CallGuard.prototype.check.call(new CallGuard(openPolicy), req);
      },
      reset: () => {},
    } as CallGuard;
    const callHandler = setup({}, recorder).handlers[HOTKEY_EMISSION_SHARE_QUALIFIED_NAME];
    const args = { records: [{ uid: 1, hotkey: "a", emission: 0.25 }] };
    callHandler(args);
    expect(requests).toEqual([
      {
        toolName: "sn0_hotkey_emission_share",
        netuid: 0,
        mutatesState: false,
        payloadBytes: new TextEncoder().encode(JSON.stringify(args)).length,
        timestampMs: 0,
      },
    ]);
  });

  it("enforces the payload-byte limit through the guard", () => {
    const args = { records: RECORDS };
    const size = new TextEncoder().encode(JSON.stringify(args)).length;
    expect(() => handler({ maxPayloadBytes: size - 1 })(args)).toThrow("exceeds the limit");
    expect(handler({ maxPayloadBytes: size })(args)).toEqual(computeHotkeyEmissionShare(RECORDS));
  });

  it("plugs into handleMcpRequest as one JSON text response", () => {
    const tool = setup();
    const ok = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_hotkey_emission_share", arguments: { records: RECORDS } },
      },
      [tool.definition],
      tool.handlers,
    );
    const result = ok.result as { content: Array<{ type: string; text: string }> };
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe("text");
    expect(JSON.parse(result.content[0].text)).toEqual(computeHotkeyEmissionShare(RECORDS));

    const bad = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_hotkey_emission_share", arguments: { records: [{ uid: 1, hotkey: "a", emission: -1 }] } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(bad.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_hotkey_emission_share failed: uid 1 emission must be a finite non-negative number",
    });
  });

  it("lists the tool through tools/list when given the registry definition", () => {
    const tool = setup();
    const listed = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, [tool.definition], tool.handlers);
    const tools = (listed.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual(["sn0_hotkey_emission_share"]);
  });
});
