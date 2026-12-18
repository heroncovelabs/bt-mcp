import { describe, expect, it } from "vitest";
import {
  normalizeSubnetMetadata,
  searchSubnets,
  type SubnetMetadata,
} from "../src/netuid_catalog.js";

const CATALOG: SubnetMetadata[] = [
  {
    netuid: 76,
    name: "Prepare PR",
    symbol: "ψ",
    description: "Automated code fixes",
    tags: ["code", "github"],
  },
  { netuid: 1, name: "Apex", symbol: "α", description: "Text prompting", tags: ["llm", "text"] },
  {
    netuid: 75,
    name: "Artifact Store",
    symbol: "β",
    description: "Storage for code artifacts",
    tags: ["storage"],
  },
  { netuid: 9, name: "Pretrain", symbol: "ι", description: "Pretraining LLMs", tags: ["llm"] },
  { netuid: 19, name: "Inference", symbol: "τ", description: "Text inference", tags: ["llm"] },
];

const netuids = (results: SubnetMetadata[]) => results.map((subnet) => subnet.netuid);

describe("normalizeSubnetMetadata happy paths", () => {
  it("normalizes a complete record", () => {
    expect(
      normalizeSubnetMetadata({
        netuid: 76,
        name: "  Prepare PR ",
        symbol: " ψ ",
        description: "\tAutomated code fixes\n",
        tags: ["GitHub", " code ", "github", ""],
      }),
    ).toEqual({
      netuid: 76,
      name: "Prepare PR",
      symbol: "ψ",
      description: "Automated code fixes",
      tags: ["code", "github"],
    });
  });

  it("fills defaults for missing optional fields", () => {
    expect(normalizeSubnetMetadata({ netuid: 3 })).toEqual({
      netuid: 3,
      name: "sn3",
      symbol: "",
      description: "",
      tags: [],
    });
    expect(normalizeSubnetMetadata({ netuid: 4, name: "   ", symbol: null }).name).toBe("sn4");
  });

  it("accepts decimal string netuids and boundary values", () => {
    expect(normalizeSubnetMetadata({ netuid: " 42 " }).netuid).toBe(42);
    expect(normalizeSubnetMetadata({ netuid: 0 }).netuid).toBe(0);
    expect(normalizeSubnetMetadata({ netuid: 65535 }).netuid).toBe(65535);
  });

  it("splits comma-separated tag strings", () => {
    expect(normalizeSubnetMetadata({ netuid: 1, tags: "LLM, text,,llm" }).tags).toEqual([
      "llm",
      "text",
    ]);
  });

  it("ignores unknown fields and does not mutate the input", () => {
    const raw = { netuid: 5, name: " X ", tags: ["b", "a"], extra: true };
    const snapshot = structuredClone(raw);
    const normalized = normalizeSubnetMetadata(raw);

    expect(normalized).not.toHaveProperty("extra");
    expect(raw).toEqual(snapshot);
  });
});

describe("normalizeSubnetMetadata rejections", () => {
  it.each([null, undefined, 42, "sn1", [{ netuid: 1 }]])("rejects non-object input %j", (raw) => {
    expect(() => normalizeSubnetMetadata(raw)).toThrow("subnet metadata must be an object");
  });

  it.each([undefined, 1.5, "abc", "-1", "", NaN, true])("rejects netuid %j", (netuid) => {
    expect(() => normalizeSubnetMetadata({ netuid })).toThrow("netuid must be an integer");
  });

  it.each([-1, 65536])("rejects out-of-range netuid %d", (netuid) => {
    expect(() => normalizeSubnetMetadata({ netuid })).toThrow(RangeError);
  });

  it("rejects non-string text fields", () => {
    expect(() => normalizeSubnetMetadata({ netuid: 1, name: 7 })).toThrow("name must be a string");
    expect(() => normalizeSubnetMetadata({ netuid: 1, symbol: {} })).toThrow(
      "symbol must be a string",
    );
    expect(() => normalizeSubnetMetadata({ netuid: 1, description: [] })).toThrow(
      "description must be a string",
    );
  });

  it.each([5, { a: "b" }, ["ok", 1]])("rejects malformed tags %j", (tags) => {
    expect(() => normalizeSubnetMetadata({ netuid: 1, tags })).toThrow(
      "tags must be a string or an array of strings",
    );
  });
});

