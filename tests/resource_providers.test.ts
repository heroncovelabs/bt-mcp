import { describe, expect, it } from "vitest";
import {
  FINNEY_STATUS_URI,
  listResources,
  listResourceTemplates,
  readResource,
  resolveResourceUri,
} from "../src/resource_providers.js";
import type { ChainReader, NeuronInfo } from "../src/tools.js";

const BLOCK_HASH = `0x${"ab".repeat(32)}`;

function neuron(uid: number, overrides: Partial<NeuronInfo> = {}): NeuronInfo {
  return {
    uid,
    hotkey: `hotkey-${uid}`,
    stakeRao: 1_000_000_000n,
    incentive: 0,
    validatorPermit: false,
    active: true,
    ...overrides,
  };
}

function fakeChain(blockNumber = 1000): ChainReader {
  const tempos: Record<number, number> = { 1: 99, 3: 0 };
  const metagraphs: Record<number, NeuronInfo[]> = {
    1: [
      neuron(2, { stakeRao: 500_000_000n, incentive: 0.25, active: false }),
      neuron(0, { stakeRao: 2_000_000_000n, incentive: 0.5, validatorPermit: true }),
      neuron(1, { stakeRao: 1n, incentive: 0.25 }),
    ],
    3: [],
  };
  return {
    chainStatus: () => ({ network: "finney", blockNumber, blockHash: BLOCK_HASH, specVersion: 245 }),
    subnetTempo: (netuid) => tempos[netuid],
    metagraph: (netuid) => metagraphs[netuid],
    freeBalanceRao: () => 0n,
  };
}

function readJson(chain: ChainReader, uri: string): unknown {
  const { contents } = readResource(chain, uri);
  expect(contents).toHaveLength(1);
  expect(contents[0].uri).toBe(uri);
  expect(contents[0].mimeType).toBe("application/json");
  return JSON.parse(contents[0].text);
}

describe("resolveResourceUri", () => {
  it("resolves the status and subnet URIs", () => {
    expect(resolveResourceUri("bittensor://finney/status")).toEqual({ kind: "status" });
    expect(resolveResourceUri("bittensor://subnet/0/epoch")).toEqual({ kind: "epoch", netuid: 0 });
    expect(resolveResourceUri("bittensor://subnet/65535/metagraph")).toEqual({
      kind: "metagraph",
      netuid: 65535,
    });
  });

  it.each([
    "",
    "bittensor://finney/status/",
    "bittensor://finney/status?x=1",
    "BITTENSOR://finney/status",
    "https://subnet/1/epoch",
    "bittensor://subnet/1",
    "bittensor://subnet/1/epoch/",
    "bittensor://subnet/1/epoch#top",
    "bittensor://subnet/1/neurons",
    "bittensor://subnet/01/epoch",
    "bittensor://subnet/-1/epoch",
    "bittensor://subnet/1.5/epoch",
    "bittensor://subnet/%31/epoch",
    "bittensor://subnet/../epoch",
    "bittensor://finney/subnet/1/epoch",
  ])("rejects malformed or unknown URI %j", (uri) => {
    expect(() => resolveResourceUri(uri)).toThrow(TypeError);
  });

  it("rejects netuids outside the u16 range", () => {
    expect(() => resolveResourceUri("bittensor://subnet/65536/epoch")).toThrow(RangeError);
    expect(() => resolveResourceUri("bittensor://subnet/99999999999999999999/metagraph")).toThrow(
      RangeError,
    );
  });

  it("rejects non-string URIs", () => {
    expect(() => resolveResourceUri(42 as unknown as string)).toThrow(TypeError);
  });
});

describe("listResources", () => {
  it("lists only the chain status by default", () => {
    expect(listResources()).toEqual([
      {
        uri: FINNEY_STATUS_URI,
        name: "finney_status",
        description: expect.any(String),
        mimeType: "application/json",
      },
    ]);
  });

  it("lists epoch and metagraph resources per netuid, sorted and deduplicated", () => {
    expect(listResources([7, 1, 7]).map((r) => r.uri)).toEqual([
      "bittensor://finney/status",
      "bittensor://subnet/1/epoch",
      "bittensor://subnet/1/metagraph",
      "bittensor://subnet/7/epoch",
      "bittensor://subnet/7/metagraph",
    ]);
  });

  it("lists URIs that resolve back to their resources", () => {
    for (const resource of listResources([0, 65535])) {
      expect(() => resolveResourceUri(resource.uri)).not.toThrow();
    }
  });

  it("rejects invalid netuids", () => {
    expect(() => listResources([-1])).toThrow(RangeError);
    expect(() => listResources([65536])).toThrow(RangeError);
    expect(() => listResources([1.5])).toThrow(RangeError);
  });
});

