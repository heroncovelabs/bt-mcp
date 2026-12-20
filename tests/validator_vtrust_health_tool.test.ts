import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildValidatorVtrustHealthTool,
  classifyVtrust,
  computeValidatorVtrustHealth,
  DEGRADED_MIN_VTRUST,
  HEALTHY_MIN_VTRUST,
  VALIDATOR_VTRUST_HEALTH_TOOL,
  type ValidatorVtrustHealth,
  type VtrustSample,
} from "../src/validator_vtrust_health_tool.js";

function sample(hotkey: string, block: number, vtrust: number): VtrustSample {
  return { hotkey, block, vtrust };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 4096 };

function setup(samples: readonly VtrustSample[], policy: GuardPolicy = openPolicy) {
  return buildValidatorVtrustHealthTool({
    reader: { samples: () => samples },
    guard: new CallGuard(policy),
    now: () => 1_000,
  });
}

/** Three validators, deliberately shuffled: hk-a stays healthy, hk-b recovers to degraded, hk-c collapses. */
const SAMPLES: readonly VtrustSample[] = [
  sample("hk-c", 200, 0.1),
  sample("hk-a", 100, 0.95),
  sample("hk-b", 200, 0.6),
  sample("hk-c", 100, 0.9),
  sample("hk-a", 200, 0.85),
  sample("hk-b", 100, 0.2),
];

describe("classifyVtrust", () => {
  it("uses inclusive lower thresholds", () => {
    expect(HEALTHY_MIN_VTRUST).toBe(0.8);
    expect(DEGRADED_MIN_VTRUST).toBe(0.5);
    expect(classifyVtrust(1)).toBe("healthy");
    expect(classifyVtrust(0.8)).toBe("healthy");
    expect(classifyVtrust(0.799999)).toBe("degraded");
    expect(classifyVtrust(0.5)).toBe("degraded");
    expect(classifyVtrust(0.499999)).toBe("critical");
    expect(classifyVtrust(0)).toBe("critical");
  });
});

describe("computeValidatorVtrustHealth", () => {
  it("bands each validator by its latest sample, ordered by hotkey", () => {
    expect(computeValidatorVtrustHealth(SAMPLES)).toEqual({
      status: "warn",
      validatorCount: 3,
      bandCounts: { healthy: 1, degraded: 1, critical: 1 },
      validators: [
        {
          hotkey: "hk-a",
          band: "healthy",
          sampleCount: 2,
          latestBlock: 200,
          latestVtrust: 0.85,
          minVtrust: 0.85,
          maxVtrust: 0.95,
          meanVtrust: 0.9,
        },
        {
          hotkey: "hk-b",
          band: "degraded",
          sampleCount: 2,
          latestBlock: 200,
          latestVtrust: 0.6,
          minVtrust: 0.2,
          maxVtrust: 0.6,
          meanVtrust: 0.4,
        },
        {
          hotkey: "hk-c",
          band: "critical",
          sampleCount: 2,
          latestBlock: 200,
          latestVtrust: 0.1,
          minVtrust: 0.1,
          maxVtrust: 0.9,
          meanVtrust: 0.5,
        },
      ],
    });
  });

  it("is independent of input order", () => {
    const reversed = [...SAMPLES].reverse();
    expect(computeValidatorVtrustHealth(reversed)).toEqual(computeValidatorVtrustHealth(SAMPLES));
  });

  it("reports ok when every validator is healthy", () => {
    const report = computeValidatorVtrustHealth([sample("hk-a", 1, 0.8), sample("hk-b", 1, 1)]);
    expect(report.status).toBe("ok");
    expect(report.bandCounts).toEqual({ healthy: 2, degraded: 0, critical: 0 });
  });

  it("returns an empty ok report for no samples", () => {
    expect(computeValidatorVtrustHealth([])).toEqual({
      status: "ok",
      validatorCount: 0,
      bandCounts: { healthy: 0, degraded: 0, critical: 0 },
      validators: [],
    });
  });

  it("collapses identical duplicates and rounds to 6 decimals", () => {
    const report = computeValidatorVtrustHealth([
      sample("hk-a", 5, 0.1234567),
      sample("hk-a", 5, 0.1234567),
      sample("hk-a", 6, 0.2),
    ]);
    expect(report.validators[0]).toMatchObject({
      sampleCount: 2,
      latestVtrust: 0.2,
      minVtrust: 0.123457,
      meanVtrust: 0.161728,
    });
  });

  it("does not mutate its input", () => {
    const input = SAMPLES.map((s) => ({ ...s }));
    const before = JSON.parse(JSON.stringify(input));
    computeValidatorVtrustHealth(input);
    expect(input).toEqual(before);
  });

  it("rejects malformed samples", () => {
    expect(() => computeValidatorVtrustHealth("nope" as unknown as VtrustSample[])).toThrow(TypeError);
    expect(() => computeValidatorVtrustHealth([null as unknown as VtrustSample])).toThrow(TypeError);
    expect(() => computeValidatorVtrustHealth([sample("", 1, 0.5)])).toThrow(TypeError);
    expect(() => computeValidatorVtrustHealth([sample("hk", -1, 0.5)])).toThrow(RangeError);
    expect(() => computeValidatorVtrustHealth([sample("hk", 1.5, 0.5)])).toThrow(RangeError);
    expect(() => computeValidatorVtrustHealth([sample("hk", 2 ** 32, 0.5)])).toThrow(RangeError);
    expect(() => computeValidatorVtrustHealth([sample("hk", 1, 1.01)])).toThrow(RangeError);
    expect(() => computeValidatorVtrustHealth([sample("hk", 1, Number.NaN)])).toThrow(RangeError);
    expect(() => computeValidatorVtrustHealth([sample("hk", 1, 0.5), sample("hk", 1, 0.6)])).toThrow(
      /conflicts/,
    );
  });
});

