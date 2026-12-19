import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildTempoClock,
  buildTempoClockTool,
  computeTempoPhase,
  MAX_REVEAL_PERIOD_EPOCHS,
  SECONDS_PER_BLOCK,
  TEMPO_CLOCK_QUALIFIED_NAME,
} from "../src/sn0_tempo_clock_tool.js";
import type { ChainReader } from "../src/tools.js";

/** Subnet 1 has tempo 360, subnet 3 disables epochs and subnet 4 has tempo 99. */
function makeChain(blockNumber = 1000, onTempoRead: () => void = () => {}): ChainReader {
  const tempos = new Map([[1, 360], [3, 0], [4, 99]]);
  return {
    chainStatus: () => ({ network: "finney", blockNumber, blockHash: "0xabc", specVersion: 245 }),
    subnetTempo: (netuid) => {
      onTempoRead();
      return tempos.get(netuid);
    },
    metagraph: () => [],
    freeBalanceRao: () => 0n,
  };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}, chain = makeChain()) {
  const tool = buildTempoClockTool({ chain, guard: new CallGuard({ ...openPolicy, ...policy }), now: () => 0 });
  return { tool, handler: tool.handlers[TEMPO_CLOCK_QUALIFIED_NAME] };
}

function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
  return handleMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: TEMPO_CLOCK_QUALIFIED_NAME, arguments: args } },
    [tool.definition],
    tool.handlers,
  );
}

describe("computeTempoPhase", () => {
  it("reports blocks and seconds remaining until the next epoch in the open phase", () => {
    expect(computeTempoPhase(1000, 1, 360)).toEqual({
      netuid: 1,
      tempo: 360,
      currentBlock: 1000,
      epochIndex: 2,
      blocksSinceLastEpoch: 281,
      blocksRemaining: 80,
      nextEpochBlock: 1080,
      estimatedSecondsRemaining: 960,
      phase: "open",
      revealPeriodEpochs: 1,
      revealBlock: 1080,
      blocksUntilReveal: 80,
      estimatedSecondsUntilReveal: 960,
    });
  });

  it("estimates wall-clock time at 12 seconds per block", () => {
    expect(SECONDS_PER_BLOCK).toBe(12);
    const phase = computeTempoPhase(0, 4, 99);
    expect(phase).toMatchObject({ blocksRemaining: 94, nextEpochBlock: 94, estimatedSecondsRemaining: 1128 });
  });

  it("reports the epoch phase on an epoch block", () => {
    expect(computeTempoPhase(1080, 1, 360)).toMatchObject({
      epochIndex: 3,
      blocksSinceLastEpoch: 0,
      blocksRemaining: 0,
      nextEpochBlock: 1080,
      estimatedSecondsRemaining: 0,
      phase: "epoch",
      revealBlock: 1080,
      blocksUntilReveal: 0,
    });
  });

  it("switches from open to closing when the epoch is within the mortal era", () => {
    expect(computeTempoPhase(1072, 1, 360)).toMatchObject({ blocksRemaining: 8, phase: "open" });
    expect(computeTempoPhase(1073, 1, 360)).toMatchObject({ blocksRemaining: 7, phase: "closing" });
    expect(computeTempoPhase(1079, 1, 360)).toMatchObject({ blocksRemaining: 1, phase: "closing" });
  });

  it("rolls over to the following tempo right after an epoch block", () => {
    expect(computeTempoPhase(1081, 1, 360)).toMatchObject({
      epochIndex: 3,
      blocksSinceLastEpoch: 1,
      blocksRemaining: 360,
      nextEpochBlock: 1441,
      phase: "open",
    });
  });

  it("pushes the reveal block back by whole tempos for longer reveal periods", () => {
    expect(computeTempoPhase(1000, 1, 360, 3)).toMatchObject({
      revealPeriodEpochs: 3,
      revealBlock: 1802,
      blocksUntilReveal: 802,
      estimatedSecondsUntilReveal: 9624,
    });
  });

  it("handles tempo 1 and the largest block", () => {
    expect(computeTempoPhase(0, 0, 1)).toMatchObject({ blocksRemaining: 0, phase: "epoch" });
    expect(computeTempoPhase(1, 0, 1)).toMatchObject({ blocksRemaining: 1, phase: "closing" });
    const last = computeTempoPhase(0xffff_ffff, 1, 360);
    expect(last.nextEpochBlock - last.currentBlock).toBe(last.blocksRemaining);
    expect(last.estimatedSecondsRemaining).toBe(last.blocksRemaining * 12);
  });

  it.each([
    ["negative block", [-1, 1, 360, 1], /block/],
    ["fractional block", [1.5, 1, 360, 1], /block/],
    ["block above u32", [2 ** 32, 1, 360, 1], /block/],
    ["netuid above u16", [0, 65_536, 360, 1], /netuid/],
    ["tempo 0", [0, 1, 0, 1], /tempo/],
    ["reveal period 0", [0, 1, 360, 0], /revealPeriodEpochs/],
    ["fractional reveal period", [0, 1, 360, 1.5], /revealPeriodEpochs/],
    ["reveal period above max", [0, 1, 360, MAX_REVEAL_PERIOD_EPOCHS + 1], /revealPeriodEpochs/],
  ])("rejects %s", (_label, [block, netuid, tempo, reveal], error) => {
    expect(() => computeTempoPhase(block, netuid, tempo, reveal)).toThrow(error);
  });
});

