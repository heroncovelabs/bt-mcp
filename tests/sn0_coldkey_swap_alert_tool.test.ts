import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildColdkeySwapAlertTool,
  COLDKEY_SWAP_ALERT_TOOL,
  evaluateColdkeySwaps,
  type ColdkeySwapReader,
  type ScheduledColdkeySwap,
} from "../src/sn0_coldkey_swap_alert_tool.js";

const BLOCK = 100_000;
const TAO = 1_000_000_000n;

function swap(
  oldColdkey: string,
  executionBlock: number,
  stakeTao: bigint,
  validatorHotkeys: string[] = [],
  scheduledBlock = executionBlock - 36_000,
): ScheduledColdkeySwap {
  return { oldColdkey, newColdkey: `${oldColdkey}-new`, scheduledBlock, executionBlock, stakeRao: stakeTao * TAO, validatorHotkeys };
}

/** A far-off validator swap, an imminent validator swap, a due non-validator swap and a small validator swap. */
function sampleSwaps(): ScheduledColdkeySwap[] {
  return [
    swap("ck-far", BLOCK + 20_000, 5_000n, ["hk-b", "hk-a"]),
    swap("ck-soon", BLOCK + 100, 2_000n, ["hk-c"]),
    swap("ck-due", BLOCK, 50_000n),
    swap("ck-small", BLOCK + 300, 999n, ["hk-d"]),
  ];
}

