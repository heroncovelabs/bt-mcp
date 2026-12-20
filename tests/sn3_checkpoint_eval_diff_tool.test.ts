import { describe, expect, it } from "vitest";
import {
  buildSn3CheckpointEvalDiffTool,
  diffSnapshots,
  type EvalSnapshot,
} from "../src/sn3_checkpoint_eval_diff_tool.js";

function snapshot(checkpoint: string, bpb: number, lcb: number): EvalSnapshot {
  return { checkpoint, bpb, lcb };
}

describe("diffSnapshots", () => {
  it("computes deltas as after minus before for both BPB and LCB", () => {
    const diff = diffSnapshots(
      snapshot("ckpt-a", 1.0, 0.5),
      snapshot("ckpt-b", 0.9, 0.3),
    );
    expect(diff).toEqual({
      deltaBpb: -0.1,
      deltaLcb: -0.2,
      improved: true,
      confidence: true,
    });
  });

  it("reports positive deltas when the after snapshot scores higher", () => {
    const diff = diffSnapshots(
      snapshot("ckpt-a", 0.9, 0.3),
      snapshot("ckpt-b", 1.0, 0.5),
    );
    expect(diff).toEqual({
      deltaBpb: 0.1,
      deltaLcb: 0.2,
      improved: false,
      confidence: false,
    });
  });

  it("rounds both deltas to 4 decimals", () => {
    const up = diffSnapshots(
      snapshot("before", 1.2, 0.5),
      snapshot("after", 1.23456, 0.51234),
    );
    expect(up).toEqual({
      deltaBpb: 0.0346,
      deltaLcb: 0.0123,
      improved: false,
      confidence: false,
    });

    const down = diffSnapshots(
      snapshot("before", 1.23456, 0.51234),
      snapshot("after", 1.2, 0.5),
    );
    expect(down).toEqual({
      deltaBpb: -0.0346,
      deltaLcb: -0.0123,
      improved: true,
      confidence: true,
    });
  });

  it("rounds 5 at the 5th decimal half away from zero", () => {
    expect(diffSnapshots(snapshot("a", 1, 1), snapshot("b", 1.00005, 1)).deltaBpb).toBe(0.0001);
    expect(diffSnapshots(snapshot("a", 1.00005, 1), snapshot("b", 1, 1)).deltaBpb).toBe(-0.0001);
    expect(diffSnapshots(snapshot("a", 1, 1), snapshot("b", 1, 1.00015)).deltaLcb).toBe(0.0002);
  });

  it("normalizes negative zero to zero for both deltas", () => {
    const tiny = diffSnapshots(
      snapshot("before", 1.00004, 0.50004),
      snapshot("after", 1.0, 0.5),
    );
    expect(tiny.deltaBpb).toBe(0);
    expect(tiny.deltaLcb).toBe(0);
    expect(Object.is(tiny.deltaBpb, -0)).toBe(false);
    expect(Object.is(tiny.deltaLcb, -0)).toBe(false);
    expect(JSON.stringify(tiny)).toContain('"deltaBpb":0,"deltaLcb":0');

    const equal = diffSnapshots(snapshot("same", 0.75, 0.25), snapshot("same", 0.75, 0.25));
    expect(Object.is(equal.deltaBpb, -0)).toBe(false);
    expect(Object.is(equal.deltaLcb, -0)).toBe(false);
  });

  it("normalizes a negative-zero input score without changing the diff", () => {
    const diff = diffSnapshots(
      snapshot("before", -0, -0),
      snapshot("after", 0, 0),
    );
    expect(Object.is(diff.deltaBpb, -0)).toBe(false);
    expect(Object.is(diff.deltaLcb, -0)).toBe(false);
    expect(diff).toEqual({ deltaBpb: 0, deltaLcb: 0, improved: false, confidence: false });
  });

  it("flags improved only when deltaBpb is strictly negative", () => {
    const cases: Array<[number, number, boolean]> = [
      [1.0, 0.98, true],
      [1.0, 1.0, false],
      [1.0, 1.01, false],
      // Rounds away to zero, so it is not strictly negative.
      [1.00004, 1.0, false],
      // Improvement smaller than the rounding unit is not reported.
      [1.0, 0.99996, false],
    ];
    for (const [bpb, afterBpb, expected] of cases) {
      expect(diffSnapshots(snapshot("a", bpb, 0), snapshot("b", afterBpb, 0)).improved).toBe(
        expected,
      );
    }
  });

  it("flags confidence only when deltaLcb is strictly negative", () => {
    const cases: Array<[number, number, boolean]> = [
      [0.5, 0.45, true],
      [0.5, 0.5, false],
      [0.5, 0.55, false],
      [0.50004, 0.5, false],
      [0.5, 0.49996, false],
    ];
    for (const [lcb, afterLcb, expected] of cases) {
      expect(diffSnapshots(snapshot("a", 1, lcb), snapshot("b", 1, afterLcb)).confidence).toBe(
        expected,
      );
    }
  });

  it("computes the two flags independently", () => {
    const improvedOnly = diffSnapshots(
      snapshot("a", 1.0, 0.5),
      snapshot("b", 0.95, 0.55),
    );
    expect(improvedOnly).toMatchObject({ improved: true, confidence: false });

    const confidenceOnly = diffSnapshots(
      snapshot("a", 1.0, 0.5),
      snapshot("b", 1.05, 0.45),
    );
    expect(confidenceOnly).toMatchObject({ improved: false, confidence: true });

    const neither = diffSnapshots(
      snapshot("a", 1.0, 0.5),
      snapshot("b", 1.05, 0.55),
    );
    expect(neither).toMatchObject({ improved: false, confidence: false });
  });

  it("reads only the documented snapshot fields", () => {
    const before = { checkpoint: "a", bpb: 1.0, lcb: 0.5 };
    const after = { lcb: 0.25, bpb: 0.75, checkpoint: "b" };
    expect(diffSnapshots(before, after)).toEqual({
      deltaBpb: -0.25,
      deltaLcb: -0.25,
      improved: true,
      confidence: true,
    });
  });

  it("is deterministic and does not mutate or retain its inputs", () => {
    const before = snapshot("ckpt-before", 1.25, 0.5);
    const after = snapshot("ckpt-after", 1.0, 0.25);
    const beforeCopy = structuredClone(before);
    const afterCopy = structuredClone(after);

    const first = diffSnapshots(before, after);
    const second = diffSnapshots(before, after);
    expect(second).toEqual(first);

    const repeated = diffSnapshots(before, after);
    expect(repeated).not.toBe(first);
    repeated.deltaBpb = 123;
    expect(diffSnapshots(before, after).deltaBpb).toBe(-0.25);

    expect(before).toEqual(beforeCopy);
    expect(after).toEqual(afterCopy);
  });

  it("rejects malformed snapshots", () => {
    const valid = snapshot("ckpt", 1.0, 0.5);
    // The casts document the untrusted input a runtime caller may pass.
    const call = (before: unknown, after: unknown) =>
      diffSnapshots(before as EvalSnapshot, after as EvalSnapshot);

    // Neither snapshot or a non-object snapshot.
    expect(() => call(null, valid)).toThrow("before must be an object");
    expect(() => call(valid, undefined)).toThrow("after must be an object");
    expect(() => call([], valid)).toThrow("before must be an object");
    expect(() => call(valid, "ckpt")).toThrow("after must be an object");
    expect(() => call({ ...valid, checkpoint: "" }, valid)).toThrow(
      "before.checkpoint must be a non-empty string",
    );
    expect(() => call(valid, { ...valid, checkpoint: "   " })).toThrow(
      "after.checkpoint must be a non-empty string",
    );
    expect(() => call({ bpb: 1, lcb: 0.5 }, valid)).toThrow("before.checkpoint");
    expect(() => call({ ...valid, checkpoint: 7 }, valid)).toThrow("before.checkpoint");
    expect(() => call({ ...valid, bpb: "1" }, valid)).toThrow("before.bpb must be a finite number");
    expect(() => call({ ...valid, bpb: Number.NaN }, valid)).toThrow("before.bpb");
    expect(() => call({ ...valid, bpb: Number.POSITIVE_INFINITY }, valid)).toThrow("before.bpb");
    expect(() => call(valid, { ...valid, bpb: Number.NEGATIVE_INFINITY })).toThrow("after.bpb");
    expect(() => call({ ...valid, lcb: "0.5" }, valid)).toThrow("before.lcb must be a finite number");
    expect(() => call(valid, { ...valid, lcb: Number.NaN })).toThrow("after.lcb");
    expect(() => call({ ...valid, lcb: undefined }, valid)).toThrow("before.lcb");
    // Unknown fields are rejected on both sides.
    expect(() => call({ ...valid, seed: 1 }, valid)).toThrow('before has unknown field "seed"');
    expect(() => call(valid, { ...valid, extra: true })).toThrow('after has unknown field "extra"');
  });
});

