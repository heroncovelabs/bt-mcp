import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetRegistrationCostTool,
  computeSubnetRegistrationCost,
  MAX_ADJUSTMENT_ALPHA,
  SUBNET_REGISTRATION_COST_QUALIFIED_NAME,
  type RegistrationBurnReader,
  type RegistrationBurnState,
  type RegistrationHyperparameterReader,
  type RegistrationHyperparameters,
} from "../src/subnet_registration_cost_tool.js";

const TAO = 1_000_000_000n;

function makeHyperparameters(overrides: Partial<RegistrationHyperparameters> = {}): RegistrationHyperparameters {
  return {
    netuid: 1,
    minBurnRao: TAO / 2n,
    maxBurnRao: 100n * TAO,
    adjustmentInterval: 360,
    targetRegistrationsPerInterval: 1,
    adjustmentAlpha: 0n,
    ...overrides,
  };
}

function makeBurn(overrides: Partial<RegistrationBurnState> = {}): RegistrationBurnState {
  return {
    netuid: 1,
    block: 4_000_000,
    burnRao: 2n * TAO,
    registrationsThisInterval: 3,
    lastAdjustmentBlock: 3_999_900,
    ...overrides,
  };
}

/**
 * Subnets 0 and 1 have both inputs, subnet 2 has no burn state, subnet 3 has
 * no hyperparameters and subnet 4 has a burn state reporting netuid 9.
 */
function makeReaders(): { hyperparameters: RegistrationHyperparameterReader; burns: RegistrationBurnReader } {
  const params = new Map<number, RegistrationHyperparameters>([
    [0, makeHyperparameters({ netuid: 0, adjustmentInterval: 0 })],
    [1, makeHyperparameters()],
    [2, makeHyperparameters({ netuid: 2 })],
    [4, makeHyperparameters({ netuid: 4 })],
  ]);
  const burns = new Map<number, RegistrationBurnState>([
    [0, makeBurn({ netuid: 0, burnRao: TAO / 2n, registrationsThisInterval: 0 })],
    [1, makeBurn()],
    [3, makeBurn({ netuid: 3 })],
    [4, makeBurn({ netuid: 9 })],
  ]);
  return {
    hyperparameters: { registrationHyperparameters: (netuid) => params.get(netuid) },
    burns: { burnState: (netuid) => burns.get(netuid) },
  };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}, readers = makeReaders()) {
  const tool = buildSubnetRegistrationCostTool({
    ...readers,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[SUBNET_REGISTRATION_COST_QUALIFIED_NAME] };
}

function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
  return handleMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: SUBNET_REGISTRATION_COST_QUALIFIED_NAME, arguments: args },
    },
    [tool.definition],
    tool.handlers,
  );
}

