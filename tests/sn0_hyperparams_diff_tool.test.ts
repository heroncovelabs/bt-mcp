import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  HYPERPARAMS,
  HYPERPARAMS_DIFF_QUALIFIED_NAME,
  buildHyperparamsDiffTool,
  diffSubnetHyperparams,
  parseSubnetHyperparams,
  type SubnetHyperparams,
} from "../src/sn0_hyperparams_diff_tool.js";

const BASE: SubnetHyperparams = {
  tempo: 360,
  rho: 10,
  kappa: 32_767,
  immunity_period: 5_000,
  min_allowed_weights: 1,
  max_weights_limit: 65_535,
  commit_reveal: false,
};

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}) {
  const tool = buildHyperparamsDiffTool({ guard: new CallGuard({ ...openPolicy, ...policy }), now: () => 0 });
  return tool.handlers[HYPERPARAMS_DIFF_QUALIFIED_NAME];
}

describe("diffSubnetHyperparams", () => {
  it("reports no deltas for identical snapshots", () => {
    expect(diffSubnetHyperparams(BASE, { ...BASE })).toEqual({
      deltas: [],
      unchanged: [...HYPERPARAMS],
      summary: "No hyperparameter changes",
    });
  });

  it("returns typed numeric deltas with direction-specific impact", () => {
    const result = diffSubnetHyperparams(BASE, { ...BASE, tempo: 720, kappa: 30_000 });
    expect(result.deltas).toEqual([
      {
        param: "tempo",
        change: "increased",
        before: 360,
        after: 720,
        delta: 360,
        impact: "epochs run less often: emissions and weight updates settle more slowly",
      },
      {
        param: "kappa",
        change: "decreased",
        before: 32_767,
        after: 30_000,
        delta: -2_767,
        impact: "lower stake majority needed for consensus: weight clipping becomes looser",
      },
    ]);
    expect(result.unchanged).toEqual(["rho", "immunity_period", "min_allowed_weights", "max_weights_limit", "commit_reveal"]);
    expect(result.summary).toBe("2 hyperparameter changes: tempo increased, kappa decreased");
  });

  it("annotates every parameter in a fixed order regardless of key order", () => {
    const after: SubnetHyperparams = {
      commit_reveal: true,
      max_weights_limit: 1_000,
      min_allowed_weights: 8,
      immunity_period: 7_200,
      kappa: 40_000,
      rho: 30,
      tempo: 99,
    };
    const result = diffSubnetHyperparams(BASE, after);
    expect(result.deltas.map((d) => [d.param, d.change])).toEqual([
      ["tempo", "decreased"],
      ["rho", "increased"],
      ["kappa", "increased"],
      ["immunity_period", "increased"],
      ["min_allowed_weights", "increased"],
      ["max_weights_limit", "decreased"],
      ["commit_reveal", "enabled"],
    ]);
    expect(result.unchanged).toEqual([]);
    for (const delta of result.deltas) {
      expect(delta.impact).not.toBe("");
    }
    expect(result.summary).toMatch(/^7 hyperparameter changes: tempo decreased, rho increased/);
  });

  it("reports commit_reveal flips as enabled/disabled without a numeric delta", () => {
    const [enabled] = diffSubnetHyperparams({ commit_reveal: false }, { commit_reveal: true }).deltas;
    expect(enabled).toEqual({
      param: "commit_reveal",
      change: "enabled",
      before: false,
      after: true,
      delta: null,
      impact: "weights are committed then revealed later, hiding them from weight copiers",
    });
    const [disabled] = diffSubnetHyperparams({ commit_reveal: true }, { commit_reveal: false }).deltas;
    expect(disabled).toMatchObject({ change: "disabled", delta: null });
    expect(disabled.impact).toContain("visible to weight copiers");
  });

  it("flags parameters present on only one side as added or removed", () => {
    const result = diffSubnetHyperparams({ tempo: 100, rho: 10 }, { rho: 10, kappa: 0, commit_reveal: false });
    expect(result.deltas).toEqual([
      {
        param: "tempo",
        change: "removed",
        before: 100,
        after: null,
        delta: null,
        impact: "tempo is only set in the before snapshot",
      },
      {
        param: "kappa",
        change: "added",
        before: null,
        after: 0,
        delta: null,
        impact: "kappa is only set in the after snapshot",
      },
      {
        param: "commit_reveal",
        change: "added",
        before: null,
        after: false,
        delta: null,
        impact: "commit_reveal is only set in the after snapshot",
      },
    ]);
    expect(result.unchanged).toEqual(["rho"]);
    expect(result.summary).toBe("3 hyperparameter changes: tempo removed, kappa added, commit_reveal added");
  });

  it("skips parameters absent from both snapshots", () => {
    expect(diffSubnetHyperparams({}, {})).toEqual({ deltas: [], unchanged: [], summary: "No hyperparameter changes" });
  });

  it("notes that tempo 0 disables epochs", () => {
    const [delta] = diffSubnetHyperparams({ tempo: 1 }, { tempo: 0 }).deltas;
    expect(delta).toMatchObject({ change: "decreased", delta: -1 });
    expect(delta.impact).toContain("tempo 0 disables epochs entirely");
  });

  it("handles u16 boundary values and uses a singular summary", () => {
    const result = diffSubnetHyperparams({ max_weights_limit: 0 }, { max_weights_limit: 65_535 });
    expect(result.deltas[0]).toMatchObject({ change: "increased", delta: 65_535 });
    expect(result.summary).toBe("1 hyperparameter change: max_weights_limit increased");
  });

  it("is deterministic and does not mutate its inputs", () => {
    const before = { ...BASE };
    const after = { ...BASE, rho: 12, commit_reveal: true };
    const first = diffSubnetHyperparams(before, after);
    expect(diffSubnetHyperparams(before, after)).toEqual(first);
    expect(JSON.stringify(diffSubnetHyperparams(before, after))).toBe(JSON.stringify(first));
    expect(before).toEqual(BASE);
    expect(after).toEqual({ ...BASE, rho: 12, commit_reveal: true });
  });
});

