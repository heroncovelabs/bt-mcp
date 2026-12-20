import { describe, expect, it } from "vitest";
import {
  buildColdkeyHotkeyMapInspectorTool,
  COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL,
  COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL_NAME,
  coldkeyHotkeyMapInspectorToolDefinition,
  inspectColdkeyHotkeyMap,
  listHotkeysForColdkey,
  validateColdkeyHotkeyMap,
  type ColdkeyHotkeyListing,
  type ColdkeyHotkeyMap,
  type ColdkeyHotkeyMapReport,
  type ColdkeyHotkeys,
  type HotkeyOwners,
} from "../src/coldkey_hotkey_map_inspector_tool.js";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";

/** SS58 hotkeys (H5 is Alice's well-known public address), not secrets. Ascending code-unit order. */
const H1 = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const H2 = "5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y";
const H3 = "5GNsPCdYzs9gErPhVWfnQHZP3AVrTXv23GqxxGQAA7yC51S7";
const H4 = "5Gjo5viWTWpp1bPXr61scQF9D79sdCBhcgZoMH9fXq7xs7d1";
const H5 = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
/** H6 is a distinct valid address that starts with the same 24 characters as H5. */
const H6 = "5GrwvaEF5zXb26Fz9rcQpDWS5mWBYkfxHmuJyvDwXH9uNpEc";
const H7 = "5HGjWAeFDfFCWPsjFQdVV2Msvz2XtMktvgocEZcCj68kUMaw";

/** SS58 coldkeys, ascending in code-unit order: K1 < K2 < K3 < K4 < K5. */
const K1 = "5C7C2Z5sWbytvHpuLTvzKunnnRwY2tBSk6bJt1Xs2FKPvJ4q";
const K2 = "5CsabL754EnRgu8VkWagVNaiFGXxx3MqmB8MMMHB7Q8odxWK";
const K3 = "5Cy1UjnfZuAwyNyktkEzYza9KSPnd1gctyW7PyqiSGHJd3DH";
const K4 = "5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy";
const K5 = "5DfhGyQdFphv4hykGHbT7oxE1M1Z2GBbBBi4sBLGYhMe5T3o";

/**
 * Three coldkeys, no shared hotkey and no hotkey array in sorted order:
 * K4 -> [H2, H5], K1 -> [H3, H1], K3 -> [] (a coldkey that controls no hotkey).
 */
function simpleMap(): Map<string, string[]> {
  return new Map([
    [K4, [H2, H5]],
    [K1, [H3, H1]],
    [K3, []],
  ]);
}

/** K1 -> [H1, H4, H2], K2 -> [H4, H2]: H4 and H2 are each controlled by K1 and K2. */
function sharedMap(): Map<string, string[]> {
  return new Map([
    [K1, [H1, H4, H2]],
    [K2, [H4, H2]],
  ]);
}

/** Coldkeys and hotkeys in ascending code-unit order, checked by the fixtures. */
const COLDKEYS_ASC = [K1, K2, K3, K4, K5];
const HOTKEYS_ASC = [H1, H2, H3, H4, H5, H6, H7];

const simpleReport: ColdkeyHotkeyMapReport = {
  coldkeys: [K1, K3, K4],
  hotkeys: [H1, H2, H3, H5],
  coldkeyCount: 3,
  hotkeyCount: 4,
  pairingCount: 4,
  allExclusive: true,
  perColdkey: [
    { coldkey: K1, hotkeys: [H1, H3], hotkeyCount: 2 },
    { coldkey: K3, hotkeys: [], hotkeyCount: 0 },
    { coldkey: K4, hotkeys: [H2, H5], hotkeyCount: 2 },
  ],
  perHotkey: [
    { hotkey: H1, coldkeys: [K1], ownerCount: 1 },
    { hotkey: H2, coldkeys: [K4], ownerCount: 1 },
    { hotkey: H3, coldkeys: [K1], ownerCount: 1 },
    { hotkey: H5, coldkeys: [K4], ownerCount: 1 },
  ],
};