function makeReader(swaps: ScheduledColdkeySwap[], block = BLOCK): ColdkeySwapReader {
  return { currentBlock: () => block, scheduledColdkeySwaps: () => swaps };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(swaps = sampleSwaps(), guard = new CallGuard(openPolicy)) {
  return buildColdkeySwapAlertTool({ reader: makeReader(swaps), guard, now: () => 0 });
}

describe("coldkey swap alert tool definition", () => {
  it("registers sn0_coldkey_swap_alert under the hub netuid", () => {
    const { definition, handlers } = setup();
    expect(COLDKEY_SWAP_ALERT_TOOL).toBe("sn0_coldkey_swap_alert");
    expect(definition).toMatchObject({ qualifiedName: "sn0_coldkey_swap_alert", subnetUid: 0 });
    expect(definition.inputSchema).toMatchObject({ additionalProperties: false });
    expect(Object.keys(handlers)).toEqual(["sn0_coldkey_swap_alert"]);
  });
});

describe("evaluateColdkeySwaps", () => {
  it("computes countdowns, phases and high-stake validator alerts", () => {
    expect(evaluateColdkeySwaps(BLOCK, sampleSwaps())).toEqual({
      block: BLOCK,
      status: "critical",
      highStakeThresholdTao: "1000.000000000",
      imminentWithinBlocks: 7_200,
      swapCount: 4,
      swaps: [
        {
          oldColdkey: "ck-due",
          newColdkey: "ck-due-new",
          scheduledBlock: BLOCK - 36_000,
          executionBlock: BLOCK,
          blocksUntilExecution: 0,
          estimatedSecondsUntilExecution: 0,
          phase: "due",
          stakeTao: "50000.000000000",
          validatorHotkeys: [],
          highStakeValidator: false,
        },
        {
          oldColdkey: "ck-soon",
          newColdkey: "ck-soon-new",
          scheduledBlock: BLOCK + 100 - 36_000,
          executionBlock: BLOCK + 100,
          blocksUntilExecution: 100,
          estimatedSecondsUntilExecution: 1_200,
          phase: "imminent",
          stakeTao: "2000.000000000",
          validatorHotkeys: ["hk-c"],
          highStakeValidator: true,
        },
        {
          oldColdkey: "ck-small",
          newColdkey: "ck-small-new",
          scheduledBlock: BLOCK + 300 - 36_000,
          executionBlock: BLOCK + 300,
          blocksUntilExecution: 300,
          estimatedSecondsUntilExecution: 3_600,
          phase: "imminent",
          stakeTao: "999.000000000",
          validatorHotkeys: ["hk-d"],
          highStakeValidator: false,
        },
        {
          oldColdkey: "ck-far",
          newColdkey: "ck-far-new",
          scheduledBlock: BLOCK + 20_000 - 36_000,
          executionBlock: BLOCK + 20_000,
          blocksUntilExecution: 20_000,
          estimatedSecondsUntilExecution: 240_000,
          phase: "pending",
          stakeTao: "5000.000000000",
          validatorHotkeys: ["hk-a", "hk-b"],
          highStakeValidator: true,
        },
      ],
      alerts: [
        {
          severity: "critical",
          oldColdkey: "ck-soon",
          newColdkey: "ck-soon-new",
          executionBlock: BLOCK + 100,
          blocksUntilExecution: 100,
          message: "validator coldkey ck-soon (2000.000000000 TAO, 1 validator hotkeys) swaps to ck-soon-new and executes in 100 blocks",
        },
        {
          severity: "warn",
          oldColdkey: "ck-far",
          newColdkey: "ck-far-new",
          executionBlock: BLOCK + 20_000,
          blocksUntilExecution: 20_000,
          message: "validator coldkey ck-far (5000.000000000 TAO, 2 validator hotkeys) swaps to ck-far-new and executes in 20000 blocks",
        },
      ],
    });
  });

  it("reports ok with no scheduled swaps", () => {
    expect(evaluateColdkeySwaps(BLOCK, [])).toMatchObject({ status: "ok", swapCount: 0, swaps: [], alerts: [] });
  });

  it("reports warn when only pending swaps alert", () => {
    const report = evaluateColdkeySwaps(BLOCK, [swap("ck-far", BLOCK + 10_000, 5_000n, ["hk"])]);
    expect(report.status).toBe("warn");
    expect(report.alerts.map((a) => a.severity)).toEqual(["warn"]);
  });

  it("treats swaps past their execution block as due with a zero countdown", () => {
    const report = evaluateColdkeySwaps(BLOCK, [swap("ck-late", BLOCK - 5, 5_000n, ["hk"])]);
    expect(report.swaps[0]).toMatchObject({ phase: "due", blocksUntilExecution: 0, estimatedSecondsUntilExecution: 0 });
    expect(report.alerts[0]).toMatchObject({ severity: "critical" });
    expect(report.alerts[0].message).toMatch(/is due now$/);
  });

  it("includes the imminent window boundary", () => {
    const swaps = [swap("ck-edge", BLOCK + 50, 1n), swap("ck-out", BLOCK + 51, 1n)];
    const phases = evaluateColdkeySwaps(BLOCK, swaps, { imminentWithinBlocks: 50 }).swaps.map((s) => s.phase);
    expect(phases).toEqual(["imminent", "pending"]);
    expect(evaluateColdkeySwaps(BLOCK, swaps, { imminentWithinBlocks: 0 }).swaps.map((s) => s.phase)).toEqual([
      "pending",
      "pending",
    ]);
  });

  it("alerts at exactly the threshold and supports fractional thresholds", () => {
    const exact = [swap("ck", BLOCK + 10, 1_000n, ["hk"])];
    expect(evaluateColdkeySwaps(BLOCK, exact).swaps[0].highStakeValidator).toBe(true);
    const fractional = [{ ...swap("ck", BLOCK + 10, 0n, ["hk"]), stakeRao: 1_500_000_000n }];
    expect(evaluateColdkeySwaps(BLOCK, fractional, { highStakeThresholdTao: 1.5 }).alerts).toHaveLength(1);
    expect(evaluateColdkeySwaps(BLOCK, fractional, { highStakeThresholdTao: 1.500000001 }).alerts).toHaveLength(0);
  });

  it("never alerts on non-validator coldkeys, even with a zero threshold", () => {
    const report = evaluateColdkeySwaps(BLOCK, [swap("ck", BLOCK, 1_000_000n)], { highStakeThresholdTao: 0 });
    expect(report.alerts).toEqual([]);
    expect(report.status).toBe("ok");
  });

  it("orders swaps sharing an execution block by old coldkey", () => {
    const swaps = [swap("ck-b", BLOCK + 1, 1n), swap("ck-a", BLOCK + 1, 1n), swap("ck-c", BLOCK, 1n)];
    expect(evaluateColdkeySwaps(BLOCK, swaps).swaps.map((s) => s.oldColdkey)).toEqual(["ck-c", "ck-a", "ck-b"]);
  });

  it("rejects malformed swaps and options", () => {
    expect(() => evaluateColdkeySwaps(BLOCK, [swap("ck", BLOCK, 1n), swap("ck", BLOCK + 1, 1n)])).toThrow(
      "duplicate scheduled swap for coldkey ck",
    );
    expect(() => evaluateColdkeySwaps(BLOCK, [swap("ck", BLOCK, 1n, [], BLOCK + 1)])).toThrow(
      "executes before it was scheduled",
    );
    expect(() => evaluateColdkeySwaps(BLOCK, [swap("ck", BLOCK, -1n)])).toThrow("negative stake");
    expect(() => evaluateColdkeySwaps(BLOCK, [swap("ck", 1.5, 1n, [], 0)])).toThrow("executionBlock");
    expect(() => evaluateColdkeySwaps(BLOCK, [swap("ck", BLOCK, 1n, [], -1)])).toThrow("scheduledBlock");
    expect(() => evaluateColdkeySwaps(-1, [])).toThrow(RangeError);
    expect(() => evaluateColdkeySwaps(BLOCK, [], { highStakeThresholdTao: -1 })).toThrow("highStakeThresholdTao");
    expect(() => evaluateColdkeySwaps(BLOCK, [], { highStakeThresholdTao: Number.NaN })).toThrow("highStakeThresholdTao");
    expect(() => evaluateColdkeySwaps(BLOCK, [], { imminentWithinBlocks: 2.5 })).toThrow("imminentWithinBlocks");
  });

  it("is deterministic, independent of input order, and does not mutate its input", () => {
    const swaps = sampleSwaps();
    const before = structuredClone(swaps);
    const first = evaluateColdkeySwaps(BLOCK, swaps);
    expect(evaluateColdkeySwaps(BLOCK, swaps)).toEqual(first);
    expect(evaluateColdkeySwaps(BLOCK, [...swaps].reverse())).toEqual(first);
    expect(swaps).toEqual(before);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });
});

describe("sn0_coldkey_swap_alert handler", () => {
  it("serves the tool through handleMcpRequest", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_coldkey_swap_alert", arguments: { highStakeThresholdTao: 10_000, imminentWithinBlocks: 50 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({
      block: BLOCK,
      status: "ok",
      highStakeThresholdTao: "10000.000000000",
      imminentWithinBlocks: 50,
      swapCount: 4,
      alerts: [],
    });
  });

  it("asks the guard to approve a non-mutating hub call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    setup(sampleSwaps(), guard).handlers[COLDKEY_SWAP_ALERT_TOOL]({});
    expect(seen).toEqual([
      { toolName: "sn0_coldkey_swap_alert", netuid: 0, mutatesState: false, payloadBytes: 2, timestampMs: 0 },
    ]);
  });

  it("rejects invalid arguments", () => {
    const handler = setup().handlers[COLDKEY_SWAP_ALERT_TOOL];
    expect(() => handler({ highStakeThresholdTao: -1 })).toThrow(RangeError);
    expect(() => handler({ highStakeThresholdTao: "1" })).toThrow("highStakeThresholdTao");
    expect(() => handler({ highStakeThresholdTao: Number.POSITIVE_INFINITY })).toThrow("highStakeThresholdTao");
    expect(() => handler({ imminentWithinBlocks: -1 })).toThrow("imminentWithinBlocks");
    expect(() => handler({ imminentWithinBlocks: 1.5 })).toThrow("imminentWithinBlocks");
    expect(() => handler({ verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses extrinsic-style arguments before consulting the guard", () => {
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 });
    const handler = setup(sampleSwaps(), guard).handlers[COLDKEY_SWAP_ALERT_TOOL];
    for (const key of ["submit", "sign", "extrinsic", "swap", "cancel", "mnemonic"]) {
      expect(() => handler({ [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_coldkey_swap_alert" is read-only (argument "${key}")`,
      );
    }
  });

  it("reports a guard rejection as a tool error", () => {
    const guard = new CallGuard({ ...openPolicy, allowedNetuids: [1] });
    const { definition, handlers } = setup(sampleSwaps(), guard);
    const response = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sn0_coldkey_swap_alert", arguments: {} } },
      [definition],
      handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_coldkey_swap_alert failed: guard rejected call: netuid 0 is not in the allowed netuids",
    });
  });
});