describe("buildSn3CheckpointEvalDiffTool", () => {
  it("returns a read-only descriptor with input schema and handler", () => {
    const tool = buildSn3CheckpointEvalDiffTool();
    expect(tool.name).toBe("sn3-checkpoint-eval-diff");
    expect(tool.readOnly).toBe(true);
    expect(tool.description).toContain("deltaBpb");
    expect(tool.description).toContain("deltaLcb");
    expect(tool.description).toContain("improved");
    expect(tool.description).toContain("confidence");
    expect(tool.inputSchema).toMatchObject({
      type: "object",
      required: ["before", "after"],
      additionalProperties: false,
      properties: {
        before: {
          type: "object",
          properties: {
            checkpoint: { type: "string", minLength: 1 },
            bpb: { type: "number" },
            lcb: { type: "number" },
          },
          required: ["checkpoint", "bpb", "lcb"],
          additionalProperties: false,
        },
        after: {
          type: "object",
          properties: {
            checkpoint: { type: "string", minLength: 1 },
            bpb: { type: "number" },
            lcb: { type: "number" },
          },
          required: ["checkpoint", "bpb", "lcb"],
          additionalProperties: false,
        },
      },
    });
    expect(typeof tool.handler).toBe("function");
  });

  it("builds an equivalent descriptor on every call", () => {
    expect(buildSn3CheckpointEvalDiffTool()).toEqual(buildSn3CheckpointEvalDiffTool());
  });

  it("is stateless: the handler always reflects its arguments", () => {
    const { handler } = buildSn3CheckpointEvalDiffTool();
    const first = handler({
      before: snapshot("ckpt-1", 1.1, 0.5),
      after: snapshot("ckpt-2", 1.0, 0.45),
    });
    expect(first).toEqual({
      deltaBpb: -0.1,
      deltaLcb: -0.05,
      improved: true,
      confidence: true,
    });
    expect(
      handler({
        before: snapshot("ckpt-1", 1.1, 0.5),
        after: snapshot("ckpt-2", 1.0, 0.45),
      }),
    ).toEqual(first);
    expect(
      handler({
        before: snapshot("ckpt-1", 0.8, 0.5),
        after: snapshot("ckpt-2", 0.9, 0.4),
      }),
    ).toEqual({
      deltaBpb: 0.1,
      deltaLcb: -0.1,
      improved: false,
      confidence: true,
    });
  });

  it("handler diffs the before and after snapshots like diffSnapshots", () => {
    const before = snapshot("ckpt-1", 1.1, 0.5);
    const after = snapshot("ckpt-2", 1.0, 0.45);
    const { handler, name } = buildSn3CheckpointEvalDiffTool();
    expect(name).toBe("sn3-checkpoint-eval-diff");
    expect(handler({ before, after })).toEqual(diffSnapshots(before, after));
    expect(handler({ before, after })).toEqual({
      deltaBpb: -0.1,
      deltaLcb: -0.05,
      improved: true,
      confidence: true,
    });
  });

  it("handler accepts JSON-parsed snapshots", () => {
    const { handler } = buildSn3CheckpointEvalDiffTool();
    const before = JSON.parse('{"checkpoint":"ckpt-1","bpb":1.0,"lcb":0.5}') as unknown;
    const after = JSON.parse('{"checkpoint":"ckpt-2","bpb":1.00004,"lcb":0.50004}') as unknown;
    expect(handler({ before, after })).toEqual({
      deltaBpb: 0,
      deltaLcb: 0,
      improved: false,
      confidence: false,
    });
  });

  it("handler diffs zero and negative scores like diffSnapshots", () => {
    const before = snapshot("ckpt-1", -0.25, -0.5);
    const after = snapshot("ckpt-2", 0, -0.25);
    const { handler } = buildSn3CheckpointEvalDiffTool();
    expect(handler({ before, after })).toEqual(diffSnapshots(before, after));
    expect(handler({ before, after })).toEqual({
      deltaBpb: 0.25,
      deltaLcb: 0.25,
      improved: false,
      confidence: false,
    });
  });

  it("handler requires the descriptor's before and after keys", () => {
    const tool = buildSn3CheckpointEvalDiffTool();
    const properties = tool.inputSchema.properties as Record<string, unknown>;
    expect(Object.keys(properties).sort()).toEqual(["after", "before"]);
    expect(tool.inputSchema.required).toEqual(["before", "after"]);
    expect(() => tool.handler({ before: snapshot("a", 1, 0.5) })).toThrow(
      "after must be an object",
    );
  });

  it("handler rejects malformed and unknown input", () => {
    const { handler } = buildSn3CheckpointEvalDiffTool();
    const valid = snapshot("ckpt", 1.0, 0.5);

    // Neither snapshot, one snapshot, or non-object snapshots.
    expect(() => handler({})).toThrow("before must be an object");
    expect(() => handler({ before: valid })).toThrow("after must be an object");
    expect(() => handler({ after: valid })).toThrow("before must be an object");
    expect(() => handler({ before: null, after: valid })).toThrow("before must be an object");
    expect(() => handler({ before: valid, after: [] })).toThrow("after must be an object");
    expect(() => handler({ before: { ...valid, checkpoint: "" }, after: valid })).toThrow(
      "before.checkpoint must be a non-empty string",
    );
    expect(() => handler({ before: valid, after: { ...valid, checkpoint: " " } })).toThrow(
      "after.checkpoint must be a non-empty string",
    );
    expect(() => handler({ before: { ...valid, bpb: "1" }, after: valid })).toThrow(
      "before.bpb must be a finite number",
    );
    expect(() => handler({ before: { ...valid, lcb: Number.NaN }, after: valid })).toThrow(
      "before.lcb must be a finite number",
    );
    expect(() => handler({ before: valid, after: { ...valid, lcb: Number.NaN } })).toThrow(
      "after.lcb must be a finite number",
    );
    expect(() => handler({ before: { ...valid, bpb: Number.POSITIVE_INFINITY }, after: valid })).toThrow(
      "before.bpb",
    );
    expect(() => handler({ before: { ...valid, extra: 1 }, after: valid })).toThrow(
      'before has unknown field "extra"',
    );
    expect(() => handler({ before: valid, after: { ...valid, seed: 1 } })).toThrow(
      'after has unknown field "seed"',
    );
    expect(() => handler({ before: valid, after: valid, readOnly: true })).toThrow(
      'unknown argument "readOnly"',
    );
    expect(() => handler({ before: valid, after: valid, extra: true })).toThrow(
      'unknown argument "extra"',
    );
    expect(() => handler({ before: valid, after: valid, submit: true })).toThrow(
      'unknown argument "submit"',
    );
  });
});
