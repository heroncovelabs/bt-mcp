import { describe, expect, it } from "vitest";
import { handleMcpRequest, type ToolHandler } from "../src/rpc.js";
import {
  BURN_SINK_WEIGHT_TOLERANCE,
  VALIDATOR_BURN_SINK_DETECTOR_TOOL_NAME,
  buildValidatorBurnSinkDetectorTool,
  detectBurnSinks,
  type ValidatorWeights,
} from "../src/validator_burn_sink_detector_tool.js";

function validator(validatorId: string, uidWeights: Record<string, number>): ValidatorWeights {
  return { validatorId, uidWeights };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      deepFreeze(nested);
    }
    Object.freeze(value);
  }
  return value;
}

describe("detectBurnSinks", () => {
  it("exposes a 1e-9 tolerance", () => {
    expect(BURN_SINK_WEIGHT_TOLERANCE).toBe(1e-9);
  });

  it("flags a validator that sends all weight to uid 0", () => {
    const report = detectBurnSinks([validator("v1", { "0": 1 })]);
    expect(report).toEqual({
      flagged: [{ validatorId: "v1", uid0Weight: 1 }],
      flaggedCount: 1,
      unflaggedCount: 0,
      tolerance: 1e-9,
    });
  });

  it("flags positive uid 0 weight regardless of its magnitude", () => {
    const report = detectBurnSinks([
      validator("small", { "0": 1e-12 }),
      validator("large", { "0": 65_535 }),
      validator("fractional", { "0": 0.25, "1": 0, "2": -0 }),
    ]);
    expect(report.flagged).toEqual([
      { validatorId: "fractional", uid0Weight: 0.25 },
      { validatorId: "large", uid0Weight: 65_535 },
      { validatorId: "small", uid0Weight: 1e-12 },
    ]);
    expect(report.flaggedCount).toBe(3);
    expect(report.unflaggedCount).toBe(0);
  });

  it("accepts non-zero uids whose weight is zero within the tolerance", () => {
    const report = detectBurnSinks([
      validator("exact-zero", { "0": 10, "1": 0, "2": 0 }),
      validator("within-plus", { "0": 10, "1": 1e-9 }),
      validator("within-minus", { "0": 10, "1": -1e-9, "2": 5e-10 }),
      validator("half-tolerance", { "0": 1, "7": 5e-10 }),
    ]);
    expect(report.flagged.map((f) => f.validatorId)).toEqual([
      "exact-zero",
      "half-tolerance",
      "within-minus",
      "within-plus",
    ]);
    expect(report.unflaggedCount).toBe(0);
  });

  it("does not flag non-zero uids that exceed the tolerance", () => {
    const report = detectBurnSinks([
      validator("just-over", { "0": 10, "1": 1.0000001e-9 }),
      validator("minus-over", { "0": 10, "1": -1.0000001e-9 }),
      validator("spread", { "0": 0.9, "1": 0.1 }),
      validator("negative-other", { "0": 1, "1": -0.5 }),
    ]);
    expect(report.flagged).toEqual([]);
    expect(report.flaggedCount).toBe(0);
    expect(report.unflaggedCount).toBe(4);
  });

  it("treats the tolerance boundary as inclusive", () => {
    const report = detectBurnSinks([validator("edge", { "0": 1, "1": 1e-9 })]);
    expect(report.flagged).toEqual([{ validatorId: "edge", uid0Weight: 1 }]);
    expect(report.unflaggedCount).toBe(0);

    const justOver = detectBurnSinks([validator("edge", { "0": 1, "1": 1e-9 + 1e-18 })]);
    expect(justOver.flagged).toEqual([]);
    expect(justOver.unflaggedCount).toBe(1);
  });

  it("does not flag an all-zero weight vector", () => {
    const report = detectBurnSinks([validator("zero", { "0": 0, "1": 0, "2": 0 })]);
    expect(report.flagged).toEqual([]);
    expect(report.flaggedCount).toBe(0);
    expect(report.unflaggedCount).toBe(1);
  });

  it("does not flag a vector without a uid 0 entry", () => {
    const report = detectBurnSinks([
      validator("empty", {}),
      validator("others-zero", { "1": 0, "2": 0 }),
      validator("others-positive", { "3": 1 }),
    ]);
    expect(report.flagged).toEqual([]);
    expect(report.flaggedCount).toBe(0);
    expect(report.unflaggedCount).toBe(3);
  });

  it("does not flag a negative uid 0 weight, even with all other uids zero", () => {
    const report = detectBurnSinks([
      validator("negative", { "0": -1 }),
      validator("negative-tiny", { "0": -1e-12, "1": 0 }),
    ]);
    expect(report.flagged).toEqual([]);
    expect(report.unflaggedCount).toBe(2);
  });

  it("reports mixed flagged and unflagged validators with the unflagged count", () => {
    const report = detectBurnSinks([
      validator("a", { "0": 1 }),
      validator("b", { "0": 0.5, "1": 0.5 }),
      validator("c", { "0": 0 }),
      validator("d", { "0": 3, "5": 1e-10 }),
      validator("e", { "0": 1, "9": 1e-3 }),
      validator("f", {}),
    ]);
    expect(report).toEqual({
      flagged: [
        { validatorId: "a", uid0Weight: 1 },
        { validatorId: "d", uid0Weight: 3 },
      ],
      flaggedCount: 2,
      unflaggedCount: 4,
      tolerance: 1e-9,
    });
  });

  it("sorts flagged validatorIds ascending by code units", () => {
    const report = detectBurnSinks([
      validator("val-10", { "0": 10 }),
      validator("Val-2", { "0": 2 }),
      validator("val-2", { "0": 20 }),
      validator("val-1", { "0": 1 }),
      validator("alpha", { "0": 5 }),
      validator("Zeta", { "0": 4 }),
    ]);
    expect(report.flagged).toEqual([
      { validatorId: "Val-2", uid0Weight: 2 },
      { validatorId: "Zeta", uid0Weight: 4 },
      { validatorId: "alpha", uid0Weight: 5 },
      { validatorId: "val-1", uid0Weight: 1 },
      { validatorId: "val-10", uid0Weight: 10 },
      { validatorId: "val-2", uid0Weight: 20 },
    ]);
    expect(report.flaggedCount).toBe(6);
    expect(report.unflaggedCount).toBe(0);
  });

  it("returns an empty report for an empty validator list", () => {
    expect(detectBurnSinks([])).toEqual({
      flagged: [],
      flaggedCount: 0,
      unflaggedCount: 0,
      tolerance: 1e-9,
    });
  });

  it("is deterministic across input order and does not mutate its input", () => {
    const first = deepFreeze([
      validator("b", { "0": 1 }),
      validator("a", { "0": 2, "1": 0 }),
      validator("c", { "0": 0.5, "1": 0.5 }),
    ]);
    const second = deepFreeze([
      validator("c", { "1": 0.5, "0": 0.5 }),
      validator("a", { "1": 0, "0": 2 }),
      validator("b", { "0": 1 }),
    ]);
    const report = detectBurnSinks(first);
    expect(report).toEqual(detectBurnSinks(second));
    expect(report.flagged).toEqual([
      { validatorId: "a", uid0Weight: 2 },
      { validatorId: "b", uid0Weight: 1 },
    ]);
    expect(report.unflaggedCount).toBe(1);
    expect(detectBurnSinks(first)).toEqual(report);
    expect(first[0]).toEqual({ validatorId: "b", uidWeights: { "0": 1 } });
  });

  it("accepts an explicit custom tolerance", () => {
    const validators = [validator("v", { "0": 1, "1": 0.25 })];
    expect(detectBurnSinks(validators, 0.25)).toMatchObject({
      flagged: [{ validatorId: "v", uid0Weight: 1 }],
      unflaggedCount: 0,
      tolerance: 0.25,
    });
    expect(detectBurnSinks(validators, 0.249)).toMatchObject({
      flagged: [],
      unflaggedCount: 1,
      tolerance: 0.249,
    });
  });

  it("rejects malformed validators", () => {
    expect(() => detectBurnSinks(null as unknown as ValidatorWeights[])).toThrow(TypeError);
    expect(() => detectBurnSinks({} as unknown as ValidatorWeights[])).toThrow(
      /validators must be an array/,
    );
    expect(() => detectBurnSinks([null as unknown as ValidatorWeights])).toThrow(
      /validators\[0\] must be an object/,
    );
    expect(() => detectBurnSinks(["v" as unknown as ValidatorWeights])).toThrow(TypeError);
    expect(() => detectBurnSinks([{ uidWeights: { "0": 1 } } as unknown as ValidatorWeights])).toThrow(
      /validatorId must be a non-empty string/,
    );
    expect(() => detectBurnSinks([validator("", { "0": 1 })])).toThrow(
      /validatorId must be a non-empty string/,
    );
    expect(() => detectBurnSinks([validator("   ", { "0": 1 })])).toThrow(
      /validatorId must be a non-empty string/,
    );
    expect(() => detectBurnSinks([{ validatorId: 7, uidWeights: {} } as unknown as ValidatorWeights])).toThrow(
      TypeError,
    );
    expect(() =>
      detectBurnSinks([{ validatorId: "v", uidWeights: { "0": 1 }, extra: true } as unknown as ValidatorWeights]),
    ).toThrow(/unknown field "extra"/);
    expect(() =>
      detectBurnSinks([{ validatorId: "v", uidWeights: [] } as unknown as ValidatorWeights]),
    ).toThrow(/uidWeights must be an object/);
    expect(() => detectBurnSinks([{ validatorId: "v" } as unknown as ValidatorWeights])).toThrow(
      /uidWeights must be an object/,
    );
  });

  it("rejects malformed uid keys and weights", () => {
    for (const badKey of ["-1", "1.5", "01", "uid", "", " 0", "0x1"]) {
      expect(() => detectBurnSinks([validator("v", { [badKey]: 1 })])).toThrow(
        /non-uid key/,
      );
    }
    for (const badWeight of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => detectBurnSinks([validator("v", { "0": badWeight })])).toThrow(
        /must be a finite number/,
      );
    }
    for (const badWeight of ["1", null, undefined, true, {}]) {
      expect(() => detectBurnSinks([validator("v", { "0": 1, "1": badWeight as unknown as number })])).toThrow(
        /must be a finite number/,
      );
    }
  });

  it("rejects duplicate validatorIds", () => {
    expect(() => detectBurnSinks([validator("v1", { "0": 1 }), validator("v1", { "1": 1 })])).toThrow(
      /duplicate validatorId "v1"/,
    );
  });

  it("rejects an invalid tolerance", () => {
    for (const bad of [-1e-9, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => detectBurnSinks([], bad)).toThrow(RangeError);
    }
    expect(() => detectBurnSinks([], "1e-9" as unknown as number)).toThrow(RangeError);
  });
});