describe("buildTempoClock", () => {
  it("defaults to the chain head and adds a summary", () => {
    expect(buildTempoClock({ chain: makeChain() }, 1)).toEqual({
      network: "finney",
      headBlock: 1000,
      ...computeTempoPhase(1000, 1, 360),
      summary:
        "SN1 at block #1000 (finney head #1000): open phase, 80 blocks (~960s) until epoch at #1080; " +
        "commits made now reveal at #1080",
    });
  });

  it("evaluates an explicit current block and reveal period", () => {
    const clock = buildTempoClock({ chain: makeChain() }, 1, 1075, 2);
    expect(clock).toMatchObject({ headBlock: 1000, currentBlock: 1075, blocksRemaining: 5, phase: "closing" });
    expect(clock.revealBlock).toBe(1441);
  });

  it("throws for missing subnets and subnets with epochs disabled", () => {
    expect(() => buildTempoClock({ chain: makeChain() }, 2)).toThrow("subnet 2 does not exist");
    expect(() => buildTempoClock({ chain: makeChain() }, 3)).toThrow("subnet 3 has epochs disabled (tempo 0)");
  });
});

describe("buildTempoClockTool", () => {
  it("registers sn0_subnet_tempo_clock with a closed schema", () => {
    const { tool } = setup();
    expect(TEMPO_CLOCK_QUALIFIED_NAME).toBe("sn0_subnet_tempo_clock");
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_tempo_clock");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.inputSchema).toMatchObject({
      type: "object",
      properties: {
        netuid: { type: "integer", minimum: 0, maximum: 65_535 },
        currentBlock: { type: "integer", minimum: 0 },
        revealPeriodEpochs: { type: "integer", minimum: 1, maximum: MAX_REVEAL_PERIOD_EPOCHS },
      },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_tempo_clock"]);
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 4, currentBlock: 50, revealPeriodEpochs: 2 });
    const second = call(tool, { revealPeriodEpochs: 2, currentBlock: 50, netuid: 4 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({
      netuid: 4,
      currentBlock: 50,
      blocksRemaining: 44,
      estimatedSecondsRemaining: 528,
      revealBlock: 194,
    });
  });

  it.each([
    [{}, /netuid must be an integer/],
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: "1" }, /netuid must be an integer/],
    [{ netuid: 1, currentBlock: -1 }, /currentBlock must be an integer/],
    [{ netuid: 1, currentBlock: 2 ** 32 }, /currentBlock must be an integer/],
    [{ netuid: 1, currentBlock: "1000" }, /currentBlock must be an integer/],
    [{ netuid: 1, revealPeriodEpochs: 0 }, /revealPeriodEpochs must be an integer/],
    [{ netuid: 1, revealPeriodEpochs: 2.5 }, /revealPeriodEpochs must be an integer/],
    [{ netuid: 1, commit: true }, /unknown argument "commit"; sn0_subnet_tempo_clock is read-only/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(error);
  });

  it("reports handler failures as tool errors", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 3 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_tempo_clock failed: subnet 3 has epochs disabled (tempo 0)",
    });
  });

  it("checks the guard as a non-mutating call before reading state", () => {
    let reads = 0;
    const { handler } = setup({ allowedNetuids: [4] }, makeChain(1000, () => (reads += 1)));
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call: netuid 1 is not in the allowed netuids/);
    expect(reads).toBe(0);
    expect(handler({ netuid: 4 })).toMatchObject({ netuid: 4 });
    expect(reads).toBe(1);
  });

  it("enforces the guard rate limit", () => {
    const { handler } = setup({ maxCallsPerMinute: 1 });
    handler({ netuid: 1 });
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call/);
  });
});
