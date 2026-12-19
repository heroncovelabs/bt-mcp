import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildColdkeyPortfolioTool,
  COLDKEY_PORTFOLIO_TOOL,
  summarizeColdkeyPortfolio,
  type AlphaStakePosition,
  type ColdkeyPortfolioSummary,
  type ColdkeyReader,
} from "../src/sn0_coldkey_portfolio_tool.js";

const BLOCK = 4_200_000;
/** Public well-known development addresses (Alice, Bob), not secrets. */
const COLDKEY = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const HOTKEY_A = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const HOTKEY_B = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";

function positions(): AlphaStakePosition[] {
  return [
    { netuid: 8, hotkey: HOTKEY_A, alpha: 100, alphaPriceTao: 0.25 },
    { netuid: 1, hotkey: HOTKEY_B, alpha: 30, alphaPriceTao: 1 },
    { netuid: 1, hotkey: HOTKEY_A, alpha: 20, alphaPriceTao: 1 },
    { netuid: 3, hotkey: HOTKEY_A, alpha: 0, alphaPriceTao: 2 },
  ];
}

function makeReader(free = 12.5, stakes = positions(), block = BLOCK): ColdkeyReader {
  return {
    currentBlock: () => block,
    freeBalanceTao: (coldkey) => (coldkey === COLDKEY ? free : 0),
    stakePositions: (coldkey) => (coldkey === COLDKEY ? stakes : []),
  };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(reader = makeReader(), policy: Partial<GuardPolicy> = {}) {
  return buildColdkeyPortfolioTool({
    reader,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
}

describe("coldkey portfolio tool definition", () => {
  it("registers sn0_coldkey_portfolio under the hub netuid", () => {
    const { definitions, handlers } = setup();
    expect(COLDKEY_PORTFOLIO_TOOL).toBe("sn0_coldkey_portfolio");
    expect(definitions).toHaveLength(1);
    expect(definitions[0]).toMatchObject({ qualifiedName: "sn0_coldkey_portfolio", subnetUid: 0 });
    expect(definitions[0].inputSchema).toMatchObject({ required: ["coldkey"], additionalProperties: false });
    expect(Object.keys(handlers)).toEqual(["sn0_coldkey_portfolio"]);
  });
});

describe("summarizeColdkeyPortfolio", () => {
  it("aggregates free balance, per-subnet stake, and concentration", () => {
    expect(summarizeColdkeyPortfolio(COLDKEY, BLOCK, 12.5, positions())).toEqual({
      coldkey: COLDKEY,
      block: BLOCK,
      freeTao: 12.5,
      stakedTao: 75,
      totalTao: 87.5,
      subnetCount: 2,
      largestNetuid: 1,
      herfindahlIndex: 0.555556,
      subnets: [
        { netuid: 1, alpha: 50, taoValue: 50, hotkeys: [HOTKEY_A, HOTKEY_B], weight: 0.666667 },
        { netuid: 8, alpha: 100, taoValue: 25, hotkeys: [HOTKEY_A], weight: 0.333333 },
      ],
    });
  });

  it("returns an empty stake summary for a coldkey with only free balance", () => {
    expect(summarizeColdkeyPortfolio(COLDKEY, BLOCK, 3, [])).toEqual({
      coldkey: COLDKEY,
      block: BLOCK,
      freeTao: 3,
      stakedTao: 0,
      totalTao: 3,
      subnetCount: 0,
      largestNetuid: null,
      herfindahlIndex: 0,
      subnets: [],
    });
  });

  it("reports full concentration for a single subnet", () => {
    const summary = summarizeColdkeyPortfolio(COLDKEY, BLOCK, 0, [
      { netuid: 5, hotkey: HOTKEY_A, alpha: 4, alphaPriceTao: 0.5 },
    ]);
    expect(summary).toMatchObject({ stakedTao: 2, totalTao: 2, largestNetuid: 5, herfindahlIndex: 1 });
    expect(summary.subnets[0].weight).toBe(1);
  });

  it("breaks ties for the largest subnet by lowest netuid", () => {
    const summary = summarizeColdkeyPortfolio(COLDKEY, BLOCK, 0, [
      { netuid: 9, hotkey: HOTKEY_A, alpha: 10, alphaPriceTao: 1 },
      { netuid: 4, hotkey: HOTKEY_A, alpha: 20, alphaPriceTao: 0.5 },
    ]);
    expect(summary.largestNetuid).toBe(4);
    expect(summary.herfindahlIndex).toBe(0.5);
  });

  it("keeps zero-priced alpha but gives it no weight", () => {
    const summary = summarizeColdkeyPortfolio(COLDKEY, BLOCK, 1, [
      { netuid: 2, hotkey: HOTKEY_A, alpha: 10, alphaPriceTao: 0 },
    ]);
    expect(summary).toMatchObject({ stakedTao: 0, totalTao: 1, subnetCount: 1, largestNetuid: null, herfindahlIndex: 0 });
    expect(summary.subnets).toEqual([{ netuid: 2, alpha: 10, taoValue: 0, hotkeys: [HOTKEY_A], weight: 0 }]);
  });

  it("rounds TAO amounts to 9 decimals", () => {
    const summary = summarizeColdkeyPortfolio(COLDKEY, BLOCK, 0.1 + 0.2, [
      { netuid: 1, hotkey: HOTKEY_A, alpha: 0.1, alphaPriceTao: 3 },
    ]);
    expect(summary.freeTao).toBe(0.3);
    expect(summary.stakedTao).toBe(0.3);
    expect(summary.totalTao).toBe(0.6);
  });

  it("rejects negative or non-finite amounts", () => {
    const stake = (overrides: Partial<AlphaStakePosition>): AlphaStakePosition[] => [
      { netuid: 1, hotkey: HOTKEY_A, alpha: 1, alphaPriceTao: 1, ...overrides },
    ];
    expect(() => summarizeColdkeyPortfolio(COLDKEY, BLOCK, -1, [])).toThrow("freeTao must be a finite non-negative");
    expect(() => summarizeColdkeyPortfolio(COLDKEY, BLOCK, Number.NaN, [])).toThrow(RangeError);
    expect(() => summarizeColdkeyPortfolio(COLDKEY, BLOCK, 0, stake({ alpha: -2 }))).toThrow("alpha on netuid 1");
    expect(() => summarizeColdkeyPortfolio(COLDKEY, BLOCK, 0, stake({ alphaPriceTao: Infinity }))).toThrow(
      "alphaPriceTao on netuid 1",
    );
  });

  it("is deterministic and does not mutate the positions", () => {
    const stakes = positions();
    const before = JSON.stringify(stakes);
    const reversed = [...stakes].reverse();
    expect(summarizeColdkeyPortfolio(COLDKEY, BLOCK, 1, stakes)).toEqual(
      summarizeColdkeyPortfolio(COLDKEY, BLOCK, 1, reversed),
    );
    expect(JSON.stringify(stakes)).toBe(before);
  });
});

describe("buildColdkeyPortfolioTool handler", () => {
  it("summarises the requested coldkey from the reader", () => {
    const handler = setup().handlers[COLDKEY_PORTFOLIO_TOOL];
    const result = handler({ coldkey: COLDKEY }) as ColdkeyPortfolioSummary;
    expect(result).toMatchObject({ coldkey: COLDKEY, block: BLOCK, freeTao: 12.5, stakedTao: 75, subnetCount: 2 });
  });

  it("returns an empty portfolio for a valid coldkey without holdings", () => {
    const handler = setup(makeReader(0, [])).handlers[COLDKEY_PORTFOLIO_TOOL];
    expect(handler({ coldkey: COLDKEY })).toMatchObject({ totalTao: 0, subnetCount: 0, largestNetuid: null });
  });

  it("serves the tool through handleMcpRequest", () => {
    const { definitions, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_coldkey_portfolio", arguments: { coldkey: COLDKEY } },
      },
      definitions,
      handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({ coldkey: COLDKEY, largestNetuid: 1, totalTao: 87.5 });
  });

  it("rejects invalid arguments", () => {
    const handler = setup().handlers[COLDKEY_PORTFOLIO_TOOL];
    expect(() => handler({})).toThrow(TypeError);
    expect(() => handler({ coldkey: 42 })).toThrow("coldkey must be an SS58 address string");
    expect(() => handler({ coldkey: "" })).toThrow("coldkey is not a valid SS58 address: address is empty");
    expect(() => handler({ coldkey: "5Grw0" })).toThrow("non-base58 characters");
    expect(() => handler({ coldkey: "5Grw" })).toThrow(RangeError);
    expect(() => handler({ coldkey: COLDKEY, verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses key material and signing arguments without reading chain state", () => {
    let reads = 0;
    const reader = makeReader();
    const counting: ColdkeyReader = {
      ...reader,
      freeBalanceTao: (coldkey) => {
        reads += 1;
        return reader.freeBalanceTao(coldkey);
      },
    };
    const handler = setup(counting).handlers[COLDKEY_PORTFOLIO_TOOL];
    for (const key of ["privateKey", "mnemonic", "seed", "secretKey", "sign", "signature", "payload", "transfer"]) {
      expect(() => handler({ coldkey: COLDKEY, [key]: "hunter2" })).toThrow(
        `refusing mutating/extrinsic call: "sn0_coldkey_portfolio" is read-only (argument "${key}")`,
      );
    }
    expect(reads).toBe(0);
  });

  it("honours the guard netuid allow-list, payload limit, and rate limit", () => {
    const denied = setup(makeReader(), { allowedNetuids: [1] }).handlers[COLDKEY_PORTFOLIO_TOOL];
    expect(() => denied({ coldkey: COLDKEY })).toThrow("guard rejected call: netuid 0 is not in the allowed netuids");

    const tiny = setup(makeReader(), { maxPayloadBytes: 10 }).handlers[COLDKEY_PORTFOLIO_TOOL];
    expect(() => tiny({ coldkey: COLDKEY })).toThrow("guard rejected call: payload of");

    const limited = setup(makeReader(), { maxCallsPerMinute: 1 }).handlers[COLDKEY_PORTFOLIO_TOOL];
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
        params: { name: "sn0_coldkey_portfolio", arguments: { coldkey: "not-an-address" } },
      },
      definitions,
      handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message:
        "Tool sn0_coldkey_portfolio failed: coldkey is not a valid SS58 address: address contains non-base58 characters",
    });
  });
});
