import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildWalletColdkeySummaryTool,
  summarizeColdkeyWallet,
  WALLET_COLDKEY_SUMMARY_TOOL,
  WALLET_COLDKEY_SUMMARY_TOOL_NAME,
  type ColdkeyStake,
  type WalletBalanceReader,
  type WalletColdkeySummary,
} from "../src/wallet_coldkey_summary_tool.js";

/** Public well-known development addresses (Alice, Bob, Charlie), not secrets. */
const COLDKEY = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const HOTKEY_A = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const HOTKEY_B = "5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y";

function stakes(): ColdkeyStake[] {
  return [
    { netuid: 8, hotkey: HOTKEY_A, stakeTao: 25 },
    { netuid: 1, hotkey: HOTKEY_B, stakeTao: 30 },
    { netuid: 1, hotkey: HOTKEY_A, stakeTao: 20 },
    { netuid: 3, hotkey: HOTKEY_B, stakeTao: 0 },
  ];
}

function makeReader(free = 12.5, rows: ColdkeyStake[] = stakes()): WalletBalanceReader {
  return {
    freeBalanceTao: (coldkey) => (coldkey === COLDKEY ? free : 0),
    stakes: (coldkey) => (coldkey === COLDKEY ? rows : []),
  };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(reader = makeReader(), policy: Partial<GuardPolicy> = {}) {
  return buildWalletColdkeySummaryTool({
    reader,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
}

describe("wallet coldkey summary tool definition", () => {
  it("registers sn0_wallet_coldkey_summary under the hub netuid", () => {
    const { definitions, handlers } = setup();
    expect(WALLET_COLDKEY_SUMMARY_TOOL_NAME).toBe("wallet_coldkey_summary");
    expect(WALLET_COLDKEY_SUMMARY_TOOL).toBe("sn0_wallet_coldkey_summary");
    expect(definitions).toHaveLength(1);
    expect(definitions[0]).toMatchObject({ qualifiedName: "sn0_wallet_coldkey_summary", subnetUid: 0 });
    expect(definitions[0].inputSchema).toMatchObject({ required: ["coldkey"], additionalProperties: false });
    expect(Object.keys(handlers)).toEqual(["sn0_wallet_coldkey_summary"]);
  });
});

describe("summarizeColdkeyWallet", () => {
  it("aggregates free TAO, per-subnet stake rows, total, and hotkey count", () => {
    expect(summarizeColdkeyWallet({ coldkey: COLDKEY, freeTao: 12.5, stakes: stakes() })).toEqual({
      coldkey: COLDKEY,
      freeTao: 12.5,
      stakedTao: 75,
      totalTao: 87.5,
      hotkeyCount: 2,
      subnetCount: 2,
      empty: false,
      subnets: [
        { netuid: 1, stakeTao: 50, hotkeys: [HOTKEY_A, HOTKEY_B] },
        { netuid: 8, stakeTao: 25, hotkeys: [HOTKEY_A] },
      ],
    });
  });

  it("merges repeated stakes to the same hotkey on a subnet", () => {
    const summary = summarizeColdkeyWallet({
      coldkey: COLDKEY,
      freeTao: 0,
      stakes: [
        { netuid: 4, hotkey: HOTKEY_A, stakeTao: 1.5 },
        { netuid: 4, hotkey: HOTKEY_A, stakeTao: 2.5 },
      ],
    });
    expect(summary).toMatchObject({ stakedTao: 4, totalTao: 4, hotkeyCount: 1, subnetCount: 1, empty: false });
    expect(summary.subnets).toEqual([{ netuid: 4, stakeTao: 4, hotkeys: [HOTKEY_A] }]);
  });

  it("reports an empty portfolio for a coldkey without balance or stake", () => {
    expect(summarizeColdkeyWallet({ coldkey: COLDKEY, freeTao: 0, stakes: [] })).toEqual({
      coldkey: COLDKEY,
      freeTao: 0,
      stakedTao: 0,
      totalTao: 0,
      hotkeyCount: 0,
      subnetCount: 0,
      empty: true,
      subnets: [],
    });
  });

  it("treats zero-stake rows as empty", () => {
    const summary = summarizeColdkeyWallet({
      coldkey: COLDKEY,
      freeTao: 0,
      stakes: [{ netuid: 2, hotkey: HOTKEY_A, stakeTao: 0 }],
    });
    expect(summary).toMatchObject({ hotkeyCount: 0, subnetCount: 0, empty: true, subnets: [] });
  });

  it("is not empty with only free balance", () => {
    expect(summarizeColdkeyWallet({ coldkey: COLDKEY, freeTao: 3, stakes: [] })).toMatchObject({
      freeTao: 3,
      stakedTao: 0,
      totalTao: 3,
      empty: false,
    });
  });

  it("rounds TAO amounts to 9 decimals", () => {
    const summary = summarizeColdkeyWallet({
      coldkey: COLDKEY,
      freeTao: 0.1 + 0.2,
      stakes: [
        { netuid: 1, hotkey: HOTKEY_A, stakeTao: 0.1 },
        { netuid: 1, hotkey: HOTKEY_B, stakeTao: 0.2 },
      ],
    });
    expect(summary.freeTao).toBe(0.3);
    expect(summary.stakedTao).toBe(0.3);
    expect(summary.totalTao).toBe(0.6);
    expect(summary.subnets[0].stakeTao).toBe(0.3);
  });

  it("rejects negative or non-finite amounts and invalid netuids", () => {
    const row = (overrides: Partial<ColdkeyStake>): ColdkeyStake[] => [
      { netuid: 1, hotkey: HOTKEY_A, stakeTao: 1, ...overrides },
    ];
    const summarize = (freeTao: number, rows: ColdkeyStake[] = []) =>
      summarizeColdkeyWallet({ coldkey: COLDKEY, freeTao, stakes: rows });
    expect(() => summarize(-1)).toThrow("freeTao must be a finite non-negative");
    expect(() => summarize(Number.NaN)).toThrow(RangeError);
    expect(() => summarize(0, row({ stakeTao: -2 }))).toThrow("stakeTao on netuid 1");
    expect(() => summarize(0, row({ stakeTao: Infinity }))).toThrow("stakeTao on netuid 1");
    expect(() => summarize(0, row({ netuid: -1 }))).toThrow("netuid must be a non-negative integer");
    expect(() => summarize(0, row({ netuid: 1.5 }))).toThrow(RangeError);
  });

  it("is deterministic and does not mutate the holdings", () => {
    const rows = stakes();
    const before = JSON.stringify(rows);
    expect(summarizeColdkeyWallet({ coldkey: COLDKEY, freeTao: 1, stakes: rows })).toEqual(
      summarizeColdkeyWallet({ coldkey: COLDKEY, freeTao: 1, stakes: [...rows].reverse() }),
    );
    expect(JSON.stringify(rows)).toBe(before);
  });
});

describe("buildWalletColdkeySummaryTool handler", () => {
  it("summarises the requested coldkey from the reader", () => {
    const handler = setup().handlers[WALLET_COLDKEY_SUMMARY_TOOL];
    const result = handler({ coldkey: COLDKEY }) as WalletColdkeySummary;
    expect(result).toMatchObject({ coldkey: COLDKEY, freeTao: 12.5, totalTao: 87.5, hotkeyCount: 2, subnetCount: 2 });
  });

  it("returns an empty summary for a valid coldkey without holdings", () => {
    const handler = setup(makeReader(0, [])).handlers[WALLET_COLDKEY_SUMMARY_TOOL];
    expect(handler({ coldkey: COLDKEY })).toMatchObject({ totalTao: 0, hotkeyCount: 0, empty: true, subnets: [] });
  });

  it("serves the tool through handleMcpRequest", () => {
    const { definitions, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_wallet_coldkey_summary", arguments: { coldkey: COLDKEY } },
      },
      definitions,
      handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({ coldkey: COLDKEY, totalTao: 87.5, hotkeyCount: 2 });
  });

  it("rejects invalid arguments", () => {
    const handler = setup().handlers[WALLET_COLDKEY_SUMMARY_TOOL];
    expect(() => handler({})).toThrow(TypeError);
    expect(() => handler({ coldkey: 42 })).toThrow("coldkey must be an SS58 address string");
    expect(() => handler({ coldkey: "" })).toThrow("coldkey is not a valid SS58 address: address is empty");
    expect(() => handler({ coldkey: "5Grw0" })).toThrow("non-base58 characters");
    expect(() => handler({ coldkey: "5Grw" })).toThrow(RangeError);
    expect(() => handler({ coldkey: COLDKEY, verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses key material and signing arguments without reading balances", () => {
    let reads = 0;
    const reader = makeReader();
    const counting: WalletBalanceReader = {
      freeBalanceTao: (coldkey) => {
        reads += 1;
        return reader.freeBalanceTao(coldkey);
      },
      stakes: (coldkey) => {
        reads += 1;
        return reader.stakes(coldkey);
      },
    };
    const handler = setup(counting).handlers[WALLET_COLDKEY_SUMMARY_TOOL];
    for (const key of ["privateKey", "mnemonic", "seed", "secretKey", "sign", "signature", "submit", "transfer"]) {
      expect(() => handler({ coldkey: COLDKEY, [key]: "hunter2" })).toThrow(
        `refusing mutating/extrinsic call: "sn0_wallet_coldkey_summary" is read-only (argument "${key}")`,
      );
    }
    expect(reads).toBe(0);
  });

  it("honours the guard netuid allow-list, payload limit, and rate limit", () => {
    const denied = setup(makeReader(), { allowedNetuids: [1] }).handlers[WALLET_COLDKEY_SUMMARY_TOOL];
    expect(() => denied({ coldkey: COLDKEY })).toThrow("guard rejected call: netuid 0 is not in the allowed netuids");

    const tiny = setup(makeReader(), { maxPayloadBytes: 10 }).handlers[WALLET_COLDKEY_SUMMARY_TOOL];
    expect(() => tiny({ coldkey: COLDKEY })).toThrow("guard rejected call: payload of");

    const limited = setup(makeReader(), { maxCallsPerMinute: 1 }).handlers[WALLET_COLDKEY_SUMMARY_TOOL];
    limited({ coldkey: COLDKEY });
    expect(() => limited({ coldkey: COLDKEY })).toThrow("rate limit of 1 calls per minute exceeded");
  });

  it("reports handler failures as tool errors over MCP", () => {
    const { definitions, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_wallet_coldkey_summary", arguments: { coldkey: "not-an-address" } },
      },
      definitions,
      handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message:
        "Tool sn0_wallet_coldkey_summary failed: coldkey is not a valid SS58 address: address contains non-base58 characters",
    });
  });
});
