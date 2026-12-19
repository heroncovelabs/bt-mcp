import { describe, expect, it } from "vitest";
import {
  BLOCKS_PER_DAY,
  BLOCKS_PER_YEAR,
  buildDelegationAprBreakdownTool,
  computeDelegationApr,
  DELEGATION_APR_BREAKDOWN_TOOL,
  DELEGATION_APR_BREAKDOWN_TOOL_NAME,
  delegationAprBreakdownToolDefinition,
  type DelegationAprBreakdown,
  type DelegationAprInputs,
  type DelegationAprSnapshot,
} from "../src/delegation_apr_breakdown_tool.js";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import { validateToolArgs } from "../src/schema_validate.js";
import { formatRaoToTao } from "../src/formatters.js";

const TAO = 1_000_000_000n;
const BLOCK = 4_200_000;

/** 1000 TAO stake, 18% take, 20,000 rao/block emission, 1,000 rao/block permit cost. */
function sampleInputs(overrides: Partial<DelegationAprInputs> = {}): DelegationAprInputs {
  return {
    stakeRao: 1_000n * TAO,
    takeBps: 1800,
    emissionRaoPerBlock: 20_000n,
    validatorPermitCostRaoPerBlock: 1_000n,
    ...overrides,
  };
}

/** The exact breakdown of `sampleInputs()`, worked out by hand in the tests below. */
const SAMPLE_BREAKDOWN: DelegationAprBreakdown = {
  stakeRao: "1000000000000",
  stakeTao: "1000",
  takeBps: 1800,
  emissionRaoPerBlock: "20000",
  validatorPermitCostRaoPerBlock: "1000",
  blocksPerYear: 2_628_000,
  annualized: {
    grossEmissionRao: "52560000000",
    takeRao: "9460800000",
    takeAdjustedRao: "43099200000",
    netRao: "40471200000",
  },
  grossApr: 0.05256,
  takeShare: 0.18,
  takeAdjustedApr: 0.043099,
  permitCostApr: 0.002628,
  netApr: 0.040471,
  grossAprPercent: 5.256,
  takeAdjustedAprPercent: 4.3099,
  permitCostAprPercent: 0.2628,
  netAprPercent: 4.0471,
};

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function makeReader(
  snapshots: Map<number, DelegationAprSnapshot>,
  currentBlock?: () => number,
): { delegationAprInputs: (netuid: number) => DelegationAprSnapshot | undefined; currentBlock?: () => number } {
  const reader: { delegationAprInputs: (netuid: number) => DelegationAprSnapshot | undefined; currentBlock?: () => number } = {
    delegationAprInputs: (netuid) => snapshots.get(netuid),
  };
  if (currentBlock !== undefined) reader.currentBlock = currentBlock;
  return reader;
}

function setup(snapshot: DelegationAprSnapshot = sampleInputs(), guard = new CallGuard(openPolicy)) {
  const reads: number[] = [];
  const inner = makeReader(new Map([[5, snapshot]]), () => BLOCK);
  const reader = {
    delegationAprInputs: (netuid: number) => {
      reads.push(netuid);
      return inner.delegationAprInputs(netuid);
    },
    currentBlock: () => BLOCK,
  };
  return { ...buildDelegationAprBreakdownTool({ reader, guard, now: () => 0 }), reads };
}

function callArgs(args: Record<string, unknown>) {
  return {
    jsonrpc: "2.0" as const,
    id: 1,
    method: "tools/call",
    params: { name: DELEGATION_APR_BREAKDOWN_TOOL, arguments: args },
  };
}

