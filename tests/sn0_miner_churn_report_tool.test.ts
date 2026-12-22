import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  MINER_CHURN_REPORT_QUALIFIED_NAME,
  analyzeMinerChurn,
  buildMinerChurnReportTool,
  parseChurnSnapshot,
  type ChurnNeuron,
  type ChurnSnapshot,
} from "../src/sn0_miner_churn_report_tool.js";

function neuron(uid: number, hotkey: string, incentive = 0.25, registeredAtBlock = 0): ChurnNeuron {
  return { uid, hotkey, incentive, registeredAtBlock };
}

function snapshot(block: number, neurons: ChurnNeuron[], immunityPeriod = 100): ChurnSnapshot {
  return { block, immunityPeriod, neurons };
}

const BEFORE = snapshot(1_000, [
  neuron(0, "hk-a", 0.5, 100),
  neuron(1, "hk-b", 0.1, 200),
  neuron(2, "hk-c", 0.05, 300),
  neuron(3, "hk-d", 0.2, 950),
]);

const AFTER = snapshot(1_100, [
  neuron(4, "hk-y", 0, 1_099),
  neuron(0, "hk-a", 0.5, 100),
  neuron(1, "hk-b", 0.1, 200),
  neuron(2, "hk-x", 0, 1_050),
  neuron(3, "hk-d", 0.2, 950),
]);

const EMPTY = { before: snapshot(0, []), after: snapshot(0, []) };

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 4096 };

function setup(policy: Partial<GuardPolicy> = {}) {
  const tool = buildMinerChurnReportTool({ guard: new CallGuard({ ...openPolicy, ...policy }), now: () => 0 });
  return tool.handlers[MINER_CHURN_REPORT_QUALIFIED_NAME];
}