describe("searchSubnets", () => {
  it("returns every subnet sorted by netuid for an empty query", () => {
    expect(netuids(searchSubnets(CATALOG, ""))).toEqual([1, 9, 19, 75, 76]);
    expect(netuids(searchSubnets(CATALOG, "   "))).toEqual([1, 9, 19, 75, 76]);
  });

  it.each(["76", "sn76", "SN 76", "netuid:76", "#76", " 076 "])(
    "matches the netuid query %j exactly",
    (query) => {
      expect(netuids(searchSubnets(CATALOG, query))).toEqual([76]);
    },
  );

  it("returns nothing for an unknown netuid", () => {
    expect(searchSubnets(CATALOG, "sn999")).toEqual([]);
  });

  it("matches names case-insensitively", () => {
    expect(netuids(searchSubnets(CATALOG, "APEX"))).toEqual([1]);
    expect(netuids(searchSubnets(CATALOG, "artifact"))).toEqual([75]);
  });

  it("matches symbols and tags exactly", () => {
    expect(netuids(searchSubnets(CATALOG, "τ"))).toEqual([19]);
    expect(netuids(searchSubnets(CATALOG, "github"))).toEqual([76]);
  });

  it("matches descriptions", () => {
    expect(netuids(searchSubnets(CATALOG, "storage"))).toEqual([75]);
  });

  it("requires every term to match", () => {
    expect(netuids(searchSubnets(CATALOG, "code fixes"))).toEqual([76]);
    expect(searchSubnets(CATALOG, "code inference")).toEqual([]);
  });

  it("ranks exact names, then name prefixes, then field strength, then netuid", () => {
    const catalog: SubnetMetadata[] = [
      { netuid: 2, name: "Other", symbol: "", description: "about llm", tags: [] },
      { netuid: 8, name: "Tagged", symbol: "", description: "", tags: ["llm"] },
      { netuid: 7, name: "Big LLM", symbol: "", description: "", tags: [] },
      { netuid: 6, name: "LLM Hub", symbol: "", description: "", tags: [] },
      { netuid: 5, name: "LLM", symbol: "", description: "", tags: [] },
      { netuid: 3, name: "Also tagged", symbol: "", description: "", tags: ["llm"] },
    ];
    expect(netuids(searchSubnets(catalog, "llm"))).toEqual([5, 6, 7, 3, 8, 2]);
  });

  it("orders equally relevant results by netuid", () => {
    expect(netuids(searchSubnets(CATALOG, "llm"))).toEqual([1, 9, 19]);
  });

  it("returns nothing when no subnet matches", () => {
    expect(searchSubnets(CATALOG, "nonexistent")).toEqual([]);
    expect(searchSubnets([], "llm")).toEqual([]);
    expect(searchSubnets([], "")).toEqual([]);
  });

  it("does not mutate the catalog", () => {
    const snapshot = structuredClone(CATALOG);
    searchSubnets(CATALOG, "");
    searchSubnets(CATALOG, "llm");
    expect(CATALOG).toEqual(snapshot);
  });

  it("returns identical results for repeated calls", () => {
    const queries = ["", "llm", "sn76", "code", "missing"];
    const run = () => queries.map((query) => netuids(searchSubnets(CATALOG, query)));
    expect(run()).toEqual(run());
  });

  it("works on normalized raw metadata end to end", () => {
    const catalog = [
      { netuid: "12", name: " Compute ", tags: "GPU, Cloud" },
      { netuid: 4, name: "Targon", description: "Decentralized GPU inference" },
    ].map(normalizeSubnetMetadata);
    expect(netuids(searchSubnets(catalog, "gpu"))).toEqual([12, 4]);
  });
});
