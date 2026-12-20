import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { normalizeSubnetMetadata, type SubnetMetadata } from "../src/netuid_catalog.js";
import {
  buildNetuidMetadataLookupTool,
  lookupNetuidMetadata,
  NETUID_METADATA_LOOKUP_TOOL,
  type NetuidMetadataLookupResult,
} from "../src/netuid_metadata_lookup_tool.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

const CATALOG: SubnetMetadata[] = [
  { netuid: 0, name: "root", symbol: "τ", description: "Root network", tags: ["root"] },
  { netuid: 1, name: "Apex", symbol: "α", description: "Text prompting", tags: ["llm", "text"] },
  { netuid: 76, name: "sn76", symbol: "", description: "", tags: [] },
  { netuid: 65_535, name: "Last", symbol: "Ω", description: "Highest netuid", tags: ["edge"] },
];

function setup(catalog: readonly SubnetMetadata[] = CATALOG, policy: Partial<GuardPolicy> = {}) {
  const tool = buildNetuidMetadataLookupTool({
    catalog,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return { tool, handler: tool.handlers[NETUID_METADATA_LOOKUP_TOOL] };
}

describe("lookupNetuidMetadata", () => {
  it("returns the metadata of a known netuid", () => {
    expect(lookupNetuidMetadata(CATALOG, 1)).toEqual({
      netuid: 1,
      found: true,
      metadata: { netuid: 1, name: "Apex", symbol: "α", description: "Text prompting", tags: ["llm", "text"] },
    });
  });

  it("finds the lowest and highest valid netuids", () => {
    expect(lookupNetuidMetadata(CATALOG, 0).metadata?.name).toBe("root");
    expect(lookupNetuidMetadata(CATALOG, 65_535).metadata?.name).toBe("Last");
  });

  it("returns entries with empty optional fields unchanged", () => {
    expect(lookupNetuidMetadata(CATALOG, 76).metadata).toEqual({
      netuid: 76,
      name: "sn76",
      symbol: "",
      description: "",
      tags: [],
    });
  });

  it("works with metadata produced by normalizeSubnetMetadata", () => {
    const catalog = [normalizeSubnetMetadata({ netuid: "12", name: " Compute ", tags: "GPU, gpu, infra" })];
    expect(lookupNetuidMetadata(catalog, 12).metadata).toEqual({
      netuid: 12,
      name: "Compute",
      symbol: "",
      description: "",
      tags: ["gpu", "infra"],
    });
  });

  it("reports a missing netuid as not found", () => {
    expect(lookupNetuidMetadata(CATALOG, 2)).toEqual({ netuid: 2, found: false, metadata: null });
    expect(lookupNetuidMetadata([], 0)).toEqual({ netuid: 0, found: false, metadata: null });
  });

  it("is independent of catalog order", () => {
    const reversed = [...CATALOG].reverse();
    for (const { netuid } of CATALOG) {
      expect(lookupNetuidMetadata(reversed, netuid)).toEqual(lookupNetuidMetadata(CATALOG, netuid));
    }
  });

  it("does not mutate the catalog or share arrays with it", () => {
    const catalog: SubnetMetadata[] = [{ netuid: 3, name: "Three", symbol: "", description: "", tags: ["a"] }];
    const snapshot = structuredClone(catalog);
    const result = lookupNetuidMetadata(catalog, 3);
    result.metadata?.tags.push("b");
    expect(result.metadata).not.toBe(catalog[0]);
    expect(catalog).toEqual(snapshot);
  });

  it("rejects ambiguous catalogs with duplicate netuids", () => {
    const duplicated = [...CATALOG, { ...CATALOG[1], name: "Apex v2" }];
    expect(() => lookupNetuidMetadata(duplicated, 1)).toThrow("catalog holds 2 entries for netuid 1");
    expect(lookupNetuidMetadata(duplicated, 0).found).toBe(true);
  });

  it("rejects invalid netuids", () => {
    for (const netuid of [-1, 1.5, 65_536, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => lookupNetuidMetadata(CATALOG, netuid)).toThrow(RangeError);
    }
    expect(() => lookupNetuidMetadata(CATALOG, "1" as unknown as number)).toThrow(
      "netuid must be an integer between 0 and 65535",
    );
  });
});

describe("buildNetuidMetadataLookupTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(NETUID_METADATA_LOOKUP_TOOL).toBe("sn0_netuid_metadata_lookup");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "netuid_metadata_lookup",
      qualifiedName: "sn0_netuid_metadata_lookup",
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_netuid_metadata_lookup"]);
  });

  it("looks up metadata for the requested netuid", () => {
    const { handler } = setup();
    expect(handler({ netuid: 1 })).toEqual(lookupNetuidMetadata(CATALOG, 1));
    expect(handler({ netuid: 9 })).toEqual({ netuid: 9, found: false, metadata: null });
  });

  it("is deterministic across repeated calls", () => {
    const { handler } = setup();
    expect(handler({ netuid: 76 })).toEqual(handler({ netuid: 76 }));
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_netuid_metadata_lookup", arguments: { netuid: 1 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    const result = JSON.parse(content[0].text) as NetuidMetadataLookupResult;
    expect(result).toEqual(lookupNetuidMetadata(CATALOG, 1));
  });

  it("rejects invalid arguments", () => {
    const { handler } = setup();
    expect(() => handler({})).toThrow(RangeError);
    expect(() => handler({ netuid: -1 })).toThrow("netuid must be an integer");
    expect(() => handler({ netuid: 1.5 })).toThrow(RangeError);
    expect(() => handler({ netuid: 65_536 })).toThrow(RangeError);
    expect(() => handler({ netuid: "1" })).toThrow(RangeError);
    expect(() => handler({ netuid: 1, verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses extrinsic-style arguments", () => {
    const { handler } = setup();
    expect(() => handler({ netuid: 1, submit: true })).toThrow(
      'refusing mutating/extrinsic call: "sn0_netuid_metadata_lookup" is read-only (argument "submit")',
    );
    expect(() => handler({ netuid: 1, extrinsic: "0x00" })).toThrow("refusing mutating/extrinsic call");
    expect(() => handler({ netuid: 1, mnemonic: "hunter2" })).toThrow("refusing mutating/extrinsic call");
  });

  it("honours the guard netuid allow-list and rate limit", () => {
    const denied = setup(CATALOG, { allowedNetuids: [0] }).handler;
    expect(() => denied({ netuid: 1 })).toThrow("guard rejected call: netuid 1 is not in the allowed netuids");
    expect(denied({ netuid: 0 })).toMatchObject({ netuid: 0, found: true });

    const limited = setup(CATALOG, { maxCallsPerMinute: 1 }).handler;
    limited({ netuid: 1 });
    expect(() => limited({ netuid: 1 })).toThrow("guard rejected call: rate limit");
  });

  it("reports handler failures as tool errors over MCP", () => {
    const { tool } = setup([CATALOG[1], CATALOG[1]]);
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_netuid_metadata_lookup", arguments: { netuid: 1 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_netuid_metadata_lookup failed: catalog holds 2 entries for netuid 1",
    });
  });
});
