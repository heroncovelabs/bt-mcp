import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetEmissionWatch,
  buildSubnetEmissionWatchToolHandler,
  type EmissionShareReader,
  MAX_WATCH_SUBNETS,
  SUBNET_EMISSION_WATCH_QUALIFIED_NAME,
  subnetEmissionWatchToolDefinition,
} from "../src/subnet_emission_watch_tool.js";
import type { ChainReader } from "../src/tools.js";

function makeChain(blockNumber = 1000): ChainReader {
  const tempos = new Map([[1, 360], [2, 99], [3, 0], [4, 360], [5, 99]]);
  return {
    chainStatus: () => ({ network: "finney", blockNumber, blockHash: "0xabc", specVersion: 245 }),
    subnetTempo: (netuid) => tempos.get(netuid),
    metagraph: () => [],
    freeBalanceRao: () => 0n,
  };
}

/** Shares keyed by `netuid@block`; subnet 4 has no emission data at all. */
function makeEmissions(overrides: Record<string, number> = {}): EmissionShareReader {
  const shares: Record<string, number> = {
    "1@1000": 0.12,
    "1@639": 0.1,
    "2@1000": 0.05,
    "2@900": 0.08,
    "3@1000": 0.01,
    "5@1000": 0.04,
    "5@900": 0.04,
    ...overrides,
  };
  return { emissionShare: (netuid, block) => shares[`${netuid}@${block}`] };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}) {
  const handlers = buildSubnetEmissionWatchToolHandler({
    chain: makeChain(),
    emissions: makeEmissions(),
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return handlers[SUBNET_EMISSION_WATCH_QUALIFIED_NAME];
}

describe("subnetEmissionWatchToolDefinition", () => {
  it("registers sn0_subnet_emission_watch with a closed netuids schema", () => {
    const def = subnetEmissionWatchToolDefinition();
    expect(SUBNET_EMISSION_WATCH_QUALIFIED_NAME).toBe("sn0_subnet_emission_watch");
    expect(def.qualifiedName).toBe("sn0_subnet_emission_watch");
    expect(def.subnetUid).toBe(0);
    expect(def.inputSchema).toMatchObject({
      type: "object",
      properties: { netuids: { type: "array", minItems: 1, maxItems: MAX_WATCH_SUBNETS, uniqueItems: true } },
      required: ["netuids"],
      additionalProperties: false,
    });
    expect(subnetEmissionWatchToolDefinition()).toEqual(def);
  });
});

describe("buildSubnetEmissionWatch", () => {
  it("summarizes tempo, epoch progress and emission deltas for rising and falling subnets", () => {
    expect(buildSubnetEmissionWatch(makeChain(), makeEmissions(), [1, 2])).toEqual({
      network: "finney",
      headBlock: 1000,
      subnets: [
        {
          netuid: 1,
          tempo: 360,
          epochLengthBlocks: 361,
          epochIndex: 2,
          blocksSinceLastEpoch: 281,
          blocksUntilNextEpoch: 80,
          nextEpochBlock: 1080,
          epochProgress: 0.778393,
          emissionShare: 0.12,
          baselineBlock: 639,
          baselineEmissionShare: 0.1,
          emissionShareDelta: 0.02,
          trend: "up",
        },
        {
          netuid: 2,
          tempo: 99,
          epochLengthBlocks: 100,
          epochIndex: 10,
          blocksSinceLastEpoch: 4,
          blocksUntilNextEpoch: 96,
          nextEpochBlock: 1096,
          epochProgress: 0.04,
          emissionShare: 0.05,
          baselineBlock: 900,
          baselineEmissionShare: 0.08,
          emissionShareDelta: -0.03,
          trend: "down",
        },
      ],
      totalEmissionShare: 0.17,
      biggestMover: 2,
      summary:
        "Watched 2 subnets at finney block #1000: total emission share 0.17, " +
        "1 up, 1 down, 0 flat, 0 unknown; biggest mover SN2 (-0.03)",
    });
  });

  it("keeps the requested order", () => {
    const watch = buildSubnetEmissionWatch(makeChain(), makeEmissions(), [5, 2, 1]);
    expect(watch.subnets.map((e) => e.netuid)).toEqual([5, 2, 1]);
  });

  it("reports a flat trend and no mover when shares are unchanged", () => {
    const watch = buildSubnetEmissionWatch(makeChain(), makeEmissions(), [5]);
    expect(watch.subnets[0]).toMatchObject({ emissionShareDelta: 0, trend: "flat" });
    expect(Object.is(watch.subnets[0].emissionShareDelta, -0)).toBe(false);
    expect(watch.biggestMover).toBeNull();
    expect(watch.summary).toBe(
      "Watched 1 subnets at finney block #1000: total emission share 0.04, 0 up, 0 down, 1 flat, 0 unknown; no movers",
    );
  });

  it("reports zero progress when the head block runs an epoch", () => {
    const entry = buildSubnetEmissionWatch(makeChain(1080), makeEmissions(), [1]).subnets[0];
    expect(entry).toMatchObject({ blocksSinceLastEpoch: 0, blocksUntilNextEpoch: 0, epochProgress: 0, baselineBlock: 719 });
  });

  it("nulls epoch fields and the delta when tempo 0 disables epochs", () => {
    const entry = buildSubnetEmissionWatch(makeChain(), makeEmissions(), [3]).subnets[0];
    expect(entry).toEqual({
      netuid: 3,
      tempo: 0,
      epochLengthBlocks: null,
      epochIndex: null,
      blocksSinceLastEpoch: null,
      blocksUntilNextEpoch: null,
      nextEpochBlock: null,
      epochProgress: null,
      emissionShare: 0.01,
      baselineBlock: null,
      baselineEmissionShare: null,
      emissionShareDelta: null,
      trend: "unknown",
    });
  });

  it("treats missing emission data as unknown and excludes it from the total", () => {
    const watch = buildSubnetEmissionWatch(makeChain(), makeEmissions(), [4, 1]);
    expect(watch.subnets[0]).toMatchObject({
      emissionShare: null,
      baselineBlock: 639,
      baselineEmissionShare: null,
      emissionShareDelta: null,
      trend: "unknown",
    });
    expect(watch.totalEmissionShare).toBe(0.12);
    expect(watch.biggestMover).toBe(1);
  });

  it("has no baseline while the chain is younger than one epoch", () => {
    const entry = buildSubnetEmissionWatch(makeChain(50), makeEmissions({ "2@50": 0.2 }), [2]).subnets[0];
    expect(entry).toMatchObject({ emissionShare: 0.2, baselineBlock: null, emissionShareDelta: null, trend: "unknown" });
  });

  it("measures the baseline at block 0 when the head is exactly one epoch old", () => {
    const entry = buildSubnetEmissionWatch(makeChain(100), makeEmissions({ "2@100": 0.3, "2@0": 0.25 }), [2]).subnets[0];
    expect(entry).toMatchObject({ baselineBlock: 0, baselineEmissionShare: 0.25, emissionShareDelta: 0.05, trend: "up" });
  });

  it("breaks biggest-mover ties by ascending netuid", () => {
    const emissions = makeEmissions({ "2@1000": 0.12, "2@900": 0.1 });
    expect(buildSubnetEmissionWatch(makeChain(), emissions, [2, 1]).biggestMover).toBe(1);
  });

  it.each([-0.1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects an out-of-range share %s", (share) => {
    expect(() => buildSubnetEmissionWatch(makeChain(), makeEmissions({ "1@1000": share }), [1])).toThrow(
      "emission share of subnet 1 at block 1000 must be between 0 and 1",
    );
  });

  it("throws for a subnet that does not exist", () => {
    expect(() => buildSubnetEmissionWatch(makeChain(), makeEmissions(), [1, 42])).toThrow("subnet 42 does not exist");
  });

  it("is deterministic across repeated calls", () => {
    const first = buildSubnetEmissionWatch(makeChain(), makeEmissions(), [1, 2, 3, 4, 5]);
    expect(buildSubnetEmissionWatch(makeChain(), makeEmissions(), [1, 2, 3, 4, 5])).toEqual(first);
  });
});

describe("buildSubnetEmissionWatchToolHandler", () => {
  it("exposes exactly one handler under the qualified name", () => {
    const handlers = buildSubnetEmissionWatchToolHandler({
      chain: makeChain(),
      emissions: makeEmissions(),
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    expect(Object.keys(handlers)).toEqual(["sn0_subnet_emission_watch"]);
  });

  it("returns the watch for valid netuids", () => {
    expect(setup()({ netuids: [1, 2] })).toEqual(buildSubnetEmissionWatch(makeChain(), makeEmissions(), [1, 2]));
  });

  it.each([
    {},
    { netuids: [] },
    { netuids: 1 },
    { netuids: [1, 1] },
    { netuids: [-1] },
    { netuids: [1.5] },
    { netuids: [65_536] },
    { netuids: ["1"] },
    { netuids: Array.from({ length: MAX_WATCH_SUBNETS + 1 }, (_, i) => i) },
  ])("rejects invalid netuids %j", (args) => {
    expect(() => setup()(args)).toThrow(RangeError);
  });

  it("rejects unknown and extrinsic-style arguments", () => {
    expect(() => setup()({ netuids: [1], limit: 5 })).toThrow('unknown argument "limit"');
    expect(() => setup()({ netuids: [1], submit: true })).toThrow('unknown argument "submit"');
  });

  it("passes every netuid through the guard as non-mutating", () => {
    expect(() => setup({ allowedNetuids: [1] })({ netuids: [1, 2] })).toThrow(
      "guard rejected call: netuid 2 is not in the allowed netuids",
    );
    const limited = setup({ maxCallsPerMinute: 1 });
    expect(() => limited({ netuids: [1, 2] })).toThrow("rate limit");
  });

  it("plugs into handleMcpRequest as one concise text response", () => {
    const tools = [subnetEmissionWatchToolDefinition()];
    const handlers = buildSubnetEmissionWatchToolHandler({
      chain: makeChain(),
      emissions: makeEmissions(),
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    const ok = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_subnet_emission_watch", arguments: { netuids: [1] } },
      },
      tools,
      handlers,
    );
    const result = ok.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(result.content[0].text)).toMatchObject({ headBlock: 1000, biggestMover: 1 });

    const missing = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_subnet_emission_watch", arguments: { netuids: [42] } },
      },
      tools,
      handlers,
    );
    expect(missing.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_emission_watch failed: subnet 42 does not exist",
    });
  });
});
