import { describe, expect, it } from "vitest";
import { handleMcpRequest, INTERNAL_ERROR, METHOD_NOT_FOUND } from "../src/rpc.js";
import {
  buildSubnetRegistrationFeeQuoteTool,
  computeRegistrationFeeQuote,
  REGISTRATION_FEE_QUOTE_QUALIFIED_NAME,
  subnetRegistrationFeeQuoteToolDefinition,
  type RegistrationFeeRecord,
  type RegistrationFeeRecordReader,
} from "../src/subnet_registration_fee_quote_tool.js";

function makeRecord(overrides: Partial<RegistrationFeeRecord> = {}): RegistrationFeeRecord {
  return {
    netuid: 1,
    block: 4_000_000,
    difficulty: 10_000_000n,
    burnFeeRao: 1_500_000_000n,
    burnedCount: 3,
    ...overrides,
  };
}

/**
 * Subnet 0: a single fee-free record at the genesis block.
 * Subnet 1: three records given out of block order; the latest (block 4,000,200)
 *   has the highest difficulty and a lower burn than the earlier records.
 * Subnet 2: records that belong to subnet 7 (mismatched netuid).
 * Subnet 3: an empty record list.
 * Subnet 4: two records at the same block.
 */
function makeFixtureRecords(): Map<number, RegistrationFeeRecord[]> {
  return new Map<number, RegistrationFeeRecord[]>([
    [
      0,
      [makeRecord({ netuid: 0, block: 0, difficulty: 1n, burnFeeRao: 0n, burnedCount: 0 })],
    ],
    [
      1,
      [
        makeRecord({ netuid: 1, block: 4_000_100, difficulty: 12_000_000n, burnFeeRao: 2_000_000_000n, burnedCount: 1 }),
        makeRecord({ netuid: 1, block: 4_000_000, difficulty: 10_000_000n, burnFeeRao: 1_500_000_000n, burnedCount: 3 }),
        makeRecord({ netuid: 1, block: 4_000_200, difficulty: 14_000_000n, burnFeeRao: 1_000_000_000n, burnedCount: 2 }),
      ],
    ],
    [2, [makeRecord({ netuid: 7, block: 4_000_000 })]],
    [3, []],
    [
      4,
      [
        makeRecord({ netuid: 4, block: 500, difficulty: 5n, burnFeeRao: 7n, burnedCount: 0 }),
        makeRecord({ netuid: 4, block: 500, difficulty: 6n, burnFeeRao: 8n, burnedCount: 1 }),
      ],
    ],
  ]);
}

function makeReader(data: Map<number, RegistrationFeeRecord[]> = makeFixtureRecords()): RegistrationFeeRecordReader {
  return { registrationFeeRecords: (netuid) => data.get(netuid) };
}

function setup(data?: Map<number, RegistrationFeeRecord[]>) {
  const tool = buildSubnetRegistrationFeeQuoteTool({ records: makeReader(data) });
  return { tool, handler: tool.handlers[REGISTRATION_FEE_QUOTE_QUALIFIED_NAME] };
}

function call(tool: ReturnType<typeof setup>["tool"], args: Record<string, unknown>) {
  return handleMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: REGISTRATION_FEE_QUOTE_QUALIFIED_NAME, arguments: args },
    },
    [tool.definition],
    tool.handlers,
  );
}