describe("computeSubnetRegistrationCost", () => {
  it("reports the current burn, demand and projected burn after the next adjustment", () => {
    expect(computeSubnetRegistrationCost(makeHyperparameters(), makeBurn())).toEqual({
      netuid: 1,
      block: 4_000_000,
      burnRao: "2000000000",
      burnTao: "2",
      minBurnRao: "500000000",
      maxBurnRao: "100000000000",
      boundStatus: "within",
      registrationsThisInterval: 3,
      targetRegistrationsPerInterval: 1,
      demand: "above_target",
      adjustmentInterval: 360,
      lastAdjustmentBlock: 3_999_900,
      nextAdjustmentBlock: 4_000_260,
      blocksUntilAdjustment: 260,
      projectedBurnRao: "4000000000",
      projectedBurnTao: "4",
      summary:
        "SN1 registration burn 2 TAO (within bounds) at block #4000000: 3/1 registrations this interval " +
        "(above target), adjusts in 260 blocks to 4 TAO",
    });
  });

  it("lowers the projected burn when registrations are below target", () => {
    const cost = computeSubnetRegistrationCost(makeHyperparameters(), makeBurn({ registrationsThisInterval: 0 }));
    expect(cost.demand).toBe("below_target");
    expect(cost.projectedBurnRao).toBe("1000000000");
  });

  it("keeps the projected burn when registrations meet the target", () => {
    const cost = computeSubnetRegistrationCost(
      makeHyperparameters({ targetRegistrationsPerInterval: 3 }),
      makeBurn({ registrationsThisInterval: 3 }),
    );
    expect(cost.demand).toBe("at_target");
    expect(cost.projectedBurnRao).toBe("2000000000");
  });

  it("smooths the projection towards the current burn by adjustmentAlpha", () => {
    const full = computeSubnetRegistrationCost(makeHyperparameters({ adjustmentAlpha: MAX_ADJUSTMENT_ALPHA }), makeBurn());
    expect(full.projectedBurnRao).toBe("2000000000");
    // Half weight: (2^63 * 2 TAO + (2^63 - 1) * 4 TAO) / (2^64 - 1), truncated.
    const half = computeSubnetRegistrationCost(makeHyperparameters({ adjustmentAlpha: 2n ** 63n }), makeBurn());
    expect(half.projectedBurnRao).toBe("2999999999");
    expect(half.projectedBurnTao).toBe("2.999999999");
  });

  it("clamps the projected burn to the bounds and flags burns at a bound", () => {
    const atMax = computeSubnetRegistrationCost(makeHyperparameters(), makeBurn({ burnRao: 100n * TAO }));
    expect(atMax).toMatchObject({ boundStatus: "at_max", projectedBurnRao: "100000000000" });
    expect(atMax.summary).toContain("(at max)");

    const atMin = computeSubnetRegistrationCost(
      makeHyperparameters(),
      makeBurn({ burnRao: TAO / 2n, registrationsThisInterval: 0 }),
    );
    expect(atMin).toMatchObject({ boundStatus: "at_min", projectedBurnRao: "500000000", projectedBurnTao: "0.5" });
  });

  it("reports at_min when the bounds collapse to a single fixed burn", () => {
    const cost = computeSubnetRegistrationCost(
      makeHyperparameters({ minBurnRao: TAO, maxBurnRao: TAO }),
      makeBurn({ burnRao: TAO }),
    );
    expect(cost).toMatchObject({ boundStatus: "at_min", projectedBurnRao: "1000000000" });
  });

  it("disables the adjustment and projection when adjustmentInterval is 0", () => {
    const cost = computeSubnetRegistrationCost(makeHyperparameters({ adjustmentInterval: 0 }), makeBurn());
    expect(cost).toMatchObject({
      nextAdjustmentBlock: null,
      blocksUntilAdjustment: null,
      projectedBurnRao: null,
      projectedBurnTao: null,
    });
    expect(cost.summary).toBe(
      "SN1 registration burn 2 TAO (within bounds) at block #4000000: 3/1 registrations this interval " +
        "(above target), burn adjustment disabled",
    );
  });

  it("skips the projection when the registration target is 0", () => {
    const busy = computeSubnetRegistrationCost(makeHyperparameters({ targetRegistrationsPerInterval: 0 }), makeBurn());
    expect(busy).toMatchObject({ demand: "above_target", blocksUntilAdjustment: 260, projectedBurnRao: null });
    expect(busy.summary.endsWith("adjusts in 260 blocks")).toBe(true);

    const idle = computeSubnetRegistrationCost(
      makeHyperparameters({ targetRegistrationsPerInterval: 0 }),
      makeBurn({ registrationsThisInterval: 0 }),
    );
    expect(idle.demand).toBe("at_target");
  });

  it("reports 0 blocks until an overdue adjustment", () => {
    const cost = computeSubnetRegistrationCost(makeHyperparameters(), makeBurn({ lastAdjustmentBlock: 3_999_000 }));
    expect(cost).toMatchObject({ nextAdjustmentBlock: 3_999_360, blocksUntilAdjustment: 0 });
  });

  it("handles a free registration at genesis", () => {
    const cost = computeSubnetRegistrationCost(
      makeHyperparameters({ netuid: 0, minBurnRao: 0n }),
      makeBurn({ netuid: 0, block: 0, burnRao: 0n, registrationsThisInterval: 0, lastAdjustmentBlock: 0 }),
    );
    expect(cost).toMatchObject({ burnTao: "0", boundStatus: "at_min", blocksUntilAdjustment: 360, projectedBurnRao: "0" });
  });

  it("keeps amounts beyond Number precision exact", () => {
    const max = 2n ** 64n - 1n;
    const cost = computeSubnetRegistrationCost(
      makeHyperparameters({ maxBurnRao: max }),
      makeBurn({ burnRao: max - 1n, registrationsThisInterval: 1 }),
    );
    expect(cost.burnRao).toBe("18446744073709551614");
    expect(cost.burnTao).toBe("18446744073.709551614");
    expect(cost.projectedBurnRao).toBe("18446744073709551614");
  });

  it("is deterministic and does not mutate its inputs", () => {
    const params = Object.freeze(makeHyperparameters());
    const burn = Object.freeze(makeBurn());
    expect(JSON.stringify(computeSubnetRegistrationCost(params, burn))).toBe(
      JSON.stringify(computeSubnetRegistrationCost(params, burn)),
    );
    expect(params).toEqual(makeHyperparameters());
    expect(burn).toEqual(makeBurn());
  });

  it.each([
    [{ netuid: -1 }, {}, /hyperparameters.netuid must be an integer/],
    [{}, { netuid: 65_536 }, /burn.netuid must be an integer/],
    [{ netuid: 2 }, {}, /hyperparameters of subnet 2 do not match burn state of subnet 1/],
    [{ minBurnRao: -1n }, {}, /minBurnRao must be a non-negative bigint/],
    [{ maxBurnRao: 5 as unknown as bigint }, {}, /maxBurnRao must be a non-negative bigint/],
    [{ minBurnRao: 3n * TAO, maxBurnRao: 2n * TAO }, {}, /minBurnRao exceeds maxBurnRao/],
    [{ adjustmentInterval: -1 }, {}, /adjustmentInterval must be an integer/],
    [{ adjustmentInterval: 1.5 }, {}, /adjustmentInterval must be an integer/],
    [{ targetRegistrationsPerInterval: -1 }, {}, /targetRegistrationsPerInterval must be a non-negative integer/],
    [{ adjustmentAlpha: -1n }, {}, /adjustmentAlpha must be a bigint/],
    [{ adjustmentAlpha: 2n ** 64n }, {}, /adjustmentAlpha must be a bigint/],
    [{}, { block: 2 ** 32 }, /block must be an integer between 0 and 4294967295/],
    [{}, { block: Number.NaN }, /block must be an integer/],
    [{}, { burnRao: -1n }, /burnRao must be a non-negative bigint/],
    [{}, { burnRao: TAO / 4n }, /burnRao is outside \[minBurnRao, maxBurnRao\]/],
    [{}, { burnRao: 101n * TAO }, /burnRao is outside/],
    [{}, { registrationsThisInterval: 2.5 }, /registrationsThisInterval must be a non-negative integer/],
    [{}, { lastAdjustmentBlock: 4_000_001 }, /lastAdjustmentBlock 4000001 is after block 4000000/],
  ] as [Partial<RegistrationHyperparameters>, Partial<RegistrationBurnState>, RegExp][])(
    "rejects invalid inputs %o %o",
    (params, burn, error) => {
      expect(() => computeSubnetRegistrationCost(makeHyperparameters(params), makeBurn(burn))).toThrow(error);
    },
  );
});

