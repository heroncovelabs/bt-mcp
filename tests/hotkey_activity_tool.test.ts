import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import {
  buildHotkeyActivityToolHandlers,
  HOTKEY_ACTIVITY_TOOL,
  listHotkeyActivityToolDefinitions,
  summariseHotkeyActivity,
  type HotkeyActivitySummary,
  type HotkeyReader,
  type HotkeyRegistration,
} from "../src/hotkey_activity_tool.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";

const BLOCK = 100_000;
/** Public well-known development address (Alice), not a secret. */
const HOTKEY = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";

function registrations(): HotkeyRegistration[] {
  return [
    {
      netuid: 9,
      uid: 4,
      active: false,
      validatorPermit: false,
      incentiveHistory: [
        { block: 99_000, incentive: 0.02 },
        { block: 95_000, incentive: 0.05 },
      ],
    },
    {
      netuid: 1,
      uid: 12,
      active: true,
      validatorPermit: true,
      incentiveHistory: [
        { block: 99_500, incentive: 0.3 },
        { block: 94_000, incentive: 0.1 },
        { block: 97_000, incentive: 0.2 },
      ],
    },
    {
      netuid: 3,
      uid: 0,
      active: true,
      validatorPermit: false,
      incentiveHistory: [{ block: 99_900, incentive: 0.4 }],
    },
  ];
}

