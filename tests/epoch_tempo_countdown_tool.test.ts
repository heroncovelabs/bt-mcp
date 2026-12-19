import { describe, expect, it } from "vitest";
import {
  buildEpochTempoCountdownTool,
  computeEpochTempoCountdown,
  DEFAULT_SECONDS_PER_BLOCK,
  EPOCH_TEMPO_COUNTDOWN_TOOL,
  EPOCH_TEMPO_COUNTDOWN_TOOL_NAME,
  type EpochTempoCountdownToolDeps,
  type EpochTempoState,
} from "../src/epoch_tempo_countdown_tool.js";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function makeDeps(overrides: Partial<EpochTempoCountdownToolDeps> = {}): EpochTempoCountdownToolDeps {
  return {
    state: { netuid: 1, block: 1000, tempo: 360, network: "finney" },
    guard: new CallGuard(openPolicy),
    now: () => 0,
    ...overrides,
  };
}

function setup(overrides: Partial<EpochTempoCountdownToolDeps> = {}) {
  const tool = buildEpochTempoCountdownTool(makeDeps(overrides));
  const handler = tool.handlers[tool.definition.qualifiedName];
  return { tool, handler };
}

function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
  return handleMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool.definition.qualifiedName, arguments: args },
    },
    [tool.definition],
    tool.handlers,
  );
}