describe("buildValidatorBurnSinkDetectorTool", () => {
  it("returns a read-only MCP descriptor named validator-burn-sink-detector", () => {
    const tool = buildValidatorBurnSinkDetectorTool();
    expect(tool.name).toBe("validator-burn-sink-detector");
    expect(VALIDATOR_BURN_SINK_DETECTOR_TOOL_NAME).toBe("validator-burn-sink-detector");
    expect(tool.readOnly).toBe(true);
    expect(typeof tool.description).toBe("string");
    expect(tool.description.length).toBeGreaterThan(0);
    expect(typeof tool.handler).toBe("function");
  });

  it("declares an input schema for the validators list", () => {
    const { inputSchema } = buildValidatorBurnSinkDetectorTool();
    expect(inputSchema).toEqual({
      type: "object",
      properties: {
        validators: {
          type: "array",
          description: expect.any(String),
          items: {
            type: "object",
            properties: {
              validatorId: { type: "string", minLength: 1, description: expect.any(String) },
              uidWeights: {
                type: "object",
                description: expect.any(String),
                additionalProperties: { type: "number" },
              },
            },
            required: ["validatorId", "uidWeights"],
            additionalProperties: false,
          },
        },
      },
      required: ["validators"],
      additionalProperties: false,
    });
    const schema = inputSchema as {
      properties: { validators: { items: { properties: { uidWeights: { type: string } } } } };
    };
    expect(schema.properties.validators.items.properties.uidWeights.type).toBe("object");
  });

  it("returns fresh descriptor objects on each call", () => {
    const first = buildValidatorBurnSinkDetectorTool();
    const second = buildValidatorBurnSinkDetectorTool();
    expect(first).not.toBe(second);
    expect(first.inputSchema).not.toBe(second.inputSchema);
    expect(first.name).toBe(second.name);
    expect(first.readOnly).toBe(second.readOnly);
    expect(first.inputSchema).toEqual(second.inputSchema);
  });

  it("handler returns the same report as detectBurnSinks", () => {
    const tool = buildValidatorBurnSinkDetectorTool();
    const validators = [
      validator("b", { "0": 1 }),
      validator("a", { "0": 1, "3": 1 }),
      validator("c", { "0": 2, "1": 1e-10 }),
      validator("d", { "0": 0 }),
    ];
    expect(tool.handler({ validators })).toEqual(detectBurnSinks(validators));
    expect(tool.handler({ validators })).toEqual({
      flagged: [
        { validatorId: "b", uid0Weight: 1 },
        { validatorId: "c", uid0Weight: 2 },
      ],
      flaggedCount: 2,
      unflaggedCount: 2,
      tolerance: 1e-9,
    });
  });

  it("handler accepts an empty validators list", () => {
    const tool = buildValidatorBurnSinkDetectorTool();
    expect(tool.handler({ validators: [] })).toEqual({
      flagged: [],
      flaggedCount: 0,
      unflaggedCount: 0,
      tolerance: 1e-9,
    });
  });

  it("handler is deterministic for repeated calls", () => {
    const tool = buildValidatorBurnSinkDetectorTool();
    const args = { validators: [validator("z", { "0": 1 }), validator("y", { "0": 3 })] };
    const first = tool.handler(args);
    const second = tool.handler(args);
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("handler requires a validators array", () => {
    const { handler } = buildValidatorBurnSinkDetectorTool();
    expect(() => handler({})).toThrow(/validators is required/);
    expect(() => handler({ validators: "nope" })).toThrow(/validators must be an array/);
    expect(() => handler({ validators: [{ validatorId: "v", uidWeights: { "0": "1" } }] })).toThrow(
      /must be a finite number/,
    );
  });

  it("handler rejects non-object arguments", () => {
    const { handler } = buildValidatorBurnSinkDetectorTool();
    for (const bad of [null, undefined, [], "validators", 42]) {
      expect(() => handler(bad as unknown as Record<string, unknown>)).toThrow(
        /arguments must be an object/,
      );
    }
  });

  it("handler rejects unknown and mutating arguments explicitly", () => {
    const { handler } = buildValidatorBurnSinkDetectorTool();
    expect(() => handler({ validators: [], netuid: 0 })).toThrow(/unknown argument "netuid"/);
    for (const key of ["sign", "submit", "extrinsic", "setWeights", "seed", "mnemonic", "commit"]) {
      expect(() => handler({ validators: [], [key]: "payload" })).toThrow(
        /refusing mutating\/extrinsic call/,
      );
    }
  });

  it("handler tolerates an explicit undefined validators key as missing", () => {
    const { handler } = buildValidatorBurnSinkDetectorTool();
    expect(() => handler({ validators: undefined })).toThrow(/validators is required/);
  });

  it("plugs into handleMcpRequest for tools/list and tools/call", () => {
    const tool = buildValidatorBurnSinkDetectorTool();
    const listedTool = {
      qualifiedName: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    };
    const handlers: Record<string, ToolHandler> = { [tool.name]: tool.handler };

    const listed = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, [listedTool], handlers);
    expect(listed.result).toEqual({
      tools: [
        {
          name: "validator-burn-sink-detector",
          description: tool.description,
          inputSchema: tool.inputSchema,
        },
      ],
    });

    const validators = [validator("v2", { "0": 1 }), validator("v1", { "0": 1, "4": 0.5 })];
    const called = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "validator-burn-sink-detector", arguments: { validators } },
      },
      [listedTool],
      handlers,
    );
    expect(called.error).toBeUndefined();
    const content = (called.result as { content: Array<{ type: string; text: string }> }).content;
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe("text");
    expect(JSON.parse(content[0].text)).toEqual(detectBurnSinks(validators));

    const rejected = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "validator-burn-sink-detector", arguments: { validators, sign: true } },
      },
      [listedTool],
      handlers,
    );
    expect(rejected.result).toBeUndefined();
    expect(rejected.error).toMatchObject({ code: -32603, message: expect.stringContaining("read-only") });
  });
});