describe("computeRegistrationFeeQuote", () => {
  it("quotes the latest record regardless of record order", () => {
    const records = makeFixtureRecords().get(1) ?? [];
    expect(computeRegistrationFeeQuote(records, 1)).toEqual({
      netuid: 1,
      block: 4_000_200,
      records: 3,
      difficulty: "14000000",
      burnFeeRao: "1000000000",
      burnFeeTao: "1",
      burnedCount: 2,
      recycledThisIntervalRao: "2000000000",
      recycledThisIntervalTao: "2",
      totalDifficulty: "36000000",
      minDifficulty: "10000000",
      maxDifficulty: "14000000",
      lowestBurnFeeRao: "1000000000",
      highestBurnFeeRao: "2000000000",
      summary:
        "SN1 registration quote at block #4000200: burn 1 TAO per slot (2 burned this interval, 2 TAO recycled), POW difficulty 14000000 over 3 records",
    });
  });

  it("handles a free slot at the genesis block with minimum difficulty", () => {
    const quote = computeRegistrationFeeQuote(makeFixtureRecords().get(0) ?? [], 0);
    expect(quote).toMatchObject({
      netuid: 0,
      block: 0,
      records: 1,
      difficulty: "1",
      burnFeeRao: "0",
      burnFeeTao: "0",
      burnedCount: 0,
      recycledThisIntervalRao: "0",
      recycledThisIntervalTao: "0",
      totalDifficulty: "1",
      minDifficulty: "1",
      maxDifficulty: "1",
      lowestBurnFeeRao: "0",
      highestBurnFeeRao: "0",
    });
  });

  it("keeps amounts and difficulties beyond Number precision exact", () => {
    const quote = computeRegistrationFeeQuote(
      [
        makeRecord({
          netuid: 1,
          block: 1,
          difficulty: 2n ** 64n - 1n,
          burnFeeRao: 18_446_744_073_709_551_615n,
          burnedCount: 2,
        }),
        makeRecord({ netuid: 1, block: 2, difficulty: 2n ** 64n, burnFeeRao: 1n, burnedCount: 1 }),
      ],
      1,
    );
    expect(quote.block).toBe(2);
    expect(quote.difficulty).toBe("18446744073709551616");
    expect(quote.burnFeeTao).toBe("0.000000001");
    expect(quote.recycledThisIntervalRao).toBe("1");
    expect(quote.totalDifficulty).toBe("36893488147419103231");
    expect(quote.maxDifficulty).toBe("18446744073709551616");
    expect(quote.minDifficulty).toBe("18446744073709551615");
    expect(quote.lowestBurnFeeRao).toBe("1");
    expect(quote.highestBurnFeeRao).toBe("18446744073709551615");
  });

  it("formats sub-TAO burns without trailing zeros", () => {
    const quote = computeRegistrationFeeQuote(
      [makeRecord({ netuid: 1, block: 10, burnFeeRao: 1n, burnedCount: 3 })],
      1,
    );
    expect(quote.burnFeeTao).toBe("0.000000001");
    expect(quote.recycledThisIntervalRao).toBe("3");
    expect(quote.recycledThisIntervalTao).toBe("0.000000003");
  });

  it("uses the latest record even when an earlier one had a higher fee", () => {
    const quote = computeRegistrationFeeQuote(
      [
        makeRecord({ netuid: 1, block: 10, burnFeeRao: 9_000_000_000n, burnedCount: 1 }),
        makeRecord({ netuid: 1, block: 20, burnFeeRao: 500_000_000n, burnedCount: 0 }),
      ],
      1,
    );
    expect(quote.burnFeeRao).toBe("500000000");
    expect(quote.recycledThisIntervalRao).toBe("0");
    expect(quote.highestBurnFeeRao).toBe("9000000000");
    expect(quote.lowestBurnFeeRao).toBe("500000000");
    expect(quote.records).toBe(2);
  });

  it("supports the largest netuid and block number", () => {
    const quote = computeRegistrationFeeQuote(
      [makeRecord({ netuid: 65_535, block: 0xffff_ffff, burnedCount: 1 })],
      65_535,
    );
    expect(quote.netuid).toBe(65_535);
    expect(quote.block).toBe(0xffff_ffff);
  });

  it("is deterministic and does not mutate the records", () => {
    const records = Object.freeze(makeFixtureRecords().get(1)!.map((record) => Object.freeze(record)));
    const first = computeRegistrationFeeQuote(records, 1);
    const second = computeRegistrationFeeQuote(records, 1);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(records.map((record) => record.block)).toEqual([4_000_100, 4_000_000, 4_000_200]);
  });

  it("rejects an empty record list", () => {
    expect(() => computeRegistrationFeeQuote([], 1)).toThrow("no registration fee record for subnet 1");
  });

  it("rejects a non-array input", () => {
    expect(() => computeRegistrationFeeQuote(undefined as unknown as RegistrationFeeRecord[], 1)).toThrow(
      "records must be an array",
    );
  });

  it("rejects a record that belongs to another subnet", () => {
    expect(() => computeRegistrationFeeQuote(makeFixtureRecords().get(2)!, 2)).toThrow(
      "records[0] belongs to subnet 7, expected subnet 2",
    );
  });

  it("rejects two records for the same subnet at the same block", () => {
    expect(() => computeRegistrationFeeQuote(makeFixtureRecords().get(4)!, 4)).toThrow(
      "records has more than one record for subnet 4 at block 500",
    );
  });

  const nonObjectRecords: ReadonlyArray<readonly [unknown, RegExp]> = [
    [null, /records\[0\] must be a registration fee record object/],
    [[], /records\[0\] must be a registration fee record object/],
    ["record", /records\[0\] must be a registration fee record object/],
  ];
  for (const [record, error] of nonObjectRecords) {
    it(`rejects non-object record ${JSON.stringify(record)}`, () => {
      expect(() => computeRegistrationFeeQuote([record as RegistrationFeeRecord], 1)).toThrow(error);
    });
  }

  const invalidRecordValues: ReadonlyArray<readonly [Record<string, unknown>, RegExp]> = [
    [{ netuid: -1 }, /netuid must be an integer between 0 and 65535/],
    [{ netuid: 65_536 }, /netuid must be an integer between 0 and 65535/],
    [{ netuid: 1.5 }, /netuid must be an integer between 0 and 65535/],
    [{ netuid: "1" }, /netuid must be an integer between 0 and 65535/],
    [{ block: -1 }, /block must be an integer/],
    [{ block: 0x1_0000_0000 }, /block must be an integer/],
    [{ block: Number.NaN }, /block must be an integer/],
    [{ difficulty: 0n }, /difficulty must be a positive bigint/],
    [{ difficulty: 5 }, /difficulty must be a positive bigint/],
    [{ burnFeeRao: -1n }, /burnFeeRao must be a non-negative bigint/],
    [{ burnFeeRao: 1 }, /burnFeeRao must be a non-negative bigint/],
    [{ burnedCount: -1 }, /burnedCount must be a non-negative integer/],
    [{ burnedCount: 2.5 }, /burnedCount must be a non-negative integer/],
  ];
  for (const [overrides, error] of invalidRecordValues) {
    it(`rejects invalid record values ${JSON.stringify(overrides, (_key, value) => (typeof value === "bigint" ? value.toString() : value))}`, () => {
      expect(() =>
        computeRegistrationFeeQuote([makeRecord(overrides as unknown as Partial<RegistrationFeeRecord>)], 1),
      ).toThrow(error);
    });
  }

  it("rejects an invalid netuid argument", () => {
    const records = makeFixtureRecords().get(1)!;
    expect(() => computeRegistrationFeeQuote(records, -1)).toThrow(/netuid must be an integer between 0 and 65535/);
    expect(() => computeRegistrationFeeQuote(records, 65_536)).toThrow(/netuid must be an integer between 0 and 65535/);
    expect(() => computeRegistrationFeeQuote(records, 1.5)).toThrow(/netuid must be an integer between 0 and 65535/);
  });
});