function makeReader(byHotkey: Map<string, HotkeyRegistration[]>, block = BLOCK): HotkeyReader {
  return {
    currentBlock: () => block,
    hotkeyRegistrations: (hotkey) => byHotkey.get(hotkey) ?? [],
  };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(regs = registrations(), policy: Partial<GuardPolicy> = {}) {
  return buildHotkeyActivityToolHandlers({
    reader: makeReader(new Map([[HOTKEY, regs]])),
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
}

function registration(overrides: Partial<HotkeyRegistration> = {}): HotkeyRegistration {
  return { netuid: 1, uid: 0, active: true, validatorPermit: false, incentiveHistory: [], ...overrides };
}

describe("hotkey activity tool definition", () => {
  it("registers sn0_hotkey_activity under the hub netuid", () => {
    const defs = listHotkeyActivityToolDefinitions();
    expect(HOTKEY_ACTIVITY_TOOL).toBe("sn0_hotkey_activity");
    expect(defs).toHaveLength(1);
    expect(defs[0]).toMatchObject({ qualifiedName: "sn0_hotkey_activity", subnetUid: 0 });
    expect(defs[0].inputSchema).toMatchObject({ required: ["hotkey"], additionalProperties: false });
  });
});

describe("summariseHotkeyActivity", () => {
  it("summarises subnets, permits, and trends sorted by netuid", () => {
    expect(summariseHotkeyActivity(HOTKEY, BLOCK, registrations())).toEqual({
      hotkey: HOTKEY,
      block: BLOCK,
      lookbackBlocks: 7_200,
      registeredSubnetCount: 3,
      activeNetuids: [1, 3],
      validatorPermitNetuids: [1],
      totalIncentiveDelta: 0.17,
      overallTrend: "rising",
      subnets: [
        {
          netuid: 1,
          uid: 12,
          active: true,
          validatorPermit: true,
          sampleCount: 3,
          latestIncentive: 0.3,
          incentiveDelta: 0.2,
          trend: "rising",
        },
        {
          netuid: 3,
          uid: 0,
          active: true,
          validatorPermit: false,
          sampleCount: 1,
          latestIncentive: 0.4,
          incentiveDelta: 0,
          trend: "insufficient_data",
        },
        {
          netuid: 9,
          uid: 4,
          active: false,
          validatorPermit: false,
          sampleCount: 2,
          latestIncentive: 0.02,
          incentiveDelta: -0.03,
          trend: "falling",
        },
      ],
    });
  });

  it("returns an empty summary for an unregistered hotkey", () => {
    expect(summariseHotkeyActivity(HOTKEY, BLOCK, [])).toEqual({
      hotkey: HOTKEY,
      block: BLOCK,
      lookbackBlocks: 7_200,
      registeredSubnetCount: 0,
      activeNetuids: [],
      validatorPermitNetuids: [],
      totalIncentiveDelta: 0,
      overallTrend: "insufficient_data",
      subnets: [],
    });
  });

  it("only uses samples inside the lookback window, inclusive of both ends", () => {
    const reg = registration({
      incentiveHistory: [
        { block: BLOCK - 101, incentive: 0.9 },
        { block: BLOCK - 100, incentive: 0.1 },
        { block: BLOCK, incentive: 0.15 },
        { block: BLOCK + 1, incentive: 0.9 },
      ],
    });
    const [subnet] = summariseHotkeyActivity(HOTKEY, BLOCK, [reg], 100).subnets;
    expect(subnet).toMatchObject({ sampleCount: 2, latestIncentive: 0.15, incentiveDelta: 0.05, trend: "rising" });
  });

  it("reports no latest incentive when every sample is outside the window", () => {
    const reg = registration({ incentiveHistory: [{ block: BLOCK - 500, incentive: 0.5 }] });
    const summary = summariseHotkeyActivity(HOTKEY, BLOCK, [reg], 100);
    expect(summary.subnets[0]).toMatchObject({
      sampleCount: 0,
      latestIncentive: null,
      incentiveDelta: 0,
      trend: "insufficient_data",
    });
    expect(summary.overallTrend).toBe("insufficient_data");
  });

  it("classifies unchanged or negligibly changed incentive as flat", () => {
    const reg = registration({
      incentiveHistory: [
        { block: BLOCK - 10, incentive: 0.25 },
        { block: BLOCK, incentive: 0.25 + 1e-9 },
      ],
    });
    const summary = summariseHotkeyActivity(HOTKEY, BLOCK, [reg]);
    expect(summary.subnets[0]).toMatchObject({ incentiveDelta: 0, trend: "flat" });
    expect(summary.overallTrend).toBe("flat");
    expect(Object.is(summary.totalIncentiveDelta, 0)).toBe(true);
  });

  it("derives the overall trend from the summed deltas", () => {
    const regs = [
      registration({
        netuid: 1,
        incentiveHistory: [
          { block: BLOCK - 10, incentive: 0.5 },
          { block: BLOCK, incentive: 0.2 },
        ],
      }),
      registration({
        netuid: 2,
        incentiveHistory: [
          { block: BLOCK - 10, incentive: 0.1 },
          { block: BLOCK, incentive: 0.2 },
        ],
      }),
    ];
    const summary = summariseHotkeyActivity(HOTKEY, BLOCK, regs);
    expect(summary.subnets.map((s) => s.trend)).toEqual(["falling", "rising"]);
    expect(summary.totalIncentiveDelta).toBe(-0.2);
    expect(summary.overallTrend).toBe("falling");
  });

  it("ignores samples with non-finite incentive", () => {
    const reg = registration({
      incentiveHistory: [
        { block: BLOCK - 2, incentive: 0.1 },
        { block: BLOCK - 1, incentive: Number.NaN },
        { block: BLOCK, incentive: Number.POSITIVE_INFINITY },
      ],
    });
    expect(summariseHotkeyActivity(HOTKEY, BLOCK, [reg]).subnets[0]).toMatchObject({
      sampleCount: 1,
      latestIncentive: 0.1,
      trend: "insufficient_data",
    });
  });

  it("lists a validator permit even on an inactive subnet", () => {
    const summary = summariseHotkeyActivity(HOTKEY, BLOCK, [registration({ netuid: 7, active: false, validatorPermit: true })]);
    expect(summary.activeNetuids).toEqual([]);
    expect(summary.validatorPermitNetuids).toEqual([7]);
  });

  it("is deterministic and does not mutate the registrations", () => {
    const regs = registrations();
    const before = JSON.stringify(regs);
    expect(summariseHotkeyActivity(HOTKEY, BLOCK, regs)).toEqual(summariseHotkeyActivity(HOTKEY, BLOCK, regs));
    expect(JSON.stringify(regs)).toBe(before);
  });
});

describe("buildHotkeyActivityToolHandlers", () => {
  it("summarises the requested hotkey with a lookback override", () => {
    const handler = setup()[HOTKEY_ACTIVITY_TOOL];
    const result = handler({ hotkey: HOTKEY, lookbackBlocks: 4_000 }) as HotkeyActivitySummary;
    expect(result.lookbackBlocks).toBe(4_000);
    expect(result.subnets.map((s) => [s.netuid, s.sampleCount, s.trend])).toEqual([
      [1, 2, "rising"],
      [3, 1, "insufficient_data"],
      [9, 1, "insufficient_data"],
    ]);
  });

  it("serves the tool through handleMcpRequest", () => {
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_hotkey_activity", arguments: { hotkey: HOTKEY } },
      },
      listHotkeyActivityToolDefinitions(),
      setup(),
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({
      hotkey: HOTKEY,
      activeNetuids: [1, 3],
      validatorPermitNetuids: [1],
      overallTrend: "rising",
    });
  });

  it("returns an empty summary for a valid but unregistered hotkey", () => {
    const handler = setup([])[HOTKEY_ACTIVITY_TOOL];
    expect(handler({ hotkey: HOTKEY })).toMatchObject({ registeredSubnetCount: 0, overallTrend: "insufficient_data" });
  });

  it("rejects invalid arguments", () => {
    const handler = setup()[HOTKEY_ACTIVITY_TOOL];
    expect(() => handler({})).toThrow(TypeError);
    expect(() => handler({ hotkey: 42 })).toThrow("hotkey must be an SS58 address string");
    expect(() => handler({ hotkey: "" })).toThrow("hotkey is not a valid SS58 address: address is empty");
    expect(() => handler({ hotkey: "5Grw0" })).toThrow("non-base58 characters");
    expect(() => handler({ hotkey: "5Grw" })).toThrow(RangeError);
    expect(() => handler({ hotkey: HOTKEY, lookbackBlocks: 0 })).toThrow("lookbackBlocks");
    expect(() => handler({ hotkey: HOTKEY, lookbackBlocks: 1.5 })).toThrow("lookbackBlocks");
    expect(() => handler({ hotkey: HOTKEY, lookbackBlocks: 1_000_001 })).toThrow("lookbackBlocks");
    expect(() => handler({ hotkey: HOTKEY, lookbackBlocks: "10" })).toThrow("lookbackBlocks");
    expect(() => handler({ hotkey: HOTKEY, verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses extrinsic-style arguments", () => {
    const handler = setup()[HOTKEY_ACTIVITY_TOOL];
    expect(() => handler({ hotkey: HOTKEY, stake: 1 })).toThrow(
      'refusing mutating/extrinsic call: "sn0_hotkey_activity" is read-only (argument "stake")',
    );
    expect(() => handler({ hotkey: HOTKEY, sign: true })).toThrow("refusing mutating/extrinsic call");
  });

  it("honours the guard netuid allow-list and rate limit", () => {
    const denied = setup(registrations(), { allowedNetuids: [1] })[HOTKEY_ACTIVITY_TOOL];
    expect(() => denied({ hotkey: HOTKEY })).toThrow("guard rejected call: netuid 0 is not in the allowed netuids");

    const limited = setup(registrations(), { maxCallsPerMinute: 1 })[HOTKEY_ACTIVITY_TOOL];
    limited({ hotkey: HOTKEY });
    expect(() => limited({ hotkey: HOTKEY })).toThrow("guard rejected call");
  });

  it("reports handler failures as tool errors over MCP", () => {
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_hotkey_activity", arguments: { hotkey: "not-an-address" } },
      },
      listHotkeyActivityToolDefinitions(),
      setup(),
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message:
        "Tool sn0_hotkey_activity failed: hotkey is not a valid SS58 address: address contains non-base58 characters",
    });
  });
});
