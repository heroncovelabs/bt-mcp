import { describe, expect, it } from "vitest";
import {
  buildGammaBudgetEstimatorTool,
  estimateBudget,
  GAMMA_BUDGET_ESTIMATOR_TOOL_NAME,
  type ClearingBand,
} from "../src/gamma_budget_estimator_tool.js";

function band(workload: string, lowGamma: number, highGamma: number, sampleCount: number): ClearingBand {
  return { workload, lowGamma, highGamma, sampleCount };
}

const UPDATES = band("updates", 0.4, 0.8, 12);
const SEARCH = band("search", 0.2, 0.6, 8);

describe("estimateBudget", () => {
  it("reports the mean of the band midpoints rounded to 2 decimals", () => {
    // midpoints: (0.4 + 0.8) / 2 = 0.6 and (0.2 + 0.6) / 2 = 0.4; mean = 0.5
    expect(estimateBudget([UPDATES, SEARCH]).mean).toBe(0.5);
    // midpoints: 0.5 and 0.25; mean = 0.375 -> 0.38
    expect(estimateBudget([band("a", 0.4, 0.6, 1), band("b", 0.1, 0.4, 1)]).mean).toBe(0.38);
  });

  it("weights every band equally and ignores sampleCount for the mean", () => {
    // Midpoints 0.25 and 0.75. A sample-weighted mean would be (0.25 * 1 + 0.75 * 99) / 100 = 0.745,
    // whereas the documented mean of band midpoints is 0.5.
    const estimate = estimateBudget([band("tiny", 0.2, 0.3, 1), band("huge", 0.5, 1.0, 99)]);
    expect(estimate.mean).toBe(0.5);
    expect(estimate.totalSamples).toBe(100);
  });

  it("rounds the mean to 2 decimals without floating-point noise", () => {
    // Midpoints 0.5 and 0.55 -> exact mean 0.525 -> 0.53 (0.525 * 100 = 52.5 in binary).
    expect(estimateBudget([band("a", 0.5, 0.5, 1), band("b", 0.53, 0.57, 1)]).mean).toBe(0.53);
    // Midpoints 0.1 and 0.2 -> 0.15 exactly.
    expect(estimateBudget([band("a", 0.1, 0.1, 1), band("b", 0.2, 0.2, 1)]).mean).toBe(0.15);
    // Midpoints 0.1 and 0.3 -> exact mean 0.2 (0.1 + 0.3 = 0.30000000000000004 in binary).
    expect(estimateBudget([band("a", 0.1, 0.1, 1), band("b", 0.3, 0.3, 1)]).mean).toBe(0.2);
    // Repeating fractions: 1 and 1.5 -> 1.25; 1 and 1.25 -> 1.125 -> 1.13.
    expect(estimateBudget([band("a", 1, 1, 1), band("b", 1.2, 1.3, 1)]).mean).toBe(1.13);
    // Repeating fractions: midpoints 1/3 and 2/3 -> mean 0.5 in either order.
    expect(estimateBudget([band("a", 0, 2 / 3, 1), band("b", 2 / 3, 2 / 3, 1)]).mean).toBe(0.5);
    expect(estimateBudget([band("b", 2 / 3, 2 / 3, 1), band("a", 0, 2 / 3, 1)]).mean).toBe(0.5);
  });

  it("reports low as the minimum lowGamma and high as the maximum highGamma", () => {
    const estimate = estimateBudget([band("mid", 0.4, 0.8, 12), band("wide", 0.1, 0.9, 5), band("narrow", 0.2, 0.3, 1)]);
    expect(estimate.low).toBe(0.1);
    expect(estimate.high).toBe(0.9);
    expect(estimate.totalSamples).toBe(18);
  });

  it("keeps low and high independent of band weight and position", () => {
    const bands = [band("z", 0.5, 0.6, 1), band("y", 0.05, 0.95, 1_000), band("x", 0.2, 0.4, 3)];
    const estimate = estimateBudget(bands);
    expect(estimate.low).toBe(0.05);
    expect(estimate.high).toBe(0.95);
    expect(estimateBudget([...bands].reverse())).toEqual(estimate);
  });

  it("supports degenerate bands where lowGamma equals highGamma", () => {
    const estimate = estimateBudget([band("point", 0.75, 0.75, 4), band("flat", 0.25, 0.25, 4)]);
    expect(estimate).toEqual({
      mean: 0.5,
      low: 0.25,
      high: 0.75,
      totalSamples: 8,
      informational: true,
      anonymized: true,
    });
  });

  it("supports zero Gamma ranges and zero sample counts", () => {
    expect(estimateBudget([band("idle", 0, 0, 0)])).toEqual({
      mean: 0,
      low: 0,
      high: 0,
      totalSamples: 0,
      informational: true,
      anonymized: true,
    });
    expect(estimateBudget([band("a", 0, 0, 0), band("b", 0.2, 0.4, 0)]).totalSamples).toBe(0);
  });

  it("returns an empty estimate for an empty input", () => {
    expect(estimateBudget([])).toEqual({
      mean: 0,
      low: null,
      high: null,
      totalSamples: 0,
      informational: true,
      anonymized: true,
    });
  });

  it("is deterministic, order-independent, and does not mutate its input", () => {
    const input: ClearingBand[] = [band("b", 0.2, 0.4, 3), band("a", 0.6, 0.9, 7)];
    const before = structuredClone(input);
    const first = estimateBudget(input);
    const second = estimateBudget(input);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(estimateBudget([...input].reverse())).toEqual(first);
    expect(input).toEqual(before);
  });

  it("accepts frozen bands", () => {
    const frozen = Object.freeze(band("frozen", 0.2, 0.6, 3));
    expect(estimateBudget(Object.freeze([frozen]))).toMatchObject({ mean: 0.4, low: 0.2, high: 0.6, totalSamples: 3 });
  });

  it("accepts the maximum Gamma bound and rejects larger values", () => {
    const estimate = estimateBudget([band("max", 0, 1e12, 1)]);
    expect(estimate.mean).toBe(5e11);
    expect(estimate.high).toBe(1e12);
    expect(() => estimateBudget([band("too-big", 0, 1e12 + 1, 1)])).toThrow(
      "bands[0].highGamma must be a finite number between 0 and 1000000000000",
    );
  });

  it("rejects a non-array input", () => {
    expect(() => estimateBudget(undefined as unknown as ClearingBand[])).toThrow("bands must be an array");
    expect(() => estimateBudget(null as unknown as ClearingBand[])).toThrow("bands must be an array");
    expect(() => estimateBudget({} as unknown as ClearingBand[])).toThrow("bands must be an array");
  });

  it.each([null, undefined, 1, "band", []])("rejects a band that is not an object: %o", (value: unknown) => {
    expect(() => estimateBudget([value as unknown as ClearingBand])).toThrow("bands[0] must be an object");
  });

  it.each(["", "   ", 7, null, undefined])("rejects an invalid workload label: %o", (workload: unknown) => {
    expect(() => estimateBudget([{ ...band("x", 0.4, 0.6, 1), workload: workload as unknown as string }])).toThrow(
      "bands[0].workload must be a non-empty string",
    );
  });

  it.each([
    [{ lowGamma: -0.01 }, /bands\[0\]\.lowGamma must be a finite number between 0 and 1000000000000/],
    [{ lowGamma: Number.NaN }, /bands\[0\]\.lowGamma must be a finite number/],
    [{ lowGamma: Number.POSITIVE_INFINITY }, /bands\[0\]\.lowGamma must be a finite number/],
    [{ lowGamma: "0.4" }, /bands\[0\]\.lowGamma must be a finite number/],
    [{ highGamma: -1 }, /bands\[0\]\.highGamma must be a finite number/],
    [{ highGamma: Number.NEGATIVE_INFINITY }, /bands\[0\]\.highGamma must be a finite number/],
    [{ highGamma: "0.6" }, /bands\[0\]\.highGamma must be a finite number/],
    [{ highGamma: 0.1 }, /bands\[0\]\.highGamma \(0.1\) must be at least lowGamma \(0.4\)/],
    [{ sampleCount: -1 }, /bands\[0\]\.sampleCount must be a non-negative integer/],
    [{ sampleCount: 1.5 }, /bands\[0\]\.sampleCount must be a non-negative integer/],
    [{ sampleCount: Number.NaN }, /bands\[0\]\.sampleCount must be a non-negative integer/],
    [{ sampleCount: "3" }, /bands\[0\]\.sampleCount must be a non-negative integer/],
    [{ sampleCount: 2 ** 53 }, /bands\[0\]\.sampleCount must be a non-negative integer/],
  ])("rejects invalid band values %o", (overrides: Record<string, unknown>, error: RegExp) => {
    expect(() => estimateBudget([{ ...band("x", 0.4, 0.6, 1), ...overrides }])).toThrow(error);
  });

  it("reports the index of the first invalid band", () => {
    expect(() => estimateBudget([UPDATES, { ...SEARCH, lowGamma: -1 }])).toThrow(/bands\[1\]\.lowGamma/);
  });

  it("rejects duplicate anonymized workload labels", () => {
    expect(() => estimateBudget([UPDATES, SEARCH, band("updates", 0.5, 0.7, 1)])).toThrow(
      'bands[2].workload duplicates "updates"; each anonymized workload may appear at most once',
    );
  });

  it("rejects a totalSamples sum beyond the safe integer range", () => {
    expect(() => estimateBudget([band("a", 0.1, 0.2, Number.MAX_SAFE_INTEGER), band("b", 0.1, 0.2, 1)])).toThrow(
      /totalSamples must be a safe integer/,
    );
  });
});

