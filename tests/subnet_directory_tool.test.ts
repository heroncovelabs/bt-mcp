import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetDirectory,
  buildSubnetDirectoryToolHandler,
  MAX_LIST_SUBNETS,
  SUBNET_DIRECTORY_QUALIFIED_NAME,
  subnetDirectoryToolDefinition,
  type SubnetDirectory,
  type SubnetDirectoryReader,
  type SubnetIdentity,
} from "../src/subnet_directory_tool.js";
import type { ChainReader, NeuronInfo } from "../src/tools.js";

function neuron(uid: number, active: boolean): NeuronInfo {
  return { uid, hotkey: `hk${uid}`, stakeRao: 1_000n, incentive: 0, validatorPermit: false, active };
}

const busy = [neuron(0, true), neuron(1, true), neuron(2, false)];
const idle = [neuron(0, false), neuron(1, false)];

function makeChain(blockNumber = 1000): ChainReader {
  const tempos = new Map([[1, 360], [3, 99], [4, 0], [5, 360], [6, 360], [76, 360]]);
  const metagraphs = new Map<number, readonly NeuronInfo[]>([
    [1, busy],
    [3, [neuron(0, true)]],
    [4, busy],
    [5, idle],
    [6, []],
    [76, busy],
  ]);
  return {
    chainStatus: () => ({ network: "finney", blockNumber, blockHash: "0xabc", specVersion: 245 }),
    subnetTempo: (netuid) => tempos.get(netuid),
    metagraph: (netuid) => metagraphs.get(netuid),
    freeBalanceRao: () => 0n,
  };
}

const identities = new Map<number, SubnetIdentity>([
  [1, { name: " Apex ", website: "https://apex.example", github: "https://github.com/example/apex", discord: "https://discord.gg/apex" }],
  [3, { name: "", website: "javascript:alert(1)", github: "not a url", discord: "ftp://files.example/x" }],
  [76, { website: " http://sn76.example/docs " }],
]);

/** Registry lists netuid 2 (missing on chain) and 76 twice, out of order. */
function makeDirectory(netuids: readonly number[] = [76, 6, 5, 4, 3, 2, 1, 76]): SubnetDirectoryReader {
  return {
    subnetNetuids: () => netuids,
    subnetIdentity: (netuid) => identities.get(netuid),
  };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}, directory = makeDirectory()) {
  const handlers = buildSubnetDirectoryToolHandler({
    chain: makeChain(),
    directory,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return handlers[SUBNET_DIRECTORY_QUALIFIED_NAME];
}

const noLinks = { website: null, github: null, discord: null };

describe("subnetDirectoryToolDefinition", () => {
  it("registers sn0_list_subnets with a closed optional-limit schema", () => {
    const def = subnetDirectoryToolDefinition();
    expect(SUBNET_DIRECTORY_QUALIFIED_NAME).toBe("sn0_list_subnets");
    expect(def.qualifiedName).toBe("sn0_list_subnets");
    expect(def.subnetUid).toBe(0);
    expect(def.inputSchema).toMatchObject({
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: MAX_LIST_SUBNETS } },
      required: [],
      additionalProperties: false,
    });
    expect(subnetDirectoryToolDefinition()).toEqual(def);
  });
});