describe("computeEpochTempoCountdown", () => {
  it("counts remaining blocks and seconds until the next epoch", () => {
    expect(computeEpochTempoCountdown({ netuid: 1, block: 1000, tempo: 360 })).toEqual({
      netuid: 1,
      block: 1000,
      tempo: 360,
      secondsPerBlock: 12,
      epochIndex: 2,
      blocksSinceLastEpoch: 281,
      blocksRemaining: 80,
      lastEpochBlock: 719,
      nextEpochBlock: 1080,
      estimatedSecondsRemaining: 960,
      isEpochBlock: false,
      summary: "SN1 at block #1000: 80 blocks (~960s at 12s/block) until epoch at #1080",
    });
  });

  it("uses the injected seconds-per-block estimate and network label", () => {
    const result = computeEpochTempoCountdown(
      { netuid: 4, block: 50, tempo: 99, network: "testnet" },
      { secondsPerBlock: 6 },
    );
    expect(result).toMatchObject({
      netuid: 4,
      block: 50,
      tempo: 99,
      secondsPerBlock: 6,
      blocksRemaining: 44,
      nextEpochBlock: 94,
      estimatedSecondsRemaining: 264,
      isEpochBlock: false,
      summary: "SN4 (testnet) at block #50: 44 blocks (~264s at 6s/block) until epoch at #94",
    });
  });

  it("supports fractional seconds per block", () => {
    const result = computeEpochTempoCountdown({ netuid: 0, block: 0, tempo: 1 }, { secondsPerBlock: 0.5 });
    expect(result.estimatedSecondsRemaining).toBe(0);
    expect(computeEpochTempoCountdown({ netuid: 0, block: 1, tempo: 1 }, { secondsPerBlock: 2.5 })).toMatchObject({
      blocksRemaining: 1,
      estimatedSecondsRemaining: 2.5,
    });
  });

  it("reports a zero countdown on an epoch block", () => {
    const result = computeEpochTempoCountdown({ netuid: 1, block: 1080, tempo: 360 });
    expect(result).toMatchObject({
      epochIndex: 3,
      blocksSinceLastEpoch: 0,
      blocksRemaining: 0,
      lastEpochBlock: 1080,
      nextEpochBlock: 1080,
      estimatedSecondsRemaining: 0,
      isEpochBlock: true,
      summary: "SN1 at block #1080: epoch block (0 blocks remaining, next epoch #1080)",
    });
  });

  it("rolls over to the next tempo right after an epoch block", () => {
    expect(computeEpochTempoCountdown({ netuid: 1, block: 1081, tempo: 360 })).toMatchObject({
      epochIndex: 3,
      blocksSinceLastEpoch: 1,
      blocksRemaining: 360,
      lastEpochBlock: 1080,
      nextEpochBlock: 1441,
      estimatedSecondsRemaining: 4320,
      isEpochBlock: false,
    });
  });

  it("counts down to one block before the boundary", () => {
    expect(computeEpochTempoCountdown({ netuid: 1, block: 1079, tempo: 360 })).toMatchObject({
      blocksRemaining: 1,
      nextEpochBlock: 1080,
      estimatedSecondsRemaining: 12,
      isEpochBlock: false,
    });
  });

  it("handles genesis before the first epoch", () => {
    expect(computeEpochTempoCountdown({ netuid: 4, block: 0, tempo: 99 })).toMatchObject({
      epochIndex: 0,
      blocksSinceLastEpoch: 6,
      blocksRemaining: 94,
      lastEpochBlock: null,
      nextEpochBlock: 94,
      estimatedSecondsRemaining: 1128,
    });
  });

  it("handles tempo 1 and the largest block height", () => {
    expect(computeEpochTempoCountdown({ netuid: 0, block: 0, tempo: 1 })).toMatchObject({
      blocksRemaining: 0,
      isEpochBlock: true,
    });
    expect(computeEpochTempoCountdown({ netuid: 0, block: 1, tempo: 1 })).toMatchObject({
      blocksRemaining: 1,
      nextEpochBlock: 2,
      isEpochBlock: false,
    });
    const last = computeEpochTempoCountdown(
      { netuid: 65_535, block: 0xffff_ffff, tempo: 65_535 },
      { secondsPerBlock: 12 },
    );
    expect(last.blocksRemaining).toBeGreaterThanOrEqual(0);
    expect(last.blocksRemaining).toBeLessThanOrEqual(65_535);
    expect(last.nextEpochBlock).toBe(last.block + last.blocksRemaining);
    expect(last.estimatedSecondsRemaining).toBe(last.blocksRemaining * 12);
  });

  it("defaults to 12 seconds per block", () => {
    expect(DEFAULT_SECONDS_PER_BLOCK).toBe(12);
    expect(computeEpochTempoCountdown({ netuid: 1, block: 1000, tempo: 360 }, {}).secondsPerBlock).toBe(12);
    expect(computeEpochTempoCountdown({ netuid: 1, block: 1000, tempo: 360 }).secondsPerBlock).toBe(12);
  });

  it("does not mutate the injected state", () => {
    const state: EpochTempoState = Object.freeze({ netuid: 1, block: 1000, tempo: 360 });
    computeEpochTempoCountdown(state, Object.freeze({ secondsPerBlock: 12 }));
    expect(state).toEqual({ netuid: 1, block: 1000, tempo: 360 });
  });

  it.each([
    ["negative block", { netuid: 1, block: -1, tempo: 360 }, {}, /block/],
    ["fractional block", { netuid: 1, block: 1.5, tempo: 360 }, {}, /block/],
    ["block above u32", { netuid: 1, block: 2 ** 32, tempo: 360 }, {}, /block/],
    ["non-numeric block", { netuid: 1, block: "1000" as unknown as number, tempo: 360 }, {}, /block/],
    ["NaN block", { netuid: 1, block: Number.NaN, tempo: 360 }, {}, /block/],
    ["negative netuid", { netuid: -1, block: 0, tempo: 360 }, {}, /netuid/],
    ["netuid above u16", { netuid: 65_536, block: 0, tempo: 360 }, {}, /netuid/],
    ["fractional netuid", { netuid: 1.5, block: 0, tempo: 360 }, {}, /netuid/],
    ["tempo 0", { netuid: 1, block: 0, tempo: 0 }, {}, /tempo/],
    ["negative tempo", { netuid: 1, block: 0, tempo: -5 }, {}, /tempo/],
    ["tempo above u16", { netuid: 1, block: 0, tempo: 65_536 }, {}, /tempo/],
    ["fractional tempo", { netuid: 1, block: 0, tempo: 1.5 }, {}, /tempo/],
    ["zero secondsPerBlock", { netuid: 1, block: 0, tempo: 360 }, { secondsPerBlock: 0 }, /secondsPerBlock/],
    ["negative secondsPerBlock", { netuid: 1, block: 0, tempo: 360 }, { secondsPerBlock: -12 }, /secondsPerBlock/],
    [
      "non-finite secondsPerBlock",
      { netuid: 1, block: 0, tempo: 360 },
      { secondsPerBlock: Number.POSITIVE_INFINITY },
      /secondsPerBlock/,
    ],
    [
      "NaN secondsPerBlock",
      { netuid: 1, block: 0, tempo: 360 },
      { secondsPerBlock: Number.NaN },
      /secondsPerBlock/,
    ],
  ])("rejects %s", (_label, state, asOf, error) => {
    expect(() => computeEpochTempoCountdown(state as EpochTempoState, asOf)).toThrow(error);
  });

  it("rejects a non-object state", () => {
    expect(() => computeEpochTempoCountdown(null as unknown as EpochTempoState)).toThrow(TypeError);
  });
});