describe("validator_vtrust_health tool definition", () => {
  it("is registered read-only under the hub netuid with a closed schema", () => {
    const { definition, handlers } = setup(SAMPLES);
    expect(VALIDATOR_VTRUST_HEALTH_TOOL).toBe("sn0_validator_vtrust_health");
    expect(definition).toMatchObject({
      subnetUid: 0,
      name: "validator_vtrust_health",
      qualifiedName: "sn0_validator_vtrust_health",
    });
    expect(definition.description).toMatch(/Never signs or submits extrinsics/);
    expect(Object.keys(handlers)).toEqual(["sn0_validator_vtrust_health"]);
    const schema = definition.inputSchema as { additionalProperties: boolean; properties: Record<string, unknown> };
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties)).toEqual(["hotkey"]);
  });
});

describe("validator_vtrust_health handler", () => {
  it("runs through handleMcpRequest and returns the report as JSON text", () => {
    const { definition, handlers } = setup(SAMPLES);
    const response = handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: VALIDATOR_VTRUST_HEALTH_TOOL, arguments: {} } },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const content = (response.result as { content: Array<{ type: string; text: string }> }).content;
    const report = JSON.parse(content[0].text) as ValidatorVtrustHealth;
    expect(report).toEqual(computeValidatorVtrustHealth(SAMPLES));
  });

  it("restricts the report to one hotkey", () => {
    const handler = setup(SAMPLES).handlers[VALIDATOR_VTRUST_HEALTH_TOOL];
    const report = handler({ hotkey: "hk-b" }) as ValidatorVtrustHealth;
    expect(report.validatorCount).toBe(1);
    expect(report.validators.map((v) => v.hotkey)).toEqual(["hk-b"]);
    expect(report.bandCounts).toEqual({ healthy: 0, degraded: 1, critical: 0 });
    expect(handler({ hotkey: "missing" })).toMatchObject({ status: "ok", validatorCount: 0 });
  });

  it("repeats the same answer and reads the injected samples once per call", () => {
    let reads = 0;
    const tool = buildValidatorVtrustHealthTool({
      reader: {
        samples: () => {
          reads += 1;
          return SAMPLES;
        },
      },
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    const handler = tool.handlers[VALIDATOR_VTRUST_HEALTH_TOOL];
    expect(handler({})).toEqual(handler({}));
    expect(reads).toBe(2);
  });

  it("rejects mutating, unknown and invalid arguments", () => {
    const handler = setup(SAMPLES).handlers[VALIDATOR_VTRUST_HEALTH_TOOL];
    expect(() => handler({ submit: "x" })).toThrow(/read-only/);
    expect(() => handler({ mnemonic: "hunter2" })).toThrow(/read-only/);
    expect(() => handler({ unexpected: 1 })).toThrow(TypeError);
    expect(() => handler({ hotkey: 5 })).toThrow(TypeError);
    expect(() => handler({ hotkey: "" })).toThrow(TypeError);
  });

  it("reports guard rejections as JSON-RPC tool errors and enforces limits", () => {
    const { definition, handlers } = setup(SAMPLES, { ...openPolicy, allowedNetuids: [7] });
    const response = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: VALIDATOR_VTRUST_HEALTH_TOOL, arguments: {} } },
      [definition],
      handlers,
    );
    expect(response.error?.code).toBe(INTERNAL_ERROR);
    expect(response.error?.message).toMatch(/guard rejected/);

    const limited = setup(SAMPLES, { ...openPolicy, maxCallsPerMinute: 1 }).handlers[VALIDATOR_VTRUST_HEALTH_TOOL];
    expect(() => limited({})).not.toThrow();
    expect(() => limited({})).toThrow(/guard rejected/);
    const small = setup(SAMPLES, { ...openPolicy, maxPayloadBytes: 4 }).handlers[VALIDATOR_VTRUST_HEALTH_TOOL];
    expect(() => small({ hotkey: "hk-a" })).toThrow(/guard rejected/);
  });
});