describe("analyzeMinerChurn", () => {
  it("reports turnover, immunity share and replacement threshold", () => {
    expect(analyzeMinerChurn(BEFORE, AFTER)).toEqual({
      blocksElapsed: 100,
      beforeUidCount: 4,
      afterUidCount: 5,
      registrations: [
        { uid: 2, hotkey: "hk-x", registeredAtBlock: 1_050, replacedHotkey: "hk-c" },
        { uid: 4, hotkey: "hk-y", registeredAtBlock: 1_099, replacedHotkey: null },
      ],
      deregisteredUids: [],
      turnoverRate: 0.4,
      immuneUids: [2, 4],
      immuneShare: 0.4,
      replacementThreshold: { uid: 1, hotkey: "hk-b", incentive: 0.1, registeredAtBlock: 200 },
      summary:
        "2/5 uids newly registered (turnover 40.0%), 2 immune (40.0%), replacement threshold uid 1 at incentive 0.1",
    });
  });

  it("reports no turnover for identical snapshots", () => {
    const result = analyzeMinerChurn(BEFORE, { ...BEFORE, neurons: [...BEFORE.neurons] });
    expect(result.blocksElapsed).toBe(0);
    expect(result.registrations).toEqual([]);
    expect(result.deregisteredUids).toEqual([]);
    expect(result.turnoverRate).toBe(0);
    expect(result.immuneUids).toEqual([3]);
    expect(result.immuneShare).toBe(0.25);
    expect(result.replacementThreshold).toEqual({ uid: 2, hotkey: "hk-c", incentive: 0.05, registeredAtBlock: 300 });
  });

  it("returns null rates and threshold for empty snapshots", () => {
    expect(analyzeMinerChurn(EMPTY.before, EMPTY.after)).toEqual({
      blocksElapsed: 0,
      beforeUidCount: 0,
      afterUidCount: 0,
      registrations: [],
      deregisteredUids: [],
      turnoverRate: null,
      immuneUids: [],
      immuneShare: null,
      replacementThreshold: null,
      summary: "0/0 uids newly registered (turnover n/a), 0 immune (n/a), no replaceable uid",
    });
  });

  it("reports deregistered uids when the after snapshot shrinks", () => {
    const result = analyzeMinerChurn(BEFORE, snapshot(1_000, [neuron(1, "hk-b", 0.1, 200)]));
    expect(result.deregisteredUids).toEqual([0, 2, 3]);
    expect(result.registrations).toEqual([]);
    expect(result.turnoverRate).toBe(0);
    expect(analyzeMinerChurn(BEFORE, snapshot(1_000, [])).deregisteredUids).toEqual([0, 1, 2, 3]);
  });

  it("counts a same-hotkey re-registration on a new block as turnover", () => {
    const result = analyzeMinerChurn(
      snapshot(500, [neuron(0, "hk-a", 0.3, 10)]),
      snapshot(600, [neuron(0, "hk-a", 0, 550)]),
    );
    expect(result.registrations).toEqual([{ uid: 0, hotkey: "hk-a", registeredAtBlock: 550, replacedHotkey: "hk-a" }]);
    expect(result.turnoverRate).toBe(1);
  });

  it("treats a hotkey moving to a different uid as a fresh registration", () => {
    const result = analyzeMinerChurn(snapshot(10, [neuron(0, "hk-a")]), snapshot(10, [neuron(9, "hk-a")]));
    expect(result.registrations).toEqual([{ uid: 9, hotkey: "hk-a", registeredAtBlock: 0, replacedHotkey: null }]);
    expect(result.deregisteredUids).toEqual([0]);
  });

  it("ends immunity exactly at registeredAtBlock + immunityPeriod", () => {
    const at = (block: number) => analyzeMinerChurn(snapshot(0, []), snapshot(block, [neuron(0, "hk-a", 0.1, 0)], 100));
    expect(at(99).immuneUids).toEqual([0]);
    expect(at(99).replacementThreshold).toBeNull();
    expect(at(100).immuneUids).toEqual([]);
    expect(at(100).replacementThreshold?.uid).toBe(0);
  });

  it("treats a zero immunity period as no protection", () => {
    const result = analyzeMinerChurn(snapshot(5, []), snapshot(5, [neuron(0, "hk-a", 0.1, 5)], 0));
    expect(result.immuneUids).toEqual([]);
    expect(result.immuneShare).toBe(0);
    expect(result.replacementThreshold?.uid).toBe(0);
  });

  it("reports no replaceable uid when every uid is immune", () => {
    const after = snapshot(1_000, [neuron(0, "hk-a", 0, 990), neuron(1, "hk-b", 0, 995)]);
    const result = analyzeMinerChurn(snapshot(900, []), after);
    expect(result.immuneUids).toEqual([0, 1]);
    expect(result.immuneShare).toBe(1);
    expect(result.replacementThreshold).toBeNull();
    expect(result.summary).toBe("2/2 uids newly registered (turnover 100.0%), 2 immune (100.0%), no replaceable uid");
  });

  it("breaks incentive ties by oldest registration, then lowest uid", () => {
    const after = snapshot(1_000, [
      neuron(5, "hk-e", 0.1, 300),
      neuron(3, "hk-c", 0.1, 200),
      neuron(1, "hk-a", 0.1, 400),
      neuron(4, "hk-d", 0.1, 200),
    ]);
    expect(analyzeMinerChurn(after, after).replacementThreshold).toEqual({
      uid: 3,
      hotkey: "hk-c",
      incentive: 0.1,
      registeredAtBlock: 200,
    });
  });

  it("rejects an after snapshot taken before the baseline", () => {
    expect(() => analyzeMinerChurn(snapshot(10, []), snapshot(9, []))).toThrow("after.block must be >= before.block");
  });

  it("is deterministic regardless of neuron order and does not mutate inputs", () => {
    const beforeJson = JSON.stringify(BEFORE);
    const afterJson = JSON.stringify(AFTER);
    const first = analyzeMinerChurn(BEFORE, AFTER);
    const reversed = analyzeMinerChurn(
      { ...BEFORE, neurons: [...BEFORE.neurons].reverse() },
      { ...AFTER, neurons: [...AFTER.neurons].reverse() },
    );
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(first));
    expect(analyzeMinerChurn(BEFORE, AFTER)).toEqual(first);
    expect(JSON.stringify(BEFORE)).toBe(beforeJson);
    expect(JSON.stringify(AFTER)).toBe(afterJson);
  });
});