const sharedReport: ColdkeyHotkeyMapReport = {
  coldkeys: [K1, K2],
  hotkeys: [H1, H2, H4],
  coldkeyCount: 2,
  hotkeyCount: 3,
  pairingCount: 5,
  allExclusive: false,
  perColdkey: [
    { coldkey: K1, hotkeys: [H1, H2, H4], hotkeyCount: 3 },
    { coldkey: K2, hotkeys: [H2, H4], hotkeyCount: 2 },
  ],
  perHotkey: [
    { hotkey: H1, coldkeys: [K1], ownerCount: 1 },
    { hotkey: H2, coldkeys: [K1, K2], ownerCount: 2 },
    { hotkey: H4, coldkeys: [K1, K2], ownerCount: 2 },
  ],
};

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(map: ColdkeyHotkeyMap = simpleMap(), policy: Partial<GuardPolicy> = {}) {
  return buildColdkeyHotkeyMapInspectorTool({
    map,
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
}

type Content = { content: Array<{ type: string; text: string }> };

function callTool(
  tool: ReturnType<typeof setup>,
  args: Record<string, unknown> = {},
  id: number | string = 1,
) {
  return handleMcpRequest(
    {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "sn0_coldkey_hotkey_map_inspector", arguments: args },
    },
    [tool.definition],
    tool.handlers,
  );
}

describe("coldkey hotkey map inspector tool definition", () => {
  it("registers sn0_coldkey_hotkey_map_inspector under the hub netuid", () => {
    const { definition, handlers } = setup();
    expect(COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL_NAME).toBe("coldkey_hotkey_map_inspector");
    expect(COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL).toBe("sn0_coldkey_hotkey_map_inspector");
    expect(definition.qualifiedName).toBe("sn0_coldkey_hotkey_map_inspector");
    expect(definition.name).toBe("coldkey_hotkey_map_inspector");
    expect(definition.subnetUid).toBe(0);
    expect(definition.inputSchema).toEqual({
      type: "object",
      properties: {
        coldkey: {
          type: "string",
          description: "Optional SS58 coldkey to list the hotkeys of; omit to list every coldkey",
        },
      },
      required: [],
      additionalProperties: false,
    });
    expect(definition.description).toContain("Read-only");
    expect(definition.description).toContain("Never accepts keys or signs payloads");
    expect(Object.keys(handlers)).toEqual(["sn0_coldkey_hotkey_map_inspector"]);
  });

  it("exposes the registry definition through coldkeyHotkeyMapInspectorToolDefinition", () => {
    expect(coldkeyHotkeyMapInspectorToolDefinition()).toEqual(setup().definition);
  });

  it("lists the tool through tools/list", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, [definition], handlers);
    expect(response.result).toEqual({
      tools: [
        {
          name: "sn0_coldkey_hotkey_map_inspector",
          description: definition.description,
          inputSchema: definition.inputSchema,
        },
      ],
    });
  });

  it("rejects a malformed map when the tool is built, without mutating it", () => {
    const bad = new Map<string, string[]>([[K1, ["not-an-address"]]]);
    const before = new Map(bad);
    expect(() => setup(bad)).toThrow(
      `hotkey "not-an-address" of coldkey ${K1} is not a valid SS58 address: address contains non-base58 characters`,
    );
    expect(bad).toEqual(before);
    expect(() => setup({ [K1]: ["not-an-address"] })).toThrow(
      `hotkey "not-an-address" of coldkey ${K1} is not a valid SS58 address: address contains non-base58 characters`,
    );
    expect(() => setup("not-a-map" as unknown as ColdkeyHotkeyMap)).toThrow(
      "coldkey-to-hotkey map must be a Map or a plain object of hotkey arrays",
    );
  });

  it("reads the map afresh on every call so later changes to it are visible", () => {
    const map = new Map<string, string[]>([[K1, [H1]]]);
    const { handlers } = setup(map);
    expect(handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL]({})).toMatchObject({
      coldkeyCount: 1,
      hotkeyCount: 1,
      pairingCount: 1,
    });
    map.set(K2, [H2]);
    expect(handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL]({})).toMatchObject({
      coldkeyCount: 2,
      hotkeyCount: 2,
      pairingCount: 2,
    });
    expect(handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL]({ coldkey: K2 })).toEqual({
      coldkey: K2,
      hotkeys: [H2],
      hotkeyCount: 1,
      inMap: true,
    });
  });
});