describe("parseSubnetHyperparams", () => {
  it("accepts complete and partial snapshots", () => {
    expect(parseSubnetHyperparams({ ...BASE }, "before")).toEqual(BASE);
    expect(parseSubnetHyperparams({}, "before")).toEqual({});
  });

  it("rejects non-object snapshots", () => {
    for (const value of [undefined, null, 5, "tempo", [1]]) {
      expect(() => parseSubnetHyperparams(value, "before")).toThrow("before must be an object");
    }
  });

  it("rejects unknown hyperparameters", () => {
    expect(() => parseSubnetHyperparams({ tempo: 1, difficulty: 2 }, "after")).toThrow(
      'after has unknown hyperparameter "difficulty"',
    );
  });

  it("rejects numeric values outside u16 or non-integers", () => {
    for (const tempo of [-1, 65_536, 1.5, Number.NaN, "360", true]) {
      expect(() => parseSubnetHyperparams({ tempo }, "after")).toThrow(
        "after.tempo must be an integer between 0 and 65535",
      );
    }
  });

  it("rejects a non-boolean commit_reveal", () => {
    for (const commit_reveal of [1, "true", null]) {
      expect(() => parseSubnetHyperparams({ commit_reveal }, "before")).toThrow(
        "before.commit_reveal must be a boolean",
      );
    }
  });
});

describe("buildHyperparamsDiffTool", () => {
  it("registers sn0_subnet_hyperparams_diff with a closed schema and one handler", () => {
    const { definition, handlers } = buildHyperparamsDiffTool({ guard: new CallGuard(openPolicy), now: () => 0 });
    expect(HYPERPARAMS_DIFF_QUALIFIED_NAME).toBe("sn0_subnet_hyperparams_diff");
    expect(definition.qualifiedName).toBe("sn0_subnet_hyperparams_diff");
    expect(definition.subnetUid).toBe(0);
    expect(definition.inputSchema).toMatchObject({
      type: "object",
      required: ["before", "after"],
      additionalProperties: false,
      properties: {
        before: { type: "object", additionalProperties: false },
        after: { type: "object", additionalProperties: false },
      },
    });
    expect(Object.keys(handlers)).toEqual(["sn0_subnet_hyperparams_diff"]);
  });

  it("returns the same diff as diffSubnetHyperparams", () => {
    const after = { ...BASE, immunity_period: 4_000 };
    expect(setup()({ before: BASE, after })).toEqual(diffSubnetHyperparams(BASE, after));
  });

  it("rejects unknown arguments as read-only and invalid snapshots", () => {
    const handler = setup();
    expect(() => handler({ before: {}, after: {}, apply: true })).toThrow(
      'unknown argument "apply"; sn0_subnet_hyperparams_diff is read-only',
    );
    expect(() => handler({ before: {} })).toThrow("after must be an object");
    expect(() => handler({ before: { tempo: -1 }, after: {} })).toThrow("before.tempo");
  });

  it("passes calls through the guard as non-mutating hub calls", () => {
    expect(() => setup({ allowedNetuids: [76] })({ before: {}, after: {} })).toThrow(
      "guard rejected call: netuid 0 is not in the allowed netuids",
    );
    expect(() => setup({ maxPayloadBytes: 10 })({ before: BASE, after: BASE })).toThrow("payload");
    const limited = setup({ maxCallsPerMinute: 1 });
    limited({ before: {}, after: {} });
    expect(() => limited({ before: {}, after: {} })).toThrow("rate limit");
  });

  it("plugs into handleMcpRequest as a JSON text response", () => {
    const { definition, handlers } = buildHyperparamsDiffTool({ guard: new CallGuard(openPolicy), now: () => 0 });
    const ok = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "sn0_subnet_hyperparams_diff",
          arguments: { before: { commit_reveal: false }, after: { commit_reveal: true } },
        },
      },
      [definition],
      handlers,
    );
    const result = ok.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      deltas: [{ param: "commit_reveal", change: "enabled" }],
      summary: "1 hyperparameter change: commit_reveal enabled",
    });

    const bad = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_subnet_hyperparams_diff", arguments: { before: {}, after: {}, sign: true } },
      },
      [definition],
      handlers,
    );
    expect(bad.error).toEqual({
      code: INTERNAL_ERROR,
      message:
        'Tool sn0_subnet_hyperparams_diff failed: unknown argument "sign"; sn0_subnet_hyperparams_diff is read-only',
    });
  });
});