describe("listResourceTemplates", () => {
  it("lists the subnet URI templates", () => {
    expect(listResourceTemplates().map((t) => t.uriTemplate)).toEqual([
      "bittensor://subnet/{netuid}/epoch",
      "bittensor://subnet/{netuid}/metagraph",
    ]);
  });

  it("returns fresh copies", () => {
    listResourceTemplates()[0].name = "mutated";
    expect(listResourceTemplates()[0].name).toBe("subnet_epoch");
  });
});

describe("readResource", () => {
  it("reads the Finney chain status", () => {
    expect(readJson(fakeChain(), FINNEY_STATUS_URI)).toEqual({
      network: "finney",
      blockNumber: 1000,
      blockHash: BLOCK_HASH,
      specVersion: 245,
    });
  });

  it("reads subnet epoch timing", () => {
    expect(readJson(fakeChain(), "bittensor://subnet/1/epoch")).toEqual({
      block: 1000,
      netuid: 1,
      tempo: 99,
      epochIndex: 10,
      blocksSinceLastEpoch: 3,
      blocksUntilNextEpoch: 97,
      lastEpochBlock: 997,
      nextEpochBlock: 1097,
    });
  });

  it("reports zero blocks to go on an epoch block", () => {
    expect(readJson(fakeChain(997), "bittensor://subnet/1/epoch")).toMatchObject({
      blocksSinceLastEpoch: 0,
      blocksUntilNextEpoch: 0,
      lastEpochBlock: 997,
      nextEpochBlock: 997,
    });
  });

  it("reports null epoch fields when tempo is zero", () => {
    expect(readJson(fakeChain(), "bittensor://subnet/3/epoch")).toEqual({
      netuid: 3,
      tempo: 0,
      block: 1000,
      epochIndex: null,
      blocksSinceLastEpoch: null,
      blocksUntilNextEpoch: null,
      lastEpochBlock: null,
      nextEpochBlock: null,
    });
  });

  it("reads a subnet metagraph with neurons sorted by uid", () => {
    expect(readJson(fakeChain(), "bittensor://subnet/1/metagraph")).toEqual({
      netuid: 1,
      block: 1000,
      neuronCount: 3,
      activeCount: 2,
      validatorCount: 1,
      totalStakeRao: "2500000001",
      totalStakeTao: "2.500000001",
      neurons: [
        { uid: 0, hotkey: "hotkey-0", stakeRao: "2000000000", incentive: 0.5, validatorPermit: true, active: true },
        { uid: 1, hotkey: "hotkey-1", stakeRao: "1", incentive: 0.25, validatorPermit: false, active: true },
        { uid: 2, hotkey: "hotkey-2", stakeRao: "500000000", incentive: 0.25, validatorPermit: false, active: false },
      ],
    });
  });

  it("reads an empty metagraph", () => {
    expect(readJson(fakeChain(), "bittensor://subnet/3/metagraph")).toMatchObject({
      neuronCount: 0,
      activeCount: 0,
      validatorCount: 0,
      totalStakeRao: "0",
      totalStakeTao: "0.000000000",
      neurons: [],
    });
  });

  it("serializes contents deterministically with sorted keys", () => {
    const first = readResource(fakeChain(), FINNEY_STATUS_URI);
    const second = readResource(fakeChain(), FINNEY_STATUS_URI);
    expect(first).toEqual(second);
    expect(first.contents[0].text).toBe(
      `{"blockHash":"${BLOCK_HASH}","blockNumber":1000,"network":"finney","specVersion":245}`,
    );
  });

  it("throws for subnets that do not exist", () => {
    expect(() => readResource(fakeChain(), "bittensor://subnet/42/epoch")).toThrow(
      "subnet 42 does not exist",
    );
    expect(() => readResource(fakeChain(), "bittensor://subnet/42/metagraph")).toThrow(
      "subnet 42 does not exist",
    );
  });

  it("throws for unknown URIs without touching the chain", () => {
    const chain = fakeChain();
    chain.chainStatus = () => {
      throw new Error("chain should not be read");
    };
    expect(() => readResource(chain, "bittensor://subnet/1/weights")).toThrow(TypeError);
  });
});
