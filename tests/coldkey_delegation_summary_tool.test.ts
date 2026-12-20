import { describe, expect, it } from "vitest";
import {
  buildColdkeyDelegationSummaryTool,
  COLDKEY_DELEGATION_SUMMARY_QUALIFIED_NAME,
  coldkeyDelegationSummaryToolDefinition,
  type DelegationRecord,
  summarizeColdkeyDelegation,
} from "../src/coldkey_delegation_summary_tool.js";
import { handleMcpRequest, INTERNAL_ERROR, METHOD_NOT_FOUND } from "../src/rpc.js";

const TAO = 1_000_000_000n;

/** Build delegation records from `[coldkey, hotkey, netuid, stakeRao]` tuples, in the given order. */
function rec(...tuples: Array<[string, string, number, bigint | string]>): DelegationRecord[] {
  return tuples.map(([coldkey, hotkey, netuid, stakeRao]) => ({ coldkey, hotkey, netuid, stakeRao }));
}

/**
 * Three coldkeys, deliberately unordered:
 * - ck-alice: 3 TAO to hk-1 on SN1, 1 TAO to hk-2 on SN1, 1 TAO to hk-1 on SN3 (5 TAO);
 * - ck-bob: 4 TAO to hk-2 on SN2 (4 TAO);
 * - ck-carol: 1 TAO to hk-3 on SN1 (1 TAO).
 * Total delegated: 10 TAO.
 */
const RECORDS = rec(
  ["ck-bob", "hk-2", 2, 4n * TAO],
  ["ck-alice", "hk-1", 3, 1n * TAO],
  ["ck-carol", "hk-3", 1, 1n * TAO],
  ["ck-alice", "hk-2", 1, 1n * TAO],
  ["ck-alice", "hk-1", 1, 3n * TAO],
);

