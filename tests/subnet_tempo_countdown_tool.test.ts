import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetTempoCountdownTool,
  computeSubnetTempoCountdown,
  SUBNET_TEMPO_COUNTDOWN_TOOL,
  SUBNET_TEMPO_COUNTDOWN_TOOL_NAME,
  type SubnetTempoCountdownInput,
  type SubnetTempoCountdownToolDeps,
} from "../src/subnet_tempo_countdown_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(overrides: Partial<SubnetTempoCountdownToolDeps> = {}) {
  const tool = buildSubnetTempoCountdownTool({
    state: { block: 1000, tempos: { 1: 360, 4: 99 } },
    guard: new CallGuard(openPolicy),
    now: () => 0,
    ...overrides,
  });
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

describe("computeSubnetTempoCountdown", () => {
  it("counts blocks remaining until the next tempo boundary", () => {
    expect(computeSubnetTempoCountdown({ netuid: 1, block: 1000, tempo: 360 })).toEqual({
      netuid: 1,
      block: 1000,
      tempo: 360,
      blocksRemaining: 80,
      blocksSinceLastBoundary: 281,
      lastBoundaryBlock: 719,
      nextBoundaryBlock: 1080,
      isBoundaryBlock: false,
    });
  });

  it("reports a zero countdown on a boundary block", () => {
    expect(computeSubnetTempoCountdown({ netuid: 1, block: 1080, tempo: 360 })).toMatchObject({
      blocksRemaining: 0,
      blocksSinceLastBoundary: 0,
      lastBoundaryBlock: 1080,
      nextBoundaryBlock: 1080,
      isBoundaryBlock: true,
    });
  });

  it("counts down to one block before the boundary and rolls over after it", () => {
    expect(computeSubnetTempoCountdown({ netuid: 1, block: 1079, tempo: 360 })).toMatchObject({
      blocksRemaining: 1,
      nextBoundaryBlock: 1080,
      isBoundaryBlock: false,
    });
    expect(computeSubnetTempoCountdown({ netuid: 1, block: 1081, tempo: 360 })).toMatchObject({
      blocksRemaining: 360,
      blocksSinceLastBoundary: 1,
      lastBoundaryBlock: 1080,
      nextBoundaryBlock: 1441,
    });
  });

  it("offsets boundaries by netuid", () => {
    expect(computeSubnetTempoCountdown({ netuid: 2, block: 1000, tempo: 360 }).nextBoundaryBlock).toBe(1079);
  });

  it("reports no previous boundary at genesis", () => {
    expect(computeSubnetTempoCountdown({ netuid: 4, block: 0, tempo: 99 })).toMatchObject({
      blocksRemaining: 94,
      blocksSinceLastBoundary: 6,
      lastBoundaryBlock: null,
      nextBoundaryBlock: 94,
    });
  });

  it("handles tempo 1 and the largest block height", () => {
    expect(computeSubnetTempoCountdown({ netuid: 0, block: 0, tempo: 1 }).isBoundaryBlock).toBe(true);
    expect(computeSubnetTempoCountdown({ netuid: 0, block: 1, tempo: 1 }).blocksRemaining).toBe(1);
    const last = computeSubnetTempoCountdown({ netuid: 65_535, block: 0xffff_ffff, tempo: 65_535 });
    expect(last.blocksRemaining).toBeLessThanOrEqual(65_535);
    expect(last.nextBoundaryBlock).toBe(last.block + last.blocksRemaining);
  });

  it("is deterministic and does not mutate its input", () => {
    const input: SubnetTempoCountdownInput = Object.freeze({ netuid: 4, block: 50, tempo: 99 });
    const first = computeSubnetTempoCountdown(input);
    expect(JSON.stringify(computeSubnetTempoCountdown(input))).toBe(JSON.stringify(first));
    expect(input).toEqual({ netuid: 4, block: 50, tempo: 99 });
  });

  it.each([
    ["negative block", { netuid: 1, block: -1, tempo: 360 }, /block/],
    ["fractional block", { netuid: 1, block: 1.5, tempo: 360 }, /block/],
    ["block above u32", { netuid: 1, block: 2 ** 32, tempo: 360 }, /block/],
    ["NaN block", { netuid: 1, block: Number.NaN, tempo: 360 }, /block/],
    ["negative netuid", { netuid: -1, block: 0, tempo: 360 }, /netuid/],
    ["netuid above u16", { netuid: 65_536, block: 0, tempo: 360 }, /netuid/],
    ["tempo 0", { netuid: 1, block: 0, tempo: 0 }, /tempo/],
    ["tempo above u16", { netuid: 1, block: 0, tempo: 65_536 }, /tempo/],
    ["fractional tempo", { netuid: 1, block: 0, tempo: 1.5 }, /tempo/],
  ])("rejects %s", (_label, input, error) => {
    expect(() => computeSubnetTempoCountdown(input)).toThrow(error);
  });
});