describe("buildSubnetRegistrationCostTool", () => {
  it("registers sn0_subnet_registration_cost_report with a closed schema", () => {
    const { tool } = setup();
    expect(SUBNET_REGISTRATION_COST_QUALIFIED_NAME).toBe("sn0_subnet_registration_cost_report");
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_registration_cost_report");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.inputSchema).toEqual({
      type: "object",
      properties: { netuid: { type: "integer", minimum: 0, maximum: 65_535, description: "Subnet netuid" } },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_registration_cost_report"]);
  });

  it("returns the cost record of the requested subnet's inputs", () => {
    const { handler } = setup();
    expect(handler({ netuid: 1 })).toEqual(computeSubnetRegistrationCost(makeHyperparameters(), makeBurn()));
    expect(handler({ netuid: 0 })).toMatchObject({ netuid: 0, boundStatus: "at_min", projectedBurnRao: null });
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 1 });
    const second = call(tool, { netuid: 1 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({ netuid: 1, projectedBurnRao: "4000000000" });
  });

  it.each([
    [{}, /netuid must be an integer/],
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: "1" }, /netuid must be an integer/],
    [{ netuid: 1, sign: true }, /unknown argument "sign"; sn0_subnet_registration_cost_report is read-only/],
    [{ netuid: 1, extrinsic: "0x00" }, /unknown argument "extrinsic"/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(error);
  });

  it("reports missing inputs as tool errors", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 2 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_registration_cost_report failed: no burn state for subnet 2",
    });
    expect(call(tool, { netuid: 3 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_registration_cost_report failed: no registration hyperparameters for subnet 3",
    });
  });

  it("rejects inputs that belong to another subnet", () => {
    const { handler } = setup();
    expect(() => handler({ netuid: 4 })).toThrow("registration inputs for subnet 4 report another netuid");
  });

  it("checks the guard as a non-mutating call before reading inputs", () => {
    let reads = 0;
    const base = makeReaders();
    const readers = {
      hyperparameters: {
        registrationHyperparameters: (netuid: number) => {
          reads += 1;
          return base.hyperparameters.registrationHyperparameters(netuid);
        },
      },
      burns: base.burns,
    };
    const { handler } = setup({ allowedNetuids: [0] }, readers);
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call: netuid 1 is not in the allowed netuids/);
    expect(reads).toBe(0);
    expect(handler({ netuid: 0 })).toMatchObject({ netuid: 0 });
    expect(reads).toBe(1);
  });

  it("enforces the guard rate limit", () => {
    const { handler } = setup({ maxCallsPerMinute: 1 });
    handler({ netuid: 1 });
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call/);
  });
});