describe("inspectColdkeyHotkeyMap", () => {
  it("lists every coldkey's hotkeys and counts them, sorted in code-unit order", () => {
    expect(inspectColdkeyHotkeyMap(simpleMap())).toEqual(simpleReport);
  });

  it("reads a plain object map the same way as a Map", () => {
    const objectMap: Record<string, readonly string[]> = {
      [K4]: [H2, H5],
      [K1]: [H3, H1],
      [K3]: [],
    };
    const report = inspectColdkeyHotkeyMap(objectMap);
    expect(report).toEqual(simpleReport);
  });

  it("reports an empty map with zero counts and allExclusive true", () => {
    const expected: ColdkeyHotkeyMapReport = {
      coldkeys: [],
      hotkeys: [],
      coldkeyCount: 0,
      hotkeyCount: 0,
      pairingCount: 0,
      allExclusive: true,
      perColdkey: [],
      perHotkey: [],
    };
    expect(inspectColdkeyHotkeyMap(new Map())).toEqual(expected);
    expect(inspectColdkeyHotkeyMap({})).toEqual(expected);
  });

  it("keeps a coldkey that controls no hotkey in the listing with a zero count", () => {
    const report = inspectColdkeyHotkeyMap(
      new Map([
        [K2, []],
        [K5, [H1]],
      ]),
    );
    expect(report.perColdkey).toEqual([
      { coldkey: K2, hotkeys: [], hotkeyCount: 0 },
      { coldkey: K5, hotkeys: [H1], hotkeyCount: 1 },
    ]);
    expect(report).toMatchObject({
      coldkeys: [K2, K5],
      hotkeys: [H1],
      coldkeyCount: 2,
      hotkeyCount: 1,
      pairingCount: 1,
      allExclusive: true,
    });
  });

  it("reports a hotkey shared by several coldkeys in every owner's listing and once in hotkeys", () => {
    expect(inspectColdkeyHotkeyMap(sharedMap())).toEqual(sharedReport);
  });

  it("counts every pairing when a coldkey lists the same hotkey twice", () => {
    const report = inspectColdkeyHotkeyMap(
      new Map([
        [K1, [H2, H1, H2]],
        [K2, [H2]],
      ]),
    );
    expect(report.pairingCount).toBe(4);
    expect(report.hotkeyCount).toBe(2);
    expect(report.perColdkey).toEqual([
      { coldkey: K1, hotkeys: [H1, H2, H2], hotkeyCount: 3 },
      { coldkey: K2, hotkeys: [H2], hotkeyCount: 1 },
    ]);
    expect(report.perHotkey).toEqual([
      { hotkey: H1, coldkeys: [K1], ownerCount: 1 },
      { hotkey: H2, coldkeys: [K1, K2], ownerCount: 2 },
    ]);
    expect(report.allExclusive).toBe(false);
  });

  it("ignores inherited object keys and never counts a hotkey for them", () => {
    const report = inspectColdkeyHotkeyMap({ [K1]: [H1, H2] });
    expect(report).toEqual({
      coldkeys: [K1],
      hotkeys: [H1, H2],
      coldkeyCount: 1,
      hotkeyCount: 2,
      pairingCount: 2,
      allExclusive: true,
      perColdkey: [{ coldkey: K1, hotkeys: [H1, H2], hotkeyCount: 2 }],
      perHotkey: [
        { hotkey: H1, coldkeys: [K1], ownerCount: 1 },
        { hotkey: H2, coldkeys: [K1], ownerCount: 1 },
      ],
    });
    expect(report.coldkeys).not.toContain("constructor");
    expect(report.coldkeys).not.toContain("toString");
  });

  it("is deterministic, order independent, JSON-serializable, and does not mutate its input", () => {
    const map = sharedMap();
    const before = new Map(map);
    const first = inspectColdkeyHotkeyMap(map);
    const second = inspectColdkeyHotkeyMap(map);
    const reversed = inspectColdkeyHotkeyMap(new Map([...map.entries()].reverse()));
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(reversed).toEqual(first);
    expect(map).toEqual(before);
    expect(map.get(K1)).toEqual([H1, H4, H2]);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });

  it("returns independent copies of the hotkey arrays", () => {
    const input = simpleMap();
    const first = inspectColdkeyHotkeyMap(input);
    first.perColdkey[0].hotkeys.push(H7);
    first.perHotkey[0].coldkeys.push(K5);
    first.hotkeys.push(H7);
    first.coldkeys.push(K5);
    expect(inspectColdkeyHotkeyMap(input)).toEqual(simpleReport);
    expect(input.get(K1)).toEqual([H3, H1]);
  });

  it("orders every listing strictly ascending in code-unit order", () => {
    const report = inspectColdkeyHotkeyMap(
      new Map(COLDKEYS_ASC.map((coldkey, i) => [coldkey, HOTKEYS_ASC.slice(i).reverse()])),
    );
    expect(report.coldkeys).toEqual(COLDKEYS_ASC);
    expect(report.hotkeys).toEqual(HOTKEYS_ASC);
    const ascending = (values: readonly string[]) => values.every((v, i) => i === 0 || values[i - 1] < v);
    expect(ascending(report.coldkeys)).toBe(true);
    expect(ascending(report.hotkeys)).toBe(true);
    expect(report.perColdkey.map((entry) => entry.coldkey)).toEqual(COLDKEYS_ASC);
    expect(report.perHotkey.map((entry) => entry.hotkey)).toEqual(HOTKEYS_ASC);
    for (const entry of report.perColdkey) expect(ascending(entry.hotkeys)).toBe(true);
    for (const entry of report.perHotkey) expect(ascending(entry.coldkeys)).toBe(true);
    // H6 shares its first 25 characters with H5 and differs only at index 25 ("7" vs "m").
    expect(H5.slice(0, 25)).toBe(H6.slice(0, 25));
    expect([H6, H5].sort()).toEqual([H5, H6]);
    expect(report.hotkeys.indexOf(H5)).toBeLessThan(report.hotkeys.indexOf(H6));
  });

  it("rejects non-object maps", () => {
    for (const value of [undefined, null, 5, "map", [], [K1], new WeakMap(), new Set([K1])]) {
      expect(() => inspectColdkeyHotkeyMap(value as unknown as ColdkeyHotkeyMap)).toThrow(
        "coldkey-to-hotkey map must be a Map or a plain object of hotkey arrays",
      );
    }
  });

  it("rejects invalid coldkeys in the map", () => {
    for (const coldkey of ["not-an-address", "", K1.toLowerCase(), K1.slice(0, 10), `${K1} `]) {
      expect(() => inspectColdkeyHotkeyMap(new Map([[coldkey, [H1]]]))).toThrow(
        "coldkey in the coldkey-to-hotkey map is not a valid SS58 address",
      );
      expect(() => inspectColdkeyHotkeyMap({ [coldkey]: [H1] })).toThrow(
        "coldkey in the coldkey-to-hotkey map is not a valid SS58 address",
      );
    }
    for (const coldkey of [7, null, undefined, true]) {
      expect(() => inspectColdkeyHotkeyMap(new Map([[coldkey as unknown as string, [H1]]]))).toThrow(
        "coldkey in the coldkey-to-hotkey map must be an SS58 address string",
      );
    }
    expect(() => inspectColdkeyHotkeyMap(["not-a-map"] as unknown as ColdkeyHotkeyMap)).toThrow(TypeError);
  });

  it("rejects entries that are not arrays of SS58 hotkeys", () => {
    for (const entry of [undefined, null, H1, 5, {}, new Set([H1])]) {
      expect(() => inspectColdkeyHotkeyMap(new Map([[K1, entry as unknown as string[]]]))).toThrow(
        `hotkeys of coldkey ${K1} must be an array of SS58 hotkey addresses`,
      );
      expect(() => inspectColdkeyHotkeyMap({ [K1]: entry } as unknown as ColdkeyHotkeyMap)).toThrow(
        `hotkeys of coldkey ${K1} must be an array of SS58 hotkey addresses`,
      );
    }
    for (const hotkey of [7, null, undefined, ["nested"], {}]) {
      expect(() =>
        inspectColdkeyHotkeyMap(new Map([[K1, [H1, hotkey as unknown as string]]])),
      ).toThrow(`hotkey "${String(hotkey)}" of coldkey ${K1} must be an SS58 address string`);
    }
    expect(() => inspectColdkeyHotkeyMap(new Map([[K1, [H1, "5Grw0"]]]))).toThrow(
      `hotkey "5Grw0" of coldkey ${K1} is not a valid SS58 address: address contains non-base58 characters`,
    );
    expect(() => inspectColdkeyHotkeyMap(new Map([[K1, [H1, ""]]]))).toThrow(
      `hotkey "" of coldkey ${K1} is not a valid SS58 address: address is empty`,
    );
    expect(() => inspectColdkeyHotkeyMap(new Map([[K1, [`${H1} `]]]))).toThrow(
      `hotkey "${H1} " of coldkey ${K1} is not a valid SS58 address: address contains non-base58 characters`,
    );
  });
});