describe("delegation APR breakdown tool definition", () => {
  it("registers sn0_delegation_apr_breakdown under the hub netuid", () => {
    const { definition, handlers } = setup();
    expect(DELEGATION_APR_BREAKDOWN_TOOL_NAME).toBe("delegation_apr_breakdown");
    expect(DELEGATION_APR_BREAKDOWN_TOOL).toBe("sn0_delegation_apr_breakdown");
    expect(definition.qualifiedName).toBe("sn0_delegation_apr_breakdown");
    expect(definition.subnetUid).toBe(0);
    expect(definition.name).toBe("delegation_apr_breakdown");
    expect(definition.inputSchema).toMatchObject({ additionalProperties: false });
    expect(Object.keys(handlers)).toEqual(["sn0_delegation_apr_breakdown"]);
  });

  it("matches the definition helper and describes the tool as read-only", () => {
    const { definition } = setup();
    expect(delegationAprBreakdownToolDefinition()).toEqual(definition);
    expect(definition.description).toMatch(/read-only/i);
    expect(definition.description).toMatch(/never stakes or submits extrinsics/i);
  });

  it("accepts an optional netuid in the input schema and nothing else", () => {
    const { definition } = setup();
    const schema = definition.inputSchema as {
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(Object.keys(schema.properties)).toEqual(["netuid"]);
    expect(schema.required).toBeUndefined();
    expect(schema.properties.netuid).toMatchObject({ type: "integer", minimum: 0, maximum: 65_535 });
    expect(validateToolArgs({}, definition.inputSchema as never).valid).toBe(true);
    expect(validateToolArgs({ netuid: 5 }, definition.inputSchema as never).valid).toBe(true);
    expect(validateToolArgs({ netuid: 65_536 }, definition.inputSchema as never).valid).toBe(false);
    expect(validateToolArgs({ stake: 1 }, definition.inputSchema as never).valid).toBe(false);
  });
});

describe("computeDelegationApr", () => {
  it("breaks the sample delegation down into gross, take, take-adjusted, net and annualized figures", () => {
    expect(computeDelegationApr(sampleInputs())).toEqual(SAMPLE_BREAKDOWN);
  });

  it("annualizes at 7200 blocks per day and 2,628,000 blocks per year", () => {
    const breakdown = computeDelegationApr(sampleInputs());
    expect(BLOCKS_PER_DAY).toBe(7_200);
    expect(BLOCKS_PER_YEAR).toBe(2_628_000);
    expect(breakdown.blocksPerYear).toBe(BLOCKS_PER_YEAR);
    // 20,000 rao/block * 2,628,000 blocks = 52,560,000,000 rao = 52.56 TAO of gross emission a year.
    expect(breakdown.annualized.grossEmissionRao).toBe("52560000000");
    expect(formatRaoToTao(BigInt(breakdown.annualized.grossEmissionRao))).toBe("52.56");
    // 18% of the gross emission is taken: 0.18 * 52.56 = 9.4608 TAO.
    expect(breakdown.annualized.takeRao).toBe("9460800000");
    expect(formatRaoToTao(BigInt(breakdown.annualized.takeRao))).toBe("9.4608");
    // The permit cost is 1,000 rao/block for a year = 2.628 TAO.
    expect(formatRaoToTao(BigInt(breakdown.annualized.netRao))).toBe("40.4712");
  });

  it("keeps the take-adjusted and net amounts consistent with the gross and permit amounts", () => {
    const { annualized, stakeRao } = computeDelegationApr(sampleInputs());
    expect(BigInt(annualized.takeAdjustedRao)).toBe(
      BigInt(annualized.grossEmissionRao) - BigInt(annualized.takeRao),
    );
    expect(BigInt(annualized.netRao)).toBe(
      BigInt(annualized.takeAdjustedRao) - 1_000n * BigInt(BLOCKS_PER_YEAR),
    );
    expect(annualized.netRao).toBe((40_471_200_000n).toString());
    expect(stakeRao).toBe((1_000n * TAO).toString());
  });

  it("reports rates as fractions of stake rounded to 6 decimals and percent to 4 decimals", () => {
    const breakdown = computeDelegationApr({
      stakeRao: 1_000n * TAO,
      takeBps: 1800,
      emissionRaoPerBlock: 10_000n,
      validatorPermitCostRaoPerBlock: 0n,
    });
    // Gross 26.28 TAO a year on 1000 TAO = 0.02628 (2.628%), take-adjusted 0.02628 * 0.82 = 0.0215496 (2.155%).
    expect(breakdown.grossApr).toBe(0.02628);
    expect(breakdown.grossAprPercent).toBe(2.628);
    expect(breakdown.takeShare).toBe(0.18);
    expect(breakdown.takeAdjustedApr).toBe(0.02155);
    expect(breakdown.takeAdjustedAprPercent).toBe(2.155);
    expect(breakdown.permitCostApr).toBe(0);
    expect(breakdown.netApr).toBe(0.02155);
    expect(breakdown.netAprPercent).toBe(2.155);
  });

  it("applies a zero take as no cut at all", () => {
    const breakdown = computeDelegationApr(sampleInputs({ takeBps: 0 }));
    expect(breakdown.takeBps).toBe(0);
    expect(breakdown.takeShare).toBe(0);
    expect(breakdown.annualized.takeRao).toBe("0");
    expect(breakdown.annualized.takeAdjustedRao).toBe(breakdown.annualized.grossEmissionRao);
    expect(breakdown.takeAdjustedApr).toBe(breakdown.grossApr);
    expect(breakdown.netApr).toBe(0.049932); // 0.05256 gross minus the 0.002628 permit cost
    const noPermit = computeDelegationApr(sampleInputs({ takeBps: 0, validatorPermitCostRaoPerBlock: 0n }));
    expect(noPermit.netApr).toBe(noPermit.grossApr);
    expect(noPermit.netApr).toBe(0.05256);
  });

  it("applies a 100% take as a full loss of take-adjusted emission", () => {
    const breakdown = computeDelegationApr(sampleInputs({ takeBps: 10_000 }));
    expect(breakdown.takeShare).toBe(1);
    expect(breakdown.annualized.takeRao).toBe(breakdown.annualized.grossEmissionRao);
    expect(breakdown.annualized.takeAdjustedRao).toBe("0");
    expect(breakdown.takeAdjustedApr).toBe(0);
    expect(breakdown.takeAdjustedAprPercent).toBe(0);
    // With the 1,000 rao/block permit cost left to pay, the net is 0.2628% of stake below zero.
    expect(breakdown.netApr).toBe(-0.002628);
    expect(breakdown.netAprPercent).toBe(-0.2628);
    const noPermit = computeDelegationApr(sampleInputs({ takeBps: 10_000, validatorPermitCostRaoPerBlock: 0n }));
    expect(noPermit.netApr).toBe(0);
    expect(noPermit.netAprPercent).toBe(0);
  });

  it("applies a fractional take such as 33.33% in basis points", () => {
    const breakdown = computeDelegationApr({
      stakeRao: 100n * TAO,
      takeBps: 3333,
      emissionRaoPerBlock: 7n,
      validatorPermitCostRaoPerBlock: 2n,
    });
    // Take per block: 7 * 3333 / 10000 = 2.3331 -> 2 rao (half up), for a year 5,256,000 rao.
    expect(breakdown.annualized.grossEmissionRao).toBe("18396000");
    expect(breakdown.annualized.takeRao).toBe("5256000");
    expect(breakdown.annualized.takeAdjustedRao).toBe("13140000");
    expect(breakdown.annualized.netRao).toBe("7884000");
    expect(breakdown.takeShare).toBe(0.285714); // 2 / 7
    // Gross 18,396,000 rao a year on 100 TAO = 0.018396 TAO = 0.0184%; net 7,884,000 rao = 0.007884 TAO = 0.0079%.
    expect(breakdown.grossApr).toBe(0.000184);
    expect(breakdown.grossAprPercent).toBe(0.0184);
    expect(breakdown.takeAdjustedApr).toBe(0.000131);
    expect(breakdown.permitCostApr).toBe(0.000053);
    expect(breakdown.netApr).toBe(0.000079);
    expect(breakdown.netAprPercent).toBe(0.0079);
  });

  it("rounds the per-block take half up to whole rao before annualizing", () => {
    // 1 rao per block at 50% take: 0.5 rao rounds up to 1 rao a block = 2,628,000 rao a year.
    const half = computeDelegationApr(sampleInputs({ takeBps: 5_000, emissionRaoPerBlock: 1n, validatorPermitCostRaoPerBlock: 0n }));
    expect(half.annualized.takeRao).toBe("2628000");
    expect(half.annualized.takeAdjustedRao).toBe("0");
    expect(half.takeShare).toBe(1); // the rounded per-block take equals the whole emission
    // 1 rao per block at 49.99% take: 0.4999 rao rounds down to 0 rao a block.
    const below = computeDelegationApr(sampleInputs({ takeBps: 4_999, emissionRaoPerBlock: 1n, validatorPermitCostRaoPerBlock: 0n }));
    expect(below.annualized.takeRao).toBe("0");
    expect(below.annualized.takeAdjustedRao).toBe("2628000");
    expect(below.takeShare).toBe(0);
    // 3 rao per block at 50% take: 1.5 rao rounds up to 2 rao a block.
    const odd = computeDelegationApr(sampleInputs({ takeBps: 5_000, emissionRaoPerBlock: 3n, validatorPermitCostRaoPerBlock: 0n }));
    expect(odd.annualized.takeRao).toBe("5256000");
    expect(odd.annualized.grossEmissionRao).toBe("7884000");
    expect(odd.takeShare).toBe(0.666667);
  });

  it("returns zero annualized amounts and rates when there is no emission", () => {
    const breakdown = computeDelegationApr(sampleInputs({ emissionRaoPerBlock: 0n, validatorPermitCostRaoPerBlock: 0n }));
    expect(breakdown).toEqual({
      ...SAMPLE_BREAKDOWN,
      emissionRaoPerBlock: "0",
      validatorPermitCostRaoPerBlock: "0",
      annualized: { grossEmissionRao: "0", takeRao: "0", takeAdjustedRao: "0", netRao: "0" },
      grossApr: 0,
      takeShare: 0,
      takeAdjustedApr: 0,
      permitCostApr: 0,
      netApr: 0,
      grossAprPercent: 0,
      takeAdjustedAprPercent: 0,
      permitCostAprPercent: 0,
      netAprPercent: 0,
    });
  });

  it("subtracts the validator permit cost from the take-adjusted emission", () => {
    const withPermit = computeDelegationApr(sampleInputs({ validatorPermitCostRaoPerBlock: 1_000n }));
    const withoutPermit = computeDelegationApr(sampleInputs({ validatorPermitCostRaoPerBlock: 0n }));
    expect(withPermit.takeAdjustedApr).toBe(withoutPermit.takeAdjustedApr);
    expect(withPermit.permitCostApr).toBe(0.002628);
    expect(withPermit.permitCostAprPercent).toBe(0.2628);
    expect(withPermit.netApr).toBe(
      Math.round((withoutPermit.takeAdjustedApr - 0.002628) * 1e6) / 1e6,
    );
    expect(withPermit.netApr).toBe(0.040471);
    expect(withoutPermit.permitCostApr).toBe(0);
    expect(withoutPermit.permitCostAprPercent).toBe(0);
  });

  it("allows a permit cost equal to the emission, so the net is the negative of the take", () => {
    const breakdown = computeDelegationApr(sampleInputs({ validatorPermitCostRaoPerBlock: 20_000n }));
    expect(breakdown.permitCostApr).toBe(breakdown.grossApr);
    expect(breakdown.annualized.netRao).toBe("-9460800000");
    expect(breakdown.netApr).toBe(-0.00946); // -9.46 TAO a year on 1000 TAO
    expect(breakdown.netAprPercent).toBe(-0.946);
    const noTake = computeDelegationApr(sampleInputs({ takeBps: 0, validatorPermitCostRaoPerBlock: 20_000n }));
    expect(noTake.permitCostApr).toBe(noTake.grossApr);
    expect(noTake.netApr).toBe(0);
    expect(noTake.netAprPercent).toBe(0);
  });

  it("reports a negative net APR when the permit cost exceeds the take-adjusted emission", () => {
    const breakdown = computeDelegationApr(sampleInputs({ validatorPermitCostRaoPerBlock: 18_000n }));
    // Take-adjusted 43.0992 TAO a year minus 47.304 TAO of permit cost = -4.2048 TAO on 1000 TAO.
    expect(breakdown.annualized.netRao).toBe("-4204800000");
    expect(breakdown.permitCostApr).toBe(0.047304);
    expect(breakdown.netApr).toBe(-0.004204); // -4.2048 TAO a year rounded to 6 decimals
    expect(breakdown.netAprPercent).toBe(-0.4204);
    expect(breakdown.netApr).toBeLessThan(0);
  });

  it("scales net APR inversely with stake and linearly with emission", () => {
    const base = computeDelegationApr(sampleInputs({ validatorPermitCostRaoPerBlock: 0n }));
    const doubledStake = computeDelegationApr(
      sampleInputs({ stakeRao: 2_000n * TAO, validatorPermitCostRaoPerBlock: 0n }),
    );
    const doubledEmission = computeDelegationApr(
      sampleInputs({ emissionRaoPerBlock: 40_000n, validatorPermitCostRaoPerBlock: 0n }),
    );
    // Doubling the stake halves the rates; the rounded halves re-round to the same 6 decimals.
    expect(doubledStake.grossApr).toBe(0.02628);
    expect(doubledStake.netApr).toBe(0.02155);
    expect(doubledStake.takeShare).toBe(base.takeShare);
    // Both rates are exact halves before rounding to 6 decimals (43,099.2 -> 21,549.6 bps of stake),
    // so in whole millionths 2 * halved is within 1 of base: 2 * 21550 - 43099 = 1.
    const inMillionths = (value: number) => Math.round(value * 1e6);
    expect(Math.abs(2 * inMillionths(doubledStake.takeAdjustedApr) - inMillionths(base.takeAdjustedApr))).toBeLessThanOrEqual(1);
    expect(Math.abs(2 * inMillionths(doubledStake.netApr) - inMillionths(base.netApr))).toBeLessThanOrEqual(1);
    expect(inMillionths(base.takeAdjustedApr)).toBe(43_099);
    expect(inMillionths(doubledStake.takeAdjustedApr)).toBe(21_550);
    // Doubling the emission doubles the rates.
    expect(doubledEmission.grossApr).toBe(base.grossApr * 2);
    expect(doubledEmission.netApr).toBe(base.netApr * 2);
    expect(doubledEmission.takeShare).toBe(base.takeShare);
  });

  it("rounds rates to zero, never NaN, for a stake so large the rate underflows six decimals", () => {
    const hugeStake = 2n ** 60n * TAO;
    const breakdown = computeDelegationApr({
      stakeRao: hugeStake,
      takeBps: 1800,
      emissionRaoPerBlock: 1_000_000_000n,
      validatorPermitCostRaoPerBlock: 0n,
    });
    expect(breakdown.stakeRao).toBe(hugeStake.toString());
    expect(breakdown.annualized.grossEmissionRao).toBe((1_000_000_000n * BigInt(BLOCKS_PER_YEAR)).toString());
    // 2.628e15 rao a year on 2^60 * 1e9 rao = 2.2794e-12 of stake, so every rate rounds to 0 rather than NaN.
    expect(breakdown.grossApr).toBe(0);
    expect(breakdown.grossAprPercent).toBe(0);
    expect(breakdown.takeShare).toBe(0.18);
    expect(breakdown.netApr).toBe(0);
    expect(Number.isFinite(breakdown.grossApr)).toBe(true);
    // A stake a millionth of the first one (2^60 * 1,000 rao instead of 2^60 * 10^9 rao) puts the
    // gross rate at 2.2794e-6 of stake, rounded to 0.000002.
    const smaller = computeDelegationApr({
      stakeRao: 2n ** 60n * 1_000n,
      takeBps: 1800,
      emissionRaoPerBlock: 1_000_000_000n,
      validatorPermitCostRaoPerBlock: 0n,
    });
    expect(smaller.grossApr).toBe(0.000002); // 2.2794e-6 rounded to 6 decimals
    expect(smaller.takeShare).toBe(0.18);
  });

  it("handles a one-rao stake and a one-rao-per-block emission without overflowing", () => {
    const breakdown = computeDelegationApr({
      stakeRao: 1n,
      takeBps: 1800,
      emissionRaoPerBlock: 1n,
      validatorPermitCostRaoPerBlock: 0n,
    });
    expect(breakdown.stakeRao).toBe("1");
    expect(breakdown.stakeTao).toBe("0.000000001");
    expect(breakdown.annualized.grossEmissionRao).toBe("2628000");
    expect(breakdown.annualized.takeAdjustedRao).toBe("2628000");
    expect(breakdown.grossApr).toBe(2_628_000); // 2,628,000 rao a year on 1 rao of stake
    expect(Number.isFinite(breakdown.grossApr)).toBe(true);
    // 18% of 1 rao per block is 0.18 rao, which rounds down to no take at all.
    expect(breakdown.takeShare).toBe(0);
    expect(breakdown.annualized.takeRao).toBe("0");
    expect(breakdown.netApr).toBe(2_628_000);
    expect(breakdown.netAprPercent).toBe(262_800_000);
  });

  it("formats the stake as an exact TAO decimal string", () => {
    expect(computeDelegationApr(sampleInputs({ stakeRao: 1_500_000_001n })).stakeTao).toBe("1.500000001");
    expect(computeDelegationApr(sampleInputs({ stakeRao: TAO })).stakeTao).toBe("1");
  });

  it("is deterministic and does not mutate its inputs", () => {
    const inputs = sampleInputs();
    const before = { ...inputs };
    const first = computeDelegationApr(inputs);
    expect(computeDelegationApr(inputs)).toEqual(first);
    expect(computeDelegationApr(sampleInputs())).toEqual(first);
    expect(inputs).toEqual(before);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });

  it("produces only plain JSON values", () => {
    const breakdown = computeDelegationApr(sampleInputs());
    expect(JSON.stringify(breakdown)).not.toMatch(/NaN|Infinity/);
    for (const value of Object.values(breakdown)) {
      if (typeof value === "number") expect(Number.isFinite(value)).toBe(true);
    }
    expect(breakdown.annualized.grossEmissionRao).toBeTypeOf("string");
  });

  it("rejects non-positive stakes", () => {
    expect(() => computeDelegationApr(sampleInputs({ stakeRao: 0n }))).toThrow(
      "stakeRao must be positive, got 0",
    );
    expect(() => computeDelegationApr(sampleInputs({ stakeRao: -1n }))).toThrow(RangeError);
  });

  it("rejects a take outside 0..10000 basis points", () => {
    expect(() => computeDelegationApr(sampleInputs({ takeBps: -1 }))).toThrow(
      "takeBps must be between 0 and 10000, got -1",
    );
    expect(() => computeDelegationApr(sampleInputs({ takeBps: 10_001 }))).toThrow(RangeError);
    expect(() => computeDelegationApr(sampleInputs({ takeBps: 1.5 }))).toThrow("takeBps must be an integer");
    expect(() => computeDelegationApr(sampleInputs({ takeBps: Number.NaN }))).toThrow(RangeError);
    expect(() => computeDelegationApr(sampleInputs({ takeBps: "1800" as unknown as number }))).toThrow(
      "takeBps must be an integer number of basis points",
    );
  });

  it("rejects negative, non-bigint or over-limit emission and permit cost amounts", () => {
    expect(() => computeDelegationApr(sampleInputs({ emissionRaoPerBlock: -1n }))).toThrow(
      "emissionRaoPerBlock must be non-negative, got -1",
    );
    expect(() => computeDelegationApr(sampleInputs({ validatorPermitCostRaoPerBlock: -1n }))).toThrow(
      "validatorPermitCostRaoPerBlock must be non-negative, got -1",
    );
    expect(() => computeDelegationApr(sampleInputs({ validatorPermitCostRaoPerBlock: 20_001n }))).toThrow(
      "validatorPermitCostRaoPerBlock 20001 exceeds emissionRaoPerBlock 20000",
    );
    expect(() =>
      computeDelegationApr(sampleInputs({ emissionRaoPerBlock: 100 as unknown as bigint })),
    ).toThrow("emissionRaoPerBlock must be a bigint rao amount");
    expect(() =>
      computeDelegationApr(sampleInputs({ validatorPermitCostRaoPerBlock: "1" as unknown as bigint })),
    ).toThrow("validatorPermitCostRaoPerBlock must be a bigint rao amount");
    expect(() => computeDelegationApr(sampleInputs({ stakeRao: 1_000 as unknown as bigint }))).toThrow(
      "stakeRao must be a bigint rao amount",
    );
    expect(() => computeDelegationApr(null as unknown as DelegationAprInputs)).toThrow(
      "delegation APR inputs must be an object",
    );
  });
});

describe("sn0_delegation_apr_breakdown handler", () => {
  it("serves the tool through handleMcpRequest", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(callArgs({ netuid: 5 }), [definition], handlers);
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(content[0].type).toBe("text");
    expect(JSON.parse(content[0].text)).toEqual({
      netuid: 5,
      block: BLOCK,
      ...SAMPLE_BREAKDOWN,
    });
  });

  it("defaults to the hub netuid 0 when the request names no subnet", () => {
    const snapshot = sampleInputs();
    const reads: number[] = [];
    const { definition, handlers } = buildDelegationAprBreakdownTool({
      reader: {
        delegationAprInputs: (netuid) => {
          reads.push(netuid);
          return netuid === 0 ? { ...snapshot, block: BLOCK } : undefined;
        },
      },
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    const response = handleMcpRequest(callArgs({}), [definition], handlers);
    expect(response.error).toBeUndefined();
    expect(reads).toEqual([0]);
    const report = JSON.parse((response.result as { content: { text: string }[] }).content[0].text);
    expect(report).toEqual({ netuid: null, block: BLOCK, ...SAMPLE_BREAKDOWN });
  });

  it("echoes the requested netuid and the block the inputs were read at", () => {
    const handler = setup().handlers[DELEGATION_APR_BREAKDOWN_TOOL];
    expect(handler({ netuid: 5 })).toMatchObject({ netuid: 5, block: BLOCK });
  });

  it("asks the guard to approve a non-mutating call for the requested netuid", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    setup(sampleInputs(), guard).handlers[DELEGATION_APR_BREAKDOWN_TOOL]({ netuid: 5 });
    expect(seen).toEqual([
      {
        toolName: "sn0_delegation_apr_breakdown",
        netuid: 5,
        mutatesState: false,
        payloadBytes: JSON.stringify({ netuid: 5 }).length,
        timestampMs: 0,
      },
    ]);
  });

  it("asks the guard about the hub netuid 0 when no netuid is given", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    const snapshot = sampleInputs();
    const { handlers } = buildDelegationAprBreakdownTool({
      reader: { delegationAprInputs: (netuid) => (netuid === 0 ? snapshot : undefined) },
      guard,
      now: () => 0,
    });
    handlers[DELEGATION_APR_BREAKDOWN_TOOL]({});
    expect(seen).toEqual([
      {
        toolName: "sn0_delegation_apr_breakdown",
        netuid: 0,
        mutatesState: false,
        payloadBytes: JSON.stringify({}).length,
        timestampMs: 0,
      },
    ]);
  });

  it("rejects invalid arguments", () => {
    const handler = setup().handlers[DELEGATION_APR_BREAKDOWN_TOOL];
    expect(() => handler({ netuid: -1 })).toThrow("netuid must be an integer between 0 and 65535");
    expect(() => handler({ netuid: 65_536 })).toThrow(RangeError);
    expect(() => handler({ netuid: 1.5 })).toThrow(RangeError);
    expect(() => handler({ netuid: "5" })).toThrow(RangeError);
    expect(() => handler({ netuid: null })).toThrow(RangeError);
    expect(() => handler({ verbose: true })).toThrow('unknown argument "verbose"');
    expect(() => handler({ takeBps: 1800 })).toThrow('unknown argument "takeBps"');
  });

  it("refuses extrinsic-style arguments before consulting the guard", () => {
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 });
    const handler = setup(sampleInputs(), guard).handlers[DELEGATION_APR_BREAKDOWN_TOOL];
    for (const key of ["submit", "sign", "extrinsic", "stake", "mnemonic", "seed", "signature", "privateKey", "call"]) {
      expect(() => handler({ netuid: 5, [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_delegation_apr_breakdown" is read-only (argument "${key}")`,
      );
    }
  });

  it("throws when the guard rejects the call", () => {
    const guard = new CallGuard({ ...openPolicy, allowedNetuids: [1] });
    const handler = setup(sampleInputs(), guard).handlers[DELEGATION_APR_BREAKDOWN_TOOL];
    expect(() => handler({ netuid: 5 })).toThrow("guard rejected call: netuid 5 is not in the allowed netuids");
    const rateLimited = new CallGuard({ ...openPolicy, maxCallsPerMinute: 1 });
    const limited = setup(sampleInputs(), rateLimited).handlers[DELEGATION_APR_BREAKDOWN_TOOL];
    limited({ netuid: 5 });
    expect(() => limited({ netuid: 5 })).toThrow("guard rejected call: rate limit of 1 calls per minute exceeded");
    const big = new CallGuard({ ...openPolicy, maxPayloadBytes: 2 });
    expect(() => setup(sampleInputs(), big).handlers[DELEGATION_APR_BREAKDOWN_TOOL]({ netuid: 5 })).toThrow(
      "guard rejected call: payload of 12 bytes exceeds the limit of 2 bytes",
    );
  });

  it("reports missing inputs as a tool error", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(callArgs({ netuid: 6 }), [definition], handlers);
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_delegation_apr_breakdown failed: no delegation APR inputs available for netuid 6",
    });
  });

  it("reports invalid injected inputs as a tool error", () => {
    const { definition, handlers } = setup(sampleInputs({ stakeRao: 0n }));
    const response = handleMcpRequest(callArgs({ netuid: 5 }), [definition], handlers);
    expect(response.error).toMatchObject({
      code: INTERNAL_ERROR,
      message: "Tool sn0_delegation_apr_breakdown failed: stakeRao must be positive, got 0",
    });
  });

  it("uses the snapshot block when present and falls back to the reader clock", () => {
    const asSnapshot = setup({ ...sampleInputs(), block: 123_456 }).handlers[DELEGATION_APR_BREAKDOWN_TOOL];
    expect(asSnapshot({ netuid: 5 })).toMatchObject({ netuid: 5, block: 123_456 });
    const withoutClock = buildDelegationAprBreakdownTool({
      reader: { delegationAprInputs: () => sampleInputs() },
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    expect(withoutClock.handlers[DELEGATION_APR_BREAKDOWN_TOOL]({ netuid: 5 })).toMatchObject({ block: null });
  });

  it("rejects a snapshot whose netuid disagrees with the requested one", () => {
    const handler = setup({ ...sampleInputs(), netuid: 7 }).handlers[DELEGATION_APR_BREAKDOWN_TOOL];
    expect(() => handler({ netuid: 5 })).toThrow("delegation APR inputs are for netuid 7, not 5");
  });

  it("rejects malformed snapshot metadata", () => {
    const badBlock = setup({ ...sampleInputs(), block: -1 }).handlers[DELEGATION_APR_BREAKDOWN_TOOL];
    expect(() => badBlock({ netuid: 5 })).toThrow("block must be a non-negative integer, got -1");
    const badNetuid = setup({ ...sampleInputs(), netuid: -3 }).handlers[DELEGATION_APR_BREAKDOWN_TOOL];
    expect(() => badNetuid({ netuid: 5 })).toThrow("delegation APR inputs are for netuid -3, not 5");
  });

  it("does not mutate the snapshot it reads", () => {
    const snapshot: DelegationAprSnapshot = { ...sampleInputs(), block: BLOCK };
    const before = { ...snapshot };
    setup(snapshot).handlers[DELEGATION_APR_BREAKDOWN_TOOL]({ netuid: 5 });
    expect(snapshot).toEqual(before);
  });
});
