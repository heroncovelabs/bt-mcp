import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildValidatorUptimeScoreTool,
  computeValidatorUptime,
  VALIDATOR_UPTIME_SCORE_TOOL,
  type SubnetWeightHistory,
  type ValidatorWeightHistory,
  type WeightHistoryReader,
} from "../src/sn0_validator_uptime_score_tool.js";

/**
 * Netuid 0 with tempo 9 runs epochs at blocks 8, 18, 28, ...; at block 100 the
 * last complete window ends at epoch block 98 and the current one is 99..108.
 */
const NETUID = 0;
const BLOCK = 100;

function validator(uid: number, weightSetBlocks: number[]): ValidatorWeightHistory {
  return { uid, hotkey: `hk${uid}`, weightSetBlocks };
}

function history(validators: ValidatorWeightHistory[], tempo = 9): SubnetWeightHistory {
  return { tempo, validators };
}

/** uid 0 sets weights every window; uid 1 misses 49..58, 59..68 and the last two windows. */
function sampleHistory(): SubnetWeightHistory {
  return history([
    validator(1, [12, 25, 33, 45, 75]),
    validator(0, [5, 15, 25, 35, 45, 55, 65, 75, 85, 95, 99]),
    validator(2, []),
  ]);
}

function makeReader(histories: Map<number, SubnetWeightHistory>, block = BLOCK): WeightHistoryReader {
  return {
    currentBlock: () => block,
    weightHistory: (netuid) => histories.get(netuid),
  };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(subnet = sampleHistory(), guard = new CallGuard(openPolicy)) {
  return buildValidatorUptimeScoreTool({
    reader: makeReader(new Map([[NETUID, subnet]])),
    guard,
    now: () => 0,
  });
}

describe("validator uptime score tool definition", () => {
  it("registers sn0_validator_uptime_score under the hub netuid", () => {
    const { definition, handlers } = setup();
    expect(VALIDATOR_UPTIME_SCORE_TOOL).toBe("sn0_validator_uptime_score");
    expect(definition).toMatchObject({ qualifiedName: "sn0_validator_uptime_score", subnetUid: 0 });
    expect(definition.inputSchema).toMatchObject({ required: ["netuid"], additionalProperties: false });
    expect(Object.keys(handlers)).toEqual(["sn0_validator_uptime_score"]);
  });
});

describe("computeValidatorUptime", () => {
  it("scores the most recent complete tempo windows per validator", () => {
    const report = computeValidatorUptime(NETUID, BLOCK, sampleHistory());
    expect(report).toMatchObject({
      netuid: 0,
      block: 100,
      tempo: 9,
      status: "warn",
      windowsRequested: 10,
      windowsScored: 10,
      staleAfterEpochs: 2,
      minOnTimeRate: 0.9,
      validatorCount: 3,
      flaggedCount: 2,
    });
    expect(report.windows[0]).toEqual({ startBlock: 0, epochBlock: 8 });
    expect(report.windows[9]).toEqual({ startBlock: 89, epochBlock: 98 });
    expect(report.validators).toEqual([
      {
        uid: 0,
        hotkey: "hk0",
        onTimeWindows: 10,
        missedWindows: 0,
        onTimeRate: 1,
        longestMissedStreak: 0,
        currentMissedStreak: 0,
        lastWeightSetBlock: 99,
        blocksSinceLastWeightSet: 1,
        cadence: Array(10).fill(true),
        flags: [],
      },
      {
        uid: 1,
        hotkey: "hk1",
        onTimeWindows: 5,
        missedWindows: 5,
        onTimeRate: 0.5,
        longestMissedStreak: 2,
        currentMissedStreak: 2,
        lastWeightSetBlock: 75,
        blocksSinceLastWeightSet: 25,
        cadence: [false, true, true, true, true, false, false, true, false, false],
        flags: ["stale", "low_on_time_rate"],
      },
      {
        uid: 2,
        hotkey: "hk2",
        onTimeWindows: 0,
        missedWindows: 10,
        onTimeRate: 0,
        longestMissedStreak: 10,
        currentMissedStreak: 10,
        lastWeightSetBlock: null,
        blocksSinceLastWeightSet: null,
        cadence: Array(10).fill(false),
        flags: ["never_set", "stale", "low_on_time_rate"],
      },
    ]);
  });

  it("reports ok when every validator sets weights on time", () => {
    const report = computeValidatorUptime(NETUID, BLOCK, history([validator(0, [78, 88, 98])]), { windows: 3 });
    expect(report).toMatchObject({ status: "ok", flaggedCount: 0, windowsScored: 3 });
    expect(report.windows).toEqual([
      { startBlock: 69, epochBlock: 78 },
      { startBlock: 79, epochBlock: 88 },
      { startBlock: 89, epochBlock: 98 },
    ]);
    expect(report.validators[0]).toMatchObject({ onTimeRate: 1, cadence: [true, true, true], flags: [] });
  });

  it("treats window boundaries as inclusive of the epoch block and exclusive of the previous one", () => {
    const atEpoch = computeValidatorUptime(NETUID, BLOCK, history([validator(0, [88])]), { windows: 2 });
    expect(atEpoch.validators[0].cadence).toEqual([true, false]);
    const afterEpoch = computeValidatorUptime(NETUID, BLOCK, history([validator(0, [89])]), { windows: 2 });
    expect(afterEpoch.validators[0].cadence).toEqual([false, true]);
  });

  it("does not score weights set in the current incomplete window", () => {
    const report = computeValidatorUptime(NETUID, BLOCK, history([validator(0, [99, 100])]), { windows: 1 });
    expect(report.validators[0]).toMatchObject({
      cadence: [false],
      currentMissedStreak: 1,
      lastWeightSetBlock: 100,
      blocksSinceLastWeightSet: 0,
      flags: ["low_on_time_rate"],
    });
  });

  it("tracks the longest missed streak separately from the trailing one", () => {
    const report = computeValidatorUptime(NETUID, BLOCK, history([validator(0, [8, 48, 98])]), { windows: 10 });
    expect(report.validators[0]).toMatchObject({
      longestMissedStreak: 4,
      currentMissedStreak: 0,
      onTimeWindows: 3,
      onTimeRate: 0.3,
      flags: ["low_on_time_rate"],
    });
  });

  it("applies the stale and on-time rate thresholds inclusively", () => {
    const subnet = history([validator(0, [60, 70])]);
    expect(computeValidatorUptime(NETUID, BLOCK, subnet, { windows: 4 }).validators[0]).toMatchObject({
      currentMissedStreak: 2,
      onTimeRate: 0.5,
      flags: ["stale", "low_on_time_rate"],
    });
    expect(
      computeValidatorUptime(NETUID, BLOCK, subnet, { windows: 4, staleAfterEpochs: 3, minOnTimeRate: 0.5 }),
    ).toMatchObject({ status: "ok", flaggedCount: 0 });
  });

  it("scores fewer windows near genesis and none before the first epoch", () => {
    const early = computeValidatorUptime(NETUID, 20, history([validator(0, [3, 10])]), { windows: 5 });
    expect(early.windows).toEqual([
      { startBlock: 0, epochBlock: 8 },
      { startBlock: 9, epochBlock: 18 },
    ]);
    expect(early).toMatchObject({ windowsRequested: 5, windowsScored: 2, status: "ok" });

    const genesis = computeValidatorUptime(NETUID, 5, history([validator(0, [1])]));
    expect(genesis).toMatchObject({ windowsScored: 0, windows: [], status: "ok" });
    expect(genesis.validators[0]).toMatchObject({
      onTimeRate: null,
      longestMissedStreak: 0,
      currentMissedStreak: 0,
      cadence: [],
      flags: [],
    });
  });

  it("aligns windows to the subnet's own epoch schedule", () => {
    // Netuid 3 with tempo 9: epoch blocks satisfy (b + 4) % 10 === 9, i.e. 5, 15, ..., 95.
    const report = computeValidatorUptime(3, BLOCK, history([]), { windows: 2 });
    expect(report.windows).toEqual([
      { startBlock: 76, epochBlock: 85 },
      { startBlock: 86, epochBlock: 95 },
    ]);
    expect(report).toMatchObject({ validatorCount: 0, flaggedCount: 0, status: "ok", validators: [] });
  });

  it("rejects invalid options", () => {
    const subnet = sampleHistory();
    expect(() => computeValidatorUptime(NETUID, BLOCK, subnet, { windows: 0 })).toThrow("windows");
    expect(() => computeValidatorUptime(NETUID, BLOCK, subnet, { windows: 257 })).toThrow("windows");
    expect(() => computeValidatorUptime(NETUID, BLOCK, subnet, { staleAfterEpochs: 1.5 })).toThrow("staleAfterEpochs");
    expect(() => computeValidatorUptime(NETUID, BLOCK, subnet, { minOnTimeRate: 1.1 })).toThrow("minOnTimeRate");
    expect(() => computeValidatorUptime(NETUID, BLOCK, subnet, { minOnTimeRate: Number.NaN })).toThrow(RangeError);
  });

  it("rejects malformed histories", () => {
    expect(() => computeValidatorUptime(NETUID, BLOCK, history([], 0))).toThrow("tempo");
    expect(() => computeValidatorUptime(NETUID, BLOCK, history([validator(1, []), validator(1, [])]))).toThrow(
      "duplicate validator uid 1",
    );
    expect(() => computeValidatorUptime(NETUID, BLOCK, history([validator(4, [-1])]))).toThrow(
      "validator 4 has invalid weight-set block -1",
    );
    expect(() => computeValidatorUptime(NETUID, BLOCK, history([validator(4, [10.5])]))).toThrow(RangeError);
    expect(() => computeValidatorUptime(NETUID, BLOCK, history([validator(4, [101])]))).toThrow(
      "validator 4 has invalid weight-set block 101",
    );
  });

  it("is deterministic, order-insensitive and leaves its input untouched", () => {
    const subnet = sampleHistory();
    const before = structuredClone(subnet);
    const first = computeValidatorUptime(NETUID, BLOCK, subnet);
    const reversed = history(
      [...subnet.validators].reverse().map((v) => validator(v.uid, [...v.weightSetBlocks].reverse())),
    );
    expect(computeValidatorUptime(NETUID, BLOCK, subnet)).toEqual(first);
    expect(computeValidatorUptime(NETUID, BLOCK, reversed)).toEqual(first);
    expect(subnet).toEqual(before);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });
});

describe("sn0_validator_uptime_score handler", () => {
  it("serves the tool through handleMcpRequest", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_validator_uptime_score", arguments: { netuid: NETUID, windows: 4, minOnTimeRate: 0.5 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({
      netuid: 0,
      windowsScored: 4,
      minOnTimeRate: 0.5,
      flaggedCount: 2,
    });
  });

  it("asks the guard to approve a non-mutating call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    setup(sampleHistory(), guard).handlers[VALIDATOR_UPTIME_SCORE_TOOL]({ netuid: NETUID });
    expect(seen).toEqual([
      {
        toolName: "sn0_validator_uptime_score",
        netuid: NETUID,
        mutatesState: false,
        payloadBytes: JSON.stringify({ netuid: NETUID }).length,
        timestampMs: 0,
      },
    ]);
  });

  it("rejects invalid arguments", () => {
    const handler = setup().handlers[VALIDATOR_UPTIME_SCORE_TOOL];
    expect(() => handler({})).toThrow(RangeError);
    expect(() => handler({ netuid: -1 })).toThrow("netuid must be an integer");
    expect(() => handler({ netuid: 65_536 })).toThrow(RangeError);
    expect(() => handler({ netuid: "0" })).toThrow(RangeError);
    expect(() => handler({ netuid: 0, windows: 0 })).toThrow("windows");
    expect(() => handler({ netuid: 0, windows: "3" })).toThrow("windows");
    expect(() => handler({ netuid: 0, staleAfterEpochs: 0 })).toThrow("staleAfterEpochs");
    expect(() => handler({ netuid: 0, minOnTimeRate: -0.1 })).toThrow("minOnTimeRate");
    expect(() => handler({ netuid: 0, verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses extrinsic-style arguments before consulting the guard", () => {
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 });
    const handler = setup(sampleHistory(), guard).handlers[VALIDATOR_UPTIME_SCORE_TOOL];
    for (const key of ["submit", "sign", "extrinsic", "setWeights", "mnemonic"]) {
      expect(() => handler({ netuid: NETUID, [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_validator_uptime_score" is read-only (argument "${key}")`,
      );
    }
  });

  it("throws when the guard rejects the call", () => {
    const guard = new CallGuard({ ...openPolicy, allowedNetuids: [1] });
    const handler = setup(sampleHistory(), guard).handlers[VALIDATOR_UPTIME_SCORE_TOOL];
    expect(() => handler({ netuid: NETUID })).toThrow("guard rejected call: netuid 0 is not in the allowed netuids");
  });

  it("reports a missing subnet as a tool error", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_validator_uptime_score", arguments: { netuid: 7 } },
      },
      [definition],
      handlers,
    );
    expect(response.error?.code).toBe(INTERNAL_ERROR);
    expect(response.error?.message).toContain("subnet 7 does not exist");
  });
});
