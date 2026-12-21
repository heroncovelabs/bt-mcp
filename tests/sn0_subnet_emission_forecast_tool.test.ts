import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  BLOCKS_PER_DAY,
  buildEmissionForecastTool,
  EMISSION_FORECAST_QUALIFIED_NAME,
  type EmissionSnapshot,
  type EmissionSnapshotReader,
  forecastSubnetEmission,
} from "../src/sn0_subnet_emission_forecast_tool.js";

/** 9 TAO per 360-block epoch: 140 epochs in 7 days, 600 in 30 days. */
const SUBNET1: EmissionSnapshot = { tempo: 360, alphaPriceRao: 50_000_000n, emissionShare: 0.025 };

/** Subnet 1 has a snapshot, subnet 2 an unpriced alpha, subnet 3 none at all. */
function makeSnapshots(): EmissionSnapshotReader {
  const snapshots = new Map<number, EmissionSnapshot>([
    [1, SUBNET1],
    [2, { tempo: 360, alphaPriceRao: 0n, emissionShare: 0.025 }],
  ]);
  return { emissionSnapshot: (netuid) => snapshots.get(netuid) };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}, snapshots = makeSnapshots()) {
  const tool = buildEmissionForecastTool({
    snapshots,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[EMISSION_FORECAST_QUALIFIED_NAME] };
}

function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
  return handleMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: EMISSION_FORECAST_QUALIFIED_NAME, arguments: args } },
    [tool.definition],
    tool.handlers,
  );
}

describe("forecastSubnetEmission", () => {
  it("projects 7-day and 30-day TAO and alpha accruals", () => {
    expect(forecastSubnetEmission(1, SUBNET1)).toEqual({
      netuid: 1,
      tempo: 360,
      alphaPriceTao: "0.05",
      emissionSharePpb: 25_000_000,
      blockEmissionTao: "1",
      taoPerEpoch: "9",
      horizons: [
        {
          days: 7,
          blocks: 7 * BLOCKS_PER_DAY,
          epochs: 140,
          taoRao: "1260000000000",
          tao: "1260",
          alphaRao: "25200000000000",
          alpha: "25200",
        },
        {
          days: 30,
          blocks: 30 * BLOCKS_PER_DAY,
          epochs: 600,
          taoRao: "5400000000000",
          tao: "5400",
          alphaRao: "108000000000000",
          alpha: "108000",
        },
      ],
      summary:
        "SN1 emission forecast at tempo 360 and alpha price 0.05 TAO: " +
        "7d 1260 TAO (~25200 alpha), 30d 5400 TAO (~108000 alpha)",
    });
  });

  it("only accrues whole epochs within each horizon", () => {
    const forecast = forecastSubnetEmission(1, { ...SUBNET1, tempo: 361 });
    expect(forecast.horizons.map((h) => h.epochs)).toEqual([139, 598]);
    expect(forecast.taoPerEpoch).toBe("9.025");
    expect(forecast.horizons.map((h) => h.tao)).toEqual(["1254.475", "5396.95"]);
  });

  it("accrues nothing when an epoch is longer than the horizon", () => {
    const forecast = forecastSubnetEmission(1, { ...SUBNET1, tempo: 30 * BLOCKS_PER_DAY + 1 });
    expect(forecast.horizons).toMatchObject([
      { epochs: 0, taoRao: "0", tao: "0", alphaRao: "0", alpha: "0" },
      { epochs: 0, taoRao: "0", tao: "0", alphaRao: "0", alpha: "0" },
    ]);
  });

  it("uses an explicit block emission", () => {
    const forecast = forecastSubnetEmission(1, { ...SUBNET1, blockEmissionRao: 500_000_000n });
    expect(forecast).toMatchObject({ blockEmissionTao: "0.5", taoPerEpoch: "4.5" });
    expect(forecast.horizons.map((h) => h.tao)).toEqual(["630", "2700"]);
  });

  it("rounds the share to parts per billion and amounts down to whole rao", () => {
    const forecast = forecastSubnetEmission(1, { tempo: 1, alphaPriceRao: 1_100_000_000n, emissionShare: 1 / 3 });
    expect(forecast.emissionSharePpb).toBe(333_333_333);
    expect(forecast.taoPerEpoch).toBe("0.333333333");
    expect(forecast.horizons[0]).toMatchObject({
      epochs: 50_400,
      taoRao: "16799999983200",
      alphaRao: "15272727257454",
      alpha: "15272.727257454",
    });
  });

  it("reports zero accrual for a zero emission share", () => {
    const forecast = forecastSubnetEmission(1, { ...SUBNET1, emissionShare: 0 });
    expect(forecast.horizons.map((h) => [h.tao, h.alpha])).toEqual([
      ["0", "0"],
      ["0", "0"],
    ]);
  });

  it("omits alpha amounts when the alpha price is zero", () => {
    const forecast = forecastSubnetEmission(2, { ...SUBNET1, alphaPriceRao: 0n });
    expect(forecast.horizons).toMatchObject([
      { tao: "1260", alphaRao: null, alpha: null },
      { tao: "5400", alphaRao: null, alpha: null },
    ]);
    expect(forecast.summary).toBe("SN2 emission forecast at tempo 360 and alpha price 0 TAO: 7d 1260 TAO, 30d 5400 TAO");
  });

  it("stays exact for amounts beyond the float-safe range", () => {
    const forecast = forecastSubnetEmission(1, {
      tempo: 1,
      alphaPriceRao: 1_000_000_000n,
      emissionShare: 1,
      blockEmissionRao: 10n ** 30n,
    });
    expect(forecast.horizons[1].taoRao).toBe(`216000${"0".repeat(30)}`);
    expect(forecast.horizons[1].alphaRao).toBe(forecast.horizons[1].taoRao);
  });

  it("does not mutate its input", () => {
    const snapshot = { ...SUBNET1 };
    forecastSubnetEmission(1, snapshot);
    expect(snapshot).toEqual(SUBNET1);
  });

  it.each([
    ["zero tempo", { tempo: 0 }, /tempo must be a positive integer/],
    ["fractional tempo", { tempo: 1.5 }, /tempo must be a positive integer/],
    ["negative alpha price", { alphaPriceRao: -1n }, /alphaPriceRao must be a non-negative bigint/],
    ["numeric alpha price", { alphaPriceRao: 5 }, /alphaPriceRao must be a non-negative bigint/],
    ["negative share", { emissionShare: -0.1 }, /emissionShare must be a number between 0 and 1/],
    ["share above one", { emissionShare: 1.01 }, /emissionShare must be a number between 0 and 1/],
    ["NaN share", { emissionShare: Number.NaN }, /emissionShare must be a number between 0 and 1/],
    ["negative block emission", { blockEmissionRao: -1n }, /blockEmissionRao must be a non-negative bigint/],
  ])("rejects a %s", (_label, override, error) => {
    const snapshot = { ...SUBNET1, ...override } as EmissionSnapshot;
    expect(() => forecastSubnetEmission(1, snapshot)).toThrow(error);
  });
});