describe("validateColdkeyHotkeyMap", () => {
  it("accepts Map and plain-object maps and returns nothing", () => {
    expect(validateColdkeyHotkeyMap(simpleMap())).toBeUndefined();
    expect(validateColdkeyHotkeyMap({ [K1]: [H1] })).toBeUndefined();
    expect(validateColdkeyHotkeyMap(new Map())).toBeUndefined();
    expect(validateColdkeyHotkeyMap({})).toBeUndefined();
  });

  it("rejects the same malformed maps as inspectColdkeyHotkeyMap", () => {
    expect(() => validateColdkeyHotkeyMap(null)).toThrow(TypeError);
    expect(() => validateColdkeyHotkeyMap([])).toThrow("coldkey-to-hotkey map must be a Map");
    expect(() => validateColdkeyHotkeyMap(new Map([["bad", [H1]]]))).toThrow(RangeError);
    expect(() => validateColdkeyHotkeyMap(new Map([[K1, "not-an-array" as unknown as string[]]]))).toThrow(
      `hotkeys of coldkey ${K1} must be an array of SS58 hotkey addresses`,
    );
    expect(() => validateColdkeyHotkeyMap({ [K1]: [H2, "nope"] })).toThrow(
      `hotkey "nope" of coldkey ${K1} is not a valid SS58 address`,
    );
  });
});

