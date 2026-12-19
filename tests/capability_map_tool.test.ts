import { describe, expect, it } from "vitest";
import {
  buildCapabilityMap,
  buildCapabilityMapToolHandler,
  CAPABILITY_MAP_QUALIFIED_NAME,
  capabilityMapToolDefinition,
  DEFAULT_CAPABILITY_LIMIT,
  parseCapabilityQuery,
  queryCapabilityMap,
} from "../src/capability_map_tool.js";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";

const RAW_ENTRIES = [
  {
    id: "sn76.code_review",
    kind: "capability",
    netuid: 76,
    title: "Code review",
    description: "Reviews pull requests and suggests fixes.",
    tags: ["Code", "review", "code"],
  },
  {
    id: "sn76.prepare_pr_fix",
    kind: "interface",
    netuid: 76,
    title: "Prepare PR fix",
    description: "Drafts a patch for a failing pull request.",
    tags: ["code", "patch"],
    toolName: "sn76_prepare_pr_fix",
  },
  {
    id: "sn75.put_artifact",
    kind: "interface",
    netuid: 75,
    title: "Put artifact",
    description: "Stores a build artifact.",
    tags: ["storage"],
    toolName: "sn75_put_artifact",
  },
  {
    id: "rfc.formal_verification",
    kind: "rfc",
    netuid: 0,
    title: "Formal verification of smart contracts",
    description: "Prove code properties before deployment.",
    tags: ["code", "verification"],
  },
  {
    id: "rfc.gpu_rendering",
    kind: "rfc",
    netuid: 0,
    title: "GPU rendering",
    description: "Distributed frame rendering.",
    tags: ["compute"],
    status: "closed",
  },
];

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(policy: Partial<GuardPolicy> = {}) {
  const handlers = buildCapabilityMapToolHandler({
    entries: RAW_ENTRIES,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
  return handlers[CAPABILITY_MAP_QUALIFIED_NAME];
}

const ids = (result: { matches: Array<{ id: string }> }) => result.matches.map((m) => m.id);

describe("capabilityMapToolDefinition", () => {
  it("registers sn0_capability_map_query with a closed, optional-argument schema", () => {
    const def = capabilityMapToolDefinition();
    expect(CAPABILITY_MAP_QUALIFIED_NAME).toBe("sn0_capability_map_query");
    expect(def.qualifiedName).toBe("sn0_capability_map_query");
    expect(def.subnetUid).toBe(0);
    expect(def.inputSchema).toMatchObject({ type: "object", required: [], additionalProperties: false });
    expect(Object.keys(def.inputSchema.properties as object).sort()).toEqual(
      ["kind", "limit", "netuid", "query", "status", "tag"],
    );
    expect(capabilityMapToolDefinition()).toEqual(def);
  });
});

describe("buildCapabilityMap", () => {
  it("normalizes entries, sorts them by id and defaults RFC status to open", () => {
    const map = buildCapabilityMap(RAW_ENTRIES);
    expect(map.map((e) => e.id)).toEqual([
      "rfc.formal_verification",
      "rfc.gpu_rendering",
      "sn75.put_artifact",
      "sn76.code_review",
      "sn76.prepare_pr_fix",
    ]);
    expect(map[3]).toEqual({
      id: "sn76.code_review",
      kind: "capability",
      netuid: 76,
      title: "Code review",
      description: "Reviews pull requests and suggests fixes.",
      tags: ["code", "review"],
    });
    expect(map[0].status).toBe("open");
    expect(map[1].status).toBe("closed");
    expect(map[4].toolName).toBe("sn76_prepare_pr_fix");
  });

  it("does not mutate its input and accepts an empty map", () => {
    const raw = structuredClone(RAW_ENTRIES);
    buildCapabilityMap(raw);
    expect(raw).toEqual(RAW_ENTRIES);
    expect(buildCapabilityMap([])).toEqual([]);
  });

  it("trims and lowercases ids, and rejects duplicates case-insensitively", () => {
    const base = { kind: "capability", netuid: 1, title: "T" };
    expect(buildCapabilityMap([{ ...base, id: " SN1.Text " }])[0].id).toBe("sn1.text");
    expect(() => buildCapabilityMap([{ ...base, id: "a" }, { ...base, id: "A" }])).toThrow(
      'duplicate capability map id "a"',
    );
  });

  it.each([
    [null, TypeError, "must be an object"],
    [{ kind: "capability", netuid: 1, title: "T" }, TypeError, "id must be a non-empty string"],
    [{ id: "bad id", kind: "capability", netuid: 1, title: "T" }, TypeError, "lowercase slug"],
    [{ id: "a", kind: "skill", netuid: 1, title: "T" }, TypeError, "kind must be one of"],
    [{ id: "a", kind: "capability", netuid: 65_536, title: "T" }, RangeError, "netuid"],
    [{ id: "a", kind: "capability", netuid: 1.5, title: "T" }, RangeError, "netuid"],
    [{ id: "a", kind: "capability", netuid: 1, title: "  " }, TypeError, "title"],
    [{ id: "a", kind: "capability", netuid: 1, title: "T", tags: "code" }, TypeError, "tags"],
    [{ id: "a", kind: "capability", netuid: 1, title: "T", description: 5 }, TypeError, "description"],
    [{ id: "a", kind: "interface", netuid: 1, title: "T" }, TypeError, "toolName must be"],
    [{ id: "a", kind: "capability", netuid: 1, title: "T", toolName: "x" }, TypeError, "only allowed on interfaces"],
    [{ id: "a", kind: "rfc", netuid: 1, title: "T", status: "pending" }, TypeError, "status must be one of"],
    [{ id: "a", kind: "interface", netuid: 1, title: "T", toolName: "x", status: "open" }, TypeError, "only allowed on rfcs"],
  ])("rejects malformed entry %j", (raw, error, message) => {
    expect(() => buildCapabilityMap([raw])).toThrow(error);
    expect(() => buildCapabilityMap([raw])).toThrow(message);
  });

  it("rejects a non-array input", () => {
    expect(() => buildCapabilityMap({} as unknown as unknown[])).toThrow("must be an array");
  });
});

describe("queryCapabilityMap", () => {
  const map = buildCapabilityMap(RAW_ENTRIES);

  it("returns every entry in id order with score 0 for an empty query", () => {
    const result = queryCapabilityMap(map);
    expect(result).toMatchObject({ total: 5, truncated: false });
    expect(ids(result)).toEqual(map.map((e) => e.id));
    expect(result.matches.every((m) => m.score === 0)).toBe(true);
    expect(ids(queryCapabilityMap(map, { query: "   " }))).toEqual(ids(result));
  });

  it("ranks free-text matches by field weight, then id", () => {
    const result = queryCapabilityMap(map, { query: "code" });
    expect(result.matches.map((m) => [m.id, m.score])).toEqual([
      ["sn76.code_review", 4 + 3 + 2 + 0],
      ["rfc.formal_verification", 2 + 1],
      ["sn76.prepare_pr_fix", 2],
    ]);
  });

  it("requires every term to match, case-insensitively, and ignores repeated terms", () => {
    // Both score 2 (description only), so the tie falls back to id order.
    expect(ids(queryCapabilityMap(map, { query: "PULL Request" }))).toEqual([
      "sn76.code_review",
      "sn76.prepare_pr_fix",
    ]);
    expect(ids(queryCapabilityMap(map, { query: "pull storage" }))).toEqual([]);
    expect(queryCapabilityMap(map, { query: "code code" })).toEqual(queryCapabilityMap(map, { query: "code" }));
  });

  it("finds callable interfaces by qualified tool name", () => {
    const result = queryCapabilityMap(map, { query: "sn75_put" });
    expect(result.matches).toEqual([
      { ...map[2], score: 3 },
    ]);
    expect(result.matches[0].toolName).toBe("sn75_put_artifact");
  });

  it("filters by kind, netuid and tag", () => {
    expect(ids(queryCapabilityMap(map, { kind: "interface" }))).toEqual([
      "sn75.put_artifact",
      "sn76.prepare_pr_fix",
    ]);
    expect(ids(queryCapabilityMap(map, { netuid: 76 }))).toEqual(["sn76.code_review", "sn76.prepare_pr_fix"]);
    expect(ids(queryCapabilityMap(map, { tag: "code", kind: "rfc" }))).toEqual(["rfc.formal_verification"]);
    expect(ids(queryCapabilityMap(map, { netuid: 9 }))).toEqual([]);
  });

  it("filters Requests for Capabilities by status", () => {
    expect(ids(queryCapabilityMap(map, { status: "open" }))).toEqual(["rfc.formal_verification"]);
    expect(ids(queryCapabilityMap(map, { status: "closed" }))).toEqual(["rfc.gpu_rendering"]);
    expect(ids(queryCapabilityMap(map, { status: "open", kind: "interface" }))).toEqual([
      "rfc.formal_verification",
    ]);
  });

  it("applies limit after ranking and reports truncation", () => {
    const result = queryCapabilityMap(map, { query: "code", limit: 2 });
    expect(result).toMatchObject({ total: 3, truncated: true });
    expect(ids(result)).toEqual(["sn76.code_review", "rfc.formal_verification"]);
    expect(queryCapabilityMap(map, { limit: 5 }).truncated).toBe(false);
  });

  it("defaults to DEFAULT_CAPABILITY_LIMIT matches", () => {
    const many = buildCapabilityMap(
      Array.from({ length: 15 }, (_, i) => ({ id: `c${String(i).padStart(2, "0")}`, kind: "capability", netuid: 1, title: "T" })),
    );
    const result = queryCapabilityMap(many);
    expect(result.matches).toHaveLength(DEFAULT_CAPABILITY_LIMIT);
    expect(result).toMatchObject({ total: 15, truncated: true });
  });

  it("returns copies that cannot mutate the map", () => {
    const result = queryCapabilityMap(map, { netuid: 76 });
    result.matches[0].tags.push("mutated");
    result.matches[0].title = "mutated";
    expect(map[3].tags).toEqual(["code", "review"]);
    expect(map[3].title).toBe("Code review");
  });
});

describe("parseCapabilityQuery", () => {
  it("accepts every supported argument and normalizes the tag", () => {
    expect(
      parseCapabilityQuery({ query: " code ", kind: "rfc", netuid: 0, tag: " Code ", status: "open", limit: 3 }),
    ).toEqual({ query: "code", kind: "rfc", netuid: 0, tag: "code", status: "open", limit: 3 });
    expect(parseCapabilityQuery({})).toEqual({});
  });

  it("rejects unknown and extrinsic-style arguments", () => {
    expect(() => parseCapabilityQuery({ submit: true })).toThrow('unknown argument "submit"');
    expect(() => parseCapabilityQuery({ query: "x", mnemonic: "hunter2" })).toThrow('unknown argument "mnemonic"');
  });

  it.each([
    [{ query: 5 }, TypeError],
    [{ kind: "skill" }, TypeError],
    [{ netuid: -1 }, RangeError],
    [{ netuid: "76" }, RangeError],
    [{ tag: "" }, TypeError],
    [{ status: "pending" }, TypeError],
    [{ limit: 0 }, RangeError],
    [{ limit: 101 }, RangeError],
    [{ limit: 2.5 }, RangeError],
  ])("rejects invalid argument %j", (args, error) => {
    expect(() => parseCapabilityQuery(args)).toThrow(error);
  });
});

describe("buildCapabilityMapToolHandler", () => {
  it("exposes exactly one handler under the qualified name", () => {
    const handlers = buildCapabilityMapToolHandler({ entries: [], guard: new CallGuard(openPolicy), now: () => 0 });
    expect(Object.keys(handlers)).toEqual(["sn0_capability_map_query"]);
  });

  it("validates the map when the handler is built", () => {
    expect(() =>
      buildCapabilityMapToolHandler({ entries: [{ id: "a" }], guard: new CallGuard(openPolicy), now: () => 0 }),
    ).toThrow("capability map entry at index 0 (a): netuid");
  });

  it("returns deterministic search results", () => {
    const handler = setup();
    const first = handler({ query: "code", kind: "interface" });
    expect(first).toEqual(queryCapabilityMap(buildCapabilityMap(RAW_ENTRIES), { query: "code", kind: "interface" }));
    expect(setup()({ query: "code", kind: "interface" })).toEqual(first);
  });

  it("passes calls through the guard as non-mutating hub calls", () => {
    expect(() => setup({ allowedNetuids: [76] })({ netuid: 76 })).toThrow(
      "guard rejected call: netuid 0 is not in the allowed netuids",
    );
    expect(() => setup({ maxPayloadBytes: 10 })({ query: "a long free-text query" })).toThrow("payload");
    const limited = setup({ maxCallsPerMinute: 1 });
    limited({});
    expect(() => limited({})).toThrow("rate limit");
  });

  it("plugs into handleMcpRequest as a JSON text response", () => {
    const tools = [capabilityMapToolDefinition()];
    const handlers = buildCapabilityMapToolHandler({
      entries: RAW_ENTRIES,
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    const ok = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_capability_map_query", arguments: { status: "open" } },
      },
      tools,
      handlers,
    );
    const result = ok.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      total: 1,
      matches: [{ id: "rfc.formal_verification", kind: "rfc", status: "open" }],
    });

    const bad = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_capability_map_query", arguments: { sign: true } },
      },
      tools,
      handlers,
    );
    expect(bad.error).toEqual({
      code: INTERNAL_ERROR,
      message: 'Tool sn0_capability_map_query failed: unknown argument "sign"; sn0_capability_map_query is read-only',
    });
  });
});