describe("buildEmissionForecastTool", () => {
  it("registers sn0_subnet_emission_forecast with a closed schema", () => {
    const { tool } = setup();
    expect(EMISSION_FORECAST_QUALIFIED_NAME).toBe("sn0_subnet_emission_forecast");
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_emission_forecast");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.inputSchema).toMatchObject({
      type: "object",
      properties: { netuid: { type: "integer", minimum: 0, maximum: 65_535 } },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_emission_forecast"]);
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 1 });
    const second = call(tool, { netuid: 1 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toEqual(forecastSubnetEmission(1, SUBNET1));
  });

  it.each([
    [{}, /netuid must be an integer/],
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: "1" }, /netuid must be an integer/],
    [{ netuid: 1.5 }, /netuid must be an integer/],
    [{ netuid: 1, sign: true }, /unknown argument "sign"; sn0_subnet_emission_forecast is read-only/],
    [{ netuid: 1, extrinsic: "0x00" }, /unknown argument "extrinsic"; sn0_subnet_emission_forecast is read-only/],
  ])("rejects invalid arguments %j", (args, error) => {
    const { handler } = setup();
    expect(() => handler(args)).toThrow(error);
  });

  it("reports a missing snapshot as a tool error", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 3 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_emission_forecast failed: no emission snapshot for subnet 3",
    });
  });

  it("checks the guard as a non-mutating call before reading snapshots", () => {
    let reads = 0;
    const snapshots: EmissionSnapshotReader = {
      emissionSnapshot: (netuid) => {
        reads += 1;
        return makeSnapshots().emissionSnapshot(netuid);
      },
    };
    const { handler } = setup({ allowedNetuids: [2] }, snapshots);
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call: netuid 1 is not in the allowed netuids/);
    expect(reads).toBe(0);
    expect(handler({ netuid: 2 })).toMatchObject({ netuid: 2, alphaPriceTao: "0" });
    expect(reads).toBe(1);
  });

  it("enforces the guard rate limit", () => {
    const { handler } = setup({ maxCallsPerMinute: 1 });
    handler({ netuid: 1 });
    expect(() => handler({ netuid: 1 })).toThrow(/guard rejected call/);
  });
});