describe("listHotkeysForColdkey", () => {
  it("lists the sorted hotkeys and count of a coldkey in the map", () => {
    const listing: ColdkeyHotkeyListing = listHotkeysForColdkey(sharedMap(), K1);
    expect(listing).toEqual({ coldkey: K1, hotkeys: [H1, H2, H4], hotkeyCount: 3, inMap: true });
  });

  it("reports a coldkey in the map with no hotkeys as an empty listing in the map", () => {
    expect(listHotkeysForColdkey(simpleMap(), K3)).toEqual({
      coldkey: K3,
      hotkeys: [],
      hotkeyCount: 0,
      inMap: true,
    });
  });

  it("reports a valid coldkey absent from the map as an empty listing outside the map", () => {
    const listing: ColdkeyHotkeyListing = listHotkeysForColdkey(simpleMap(), K2);
    expect(listing).toEqual({ coldkey: K2, hotkeys: [], hotkeyCount: 0, inMap: false });
    expect(listHotkeysForColdkey({ [K1]: [H1] }, K5)).toEqual({
      coldkey: K5,
      hotkeys: [],
      hotkeyCount: 0,
      inMap: false,
    });
    expect(listHotkeysForColdkey(new Map(), K1)).toEqual({
      coldkey: K1,
      hotkeys: [],
      hotkeyCount: 0,
      inMap: false,
    });
  });

  it("matches the per-coldkey entries of inspectColdkeyHotkeyMap", () => {
    const report = inspectColdkeyHotkeyMap(simpleMap());
    for (const entry of report.perColdkey) {
      const { inMap, ...listing } = listHotkeysForColdkey(simpleMap(), entry.coldkey);
      expect(listing).toEqual(entry);
      expect(inMap).toBe(true);
    }
  });

  it("rejects invalid coldkeys before looking anything up", () => {
    const map = simpleMap();
    expect(() => listHotkeysForColdkey(map, 42 as unknown as string)).toThrow(
      "coldkey must be an SS58 address string",
    );
    expect(() => listHotkeysForColdkey(map, null as unknown as string)).toThrow(TypeError);
    expect(() => listHotkeysForColdkey(map, "")).toThrow(
      "coldkey is not a valid SS58 address: address is empty",
    );
    expect(() => listHotkeysForColdkey(map, "5Grw0")).toThrow(
      "coldkey is not a valid SS58 address: address contains non-base58 characters",
    );
    expect(() => listHotkeysForColdkey(map, K1.toLowerCase())).toThrow(RangeError);
  });

  it("rejects an object map with a custom prototype as not a plain object", () => {
    const objectMap = Object.assign(Object.create({ [K5]: [H1] }) as Record<string, readonly string[]>, {
      [K1]: [H1],
    });
    expect(() => listHotkeysForColdkey(objectMap, K5)).toThrow(
      "coldkey-to-hotkey map must be a Map or a plain object of hotkey arrays",
    );
    expect(() => inspectColdkeyHotkeyMap(objectMap)).toThrow(
      "coldkey-to-hotkey map must be a Map or a plain object of hotkey arrays",
    );
    const nullProto = Object.assign(Object.create(null) as Record<string, readonly string[]>, {
      [K1]: [H1],
    });
    expect(listHotkeysForColdkey(nullProto, K1)).toEqual({
      coldkey: K1,
      hotkeys: [H1],
      hotkeyCount: 1,
      inMap: true,
    });
  });

  it("validates the whole map like inspectColdkeyHotkeyMap does", () => {
    expect(() => listHotkeysForColdkey({ [K1]: [H1], [K2]: ["bad"] }, K1)).toThrow(
      `hotkey "bad" of coldkey ${K2} is not a valid SS58 address`,
    );
  });

  it("is deterministic and does not mutate the map or the coldkey's array", () => {
    const map = sharedMap();
    const before = new Map(map);
    expect(listHotkeysForColdkey(map, K1)).toEqual(listHotkeysForColdkey(map, K1));
    expect(map).toEqual(before);
    expect(map.get(K1)).toEqual([H1, H4, H2]);
  });
});