describe("buildSubnetDirectory", () => {
  it("lists active subnets by netuid with tempo, active neurons and public links", () => {
    expect(buildSubnetDirectory(makeChain(), makeDirectory())).toEqual({
      network: "finney",
      headBlock: 1000,
      totalActive: 3,
      truncated: false,
      subnets: [
        {
          netuid: 1,
          name: "Apex",
          tempo: 360,
          activeNeurons: 2,
          neuronCount: 3,
          links: {
            website: "https://apex.example/",
            github: "https://github.com/example/apex",
            discord: "https://discord.gg/apex",
          },
        },
        { netuid: 3, name: "sn3", tempo: 99, activeNeurons: 1, neuronCount: 1, links: noLinks },
        {
          netuid: 76,
          name: "sn76",
          tempo: 360,
          activeNeurons: 2,
          neuronCount: 3,
          links: { website: "http://sn76.example/docs", github: null, discord: null },
        },
      ],
    });
  });

  it("skips subnets missing on chain, with tempo 0, without active neurons or with no neurons", () => {
    const netuids = buildSubnetDirectory(makeChain(), makeDirectory()).subnets.map((s) => s.netuid);
    expect(netuids).not.toContain(2);
    expect(netuids).not.toContain(4);
    expect(netuids).not.toContain(5);
    expect(netuids).not.toContain(6);
  });

  it("drops non-http(s) and malformed links", () => {
    const sn3 = buildSubnetDirectory(makeChain(), makeDirectory([3])).subnets[0];
    expect(sn3.links).toEqual(noLinks);
  });

  it("caps the list at limit and reports truncation", () => {
    const capped = buildSubnetDirectory(makeChain(), makeDirectory(), 2);
    expect(capped.subnets.map((s) => s.netuid)).toEqual([1, 3]);
    expect(capped).toMatchObject({ totalActive: 3, truncated: true });

    const exact = buildSubnetDirectory(makeChain(), makeDirectory(), 3);
    expect(exact.truncated).toBe(false);
  });

  it("returns an empty list for an empty registry", () => {
    expect(buildSubnetDirectory(makeChain(), makeDirectory([]))).toEqual({
      network: "finney",
      headBlock: 1000,
      totalActive: 0,
      truncated: false,
      subnets: [],
    });
  });

  it.each([-1, 1.5, 65_536, Number.NaN])("throws when the registry reports invalid netuid %s", (netuid) => {
    expect(() => buildSubnetDirectory(makeChain(), makeDirectory([1, netuid]))).toThrow(RangeError);
  });

  it("is deterministic regardless of registry order", () => {
    const first = buildSubnetDirectory(makeChain(), makeDirectory());
    expect(buildSubnetDirectory(makeChain(), makeDirectory([1, 2, 3, 4, 5, 6, 76]))).toEqual(first);
  });
});

describe("buildSubnetDirectoryToolHandler", () => {
  it("exposes exactly one handler under the qualified name", () => {
    expect(Object.keys(buildSubnetDirectoryToolHandler({
      chain: makeChain(),
      directory: makeDirectory(),
      guard: new CallGuard(openPolicy),
      now: () => 0,
    }))).toEqual(["sn0_list_subnets"]);
  });

  it("returns the directory with and without a limit", () => {
    expect(setup()({})).toEqual(buildSubnetDirectory(makeChain(), makeDirectory()));
    expect(setup()({ limit: 1 })).toEqual(buildSubnetDirectory(makeChain(), makeDirectory(), 1));
  });

  it.each([{ limit: 0 }, { limit: 1.5 }, { limit: MAX_LIST_SUBNETS + 1 }, { limit: "5" }])(
    "rejects invalid limit %j",
    (args) => {
      expect(() => setup()(args)).toThrow(RangeError);
    },
  );

  it("rejects unknown and extrinsic-style arguments", () => {
    expect(() => setup()({ netuid: 1 })).toThrow('unknown argument "netuid"');
    expect(() => setup()({ limit: 1, submit: true })).toThrow('unknown argument "submit"');
  });

  it("passes calls through the guard as non-mutating hub calls", () => {
    expect(() => setup({ allowedNetuids: [1] })({})).toThrow(
      "guard rejected call: netuid 0 is not in the allowed netuids",
    );
    expect((setup({ allowedNetuids: [0] })({}) as SubnetDirectory).subnets).toHaveLength(3);
    const limited = setup({ maxCallsPerMinute: 1 });
    limited({});
    expect(() => limited({})).toThrow("rate limit");
  });

  it("plugs into handleMcpRequest as one concise text response", () => {
    const tools = [subnetDirectoryToolDefinition()];
    const handlers = buildSubnetDirectoryToolHandler({
      chain: makeChain(),
      directory: makeDirectory(),
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    const ok = handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sn0_list_subnets", arguments: { limit: 2 } } },
      tools,
      handlers,
    );
    const result = ok.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(result.content[0].text)).toMatchObject({ totalActive: 3, truncated: true, headBlock: 1000 });

    const bad = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sn0_list_subnets", arguments: { limit: 0 } } },
      tools,
      handlers,
    );
    expect(bad.error).toEqual({
      code: INTERNAL_ERROR,
      message: `Tool sn0_list_subnets failed: limit must be an integer between 1 and ${MAX_LIST_SUBNETS}`,
    });
  });
});
