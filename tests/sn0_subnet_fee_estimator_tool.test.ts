import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetFeeEstimate,
  buildSubnetFeeEstimatorTool,
  encodedExtrinsicLength,
  estimateOperationFees,
  FEE_ESTIMATOR_QUALIFIED_NAME,
  type FeeParameterReader,
  MAX_WEIGHT_COUNT,
  type RuntimeFeeParameters,
  SIGNED_ENVELOPE_BYTES,
  SWAP_FEE_RATE_DENOMINATOR,
} from "../src/sn0_subnet_fee_estimator_tool.js";

function makeParams(overrides: Partial<RuntimeFeeParameters> = {}): RuntimeFeeParameters {
  return {
    baseFeeRao: 100_000n,
    byteFeeRao: 1_000n,
    weightFeeRao: { stake: 50_000n, unstake: 60_000n, set_weights: 200_000n, register: 300_000n },
    swapFeeRate: 655,
    burnRao: 1_500_000_000n,
    // 1000 TAO / 4000 alpha: spot price 0.25 TAO per alpha.
    taoReserveRao: 1_000_000_000_000n,
    alphaReserveRao: 4_000_000_000_000n,
    ...overrides,
  };
}

/** Subnets 0 and 1 have parameters, subnet 2 has an empty pool, subnet 3 has no data. */
function makeFees(subnet1: RuntimeFeeParameters = makeParams()): FeeParameterReader {
  const params = new Map<number, RuntimeFeeParameters>([
    [0, makeParams({ taoReserveRao: 0n, alphaReserveRao: 0n })],
    [1, subnet1],
    [2, makeParams({ alphaReserveRao: 0n })],
  ]);
  return { feeParameters: (netuid) => params.get(netuid) };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}, fees = makeFees()) {
  const tool = buildSubnetFeeEstimatorTool({ fees, guard: new CallGuard({ ...openPolicy, ...policy }), now: () => 0 });
  return { tool, handler: tool.handlers[FEE_ESTIMATOR_QUALIFIED_NAME] };
}

function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
  return handleMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: FEE_ESTIMATOR_QUALIFIED_NAME, arguments: args } },
    [tool.definition],
    tool.handlers,
  );
}

describe("encodedExtrinsicLength", () => {
  it("adds the signed envelope and call index to each call's arguments", () => {
    expect(encodedExtrinsicLength("stake")).toBe(SIGNED_ENVELOPE_BYTES + 2 + 42);
    expect(encodedExtrinsicLength("unstake")).toBe(SIGNED_ENVELOPE_BYTES + 2 + 42);
    expect(encodedExtrinsicLength("register")).toBe(SIGNED_ENVELOPE_BYTES + 2 + 34);
  });

  it("grows set_weights with the UID count and its compact length prefixes", () => {
    // netuid + 2 * (prefix + 2 bytes per UID) + version_key
    expect(encodedExtrinsicLength("set_weights", 3)).toBe(SIGNED_ENVELOPE_BYTES + 2 + 2 + 2 * (1 + 6) + 8);
    expect(encodedExtrinsicLength("set_weights", 63)).toBe(SIGNED_ENVELOPE_BYTES + 2 + 2 + 2 * (1 + 126) + 8);
    expect(encodedExtrinsicLength("set_weights", 64)).toBe(SIGNED_ENVELOPE_BYTES + 2 + 2 + 2 * (2 + 128) + 8);
    expect(encodedExtrinsicLength("set_weights")).toBe(SIGNED_ENVELOPE_BYTES + 2 + 2 + 2 * (2 + 512) + 8);
  });
});

