import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetImmunityStatusTool,
  evaluateSubnetImmunity,
  SUBNET_IMMUNITY_STATUS_TOOL,
  SUBNET_IMMUNITY_STATUS_TOOL_NAME,
  type SubnetImmunityState,
  type SubnetImmunityStatusToolDeps,
} from "../src/subnet_immunity_status_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function makeDeps(overrides: Partial<SubnetImmunityStatusToolDeps> = {}): SubnetImmunityStatusToolDeps {
  return {
    registrations: [
      { netuid: 1, registeredAtBlock: 1000, immunityPeriod: 7200 },
      { netuid: 4, registeredAtBlock: 100, immunityPeriod: 500 },
    ],
    currentBlock: 5000,
    network: "finney",
    guard: new CallGuard(openPolicy),
    now: () => 0,
    ...overrides,
  };
}

function setup(overrides: Partial<SubnetImmunityStatusToolDeps> = {}) {
  const tool = buildSubnetImmunityStatusTool(makeDeps(overrides));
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

describe("evaluateSubnetImmunity", () => {
  it("reports a subnet inside its immunity period with remaining blocks", () => {
    expect(
      evaluateSubnetImmunity({ netuid: 1, registeredAtBlock: 1000, currentBlock: 5000, immunityPeriod: 7200 }),
    ).toEqual({
      netuid: 1,
      registeredAtBlock: 1000,
      currentBlock: 5000,
      immunityPeriod: 7200,
      blocksSinceRegistration: 4000,
      immunityEndBlock: 8200,
      inImmunity: true,
      blocksRemaining: 3200,
      summary: "SN1 at block #5000: immune for 3200 more blocks (until #8200)",
    });
  });

  it("reports a subnet past its immunity period with zero remaining blocks", () => {
    expect(
      evaluateSubnetImmunity({
        netuid: 4,
        registeredAtBlock: 100,
        currentBlock: 900,
        immunityPeriod: 500,
        network: "testnet",
      }),
    ).toEqual({
      netuid: 4,
      registeredAtBlock: 100,
      currentBlock: 900,
      immunityPeriod: 500,
      blocksSinceRegistration: 800,
      immunityEndBlock: 600,
      inImmunity: false,
      blocksRemaining: 0,
      summary: "SN4 (testnet) at block #900: not immune (immunity ended at #600)",
    });
  });

  it("is immune at the registration block itself", () => {
    expect(
      evaluateSubnetImmunity({ netuid: 2, registeredAtBlock: 300, currentBlock: 300, immunityPeriod: 10 }),
    ).toMatchObject({ blocksSinceRegistration: 0, inImmunity: true, blocksRemaining: 10, immunityEndBlock: 310 });
  });

  it("is immune one block before the end and not immune exactly at the end block", () => {
    const base = { netuid: 2, registeredAtBlock: 300, immunityPeriod: 10 };
    expect(evaluateSubnetImmunity({ ...base, currentBlock: 309 })).toMatchObject({
      inImmunity: true,
      blocksRemaining: 1,
    });
    expect(evaluateSubnetImmunity({ ...base, currentBlock: 310 })).toMatchObject({
      inImmunity: false,
      blocksRemaining: 0,
      blocksSinceRegistration: 10,
    });
  });

  it("never grants immunity when the immunity period is zero", () => {
    expect(
      evaluateSubnetImmunity({ netuid: 3, registeredAtBlock: 50, currentBlock: 50, immunityPeriod: 0 }),
    ).toMatchObject({
      immunityEndBlock: 50,
      inImmunity: false,
      blocksRemaining: 0,
      summary: "SN3 at block #50: not immune (immunity ended at #50)",
    });
  });

  it("handles genesis registration and the largest block heights", () => {
    expect(
      evaluateSubnetImmunity({ netuid: 0, registeredAtBlock: 0, currentBlock: 0, immunityPeriod: 1 }),
    ).toMatchObject({ inImmunity: true, blocksRemaining: 1, immunityEndBlock: 1 });
    expect(
      evaluateSubnetImmunity({
        netuid: 65_535,
        registeredAtBlock: 0xffff_ffff,
        currentBlock: 0xffff_ffff,
        immunityPeriod: 0xffff_ffff,
      }),
    ).toMatchObject({
      inImmunity: true,
      blocksRemaining: 0xffff_ffff,
      immunityEndBlock: 2 * 0xffff_ffff,
    });
  });

  it("is deterministic and does not mutate the injected state", () => {
    const state: SubnetImmunityState = Object.freeze({
      netuid: 1,
      registeredAtBlock: 1000,
      currentBlock: 5000,
      immunityPeriod: 7200,
    });
    const first = evaluateSubnetImmunity(state);
    expect(JSON.stringify(evaluateSubnetImmunity(state))).toBe(JSON.stringify(first));
    expect(state).toEqual({ netuid: 1, registeredAtBlock: 1000, currentBlock: 5000, immunityPeriod: 7200 });
  });

  const valid = { netuid: 1, registeredAtBlock: 10, currentBlock: 20, immunityPeriod: 5 };
  it.each([
    ["negative netuid", { ...valid, netuid: -1 }, /netuid/],
    ["netuid above u16", { ...valid, netuid: 65_536 }, /netuid/],
    ["fractional netuid", { ...valid, netuid: 1.5 }, /netuid/],
    ["negative registeredAtBlock", { ...valid, registeredAtBlock: -1 }, /registeredAtBlock/],
    ["non-numeric registeredAtBlock", { ...valid, registeredAtBlock: "10" }, /registeredAtBlock/],
    ["currentBlock above u32", { ...valid, currentBlock: 2 ** 32 }, /currentBlock/],
    ["NaN currentBlock", { ...valid, currentBlock: Number.NaN }, /currentBlock/],
    ["negative immunityPeriod", { ...valid, immunityPeriod: -1 }, /immunityPeriod/],
    ["fractional immunityPeriod", { ...valid, immunityPeriod: 2.5 }, /immunityPeriod/],
    [
      "currentBlock before registration",
      { ...valid, registeredAtBlock: 30 },
      /currentBlock 20 precedes registeredAtBlock 30 for netuid 1/,
    ],
  ])("rejects %s", (_label, state, error) => {
    expect(() => evaluateSubnetImmunity(state as SubnetImmunityState)).toThrow(error);
  });

  it("rejects a non-object state", () => {
    expect(() => evaluateSubnetImmunity(null as unknown as SubnetImmunityState)).toThrow(TypeError);
  });
});

describe("buildSubnetImmunityStatusTool", () => {
  it("registers subnet_immunity_status under the hub netuid with a closed schema", () => {
    const { tool } = setup();
    expect(SUBNET_IMMUNITY_STATUS_TOOL_NAME).toBe("subnet_immunity_status");
    expect(SUBNET_IMMUNITY_STATUS_TOOL).toBe("sn0_subnet_immunity_status");
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_immunity_status");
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
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_immunity_status"]);
  });

  it("evaluates the injected registration at the injected current block", () => {
    const { handler } = setup();
    expect(handler({ netuid: 1 })).toMatchObject({
      netuid: 1,
      currentBlock: 5000,
      inImmunity: true,
      blocksRemaining: 3200,
      summary: "SN1 (finney) at block #5000: immune for 3200 more blocks (until #8200)",
    });
    expect(handler({ netuid: 4 })).toMatchObject({ netuid: 4, inImmunity: false, blocksRemaining: 0 });
  });

  it("lets a per-call block override the injected current block", () => {
    const { handler } = setup();
    expect(handler({ netuid: 4, block: 350 })).toMatchObject({
      currentBlock: 350,
      inImmunity: true,
      blocksRemaining: 250,
    });
  });

  it("returns byte-identical JSON across repeated calls regardless of key order", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 1, block: 6000 });
    const second = call(tool, { block: 6000, netuid: 1 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({ netuid: 1, inImmunity: true, blocksRemaining: 2200 });
  });

  it("reports an unregistered netuid as a tool error", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 9 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_immunity_status failed: netuid 9 has no injected registration",
    });
  });

  it("reports a block before registration as a tool error", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 1, block: 999 }).error).toEqual({
      code: INTERNAL_ERROR,
      message:
        "Tool sn0_subnet_immunity_status failed: currentBlock 999 precedes registeredAtBlock 1000 for netuid 1",
    });
  });

  it.each([
    [{}, /netuid must be an integer/],
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: "1" }, /netuid must be an integer/],
    [{ netuid: 1, block: -1 }, /block must be an integer/],
    [{ netuid: 1, block: 2 ** 32 }, /block must be an integer/],
    [{ netuid: 1, block: 1.5 }, /block must be an integer/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(error);
  });

  it.each(["submit", "sign", "extrinsic", "transfer", "stake", "privateKey"])(
    "rejects mutating argument %s as read-only",
    (key) => {
      const { handler } = setup();
      expect(() => handler({ netuid: 1, [key]: true })).toThrow(
        new RegExp(`"${key}" is not accepted; sn0_subnet_immunity_status is read-only`),
      );
    },
  );

  it("rejects unknown arguments and non-object arguments", () => {
    const { handler } = setup();
    expect(() => handler({ netuid: 1, immunityPeriod: 10 })).toThrow(
      /unknown argument "immunityPeriod"; sn0_subnet_immunity_status is read-only/,
    );
    expect(() => handler(null as unknown as Record<string, unknown>)).toThrow(TypeError);
    expect(() => handler([] as unknown as Record<string, unknown>)).toThrow(TypeError);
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
    expect(() => handler({ netuid: 1, submit: true })).toThrow(/read-only/);
    expect(calls).toEqual([]);
    expect(() => handler({ netuid: 4 })).toThrow(/guard rejected call: netuid 4 is not in the allowed netuids/);
    expect(handler({ netuid: 1 })).toMatchObject({ netuid: 1, inImmunity: true });
    expect(calls).toEqual([
      { toolName: "sn0_subnet_immunity_status", netuid: 4, mutatesState: false, timestampMs: 42 },
      { toolName: "sn0_subnet_immunity_status", netuid: 1, mutatesState: false, timestampMs: 42 },
    ]);
  });

  it("enforces the guard rate limit", () => {
    const { handler } = setup({ guard: new CallGuard({ ...openPolicy, maxCallsPerMinute: 1 }) });
    handler({ netuid: 1 });
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call/);
  });
});