describe("buildSubnetRegistrationFeeQuoteTool", () => {
  it("registers sn0_subnet_registration_fee_quote with a closed schema", () => {
    const { tool } = setup();
    expect(REGISTRATION_FEE_QUOTE_QUALIFIED_NAME).toBe("sn0_subnet_registration_fee_quote");
    expect(tool.definition).toEqual(subnetRegistrationFeeQuoteToolDefinition());
    expect(tool.definition.qualifiedName).toBe("sn0_subnet_registration_fee_quote");
    expect(tool.definition.subnetUid).toBe(0);
    expect(tool.definition.inputSchema).toEqual({
      type: "object",
      properties: { netuid: { type: "integer", minimum: 0, maximum: 65_535, description: "Subnet netuid" } },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_subnet_registration_fee_quote"]);
  });

  it("returns the quote of the requested subnet's records", () => {
    const { handler } = setup();
    expect(handler({ netuid: 1 })).toEqual(computeRegistrationFeeQuote(makeFixtureRecords().get(1)!, 1));
    expect(handler({ netuid: 0 })).toMatchObject({ netuid: 0, burnFeeRao: "0" });
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    const { tool } = setup();
    const first = call(tool, { netuid: 1 });
    const second = call(tool, { netuid: 1 });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toMatchObject({ netuid: 1, block: 4_000_200, recycledThisIntervalRao: "2000000000" });
  });

  it("lists the tool through tools/list", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      [tool.definition],
      tool.handlers,
    );
    expect(response.result).toEqual({
      tools: [
        {
          name: REGISTRATION_FEE_QUOTE_QUALIFIED_NAME,
          description: tool.definition.description,
          inputSchema: tool.definition.inputSchema,
        },
      ],
    });
  });

  const invalidArgs: ReadonlyArray<readonly [Record<string, unknown>, RegExp]> = [
    [{}, /netuid must be an integer/],
    [{ netuid: -1 }, /netuid must be an integer/],
    [{ netuid: 65_536 }, /netuid must be an integer/],
    [{ netuid: 1.5 }, /netuid must be an integer/],
    [{ netuid: "1" }, /netuid must be an integer/],
    [{ netuid: null }, /netuid must be an integer/],
    [{ netuid: 1, sign: true }, /unknown argument "sign"; sn0_subnet_registration_fee_quote is read-only/],
    [{ netuid: 1, extrinsic: "0x00" }, /unknown argument "extrinsic"/],
    [{ netuid: 1, submit: true }, /unknown argument "submit"/],
    [{ netuid: 1, extra: 1 }, /unknown argument "extra"/],
  ];
  for (const [args, error] of invalidArgs) {
    it(`rejects invalid arguments ${JSON.stringify(args)}`, () => {
      const { handler } = setup();
      expect(() => handler(args)).toThrow(error);
    });
  }

  it("rejects unknown arguments before reading the records", () => {
    let reads = 0;
    const tool = buildSubnetRegistrationFeeQuoteTool({
      records: {
        registrationFeeRecords: () => {
          reads += 1;
          return [];
        },
      },
    });
    const handler = tool.handlers[REGISTRATION_FEE_QUOTE_QUALIFIED_NAME];
    expect(() => handler({ netuid: 1, sign: true })).toThrow(/unknown argument "sign"/);
    expect(reads).toBe(0);
  });

  it("reports missing records as a tool error", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 99 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_registration_fee_quote failed: no registration fee records for subnet 99",
    });
  });

  it("reports an empty record list as a tool error", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 3 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_registration_fee_quote failed: no registration fee record for subnet 3",
    });
  });

  it("reports records that belong to another subnet as a tool error", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 2 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_registration_fee_quote failed: records[0] belongs to subnet 7, expected subnet 2",
    });
  });

  it("reports duplicate record blocks as a tool error", () => {
    const { tool } = setup();
    expect(call(tool, { netuid: 4 }).error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_registration_fee_quote failed: records has more than one record for subnet 4 at block 500",
    });
  });

  it("does not expose a handler under any other name", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "sn0_submit_registration", arguments: { netuid: 1 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: METHOD_NOT_FOUND,
      message: "Tool not found: sn0_submit_registration",
    });
  });
});