describe("summarizeColdkeyDelegation", () => {
  it("summarizes delegated stake per coldkey", () => {
    expect(summarizeColdkeyDelegation(RECORDS)).toEqual({
      coldkeys: [
        {
          coldkey: "ck-alice",
          totalStakeRao: "5000000000",
          totalStakeTao: "5",
          shareOfTotalPercent: 50,
          delegationCount: 3,
          hotkeys: ["hk-1", "hk-2"],
          netuids: [1, 3],
          delegations: [
            { hotkey: "hk-1", netuid: 1, stakeRao: "3000000000" },
            { hotkey: "hk-2", netuid: 1, stakeRao: "1000000000" },
            { hotkey: "hk-1", netuid: 3, stakeRao: "1000000000" },
          ],
          largestDelegation: { hotkey: "hk-1", netuid: 1, stakeRao: "3000000000" },
        },
        {
          coldkey: "ck-bob",
          totalStakeRao: "4000000000",
          totalStakeTao: "4",
          shareOfTotalPercent: 40,
          delegationCount: 1,
          hotkeys: ["hk-2"],
          netuids: [2],
          delegations: [{ hotkey: "hk-2", netuid: 2, stakeRao: "4000000000" }],
          largestDelegation: { hotkey: "hk-2", netuid: 2, stakeRao: "4000000000" },
        },
        {
          coldkey: "ck-carol",
          totalStakeRao: "1000000000",
          totalStakeTao: "1",
          shareOfTotalPercent: 10,
          delegationCount: 1,
          hotkeys: ["hk-3"],
          netuids: [1],
          delegations: [{ hotkey: "hk-3", netuid: 1, stakeRao: "1000000000" }],
          largestDelegation: { hotkey: "hk-3", netuid: 1, stakeRao: "1000000000" },
        },
      ],
      coldkeyCount: 3,
      delegationCount: 5,
      totalStakeRao: "10000000000",
      totalStakeTao: "10",
      topColdkey: "ck-alice",
      summary:
        "Delegation summary of 3 coldkeys over 5 delegations: total delegated 10 TAO; " +
        "top coldkey ck-alice with 5 TAO (50%)",
    });
  });

  it("returns an empty summary for no records", () => {
    expect(summarizeColdkeyDelegation([])).toEqual({
      coldkeys: [],
      coldkeyCount: 0,
      delegationCount: 0,
      totalStakeRao: "0",
      totalStakeTao: "0",
      topColdkey: null,
      summary: "Delegation summary of 0 coldkeys over 0 delegations: total delegated 0 TAO; no coldkey has delegated stake",
    });
  });

  it("reports null shares and no top coldkey when every stake is zero", () => {
    const report = summarizeColdkeyDelegation(rec(["ck-a", "hk-1", 1, 0n], ["ck-b", "hk-1", 1, 0n]));
    expect(report.coldkeys.map((entry) => [entry.coldkey, entry.shareOfTotalPercent])).toEqual([
      ["ck-a", null],
      ["ck-b", null],
    ]);
    expect(report).toMatchObject({ totalStakeRao: "0", topColdkey: null, delegationCount: 2 });
    expect(report.summary).toContain("no coldkey has delegated stake");
  });

  it("breaks total stake ties by ascending coldkey, independent of locale", () => {
    const report = summarizeColdkeyDelegation(
      rec(["b", "hk", 1, 5n], ["B", "hk", 1, 5n], ["a", "hk", 1, 5n], ["c", "hk", 1, 9n]),
    );
    // Code-unit order puts upper case before lower case.
    expect(report.coldkeys.map((entry) => entry.coldkey)).toEqual(["c", "B", "a", "b"]);
    expect(report.topColdkey).toBe("c");
  });

  it("orders delegations by descending stake, then netuid, then hotkey", () => {
    const [entry] = summarizeColdkeyDelegation(
      rec(
        ["ck", "hk-b", 2, 7n],
        ["ck", "hk-a", 2, 7n],
        ["ck", "hk-z", 1, 7n],
        ["ck", "hk-a", 9, 8n],
        ["ck", "hk-a", 0, 1n],
      ),
    ).coldkeys;
    expect(entry.delegations).toEqual([
      { hotkey: "hk-a", netuid: 9, stakeRao: "8" },
      { hotkey: "hk-z", netuid: 1, stakeRao: "7" },
      { hotkey: "hk-a", netuid: 2, stakeRao: "7" },
      { hotkey: "hk-b", netuid: 2, stakeRao: "7" },
      { hotkey: "hk-a", netuid: 0, stakeRao: "1" },
    ]);
    expect(entry.largestDelegation).toEqual({ hotkey: "hk-a", netuid: 9, stakeRao: "8" });
    expect(entry.hotkeys).toEqual(["hk-a", "hk-b", "hk-z"]);
    expect(entry.netuids).toEqual([0, 1, 2, 9]);
  });

  it("rounds shares half-up to two decimals", () => {
    // 1 / 3 = 33.333...% -> 33.33; 2 / 3 = 66.666...% -> 66.67.
    const thirds = summarizeColdkeyDelegation(rec(["a", "hk", 1, 1n], ["b", "hk", 1, 2n]));
    expect(thirds.coldkeys.map((entry) => entry.shareOfTotalPercent)).toEqual([66.67, 33.33]);
    // 1 / 8 = 12.5% and 7 / 8 = 87.5% exactly.
    const eighths = summarizeColdkeyDelegation(rec(["a", "hk", 1, 1n], ["b", "hk", 1, 7n]));
    expect(eighths.coldkeys.map((entry) => entry.shareOfTotalPercent)).toEqual([87.5, 12.5]);
    // 1 / 20,000 = 0.005% sits on the half-way point and rounds up to 0.01; 99.995% rounds up to 100.
    const halfway = summarizeColdkeyDelegation(rec(["a", "hk", 1, 19_999n], ["b", "hk", 1, 1n]));
    expect(halfway.coldkeys.map((entry) => entry.shareOfTotalPercent)).toEqual([100, 0.01]);
    // 1 / 40,000 = 0.0025% is below the half-way point and rounds down to 0.
    const below = summarizeColdkeyDelegation(rec(["a", "hk", 1, 39_999n], ["b", "hk", 1, 1n]));
    expect(below.coldkeys.map((entry) => entry.shareOfTotalPercent)).toEqual([100, 0]);
  });

  it("accepts decimal integer strings as stake amounts", () => {
    const report = summarizeColdkeyDelegation(rec(["ck", "hk-1", 1, "1500000000"], ["ck", "hk-2", 1, 500_000_000n]));
    expect(report.coldkeys[0]).toMatchObject({ totalStakeRao: "2000000000", totalStakeTao: "2" });
  });

  it("formats fractional TAO exactly", () => {
    const report = summarizeColdkeyDelegation(rec(["ck", "hk", 1, 1n]));
    expect(report.totalStakeTao).toBe("0.000000001");
    expect(report.summary).toBe(
      "Delegation summary of 1 coldkeys over 1 delegations: total delegated 0.000000001 TAO; " +
        "top coldkey ck with 0.000000001 TAO (100%)",
    );
  });

  it("stays exact for stakes beyond the float-safe range", () => {
    const big = 2n ** 64n;
    const report = summarizeColdkeyDelegation(rec(["ck", "hk-1", 1, big], ["ck", "hk-2", 1, big + 1n]));
    expect(report.totalStakeRao).toBe("36893488147419103233");
    expect(BigInt(report.coldkeys[0].totalStakeRao)).toBe(2n * big + 1n);
  });

  it("allows the same hotkey and netuid for different coldkeys", () => {
    const report = summarizeColdkeyDelegation(rec(["a", "hk", 1, 1n], ["b", "hk", 1, 1n]));
    expect(report.coldkeyCount).toBe(2);
  });

  it("is deterministic and independent of record order", () => {
    const forwards = summarizeColdkeyDelegation(RECORDS);
    const backwards = summarizeColdkeyDelegation([...RECORDS].reverse());
    expect(backwards).toEqual(forwards);
    expect(JSON.stringify(backwards)).toBe(JSON.stringify(forwards));
  });

  it("does not mutate its input and returns plain JSON", () => {
    const records = rec(["b", "hk", 2, 5n], ["a", "hk", 1, 6n]);
    const report = summarizeColdkeyDelegation(records);
    expect(records).toEqual(rec(["b", "hk", 2, 5n], ["a", "hk", 1, 6n]));
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });

  describe("input validation", () => {
    it("rejects a non-array records argument", () => {
      expect(() => summarizeColdkeyDelegation(undefined as unknown as DelegationRecord[])).toThrow(
        "summarizeColdkeyDelegation: records must be an array",
      );
    });

    it("rejects non-object records", () => {
      expect(() => summarizeColdkeyDelegation([null as unknown as DelegationRecord])).toThrow(
        "records[0] must be a delegation record object",
      );
      expect(() => summarizeColdkeyDelegation([[] as unknown as DelegationRecord])).toThrow(TypeError);
    });

    it("rejects empty or non-string keys", () => {
      expect(() => summarizeColdkeyDelegation(rec(["", "hk", 1, 1n]))).toThrow(
        "records[0].coldkey must be a non-empty string",
      );
      expect(() => summarizeColdkeyDelegation(rec(["ck", "  ", 1, 1n]))).toThrow(
        "records[0].hotkey must be a non-empty string",
      );
      expect(() => summarizeColdkeyDelegation(rec([7 as unknown as string, "hk", 1, 1n]))).toThrow(TypeError);
    });

    it("rejects out-of-range and non-integer netuids", () => {
      expect(() => summarizeColdkeyDelegation(rec(["ck", "hk", -1, 1n]))).toThrow(
        "records[0].netuid must be an integer between 0 and 65535, got -1",
      );
      expect(() => summarizeColdkeyDelegation(rec(["ck", "hk", 65_536, 1n]))).toThrow(RangeError);
      expect(() => summarizeColdkeyDelegation(rec(["ck", "hk", 1.5, 1n]))).toThrow(RangeError);
    });

    it("accepts the boundary netuids 0 and 65535", () => {
      const report = summarizeColdkeyDelegation(rec(["ck", "hk", 0, 1n], ["ck", "hk", 65_535, 1n]));
      expect(report.coldkeys[0].netuids).toEqual([0, 65_535]);
    });

    it("rejects negative, fractional and non-integer stake amounts", () => {
      expect(() => summarizeColdkeyDelegation(rec(["ck", "hk", 1, -1n]))).toThrow(
        "records[0].stakeRao must be a non-negative integer rao amount, got -1",
      );
      for (const stakeRao of ["-1", "1.5", "", "abc", " 1"]) {
        expect(() => summarizeColdkeyDelegation(rec(["ck", "hk", 1, stakeRao]))).toThrow(RangeError);
      }
      expect(() =>
        summarizeColdkeyDelegation([{ coldkey: "ck", hotkey: "hk", netuid: 1, stakeRao: 5 as unknown as bigint }]),
      ).toThrow("records[0].stakeRao must be a non-negative integer rao amount, got 5");
    });

    it("rejects two delegations of one coldkey to the same hotkey and subnet", () => {
      expect(() => summarizeColdkeyDelegation(rec(["ck", "hk", 1, 1n], ["ck", "hk", 1, 2n]))).toThrow(
        "coldkey ck has more than one delegation to hotkey hk on subnet 1",
      );
    });

    it("reports the record index in the error message", () => {
      expect(() => summarizeColdkeyDelegation(rec(["a", "hk", 1, 1n], ["b", "hk", 1, 1n], ["c", "hk", -3, 1n]))).toThrow(
        /^records\[2\]\.netuid/,
      );
    });
  });
});

