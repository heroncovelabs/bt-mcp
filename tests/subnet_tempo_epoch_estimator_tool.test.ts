import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetTempoEpochEstimatorTool,
  estimateSubnetTempoEpochs,
  SUBNET_TEMPO_EPOCH_ESTIMATOR_QUALIFIED_NAME,
  SUBNET_TEMPO_EPOCH_ESTIMATOR_TOOL_NAME,
  type SubnetTempoEpochEstimatorToolDeps,
  type SubnetTempoEpochState,
} from "../src/subnet_tempo_epoch_estimator_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(overrides: Partial<SubnetTempoEpochEstimatorToolDeps> = {}) {
  const tool = buildSubnetTempoEpochEstimatorTool({
    tempos: [
      { netuid: 1, tempo: 360 },
      { netuid: 4, tempo: 99 },
    ],
    currentBlock: { block: 1000 },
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

describe("estimateSubnetTempoEpochs", () => {
  it("counts epoch blocks between the current and target block", () => {
    // SN1 with tempo 360 runs epochs at blocks 719, 1080, 1441, 1802, ...
    expect(estimateSubnetTempoEpochs({ netuid: 1, tempo: 360, currentBlock: 1000, targetBlock: 2000 })).toEqual({
      netuid: 1,
      tempo: 360,
      currentBlock: 1000,
      targetBlock: 2000,
      blocksRemaining: 1000,
      epochsRemaining: 3,
      firstEpochBlock: 1080,
      lastEpochBlock: 1802,
      summary: "SN1 (tempo 360): 3 epoch(s) in 1000 blocks from #1000 to #2000",
    });
  });

  it("excludes an epoch running at the current block and includes one at the target", () => {
    expect(estimateSubnetTempoEpochs({ netuid: 1, tempo: 360, currentBlock: 1080, targetBlock: 1441 })).toMatchObject({
      blocksRemaining: 361,
      epochsRemaining: 1,
      firstEpochBlock: 1441,
      lastEpochBlock: 1441,
    });
  });

  it("reports no epochs when the target falls before the next epoch block", () => {
    expect(estimateSubnetTempoEpochs({ netuid: 1, tempo: 360, currentBlock: 1000, targetBlock: 1079 })).toMatchObject({
      blocksRemaining: 79,
      epochsRemaining: 0,
      firstEpochBlock: null,
      lastEpochBlock: null,
    });
  });

  it("reports no epochs when the target equals the current block", () => {
    expect(estimateSubnetTempoEpochs({ netuid: 1, tempo: 360, currentBlock: 1080, targetBlock: 1080 })).toMatchObject({
      blocksRemaining: 0,
      epochsRemaining: 0,
      firstEpochBlock: null,
      lastEpochBlock: null,
      summary: "SN1 (tempo 360): 0 epoch(s) in 0 blocks from #1080 to #1080",
    });
  });

  it("handles tempo 1 from genesis", () => {
    // SN0 with tempo 1 runs an epoch on every even block.
    expect(estimateSubnetTempoEpochs({ netuid: 0, tempo: 1, currentBlock: 0, targetBlock: 10 })).toMatchObject({
      epochsRemaining: 5,
      firstEpochBlock: 2,
      lastEpochBlock: 10,
    });
  });

  it("handles the largest block height", () => {
    const max = 0xffff_ffff;
    expect(
      estimateSubnetTempoEpochs({ netuid: 65_535, tempo: 65_535, currentBlock: max, targetBlock: max }),
    ).toMatchObject({ blocksRemaining: 0, epochsRemaining: 0, firstEpochBlock: null });
    const span = estimateSubnetTempoEpochs({ netuid: 7, tempo: 360, currentBlock: 0, targetBlock: max });
    expect(span.epochsRemaining).toBe(Math.floor((max + 9) / 361) - Math.floor(9 / 361));
    expect(span.lastEpochBlock).toBeLessThanOrEqual(max);
  });

  it("matches a brute-force count of epoch blocks", () => {
    for (const [netuid, tempo] of [
      [0, 1],
      [3, 7],
      [12, 10],
    ]) {
      const epochBlocks: number[] = [];
      for (let block = 51; block <= 200; block += 1) {
        if ((block + netuid + 1) % (tempo + 1) === tempo) epochBlocks.push(block);
      }
      expect(estimateSubnetTempoEpochs({ netuid, tempo, currentBlock: 50, targetBlock: 200 })).toMatchObject({
        epochsRemaining: epochBlocks.length,
        firstEpochBlock: epochBlocks[0],
        lastEpochBlock: epochBlocks[epochBlocks.length - 1],
      });
    }
  });

  it("does not mutate the injected state", () => {
    const state: SubnetTempoEpochState = Object.freeze({ netuid: 1, tempo: 360, currentBlock: 1000, targetBlock: 2000 });
    estimateSubnetTempoEpochs(state);
    expect(state).toEqual({ netuid: 1, tempo: 360, currentBlock: 1000, targetBlock: 2000 });
  });

  it.each([
    ["tempo 0", { netuid: 1, tempo: 0, currentBlock: 0, targetBlock: 10 }, /tempo/],
    ["tempo above u16", { netuid: 1, tempo: 65_536, currentBlock: 0, targetBlock: 10 }, /tempo/],
    ["fractional tempo", { netuid: 1, tempo: 1.5, currentBlock: 0, targetBlock: 10 }, /tempo/],
    ["negative netuid", { netuid: -1, tempo: 360, currentBlock: 0, targetBlock: 10 }, /netuid/],
    ["netuid above u16", { netuid: 65_536, tempo: 360, currentBlock: 0, targetBlock: 10 }, /netuid/],
    ["negative currentBlock", { netuid: 1, tempo: 360, currentBlock: -1, targetBlock: 10 }, /currentBlock/],
    ["NaN currentBlock", { netuid: 1, tempo: 360, currentBlock: Number.NaN, targetBlock: 10 }, /currentBlock/],
    ["targetBlock above u32", { netuid: 1, tempo: 360, currentBlock: 0, targetBlock: 2 ** 32 }, /targetBlock/],
    ["string targetBlock", { netuid: 1, tempo: 360, currentBlock: 0, targetBlock: "10" }, /targetBlock/],
    ["target before current", { netuid: 1, tempo: 360, currentBlock: 10, targetBlock: 9 }, /precedes currentBlock/],
  ])("rejects %s", (_label, state, error) => {
    expect(() => estimateSubnetTempoEpochs(state as SubnetTempoEpochState)).toThrow(error);
  });

  it("rejects a non-object state", () => {
    expect(() => estimateSubnetTempoEpochs(null as unknown as SubnetTempoEpochState)).toThrow(TypeError);
  });
});

describe("buildSubnetTempoEpochEstimatorTool", () => {
  it("registers subnet_tempo_epoch_estimator under the hub netuid with a closed schema", () => {
    const { tool } = setup();
    expect(SUBNET_TEMPO_EPOCH_ESTIMATOR_TOOL_NAME).toBe("subnet_tempo_epoch_estimator");
    expect(SUBNET_TEMPO_EPOCH_ESTIMATOR_QUALIFIED_NAME).toBe("sn0_subnet_tempo_epoch_estimator");
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_tempo_epoch_estimator");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.description).toMatch(/read-only/i);
    expect(tool.definition.inputSchema).toMatchObject({
      type: "object",
      required: ["netuid", "targetBlock"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_tempo_epoch_estimator"]);
  });

  it("estimates from the injected tempo and current block records", () => {
    const { handler } = setup();
    expect(handler({ netuid: 1, targetBlock: 2000 })).toMatchObject({
      netuid: 1,
      tempo: 360,
      currentBlock: 1000,
      epochsRemaining: 3,
    });
    // SN4 with tempo 99 runs epochs at blocks 94, 194, ...; 1094 through 1994 lie in (1000, 2000].
    expect(handler({ netuid: 4, targetBlock: 2000 })).toMatchObject({
      tempo: 99,
      epochsRemaining: 10,
      firstEpochBlock: 1094,
      lastEpochBlock: 1994,
    });
  });

  it("returns byte-identical JSON across repeated calls regardless of key order", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 1, targetBlock: 2000 });
    const second = call(tool, { targetBlock: 2000, netuid: 1 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({ epochsRemaining: 3, firstEpochBlock: 1080, lastEpochBlock: 1802 });
  });

  it.each([
    [{ targetBlock: 2000 }, /netuid must be an integer/],
    [{ netuid: -1, targetBlock: 2000 }, /netuid must be an integer/],
    [{ netuid: "1", targetBlock: 2000 }, /netuid must be an integer/],
    [{ netuid: 1 }, /targetBlock must be an integer/],
    [{ netuid: 1, targetBlock: 2 ** 32 }, /targetBlock must be an integer/],
    [{ netuid: 1, targetBlock: 1.5 }, /targetBlock must be an integer/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(error);
  });

  it("rejects unknown, mutating and non-object arguments", () => {
    const { handler } = setup();
    expect(() => handler({ netuid: 1, targetBlock: 2000, submit: true })).toThrow(
      /unknown argument "submit"; sn0_subnet_tempo_epoch_estimator is read-only/,
    );
    expect(() => handler({ netuid: 1, targetBlock: 2000, tempo: 10 })).toThrow(/unknown argument "tempo"/);
    expect(() => handler(null as unknown as Record<string, unknown>)).toThrow(TypeError);
    expect(() => handler([] as unknown as Record<string, unknown>)).toThrow(TypeError);
  });

  it("reports a target before the current block as a tool error", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 1, targetBlock: 999 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_tempo_epoch_estimator failed: targetBlock 999 precedes currentBlock 1000",
    });
  });

  it("rejects missing, duplicate and invalid tempo records", () => {
    expect(() => setup().handler({ netuid: 2, targetBlock: 2000 })).toThrow(/no tempo record for subnet 2/);
    const duplicated = setup({
      tempos: [
        { netuid: 1, tempo: 360 },
        { netuid: 1, tempo: 99 },
      ],
    });
    expect(() => duplicated.handler({ netuid: 1, targetBlock: 2000 })).toThrow(/multiple tempo records for subnet 1/);
    const disabled = setup({ tempos: [{ netuid: 1, tempo: 0 }] });
    expect(() => disabled.handler({ netuid: 1, targetBlock: 2000 })).toThrow(/tempo must be an integer/);
  });

  it("does not mutate the injected records", () => {
    const tempos = Object.freeze([Object.freeze({ netuid: 1, tempo: 360 })]);
    const currentBlock = Object.freeze({ block: 1000 });
    const { handler } = setup({ tempos, currentBlock });
    handler({ netuid: 1, targetBlock: 2000 });
    expect(tempos).toEqual([{ netuid: 1, tempo: 360 }]);
    expect(currentBlock).toEqual({ block: 1000 });
  });

  it("asks the guard to approve a non-mutating call and skips it for invalid arguments", () => {
    const calls: { toolName: string; netuid: number; mutatesState: boolean; timestampMs: number }[] = [];
    const guard = new CallGuard({ ...openPolicy, allowedNetuids: [1] });
    const original = guard.check.bind(guard);
    guard.check = (request) => {
      calls.push({
        toolName: request.toolName,
        netuid: request.netuid,
        mutatesState: request.mutatesState === true,
        timestampMs: request.timestampMs,
      });
      return original(request);
    };
    const { handler } = setup({ guard, now: () => 42 });
    expect(() => handler({ netuid: 1, targetBlock: -1 })).toThrow(/targetBlock/);
    expect(calls).toEqual([]);
    expect(() => handler({ netuid: 4, targetBlock: 2000 })).toThrow(
      /guard rejected call: netuid 4 is not in the allowed netuids/,
    );
    expect(handler({ netuid: 1, targetBlock: 2000 })).toMatchObject({ epochsRemaining: 3 });
    expect(calls).toEqual([
      { toolName: "sn0_subnet_tempo_epoch_estimator", netuid: 4, mutatesState: false, timestampMs: 42 },
      { toolName: "sn0_subnet_tempo_epoch_estimator", netuid: 1, mutatesState: false, timestampMs: 42 },
    ]);
  });

  it("enforces the guard rate limit", () => {
    const { handler } = setup({ guard: new CallGuard({ ...openPolicy, maxCallsPerMinute: 1 }) });
    handler({ netuid: 1, targetBlock: 2000 });
    expect(() => handler({ netuid: 1, targetBlock: 2000 })).toThrow(/guard rejected call/);
  });
});