describe("buildSubnetTempoCountdownTool", () => {
  it("registers subnet_tempo_countdown under the hub netuid with a closed schema", () => {
    const { tool } = setup();
    expect(SUBNET_TEMPO_COUNTDOWN_TOOL_NAME).toBe("subnet_tempo_countdown");
    expect(SUBNET_TEMPO_COUNTDOWN_TOOL).toBe("sn0_subnet_tempo_countdown");
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_tempo_countdown");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.description).toMatch(/read-only/i);
    expect(tool.definition.inputSchema).toMatchObject({
      type: "object",
      properties: {
        netuid: { type: "integer", minimum: 0, maximum: 65_535 },
        block: { type: "integer", minimum: 0 },
      },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_tempo_countdown"]);
  });

  it("computes from the injected block and the subnet's injected tempo", () => {
    const { handler } = setup();
    expect(handler({ netuid: 1 })).toMatchObject({ block: 1000, tempo: 360, blocksRemaining: 80 });
    expect(handler({ netuid: 4 })).toMatchObject({ block: 1000, tempo: 99, nextBoundaryBlock: 1094 });
  });

  it("lets a per-call block override the injected block", () => {
    const { handler } = setup();
    expect(handler({ netuid: 1, block: 1080 })).toMatchObject({ blocksRemaining: 0, isBoundaryBlock: true });
  });

  it("returns byte-identical JSON regardless of argument key order", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 4, block: 50 });
    const second = call(tool, { block: 50, netuid: 4 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({ netuid: 4, block: 50, blocksRemaining: 44, nextBoundaryBlock: 94 });
  });

  it("rejects a netuid without an injected tempo", () => {
    const { handler } = setup();
    expect(() => handler({ netuid: 7 })).toThrow(/no tempo known for netuid 7/);
  });

  it.each([
    [{}, /netuid must be an integer/],
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: "1" }, /netuid must be an integer/],
    [{ netuid: 1, block: -1 }, /block must be an integer/],
    [{ netuid: 1, block: 2 ** 32 }, /block must be an integer/],
    [{ netuid: 1, block: "1000" }, /block must be an integer/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(error);
  });

  it("rejects unknown, mutating and non-object arguments", () => {
    const { handler } = setup();
    expect(() => handler({ netuid: 1, submit: true })).toThrow(
      /unknown argument "submit"; sn0_subnet_tempo_countdown is read-only/,
    );
    expect(() => handler({ netuid: 1, tempo: 10 })).toThrow(/unknown argument "tempo"/);
    expect(() => handler(null as unknown as Record<string, unknown>)).toThrow(TypeError);
    expect(() => handler([] as unknown as Record<string, unknown>)).toThrow(TypeError);
  });

  it("reports an invalid injected tempo as a tool error", () => {
    const { tool } = setup({ state: { block: 1000, tempos: { 1: 0 } } });
    expect(call(tool, { netuid: 1 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_tempo_countdown failed: tempo must be an integer between 1 and 65535, got 0",
    });
  });

  it("asks the guard to approve a non-mutating call with the injected timestamp", () => {
    const seen: { netuid: number; mutatesState: boolean; timestampMs: number }[] = [];
    const guard = new CallGuard({ ...openPolicy, allowedNetuids: [1] });
    const original = guard.check.bind(guard);
    guard.check = (request) => {
      seen.push({ netuid: request.netuid, mutatesState: request.mutatesState === true, timestampMs: request.timestampMs });
      return original(request);
    };
    const { handler } = setup({ guard, now: () => 5000 });
    expect(() => handler({ netuid: 4 })).toThrow(/guard rejected call/);
    expect(handler({ netuid: 1 })).toMatchObject({ blocksRemaining: 80 });
    expect(seen).toEqual([
      { netuid: 4, mutatesState: false, timestampMs: 5000 },
      { netuid: 1, mutatesState: false, timestampMs: 5000 },
    ]);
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
    expect(() => handler({ netuid: 1, block: -1 })).toThrow(/block/);
    expect(() => handler({ netuid: 7 })).toThrow(/no tempo/);
    expect(checks).toBe(0);
  });

  it("enforces the guard rate limit", () => {
    const { handler } = setup({ guard: new CallGuard({ ...openPolicy, maxCallsPerMinute: 1 }) });
    handler({ netuid: 1 });
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call/);
  });
});