describe("buildGammaBudgetEstimatorTool", () => {
  it("returns a read-only MCP descriptor named gamma-budget-estimator", () => {
    const tool = buildGammaBudgetEstimatorTool();
    expect(tool.name).toBe("gamma-budget-estimator");
    expect(tool.name).toBe(GAMMA_BUDGET_ESTIMATOR_TOOL_NAME);
    expect(tool.readOnly).toBe(true);
    expect(tool.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(tool.description.toLowerCase()).toContain("informational");
    expect(tool.description.toLowerCase()).toContain("read-only");
    expect(typeof tool.handler).toBe("function");
  });

  it("declares a closed input schema for the anonymized clearing bands", () => {
    const { inputSchema } = buildGammaBudgetEstimatorTool();
    expect(inputSchema).toEqual({
      type: "object",
      properties: {
        bands: {
          type: "array",
          description: "Read-only informational clearing-band estimates; an empty list yields an empty estimate",
          items: {
            type: "object",
            description: "Anonymized clearing band: indicative low/high Gamma and its sample count",
            properties: {
              workload: { type: "string", minLength: 1, description: "Anonymized workload label (no identity)" },
              lowGamma: { type: "number", minimum: 0, maximum: 1e12, description: "Lowest Gamma of the band" },
              highGamma: {
                type: "number",
                minimum: 0,
                maximum: 1e12,
                description: "Highest Gamma of the band (>= lowGamma)",
              },
              sampleCount: { type: "integer", minimum: 0, description: "Number of samples behind the band" },
            },
            required: ["workload", "lowGamma", "highGamma", "sampleCount"],
            additionalProperties: false,
          },
        },
      },
      required: ["bands"],
      additionalProperties: false,
    });
  });

  it("builds a fresh descriptor on each call with identical content", () => {
    const first = buildGammaBudgetEstimatorTool();
    const second = buildGammaBudgetEstimatorTool();
    expect(second).not.toBe(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("handler estimates the budget like estimateBudget", () => {
    const { handler } = buildGammaBudgetEstimatorTool();
    const bands = [UPDATES, SEARCH];
    expect(handler({ bands })).toEqual(estimateBudget(bands));
    expect(handler({ bands: [] })).toEqual(estimateBudget([]));
  });

  it("handler is deterministic and does not mutate its arguments", () => {
    const { handler } = buildGammaBudgetEstimatorTool();
    const args = { bands: [UPDATES, SEARCH] };
    const before = structuredClone(args);
    const first = handler(args);
    const second = handler(args);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(args).toEqual(before);
  });

  it("handler rejects missing, non-array and unknown arguments", () => {
    const { handler } = buildGammaBudgetEstimatorTool();
    expect(() => handler({})).toThrow("bands must be an array");
    expect(() => handler({ bands: "nope" })).toThrow("bands must be an array");
    expect(() => handler({ bands: [], submit: true })).toThrow(
      'unknown argument "submit"; gamma-budget-estimator is read-only',
    );
    expect(() => handler({ bands: [], sign: true })).toThrow(/unknown argument "sign"/);
  });

  it("handler surfaces invalid band values as errors", () => {
    const { handler } = buildGammaBudgetEstimatorTool();
    expect(() => handler({ bands: [null] })).toThrow("bands[0] must be an object");
    expect(() => handler({ bands: [{ ...UPDATES, highGamma: 0.1 }] })).toThrow(/bands\[0\]\.highGamma/);
    expect(() => handler({ bands: [{ ...UPDATES, sampleCount: 1.5 }] })).toThrow(/bands\[0\]\.sampleCount/);
  });
});