describe("estimateOperationFees", () => {
  it("breaks down extrinsic fees, swap fees and burn for every operation", () => {
    expect(estimateOperationFees(1, makeParams(), { weightCount: 3 })).toEqual([
      {
        operation: "stake",
        extrinsicFee: {
          encodedLengthBytes: 154,
          baseFeeRao: "100000",
          lengthFeeRao: "154000",
          weightFeeRao: "50000",
          totalRao: "304000",
        },
        swap: {
          direction: "tao_to_alpha",
          amountInRao: "1000000000",
          // floor(1e9 * 655 / 65535)
          feeRao: "9994659",
          netAmountInRao: "990005341",
          // floor(4e12 * 990005341 / (1e12 + 990005341))
          amountOutRao: "3956104799",
          feeTaoRao: "9994659",
        },
        burnRao: null,
        totalCostRao: "10298659",
        totalCostTao: "0.010298659",
      },
      {
        operation: "unstake",
        extrinsicFee: {
          encodedLengthBytes: 154,
          baseFeeRao: "100000",
          lengthFeeRao: "154000",
          weightFeeRao: "60000",
          totalRao: "314000",
        },
        swap: {
          direction: "alpha_to_tao",
          amountInRao: "1000000000",
          feeRao: "9994659",
          netAmountInRao: "990005341",
          amountOutRao: "247440093",
          // alpha fee valued at 0.25 TAO per alpha, rounded down
          feeTaoRao: "2498664",
        },
        burnRao: null,
        totalCostRao: "2812664",
        totalCostTao: "0.002812664",
      },
      {
        operation: "set_weights",
        extrinsicFee: {
          encodedLengthBytes: 136,
          baseFeeRao: "100000",
          lengthFeeRao: "136000",
          weightFeeRao: "200000",
          totalRao: "436000",
        },
        swap: null,
        burnRao: null,
        totalCostRao: "436000",
        totalCostTao: "0.000436",
      },
      {
        operation: "register",
        extrinsicFee: {
          encodedLengthBytes: 146,
          baseFeeRao: "100000",
          lengthFeeRao: "146000",
          weightFeeRao: "300000",
          totalRao: "546000",
        },
        swap: null,
        burnRao: "1500000000",
        totalCostRao: "1500546000",
        totalCostTao: "1.500546",
      },
    ]);
  });

  it("estimates only the requested operations, in the requested order", () => {
    const estimates = estimateOperationFees(1, makeParams(), { operations: ["register", "stake"] });
    expect(estimates.map((e) => e.operation)).toEqual(["register", "stake"]);
  });

  it("charges no swap fee at rate 0 and the whole amount at the maximum rate", () => {
    const [free] = estimateOperationFees(1, makeParams({ swapFeeRate: 0 }), { operations: ["stake"] });
    expect(free.swap).toMatchObject({ feeRao: "0", netAmountInRao: "1000000000", feeTaoRao: "0" });
    expect(free.totalCostRao).toBe(free.extrinsicFee.totalRao);

    const [all] = estimateOperationFees(1, makeParams({ swapFeeRate: SWAP_FEE_RATE_DENOMINATOR }), {
      operations: ["unstake"],
    });
    expect(all.swap).toMatchObject({ feeRao: "1000000000", netAmountInRao: "0", amountOutRao: "0" });
  });

  it("involves no swap for stake and unstake on the root subnet", () => {
    const estimates = estimateOperationFees(0, makeParams({ taoReserveRao: 0n, alphaReserveRao: 0n }), {
      operations: ["stake", "unstake"],
    });
    expect(estimates.map((e) => e.swap)).toEqual([null, null]);
    expect(estimates.map((e) => e.totalCostRao)).toEqual(["304000", "314000"]);
  });

  it("scales the swap with the amount and stays exact beyond the float-safe range", () => {
    const amountRao = 2n ** 64n;
    const [stake] = estimateOperationFees(1, makeParams({ swapFeeRate: 0, baseFeeRao: 0n, byteFeeRao: 0n }), {
      operations: ["stake"],
      amountRao,
    });
    expect(stake.swap?.amountInRao).toBe("18446744073709551616");
    expect(stake.totalCostRao).toBe("50000");
  });

  it("does not need pool reserves for operations without a swap", () => {
    const estimates = estimateOperationFees(2, makeParams({ alphaReserveRao: 0n }), {
      operations: ["set_weights", "register"],
    });
    expect(estimates).toHaveLength(2);
  });

  it("refuses to price a swap against an empty pool", () => {
    expect(() =>
      estimateOperationFees(2, makeParams({ alphaReserveRao: 0n }), { operations: ["unstake"] }),
    ).toThrow("subnet 2 alpha pool is empty; cannot price a unstake swap");
    expect(() => estimateOperationFees(2, makeParams({ taoReserveRao: 0n }), { operations: ["stake"] })).toThrow(
      /alpha pool is empty/,
    );
  });

  it.each([
    ["negative base fee", { baseFeeRao: -1n }, /baseFeeRao/],
    ["number byte fee", { byteFeeRao: 1 as unknown as bigint }, /byteFeeRao/],
    [
      "negative weight fee",
      { weightFeeRao: { stake: 0n, unstake: 0n, set_weights: -5n, register: 0n } },
      /weightFeeRao\.set_weights/,
    ],
    [
      "missing weight fee",
      { weightFeeRao: { stake: 0n, unstake: 0n, set_weights: 0n } as RuntimeFeeParameters["weightFeeRao"] },
      /weightFeeRao\.register/,
    ],
    ["swap fee above u16", { swapFeeRate: SWAP_FEE_RATE_DENOMINATOR + 1 }, /swapFeeRate/],
    ["fractional swap fee", { swapFeeRate: 1.5 }, /swapFeeRate/],
    ["negative burn", { burnRao: -1n }, /burnRao/],
    ["negative reserve", { taoReserveRao: -1n }, /taoReserveRao/],
  ])("rejects parameters with %s", (_label, overrides, error) => {
    expect(() => estimateOperationFees(1, makeParams(overrides as Partial<RuntimeFeeParameters>))).toThrow(error);
  });

  it("rejects invalid requests", () => {
    const params = makeParams();
    expect(() => estimateOperationFees(1, params, { amountRao: 0n })).toThrow(/amountRao must be a positive/);
    expect(() => estimateOperationFees(1, params, { weightCount: 0 })).toThrow(/weightCount/);
    expect(() => estimateOperationFees(1, params, { weightCount: MAX_WEIGHT_COUNT + 1 })).toThrow(/weightCount/);
    expect(() => estimateOperationFees(1, params, { operations: ["transfer" as "stake"] })).toThrow(
      'unknown operation "transfer"',
    );
  });

  it("does not mutate its inputs", () => {
    const params = makeParams();
    const operations = ["unstake", "stake"] as const;
    const snapshot = JSON.stringify(params, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
    estimateOperationFees(1, params, { operations });
    expect(JSON.stringify(params, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))).toBe(snapshot);
    expect(operations).toEqual(["unstake", "stake"]);
  });
});

