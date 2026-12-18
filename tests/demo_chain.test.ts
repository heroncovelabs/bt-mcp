import { describe, expect, it } from "vitest";
import {
  createDemoChainReader,
  DEMO_BLOCK_NUMBER,
  DEMO_NETUIDS,
  DEMO_SPEC_VERSION,
  DEMO_WALLETS,
} from "../src/demo_chain.js";
import { computeFinneyEpoch } from "../src/epoch_math.js";
import { CallGuard } from "../src/guard.js";
import { validateSs58Format } from "../src/ss58_validate.js";
import { buildReadOnlyToolHandlers } from "../src/tools.js";

function demoHandlers() {
  return buildReadOnlyToolHandlers({
    chain: createDemoChainReader(),
    guard: new CallGuard({ readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 }),
    now: () => 0,
  });
}

describe("createDemoChainReader chain status", () => {
  it("reports a fixed Finney head", () => {
    const status = createDemoChainReader().chainStatus();
    expect(status).toMatchObject({
      network: "finney",
      blockNumber: DEMO_BLOCK_NUMBER,
      specVersion: DEMO_SPEC_VERSION,
    });
    expect(status.blockHash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("is identical across readers and calls", () => {
    const a = createDemoChainReader();
    const b = createDemoChainReader();
    expect(a.chainStatus()).toEqual(b.chainStatus());
    expect(a.chainStatus()).toEqual(a.chainStatus());
  });

  it("returns a fresh copy so callers cannot alter the head", () => {
    const reader = createDemoChainReader();
    const status = reader.chainStatus();
    status.blockNumber = 0;
    expect(reader.chainStatus().blockNumber).toBe(DEMO_BLOCK_NUMBER);
  });
});

describe("createDemoChainReader subnets", () => {
  it("serves SN1, SN19, SN64 and SN76", () => {
    expect(DEMO_NETUIDS).toEqual([1, 19, 64, 76]);
  });

  it("uses the Finney default tempo for every demo subnet", () => {
    const reader = createDemoChainReader();
    for (const netuid of DEMO_NETUIDS) {
      expect(reader.subnetTempo(netuid)).toBe(360);
    }
  });

  it("reports unknown subnets as missing", () => {
    const reader = createDemoChainReader();
    for (const netuid of [0, 2, 65_535, -1, 1.5]) {
      expect(reader.subnetTempo(netuid)).toBeUndefined();
      expect(reader.metagraph(netuid)).toBeUndefined();
    }
  });
});

describe("createDemoChainReader metagraphs", () => {
  it("builds realistic neuron sets", () => {
    const reader = createDemoChainReader();
    const expectedSizes: Record<number, [number, number]> = { 1: [256, 64], 19: [256, 64], 64: [256, 64], 76: [128, 32] };
    for (const netuid of DEMO_NETUIDS) {
      const neurons = reader.metagraph(netuid)!;
      const [count, validators] = expectedSizes[netuid];
      expect(neurons).toHaveLength(count);
      expect(neurons.map((n) => n.uid)).toEqual([...Array(count).keys()]);
      expect(neurons.filter((n) => n.validatorPermit)).toHaveLength(validators);
      expect(new Set(neurons.map((n) => n.hotkey)).size).toBe(count);
      for (const n of neurons) {
        expect(validateSs58Format(n.hotkey).valid).toBe(true);
        expect(n.stakeRao).toBeGreaterThanOrEqual(0n);
        expect(n.incentive).toBeGreaterThanOrEqual(0);
        expect(n.incentive).toBeLessThanOrEqual(1);
      }
    }
  });

  it("gives miners the incentive, summing to roughly one", () => {
    const neurons = createDemoChainReader().metagraph(1)!;
    const validators = neurons.filter((n) => n.validatorPermit);
    expect(validators.every((n) => n.incentive === 0)).toBe(true);
    const total = neurons.reduce((sum, n) => sum + n.incentive, 0);
    expect(total).toBeCloseTo(1, 3);
  });

  it("stakes validators above every miner", () => {
    const neurons = createDemoChainReader().metagraph(19)!;
    const minValidatorStake = neurons.filter((n) => n.validatorPermit).reduce((min, n) => (n.stakeRao < min ? n.stakeRao : min), neurons[0].stakeRao);
    expect(neurons.filter((n) => !n.validatorPermit).every((n) => n.stakeRao < minValidatorStake)).toBe(true);
  });

  it("marks most but not all neurons active", () => {
    const neurons = createDemoChainReader().metagraph(64)!;
    const active = neurons.filter((n) => n.active).length;
    expect(active).toBeGreaterThan(neurons.length * 0.85);
    expect(active).toBeLessThan(neurons.length);
  });

  it("differs between subnets", () => {
    const reader = createDemoChainReader();
    expect(reader.metagraph(1)![0].hotkey).not.toBe(reader.metagraph(76)![0].hotkey);
  });

  it("is identical across readers", () => {
    const a = createDemoChainReader();
    const b = createDemoChainReader();
    for (const netuid of DEMO_NETUIDS) {
      expect(a.metagraph(netuid)).toEqual(b.metagraph(netuid));
    }
  });

  it("is frozen against mutation", () => {
    const neurons = createDemoChainReader().metagraph(1)!;
    expect(Object.isFrozen(neurons)).toBe(true);
    expect(Object.isFrozen(neurons[0])).toBe(true);
  });
});

describe("createDemoChainReader balances", () => {
  it("returns fixed balances for the demo wallets", () => {
    const reader = createDemoChainReader();
    expect(reader.freeBalanceRao(DEMO_WALLETS.alice.address)).toBe(1_250_500_000_000n);
    expect(reader.freeBalanceRao(DEMO_WALLETS.bob.address)).toBe(42_123_456_789n);
    expect(reader.freeBalanceRao(DEMO_WALLETS.charlie.address)).toBe(7_654_321n);
  });

  it("uses well-formed SS58 addresses", () => {
    for (const wallet of Object.values(DEMO_WALLETS)) {
      expect(validateSs58Format(wallet.address).valid).toBe(true);
    }
  });

  it("returns zero for unknown or malformed addresses", () => {
    const reader = createDemoChainReader();
    expect(reader.freeBalanceRao("5" + "D".repeat(47))).toBe(0n);
    expect(reader.freeBalanceRao("")).toBe(0n);
    expect(reader.freeBalanceRao(DEMO_WALLETS.alice.address.toLowerCase())).toBe(0n);
  });
});

describe("createDemoChainReader with read-only tools", () => {
  it("serves chain status end to end", () => {
    expect(demoHandlers().sn0_finney_chain_status({})).toEqual(createDemoChainReader().chainStatus());
  });

  it("computes epoch windows consistent with epoch math", () => {
    const handlers = demoHandlers();
    for (const netuid of DEMO_NETUIDS) {
      const epoch = computeFinneyEpoch(DEMO_BLOCK_NUMBER, netuid, 360);
      expect(handlers.sn0_subnet_epoch_window({ netuid })).toEqual({
        netuid,
        tempo: 360,
        currentBlock: DEMO_BLOCK_NUMBER,
        blocksUntilNextEpoch: epoch.blocksUntilNextEpoch,
        nextEpochBlock: epoch.nextEpochBlock,
        lastEpochBlock: epoch.nextEpochBlock - 361,
      });
    }
  });

  it("rejects epoch windows for subnets outside the demo set", () => {
    expect(() => demoHandlers().sn0_subnet_epoch_window({ netuid: 2 })).toThrow("subnet 2 does not exist");
  });

  it("summarises metagraphs with top miners by incentive", () => {
    const summary = demoHandlers().sn0_subnet_metagraph_summary({ netuid: 76, limit: 5 }) as {
      neuronCount: number;
      validatorCount: number;
      totalStakeTao: string;
      topByIncentive: { incentive: number; validatorPermit: boolean }[];
    };
    expect(summary).toMatchObject({ neuronCount: 128, validatorCount: 32 });
    expect(summary.totalStakeTao).toMatch(/^\d+\.\d{9}$/);
    expect(summary.topByIncentive).toHaveLength(5);
    expect(summary.topByIncentive.every((n) => !n.validatorPermit && n.incentive > 0)).toBe(true);
    const incentives = summary.topByIncentive.map((n) => n.incentive);
    expect(incentives).toEqual([...incentives].sort((a, b) => b - a));
  });

  it("reports wallet balances in TAO", () => {
    expect(demoHandlers().sn0_wallet_balance_readonly({ address: DEMO_WALLETS.bob.address })).toEqual({
      address: DEMO_WALLETS.bob.address,
      block: DEMO_BLOCK_NUMBER,
      freeRao: "42123456789",
      freeTao: "42.123456789",
    });
  });

  it("still refuses mutating arguments", () => {
    expect(() =>
      demoHandlers().sn0_wallet_balance_readonly({ address: DEMO_WALLETS.alice.address, sign: true }),
    ).toThrow("refusing mutating/extrinsic call");
  });
});