describe("buildEpochTempoCountdownTool", () => {
  it("registers epoch_tempo_countdown under the hub netuid with a closed schema", () => {
    const { tool } = setup();
    expect(EPOCH_TEMPO_COUNTDOWN_TOOL_NAME).toBe("epoch_tempo_countdown");
    expect(EPOCH_TEMPO_COUNTDOWN_TOOL).toBe("sn0_epoch_tempo_countdown");
    expect(tool.definition.qualifiedName).toBe("sn0_epoch_tempo_countdown");
    expect(tool.definition.name).toBe("epoch_tempo_countdown");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.description).toMatch(/read-only/i);
    expect(tool.definition.inputSchema).toMatchObject({
      type: "object",
      properties: {
        netuid: { type: "integer", minimum: 0, maximum: 65_535 },
        block: { type: "integer", minimum: 0 },
        tempo: { type: "integer", minimum: 1, maximum: 65_535 },
        secondsPerBlock: { type: "number" },
      },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_epoch_tempo_countdown"]);
  });

  it("computes from injected state when only netuid is supplied", () => {
    const { handler } = setup();
    expect(handler({ netuid: 1 })).toMatchObject({
      netuid: 1,
      block: 1000,
      tempo: 360,
      blocksRemaining: 80,
      nextEpochBlock: 1080,
      estimatedSecondsRemaining: 960,
    });
  });

  it("lets per-call block, tempo and secondsPerBlock override injected state", () => {
    const { handler } = setup({ asOf: { secondsPerBlock: 6 } });
    expect(handler({ netuid: 4, block: 50, tempo: 99 })).toMatchObject({
      netuid: 4,
      block: 50,
      tempo: 99,
      secondsPerBlock: 6,
      blocksRemaining: 44,
      estimatedSecondsRemaining: 264,
    });
    expect(handler({ netuid: 1, block: 1080, tempo: 360, secondsPerBlock: 12 })).toMatchObject({
      blocksRemaining: 0,
      isEpochBlock: true,
      secondsPerBlock: 12,
      estimatedSecondsRemaining: 0,
    });
  });

  it("returns byte-identical JSON across repeated calls regardless of key order", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 4, block: 50, tempo: 99, secondsPerBlock: 6 });
    const second = call(tool, { secondsPerBlock: 6, tempo: 99, block: 50, netuid: 4 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({
      netuid: 4,
      block: 50,
      tempo: 99,
      blocksRemaining: 44,
      nextEpochBlock: 94,
      estimatedSecondsRemaining: 264,
      isEpochBlock: false,
    });
  });

  it("handles an epoch block through handleMcpRequest", () => {
    const { tool } = setup();
    const response = call(tool, { netuid: 1, block: 1080 });
    expect(response.error).toBeUndefined();
    const text = (response.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({ blocksRemaining: 0, isEpochBlock: true });
  });

  it.each([
    [{}, /netuid must be an integer/],
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: "1" }, /netuid must be an integer/],
    [{ netuid: 1.5 }, /netuid must be an integer/],
    [{ netuid: 1, block: -1 }, /block must be an integer/],
    [{ netuid: 1, block: 2 ** 32 }, /block must be an integer/],
    [{ netuid: 1, block: "1000" }, /block must be an integer/],
    [{ netuid: 1, tempo: 0 }, /tempo must be an integer/],
    [{ netuid: 1, tempo: 65_536 }, /tempo must be an integer/],
    [{ netuid: 1, tempo: 2.5 }, /tempo must be an integer/],
    [{ netuid: 1, secondsPerBlock: 0 }, /secondsPerBlock must be a positive finite number/],
    [{ netuid: 1, secondsPerBlock: -1 }, /secondsPerBlock must be a positive finite number/],
    [{ netuid: 1, secondsPerBlock: "12" }, /secondsPerBlock must be a positive finite number/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(error);
  });

  it.each(["submit", "sign", "extrinsic", "transfer", "stake", "privateKey"])(
    "rejects mutating argument %s as read-only",
    (key) => {
      const { handler } = setup();
      expect(() => handler({ netuid: 1, [key]: true })).toThrow(
        new RegExp(`"${key}" is not accepted; sn0_epoch_tempo_countdown is read-only`),
      );
    },
  );

  it("rejects unknown arguments and non-object arguments", () => {
    const { handler } = setup();
    expect(() => handler({ netuid: 1, commit: true })).toThrow(
      /unknown argument "commit"; sn0_epoch_tempo_countdown is read-only/,
    );
    expect(() => handler(null as unknown as Record<string, unknown>)).toThrow(TypeError);
    expect(() => handler([] as unknown as Record<string, unknown>)).toThrow(TypeError);
  });

  it("validates injected state and reports failures as tool errors", () => {
    const { tool } = setup({ state: { netuid: 1, block: 1000, tempo: 0 } });
    expect(call(tool, { netuid: 1 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_epoch_tempo_countdown failed: tempo must be an integer between 1 and 65535, got 0",
    });
  });

  it("does not invoke the guard for invalid arguments", () => {
    let checks = 0;
    const guard = new CallGuard(openPolicy);
    const original = guard.check.bind(guard);
    guard.check = (request) => {
      checks += 1;
      return original(request);
    };
    const { handler } = setup({ guard });
    expect(() => handler({ netuid: 1, tempo: 0 })).toThrow(/tempo/);
    expect(() => handler({ netuid: 1, submit: true })).toThrow(/read-only/);
    expect(checks).toBe(0);
    handler({ netuid: 1 });
    expect(checks).toBe(1);
  });

  it("asks the guard to approve a non-mutating call before computing", () => {
    const calls: { toolName: string; netuid: number; mutatesState: boolean }[] = [];
    const guard = new CallGuard({ ...openPolicy, allowedNetuids: [1] });
    const original = guard.check.bind(guard);
    guard.check = (request) => {
      calls.push({ toolName: request.toolName, netuid: request.netuid, mutatesState: request.mutatesState === true });
      return original(request);
    };
    const { handler } = setup({ guard });
    expect(() => handler({ netuid: 4 })).toThrow(
      /guard rejected call: netuid 4 is not in the allowed netuids/,
    );
    expect(calls).toEqual([{ toolName: "sn0_epoch_tempo_countdown", netuid: 4, mutatesState: false }]);
    expect(handler({ netuid: 1 })).toMatchObject({ netuid: 1, blocksRemaining: 80 });
  });

  it("keeps working with a guard that is not read-only, always flagging non-mutating calls", () => {
    const seen: boolean[] = [];
    const guard = new CallGuard({ ...openPolicy, readOnly: false });
    const original = guard.check.bind(guard);
    guard.check = (request) => {
      seen.push(request.mutatesState === true);
      return original(request);
    };
    const { handler } = setup({ guard });
    expect(handler({ netuid: 1 })).toMatchObject({ blocksRemaining: 80 });
    expect(seen).toEqual([false]);
  });

  it("forwards the injected clock to the guard as the call timestamp", () => {
    const stamps: number[] = [];
    const guard = new CallGuard(openPolicy);
    const original = guard.check.bind(guard);
    guard.check = (request) => {
      stamps.push(request.timestampMs);
      return original(request);
    };
    let tick = 0;
    const { handler } = setup({ guard, now: () => (tick += 1000) });
    handler({ netuid: 1 });
    handler({ netuid: 1 });
    expect(stamps).toEqual([1000, 2000]);
  });

  it("enforces the guard rate limit", () => {
    const { handler } = setup({ guard: new CallGuard({ ...openPolicy, maxCallsPerMinute: 1 }) });
    handler({ netuid: 1 });
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call/);
  });

  it("rejects payloads above the guard limit", () => {
    const { handler } = setup({ guard: new CallGuard({ ...openPolicy, maxPayloadBytes: 4 }) });
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call/);
  });
});