describe("buildSubnetFeeEstimate", () => {
  it("reports the swap fee rate and a one-line summary", () => {
    const report = buildSubnetFeeEstimate(makeFees(), 1, { weightCount: 3 });
    expect(report.netuid).toBe(1);
    expect(report.swapFeeRate).toBe(0.009995);
    expect(report.estimates).toEqual(estimateOperationFees(1, makeParams(), { weightCount: 3 }));
    expect(report.summary).toBe(
      "SN1 estimated costs: stake 0.010298659 TAO, unstake 0.002812664 TAO, " +
        "set_weights 0.000436 TAO, register 1.500546 TAO (swap fee 0.9995%)",
    );
  });

  it("throws when the subnet has no fee parameters", () => {
    expect(() => buildSubnetFeeEstimate(makeFees(), 3)).toThrow("no fee parameters for subnet 3");
  });
});

describe("buildSubnetFeeEstimatorTool", () => {
  it("registers sn0_subnet_fee_estimator with a closed schema", () => {
    const { tool } = setup();
    expect(FEE_ESTIMATOR_QUALIFIED_NAME).toBe("sn0_subnet_fee_estimator");
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_fee_estimator");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.inputSchema).toMatchObject({
      type: "object",
      properties: {
        netuid: { type: "integer", minimum: 0, maximum: 65_535 },
        operations: { type: "array", items: { enum: ["stake", "unstake", "set_weights", "register"] } },
        weightCount: { type: "integer", minimum: 1, maximum: MAX_WEIGHT_COUNT },
      },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_fee_estimator"]);
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 1, amountTao: "2.5", operations: ["stake"] });
    const second = call(tool, { operations: ["stake"], amountTao: 2.5, netuid: 1 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({
      netuid: 1,
      estimates: [{ operation: "stake", swap: { amountInRao: "2500000000" } }],
    });
  });

  it("applies defaults for operations, amount and weight count", () => {
    const { handler } = setup();
    expect(handler({ netuid: 1 })).toEqual(buildSubnetFeeEstimate(makeFees(), 1));
  });

  it.each([
    [{}, /netuid must be an integer/],
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: "1" }, /netuid must be an integer/],
    [{ netuid: 1, operations: [] }, /operations must be a non-empty array/],
    [{ netuid: 1, operations: "stake" }, /operations must be a non-empty array/],
    [{ netuid: 1, operations: ["transfer"] }, /unknown operation "transfer"/],
    [{ netuid: 1, operations: ["stake", "stake"] }, /must not contain duplicates/],
    [{ netuid: 1, amountTao: 0 }, /amountTao must be positive/],
    [{ netuid: 1, amountTao: "-1" }, /amountTao must be positive/],
    [{ netuid: 1, amountTao: Number.NaN }, /finite/],
    [{ netuid: 1, amountTao: true }, /amountTao must be a number or decimal string/],
    [{ netuid: 1, amountTao: "1e3" }, /plain decimal string/],
    [{ netuid: 1, weightCount: 0 }, /weightCount must be an integer/],
    [{ netuid: 1, weightCount: 2.5 }, /weightCount must be an integer/],
    [{ netuid: 1, weightCount: MAX_WEIGHT_COUNT + 1 }, /weightCount must be an integer/],
    [{ netuid: 1, sign: true }, /unknown argument "sign"; sn0_subnet_fee_estimator is read-only/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(error);
  });

  it("reports handler failures as tool errors", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 3 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_fee_estimator failed: no fee parameters for subnet 3",
    });
  });

  it("checks the guard as a non-mutating call before reading fee parameters", () => {
    let reads = 0;
    const fees: FeeParameterReader = {
      feeParameters: (netuid) => {
        reads += 1;
        return makeFees().feeParameters(netuid);
      },
    };
    const { handler } = setup({ allowedNetuids: [0] }, fees);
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