describe("sn0_coldkey_hotkey_map_inspector handler", () => {
  it("returns the whole-map report when no coldkey is given", () => {
    const { handlers } = setup();
    expect(handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL]({})).toEqual(simpleReport);
  });

  it("returns one coldkey's listing when a coldkey is given", () => {
    const { handlers } = setup();
    expect(handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL]({ coldkey: K1 })).toEqual({
      coldkey: K1,
      hotkeys: [H1, H3],
      hotkeyCount: 2,
      inMap: true,
    });
  });

  it("lists a valid coldkey outside the map as an empty listing", () => {
    const { handlers } = setup();
    expect(handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL]({ coldkey: K2 })).toEqual({
      coldkey: K2,
      hotkeys: [],
      hotkeyCount: 0,
      inMap: false,
    });
  });

  it("serves a whole-map call through handleMcpRequest", () => {
    const response = callTool(setup());
    expect(response.error).toBeUndefined();
    const { content } = response.result as Content;
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe("text");
    expect(JSON.parse(content[0].text)).toEqual(simpleReport);
  });

  it("serves a per-coldkey call through handleMcpRequest", () => {
    const response = callTool(setup(sharedMap()), { coldkey: K2 });
    expect(response.error).toBeUndefined();
    const { content } = response.result as Content;
    expect(JSON.parse(content[0].text)).toEqual({
      coldkey: K2,
      hotkeys: [H2, H4],
      hotkeyCount: 2,
      inMap: true,
    });
  });

  it("asks the guard to approve a non-mutating hub call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    const { handlers } = buildColdkeyHotkeyMapInspectorTool({ map: simpleMap(), guard, now: () => 1_234 });
    handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL]({});
    handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL]({ coldkey: K1 });
    expect(seen).toEqual([
      {
        toolName: "sn0_coldkey_hotkey_map_inspector",
        netuid: 0,
        mutatesState: false,
        payloadBytes: JSON.stringify({}).length,
        timestampMs: 1_234,
      },
      {
        toolName: "sn0_coldkey_hotkey_map_inspector",
        netuid: 0,
        mutatesState: false,
        payloadBytes: JSON.stringify({ coldkey: K1 }).length,
        timestampMs: 1_234,
      },
    ]);
  });

  it("rejects an invalid coldkey argument", () => {
    const handler = setup().handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL];
    expect(() => handler({ coldkey: 42 })).toThrow("coldkey must be an SS58 address string");
    expect(() => handler({ coldkey: null })).toThrow(TypeError);
    expect(() => handler({ coldkey: "" })).toThrow("coldkey is not a valid SS58 address: address is empty");
    expect(() => handler({ coldkey: "5Grw0" })).toThrow("non-base58 characters");
    expect(() => handler({ coldkey: K1.toLowerCase() })).toThrow(RangeError);
  });

  it("treats an explicit undefined coldkey as omitted", () => {
    const handler = setup().handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL];
    expect(handler({ coldkey: undefined })).toEqual(simpleReport);
  });

  it("refuses key material and signing arguments as read-only, before consulting the guard", () => {
    // maxCallsPerMinute: 0 would reject every call that reaches the guard.
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 });
    const { handlers } = buildColdkeyHotkeyMapInspectorTool({ map: simpleMap(), guard, now: () => 0 });
    const handler = handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL];
    const mutatingKeys = [
      "call",
      "extrinsic",
      "mnemonic",
      "payload",
      "privateKey",
      "secretKey",
      "seed",
      "sign",
      "signature",
      "stake",
      "submit",
      "transfer",
      "unstake",
    ];
    for (const key of mutatingKeys) {
      expect(() => handler({ [key]: "hunter2" })).toThrow(
        `refusing mutating/extrinsic call: "sn0_coldkey_hotkey_map_inspector" is read-only (argument "${key}")`,
      );
    }
    expect(() => handler({ coldkey: K1, seed: "hunter2" })).toThrow(
      'refusing mutating/extrinsic call: "sn0_coldkey_hotkey_map_inspector" is read-only (argument "seed")',
    );
    expect(() => handler({ coldkey: 42, privateKey: "hunter2" })).toThrow(
      'refusing mutating/extrinsic call: "sn0_coldkey_hotkey_map_inspector" is read-only (argument "privateKey")',
    );
  });

  it("rejects unknown arguments as read-only", () => {
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 });
    const handler = buildColdkeyHotkeyMapInspectorTool({ map: simpleMap(), guard, now: () => 0 }).handlers[
      COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL
    ];
    for (const key of ["verbose", "coldkeys", "hotkey", "limit", "netuid"]) {
      expect(() => handler({ [key]: true })).toThrow(`unknown argument "${key}"`);
    }
    expect(() => handler({ coldkey: K1, verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("reports the first rejected argument in code-unit key order", () => {
    const handler = setup().handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL];
    // Arguments are inspected in code-unit order whichever order they were passed in.
    expect(() => handler({ verbose: true, coldkey: 42 })).toThrow('unknown argument "verbose"');
    expect(() => handler({ coldkey: 42, verbose: true })).toThrow('unknown argument "verbose"');
    // "privateKey" sorts before "verbose", so it is reported first.
    expect(() => handler({ verbose: true, privateKey: "x" })).toThrow(
      'refusing mutating/extrinsic call: "sn0_coldkey_hotkey_map_inspector" is read-only (argument "privateKey")',
    );
    expect(() => handler({ privateKey: "x", verbose: true })).toThrow(
      'refusing mutating/extrinsic call: "sn0_coldkey_hotkey_map_inspector" is read-only (argument "privateKey")',
    );
  });

  it("throws when the guard rejects the call", () => {
    const handler = setup(simpleMap(), { allowedNetuids: [1] }).handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL];
    expect(() => handler({})).toThrow("guard rejected call: netuid 0 is not in the allowed netuids");
    expect(() => handler({ coldkey: K1 })).toThrow("guard rejected call: netuid 0 is not in the allowed netuids");
  });

  it("reports guard payload and rate limits", () => {
    const tiny = setup(simpleMap(), { maxPayloadBytes: 10 }).handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL];
    expect(() => tiny({ coldkey: K1 })).toThrow("guard rejected call: payload of");
    expect(() => tiny({})).not.toThrow();

    const limited = setup(simpleMap(), { maxCallsPerMinute: 1 }).handlers[COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL];
    limited({});
    expect(() => limited({ coldkey: K1 })).toThrow("rate limit of 1 calls per minute exceeded");
  });

  it("reports handler failures as tool errors over MCP", () => {
    const response = callTool(setup(), { coldkey: "not-an-address" }, 3);
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message:
        "Tool sn0_coldkey_hotkey_map_inspector failed: " +
        "coldkey is not a valid SS58 address: address contains non-base58 characters",
    });
  });

  it("reports refused mutating arguments as tool errors over MCP", () => {
    const response = callTool(setup(), { privateKey: "hunter2" }, 4);
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message:
        'Tool sn0_coldkey_hotkey_map_inspector failed: refusing mutating/extrinsic call: ' +
        '"sn0_coldkey_hotkey_map_inspector" is read-only (argument "privateKey")',
    });
  });

  it("reports a guard rejection as a tool error over MCP", () => {
    const response = callTool(setup(simpleMap(), { allowedNetuids: [1] }), {}, 5);
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_coldkey_hotkey_map_inspector failed: guard rejected call: netuid 0 is not in the allowed netuids",
    });
  });

  it("returns a report typed as ColdkeyHotkeyMapReport and entries typed as their interfaces", () => {
    const report: ColdkeyHotkeyMapReport = inspectColdkeyHotkeyMap(simpleMap());
    const coldkey: ColdkeyHotkeys = report.perColdkey[0];
    const hotkey: HotkeyOwners = report.perHotkey[0];
    expect(coldkey.coldkey).toBe(K1);
    expect(coldkey.hotkeyCount).toBe(coldkey.hotkeys.length);
    expect(hotkey.ownerCount).toBe(hotkey.coldkeys.length);
    expect(report.coldkeyCount).toBe(report.perColdkey.length);
    expect(report.hotkeyCount).toBe(report.perHotkey.length);
  });

  it("handles a large map deterministically", () => {
    // Coldkey i controls a five-hotkey window of HOTKEYS_ASC that starts at
    // index i and wraps around; the window is reversed so every entry is
    // handed over unsorted.
    const entries: Array<[string, string[]]> = COLDKEYS_ASC.map((coldkey, i) => [
      coldkey,
      Array.from({ length: 5 }, (_, k) => HOTKEYS_ASC[(i + k) % HOTKEYS_ASC.length]).reverse(),
    ]);
    const map = new Map(entries);
    const report = inspectColdkeyHotkeyMap(map);
    expect(report.coldkeyCount).toBe(5);
    // Five windows of five hotkeys over seven hotkeys cover all seven.
    expect(report.hotkeyCount).toBe(7);
    expect(report.hotkeys).toEqual(HOTKEYS_ASC);
    expect(report.pairingCount).toBe(25);
    expect(report.pairingCount).toBe(report.perColdkey.reduce((sum, c) => sum + c.hotkeyCount, 0));
    expect(report.perHotkey.reduce((sum, h) => sum + h.ownerCount, 0)).toBe(25);
    expect(report.perColdkey.map((c) => c.coldkey)).toEqual(COLDKEYS_ASC);
    expect(report.perHotkey.map((h) => h.hotkey)).toEqual(HOTKEYS_ASC);
    for (const { hotkeys } of report.perColdkey) {
      expect(hotkeys).toHaveLength(5);
      expect(hotkeys).toEqual([...hotkeys].sort());
    }
    // Window i covers HOTKEYS_ASC[(i + k) % 7] for k = 0..4, so H1..H7 are
    // owned by 3, 3, 3, 4, 5, 4 and 3 coldkeys respectively.
    expect(report.perHotkey.map((h) => h.ownerCount)).toEqual([3, 3, 3, 4, 5, 4, 3]);
    expect(report.perHotkey.find((h) => h.hotkey === H5)?.coldkeys).toEqual(COLDKEYS_ASC);
    expect(report.allExclusive).toBe(false);
    expect(inspectColdkeyHotkeyMap(new Map([...map.entries()].reverse()))).toEqual(report);
    expect(report.coldkeys).toEqual(COLDKEYS_ASC);
  });
});
