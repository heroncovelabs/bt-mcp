import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR, METHOD_NOT_FOUND } from "../src/rpc.js";
import {
  buildReadOnlyToolHandlers,
  formatTao,
  HUB_NETUID,
  listToolDefinitions,
  type ChainReader,
  type NeuronInfo,
} from "../src/tools.js";

const ADDRESS = "5" + "C".repeat(47);
const UNKNOWN_ADDRESS = "5" + "D".repeat(47);

const neurons: NeuronInfo[] = [
  { uid: 0, hotkey: "hk0", stakeRao: 5_000_000_000n, incentive: 0.1, validatorPermit: true, active: true },
  { uid: 1, hotkey: "hk1", stakeRao: 1_500_000_000n, incentive: 0.4, validatorPermit: false, active: true },
  { uid: 2, hotkey: "hk2", stakeRao: 0n, incentive: 0.4, validatorPermit: false, active: false },
  { uid: 3, hotkey: "hk3", stakeRao: 250n, incentive: 0.1, validatorPermit: true, active: true },
];

function makeChain(blockNumber = 1000): ChainReader {
  const tempos = new Map([[1, 360], [7, 0]]);
  const metagraphs = new Map<number, readonly NeuronInfo[]>([[1, neurons], [2, []]]);
  return {
    chainStatus: () => ({ network: "finney", blockNumber, blockHash: "0xabc", specVersion: 245 }),
    subnetTempo: (netuid) => tempos.get(netuid),
    metagraph: (netuid) => metagraphs.get(netuid),
    freeBalanceRao: (address) => (address === ADDRESS ? 12_345_678_901n : 0n),
  };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(options: { blockNumber?: number; policy?: Partial<GuardPolicy> } = {}) {
  let clock = 0;
  const handlers = buildReadOnlyToolHandlers({
    chain: makeChain(options.blockNumber),
    guard: new CallGuard({ ...openPolicy, ...options.policy }),
    now: () => clock,
  });
  return {
    handlers,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("listToolDefinitions", () => {
  it("registers exactly the four read-only tools under the hub netuid, sorted", () => {
    const defs = listToolDefinitions();
    expect(defs.map((d) => d.qualifiedName)).toEqual([
      "sn0_finney_chain_status",
      "sn0_subnet_epoch_window",
      "sn0_subnet_metagraph_summary",
      "sn0_wallet_balance_readonly",
    ]);
    expect(defs.every((d) => d.subnetUid === HUB_NETUID)).toBe(true);
  });

  it("uses closed object schemas with required arguments", () => {
    const byName = Object.fromEntries(listToolDefinitions().map((d) => [d.name, d.inputSchema]));
    for (const schema of Object.values(byName)) {
      expect(schema).toMatchObject({ type: "object", additionalProperties: false });
    }
    expect(byName.finney_chain_status.required).toEqual([]);
    expect(byName.subnet_epoch_window.required).toEqual(["netuid"]);
    expect(byName.subnet_metagraph_summary.required).toEqual(["netuid"]);
    expect(byName.wallet_balance_readonly.required).toEqual(["address"]);
  });

  it("is deterministic across calls", () => {
    expect(listToolDefinitions()).toEqual(listToolDefinitions());
  });

  it("exposes a handler for every listed tool and nothing else", () => {
    const { handlers } = setup();
    expect(Object.keys(handlers).sort()).toEqual(listToolDefinitions().map((d) => d.qualifiedName));
  });
});

describe("finney_chain_status", () => {
  it("returns the head block snapshot", () => {
    const { handlers } = setup();
    expect(handlers.sn0_finney_chain_status({})).toEqual({
      network: "finney",
      blockNumber: 1000,
      blockHash: "0xabc",
      specVersion: 245,
    });
  });

  it("rejects unexpected arguments", () => {
    const { handlers } = setup();
    expect(() => handlers.sn0_finney_chain_status({ verbose: true })).toThrow('unknown argument "verbose"');
  });
});

describe("subnet_epoch_window", () => {
  it("computes the window using subtensor epoch timing", () => {
    const { handlers } = setup();
    expect(handlers.sn0_subnet_epoch_window({ netuid: 1 })).toEqual({
      netuid: 1,
      tempo: 360,
      currentBlock: 1000,
      blocksUntilNextEpoch: 80,
      nextEpochBlock: 1080,
      lastEpochBlock: 719,
    });
  });

  it("reports zero blocks remaining on an epoch block", () => {
    const { handlers } = setup({ blockNumber: 1080 });
    expect(handlers.sn0_subnet_epoch_window({ netuid: 1 })).toMatchObject({
      blocksUntilNextEpoch: 0,
      nextEpochBlock: 1080,
      lastEpochBlock: 719,
    });
  });

  it("reports no previous epoch before the first one", () => {
    const { handlers } = setup({ blockNumber: 10 });
    expect(handlers.sn0_subnet_epoch_window({ netuid: 1 })).toMatchObject({
      blocksUntilNextEpoch: 348,
      nextEpochBlock: 358,
      lastEpochBlock: null,
    });
  });

  it("reports null epoch blocks when tempo is zero", () => {
    const { handlers } = setup();
    expect(handlers.sn0_subnet_epoch_window({ netuid: 7 })).toEqual({
      netuid: 7,
      tempo: 0,
      currentBlock: 1000,
      blocksUntilNextEpoch: null,
      nextEpochBlock: null,
      lastEpochBlock: null,
    });
  });

  it("rejects unknown subnets and invalid netuids", () => {
    const { handlers } = setup();
    expect(() => handlers.sn0_subnet_epoch_window({ netuid: 99 })).toThrow("subnet 99 does not exist");
    for (const netuid of [-1, 1.5, 65_536, "1", undefined]) {
      expect(() => handlers.sn0_subnet_epoch_window({ netuid })).toThrow(RangeError);
    }
  });
});

describe("subnet_metagraph_summary", () => {
  it("summarises counts, stake, and top neurons by incentive then uid", () => {
    const { handlers } = setup();
    expect(handlers.sn0_subnet_metagraph_summary({ netuid: 1, limit: 3 })).toEqual({
      netuid: 1,
      block: 1000,
      neuronCount: 4,
      activeCount: 3,
      validatorCount: 2,
      totalStakeRao: "6500000250",
      totalStakeTao: "6.500000250",
      topByIncentive: [
        { uid: 1, hotkey: "hk1", incentive: 0.4, stakeRao: "1500000000", validatorPermit: false },
        { uid: 2, hotkey: "hk2", incentive: 0.4, stakeRao: "0", validatorPermit: false },
        { uid: 0, hotkey: "hk0", incentive: 0.1, stakeRao: "5000000000", validatorPermit: true },
      ],
    });
  });

  it("defaults the limit and does not mutate the reader's neurons", () => {
    const { handlers } = setup();
    const before = neurons.map((n) => n.uid);
    const summary = handlers.sn0_subnet_metagraph_summary({ netuid: 1 }) as { topByIncentive: unknown[] };
    expect(summary.topByIncentive).toHaveLength(4);
    expect(neurons.map((n) => n.uid)).toEqual(before);
  });

  it("handles an empty metagraph", () => {
    const { handlers } = setup();
    expect(handlers.sn0_subnet_metagraph_summary({ netuid: 2 })).toMatchObject({
      neuronCount: 0,
      totalStakeRao: "0",
      totalStakeTao: "0.000000000",
      topByIncentive: [],
    });
  });

  it("rejects invalid limits and unknown subnets", () => {
    const { handlers } = setup();
    for (const limit of [0, 257, 2.5, "3"]) {
      expect(() => handlers.sn0_subnet_metagraph_summary({ netuid: 1, limit })).toThrow(RangeError);
    }
    expect(() => handlers.sn0_subnet_metagraph_summary({ netuid: 5 })).toThrow("subnet 5 does not exist");
  });
});

describe("wallet_balance_readonly", () => {
  it("returns the free balance in rao and TAO", () => {
    const { handlers } = setup();
    expect(handlers.sn0_wallet_balance_readonly({ address: ADDRESS })).toEqual({
      address: ADDRESS,
      block: 1000,
      freeRao: "12345678901",
      freeTao: "12.345678901",
    });
    expect(handlers.sn0_wallet_balance_readonly({ address: UNKNOWN_ADDRESS })).toMatchObject({
      freeRao: "0",
      freeTao: "0.000000000",
    });
  });

  it("rejects malformed addresses", () => {
    const { handlers } = setup();
    for (const address of ["", "5abc", "0" + "C".repeat(47), "5" + "C".repeat(49), 42]) {
      expect(() => handlers.sn0_wallet_balance_readonly({ address })).toThrow(TypeError);
    }
  });
});

describe("read-only enforcement", () => {
  it("refuses extrinsic-style arguments on every tool", () => {
    const { handlers } = setup();
    for (const [name, handler] of Object.entries(handlers)) {
      for (const key of ["extrinsic", "signer", "submit", "mnemonic"]) {
        expect(() => handler({ [key]: "hunter2" })).toThrow(
          `refusing mutating/extrinsic call: "${name}" is read-only (argument "${key}")`,
        );
      }
    }
  });

  it("has no handlers for mutating chain calls", () => {
    const { handlers } = setup();
    const tools = listToolDefinitions();
    for (const name of ["sn0_add_stake", "sn0_transfer", "sn0_set_weights"]) {
      const response = handleMcpRequest(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } },
        tools,
        handlers,
      );
      expect(response.error?.code).toBe(METHOD_NOT_FOUND);
    }
  });
});

describe("guard integration", () => {
  it("enforces the netuid allow-list using the tool's netuid", () => {
    const { handlers } = setup({ policy: { allowedNetuids: [0] } });
    expect(handlers.sn0_finney_chain_status({})).toMatchObject({ network: "finney" });
    expect(() => handlers.sn0_subnet_epoch_window({ netuid: 1 })).toThrow(
      "guard rejected call: netuid 1 is not in the allowed netuids",
    );
  });

  it("enforces the payload limit", () => {
    const { handlers } = setup({ policy: { maxPayloadBytes: 10 } });
    expect(() => handlers.sn0_wallet_balance_readonly({ address: ADDRESS })).toThrow(
      "guard rejected call: payload of",
    );
  });

  it("enforces the rate limit using the injected clock", () => {
    const { handlers, advance } = setup({ policy: { maxCallsPerMinute: 2 } });
    handlers.sn0_finney_chain_status({});
    handlers.sn0_finney_chain_status({});
    expect(() => handlers.sn0_finney_chain_status({})).toThrow("rate limit of 2 calls per minute exceeded");
    advance(60_000);
    expect(handlers.sn0_finney_chain_status({})).toMatchObject({ blockNumber: 1000 });
  });

  it("does not consume rate budget for refused calls", () => {
    const { handlers } = setup({ policy: { maxCallsPerMinute: 1 } });
    expect(() => handlers.sn0_finney_chain_status({ extrinsic: "0x00" })).toThrow("refusing");
    expect(handlers.sn0_finney_chain_status({})).toMatchObject({ blockNumber: 1000 });
  });
});

describe("MCP routing", () => {
  it("serves tools/list and tools/call with deterministic JSON text", () => {
    const { handlers } = setup();
    const tools = listToolDefinitions();
    const list = handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, tools, handlers);
    expect((list.result as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual(
      tools.map((t) => t.qualifiedName),
    );

    const request = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "sn0_subnet_epoch_window", arguments: { netuid: 1 } },
    };
    const expected = {
      jsonrpc: "2.0",
      id: 2,
      result: {
        content: [
          {
            type: "text",
            text: '{"netuid":1,"tempo":360,"currentBlock":1000,"blocksUntilNextEpoch":80,"nextEpochBlock":1080,"lastEpochBlock":719}',
          },
        ],
      },
    };
    expect(handleMcpRequest(request, tools, handlers)).toEqual(expected);
    expect(handleMcpRequest(request, tools, handlers)).toEqual(expected);
  });

  it("reports refusals as tool errors", () => {
    const { handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "sn0_wallet_balance_readonly", arguments: { address: ADDRESS, submit: true } },
      },
      listToolDefinitions(),
      handlers,
    );
    expect(response.error?.code).toBe(INTERNAL_ERROR);
    expect(response.error?.message).toContain("refusing mutating/extrinsic call");
  });
});

describe("formatTao", () => {
  it("formats rao with nine fixed decimals", () => {
    expect(formatTao(0n)).toBe("0.000000000");
    expect(formatTao(1n)).toBe("0.000000001");
    expect(formatTao(1_000_000_000n)).toBe("1.000000000");
    expect(formatTao(-1_500_000_000n)).toBe("-1.500000000");
  });
});