describe("coldkeyDelegationSummaryToolDefinition", () => {
  it("registers sn0_coldkey_delegation_summary with a closed records schema", () => {
    const def = coldkeyDelegationSummaryToolDefinition();
    expect(def.name).toBe("coldkey_delegation_summary");
    expect(def.qualifiedName).toBe("sn0_coldkey_delegation_summary");
    expect(COLDKEY_DELEGATION_SUMMARY_QUALIFIED_NAME).toBe("sn0_coldkey_delegation_summary");
    expect(def.subnetUid).toBe(0);
    expect(def.inputSchema).toMatchObject({
      type: "object",
      properties: {
        records: {
          type: "array",
          items: {
            type: "object",
            required: ["coldkey", "hotkey", "netuid", "stakeRao"],
            additionalProperties: false,
          },
        },
      },
      required: ["records"],
      additionalProperties: false,
    });
    expect(def.description).toMatch(/read-only/i);
    expect(coldkeyDelegationSummaryToolDefinition()).toEqual(def);
  });
});

describe("buildColdkeyDelegationSummaryTool", () => {
  const tool = buildColdkeyDelegationSummaryTool();
  const handler = tool.handlers[COLDKEY_DELEGATION_SUMMARY_QUALIFIED_NAME];

  function call(args: Record<string, unknown>) {
    return handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: COLDKEY_DELEGATION_SUMMARY_QUALIFIED_NAME, arguments: args },
      },
      [tool.definition],
      tool.handlers,
    );
  }

  it("exposes exactly one handler under the qualified name", () => {
    expect(tool.definition.qualifiedName).toBe("sn0_coldkey_delegation_summary");
    expect(Object.keys(tool.handlers)).toEqual(["sn0_coldkey_delegation_summary"]);
  });

  it("returns the summary for valid records", () => {
    expect(handler({ records: RECORDS })).toEqual(summarizeColdkeyDelegation(RECORDS));
    expect(handler({ records: [] })).toEqual(summarizeColdkeyDelegation([]));
  });

  it("returns byte-identical JSON across repeated calls through handleMcpRequest", () => {
    // JSON callers send stake as decimal strings.
    const records = RECORDS.map((record) => ({ ...record, stakeRao: record.stakeRao.toString() }));
    const first = call({ records });
    const second = call({ records });
    expect(first.error).toBeUndefined();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const text = (first.result as { content: { text: string }[] }).content[0].text;
    expect(JSON.parse(text)).toEqual(summarizeColdkeyDelegation(RECORDS));
  });

  it.each([
    [{}, /records must be an array of delegation records/],
    [{ records: "nope" }, /records must be an array/],
    [{ records: null }, /records must be an array/],
    [{ records: [{ coldkey: "ck", hotkey: "hk", netuid: 1, stakeRao: 5 }] }, /records\[0\]\.stakeRao/],
    [{ records: [], submit: true }, /unknown argument "submit"; sn0_coldkey_delegation_summary is read-only/],
    [{ records: [], coldkey: "ck" }, /unknown argument "coldkey"/],
  ])("rejects invalid arguments %j", (args, error) => {
    expect(() => handler({ ...args })).toThrow(error as RegExp);
  });

  it("rejects unknown arguments before touching the records", () => {
    expect(() => handler({ records: [null], sign: true })).toThrow(
      'unknown argument "sign"; sn0_coldkey_delegation_summary is read-only',
    );
  });

  it("reports handler failures as tool errors", () => {
    expect(call({ records: rec(["ck", "hk", 1, 1n], ["ck", "hk", 1, 2n]) }).error).toEqual({
      code: INTERNAL_ERROR,
      message:
        "Tool sn0_coldkey_delegation_summary failed: coldkey ck has more than one delegation to hotkey hk on subnet 1",
    });
  });

  it("is discoverable through tools/list and unknown tools are not found", () => {
    const listed = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, [tool.definition], tool.handlers);
    expect(listed.result).toEqual({
      tools: [
        {
          name: "sn0_coldkey_delegation_summary",
          description: tool.definition.description,
          inputSchema: tool.definition.inputSchema,
        },
      ],
    });
    const missing = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sn0_other_tool", arguments: {} } },
      [tool.definition],
      tool.handlers,
    );
    expect(missing.error?.code).toBe(METHOD_NOT_FOUND);
  });

  it("does not mutate the record objects passed through the handler", () => {
    const records = rec(["b", "hk", 2, 5n], ["a", "hk", 1, 6n]);
    handler({ records });
    expect(records).toEqual(rec(["b", "hk", 2, 5n], ["a", "hk", 1, 6n]));
  });
});