describe("parseChurnSnapshot", () => {
  it("accepts valid and empty snapshots", () => {
    expect(parseChurnSnapshot(JSON.parse(JSON.stringify(AFTER)), "after")).toEqual(AFTER);
    expect(parseChurnSnapshot(snapshot(0, [], 0), "before")).toEqual(snapshot(0, [], 0));
  });

  it("rejects malformed snapshots", () => {
    for (const value of [undefined, null, 5, "x", [1]]) {
      expect(() => parseChurnSnapshot(value, "before")).toThrow("before must be an object");
    }
    expect(() => parseChurnSnapshot({ ...snapshot(1, []), netuid: 3 }, "after")).toThrow(
      'after has unknown field "netuid"',
    );
    for (const block of [-1, 1.5, "1", undefined]) {
      expect(() => parseChurnSnapshot({ block, immunityPeriod: 1, neurons: [] }, "after")).toThrow(
        "after.block must be a non-negative integer",
      );
    }
    for (const immunityPeriod of [-1, 2.5, null]) {
      expect(() => parseChurnSnapshot({ block: 1, immunityPeriod, neurons: [] }, "after")).toThrow(
        "after.immunityPeriod must be a non-negative integer",
      );
    }
    expect(() => parseChurnSnapshot({ block: 1, immunityPeriod: 1 }, "after")).toThrow(
      "after.neurons must be an array",
    );
  });

  it("rejects malformed neurons", () => {
    const bad = (patch: Record<string, unknown>) => () =>
      parseChurnSnapshot(snapshot(100, [{ ...neuron(0, "hk-a"), ...patch } as ChurnNeuron]), "before");
    expect(() => parseChurnSnapshot({ block: 1, immunityPeriod: 1, neurons: [null] }, "before")).toThrow(
      "before.neurons[0] must be an object",
    );
    expect(bad({ stake: 1 })).toThrow('before.neurons[0] has unknown field "stake"');
    for (const uid of [-1, 65_536, 1.5, "0"]) {
      expect(bad({ uid })).toThrow("before.neurons[0].uid must be an integer between 0 and 65535");
    }
    for (const hotkey of ["", 7, null]) {
      expect(bad({ hotkey })).toThrow("before.neurons[0].hotkey must be a non-empty string");
    }
    for (const incentive of [-0.1, 1.5, Number.NaN, undefined]) {
      expect(bad({ incentive })).toThrow("before.neurons[0].incentive must be a number between 0 and 1");
    }
    for (const registeredAtBlock of [-1, 101, 2.5, "3"]) {
      expect(bad({ registeredAtBlock })).toThrow(
        "before.neurons[0].registeredAtBlock must be an integer between 0 and the snapshot block",
      );
    }
  });

  it("rejects duplicate uids", () => {
    expect(() => parseChurnSnapshot(snapshot(1, [neuron(2, "hk-a"), neuron(2, "hk-b")]), "after")).toThrow(
      "after.neurons has duplicate uid 2",
    );
  });
});

describe("buildMinerChurnReportTool", () => {
  it("registers sn0_miner_churn_report with a closed schema and one handler", () => {
    const { definition, handlers } = buildMinerChurnReportTool({ guard: new CallGuard(openPolicy), now: () => 0 });
    expect(MINER_CHURN_REPORT_QUALIFIED_NAME).toBe("sn0_miner_churn_report");
    expect(definition.qualifiedName).toBe("sn0_miner_churn_report");
    expect(definition.subnetUid).toBe(0);
    expect(definition.inputSchema).toMatchObject({
      type: "object",
      required: ["before", "after"],
      additionalProperties: false,
      properties: {
        before: { type: "object", additionalProperties: false },
        after: { type: "object", additionalProperties: false },
      },
    });
    expect(Object.keys(handlers)).toEqual(["sn0_miner_churn_report"]);
  });

  it("returns the same report as analyzeMinerChurn", () => {
    expect(setup()({ before: BEFORE, after: AFTER })).toEqual(analyzeMinerChurn(BEFORE, AFTER));
  });

  it("rejects unknown arguments as read-only and invalid input", () => {
    const handler = setup();
    expect(() => handler({ ...EMPTY, register: true })).toThrow(
      'unknown argument "register"; sn0_miner_churn_report is read-only',
    );
    expect(() => handler({ before: EMPTY.before })).toThrow("after must be an object");
    expect(() => handler({ before: snapshot(5, []), after: snapshot(4, []) })).toThrow(
      "after.block must be >= before.block",
    );
  });

  it("passes calls through the guard as non-mutating hub calls", () => {
    expect(() => setup({ allowedNetuids: [76] })(EMPTY)).toThrow(
      "guard rejected call: netuid 0 is not in the allowed netuids",
    );
    expect(() => setup({ maxPayloadBytes: 10 })(EMPTY)).toThrow("payload");
    const limited = setup({ maxCallsPerMinute: 1 });
    limited(EMPTY);
    expect(() => limited(EMPTY)).toThrow("rate limit");
  });

  it("plugs into handleMcpRequest as a JSON text response", () => {
    const { definition, handlers } = buildMinerChurnReportTool({ guard: new CallGuard(openPolicy), now: () => 0 });
    const ok = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_miner_churn_report", arguments: { before: BEFORE, after: AFTER } },
      },
      [definition],
      handlers,
    );
    const result = ok.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(result.content[0].text)).toEqual(analyzeMinerChurn(BEFORE, AFTER));

    const bad = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_miner_churn_report", arguments: { ...EMPTY, sign: true } },
      },
      [definition],
      handlers,
    );
    expect(bad.error).toEqual({
      code: INTERNAL_ERROR,
      message: 'Tool sn0_miner_churn_report failed: unknown argument "sign"; sn0_miner_churn_report is read-only',
    });
  });
});
