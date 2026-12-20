import { describe, expect, it } from "vitest";
import {
  buildSn3EvalBpbSummaryTool,
  summarizeEval,
  type FixtureEval,
} from "../src/sn3_eval_bpb_summary.js";

function fixture(name: string, bpb: number, baselineBpb: number, lcb = 0, seed = 1): FixtureEval {
  return { name, bpb, baselineBpb, lcb, baselineLcb: 0, seed };
}

describe("summarizeEval", () => {
  it("computes deltaBpb as fixture minus baseline", () => {
    const { fixtures } = summarizeEval([fixture("a", 0.9, 1.0), fixture("b", 1.25, 1.0)]);
    expect(fixtures.map((f) => [f.name, f.deltaBpb])).toEqual([
      ["a", -0.1],
      ["b", 0.25],
    ]);
  });

  it("rounds deltaBpb to 4 decimals and normalizes negative zero", () => {
    const { fixtures } = summarizeEval([
      fixture("up", 1.23456, 1.2),
      fixture("down", 1.2, 1.23456),
      fixture("tiny", 1.0, 1.00004),
    ]);
    expect(fixtures.map((f) => [f.name, f.deltaBpb])).toEqual([
      ["down", -0.0346],
      ["tiny", 0],
      ["up", 0.0346],
    ]);
    expect(Object.is(fixtures[1].deltaBpb, -0)).toBe(false);
  });

  it("reports the minimum lcb as the paired-bootstrap LCB", () => {
    const summary = summarizeEval([fixture("a", 1, 1, 0.02), fixture("b", 1, 1, -0.015), fixture("c", 1, 1, 0.3)]);
    expect(summary.pairedBootstrapLcb).toBe(-0.015);
    expect(summarizeEval([]).pairedBootstrapLcb).toBeNull();
  });

  it("flags wins only when deltaBpb is strictly negative", () => {
    const summary = summarizeEval([
      fixture("better", 0.98, 1.0),
      fixture("equal", 1.0, 1.0),
      fixture("worse", 1.01, 1.0),
      fixture("rounded-away", 1.0, 1.00004),
    ]);
    expect(Object.fromEntries(summary.fixtures.map((f) => [f.name, f.win]))).toEqual({
      better: true,
      equal: false,
      "rounded-away": false,
      worse: false,
    });
    expect(summary).toMatchObject({ fixtureCount: 4, winCount: 1 });
  });

  it("orders by ascending deltaBpb, then by name", () => {
    const summary = summarizeEval([
      fixture("zeta", 1.1, 1.0),
      fixture("beta", 0.95, 1.0),
      fixture("alpha", 0.95, 1.0),
      fixture("gamma", 0.8, 1.0),
    ]);
    expect(summary.fixtures.map((f) => f.name)).toEqual(["gamma", "alpha", "beta", "zeta"]);
  });

  it("keeps fixture fields and is deterministic without mutating input", () => {
    const input = [fixture("b", 1.5, 1.25, 0.1, 7), fixture("a", 1.0, 1.25, -0.2, 3)];
    const before = structuredClone(input);
    const summary = summarizeEval(input);
    expect(summary).toEqual({
      fixtureCount: 2,
      winCount: 1,
      pairedBootstrapLcb: -0.2,
      fixtures: [
        { name: "a", bpb: 1.0, baselineBpb: 1.25, lcb: -0.2, baselineLcb: 0, seed: 3, deltaBpb: -0.25, win: true },
        { name: "b", bpb: 1.5, baselineBpb: 1.25, lcb: 0.1, baselineLcb: 0, seed: 7, deltaBpb: 0.25, win: false },
      ],
    });
    expect(summarizeEval([...input].reverse())).toEqual(summary);
    expect(input).toEqual(before);
  });
});

describe("buildSn3EvalBpbSummaryTool", () => {
  it("returns a read-only descriptor with input schema and handler", () => {
    const tool = buildSn3EvalBpbSummaryTool();
    expect(tool.name).toBe("sn3-eval-bpb-summary");
    expect(tool.readOnly).toBe(true);
    expect(tool.description).toContain("BPB");
    expect(tool.inputSchema).toMatchObject({
      type: "object",
      required: ["fixtures"],
      additionalProperties: false,
      properties: {
        fixtures: {
          type: "array",
          items: { required: ["name", "bpb", "baselineBpb", "lcb", "baselineLcb", "seed"] },
        },
      },
    });
    expect(typeof tool.handler).toBe("function");
  });

  it("handler summarizes fixtures like summarizeEval", () => {
    const fixtures = [fixture("b", 1.1, 1.0, 0.05), fixture("a", 0.9, 1.0, -0.01)];
    const { handler } = buildSn3EvalBpbSummaryTool();
    expect(handler({ fixtures })).toEqual(summarizeEval(fixtures));
  });

  it("handler rejects malformed input", () => {
    const { handler } = buildSn3EvalBpbSummaryTool();
    expect(() => handler({})).toThrow("fixtures must be an array");
    expect(() => handler({ fixtures: [null] })).toThrow("fixtures[0] must be an object");
    expect(() => handler({ fixtures: [{ ...fixture("a", 1, 1), name: "" }] })).toThrow("fixtures[0].name");
    expect(() => handler({ fixtures: [{ ...fixture("a", 1, 1), bpb: "1" }] })).toThrow("fixtures[0].bpb");
    expect(() => handler({ fixtures: [{ ...fixture("a", 1, 1), lcb: Number.NaN }] })).toThrow("fixtures[0].lcb");
    expect(() => handler({ fixtures: [{ ...fixture("a", 1, 1), seed: 1.5 }] })).toThrow("fixtures[0].seed");
  });
});
