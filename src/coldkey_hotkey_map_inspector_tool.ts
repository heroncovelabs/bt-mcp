/**
 * Read-only `sn0_coldkey_hotkey_map_inspector` tool.
 *
 * Inspects an injected coldkey-to-hotkey map, the ownership relation between
 * SS58 coldkeys and the SS58 hotkeys they control on Bittensor:
 * - the hotkeys of every coldkey, as a sorted listing;
 * - how many hotkeys each coldkey controls;
 * - which coldkeys share a hotkey, and how many hotkeys each hotkey answers to.
 *
 * The map comes from an injected `ColdkeyHotkeyMap` and time from an injected
 * clock, so outputs are deterministic plain JSON values. The map is never
 * mutated and nothing is read from the chain. The tool only accepts a public
 * coldkey address: key material and signing arguments are refused, and calls
 * pass the `CallGuard` as non-mutating requests.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { validateSs58Format } from "./ss58_validate.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_coldkey_hotkey_map_inspector`. */
export const COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL_NAME = "coldkey_hotkey_map_inspector";

/** Qualified MCP name of the tool: `sn0_coldkey_hotkey_map_inspector`. */
export const COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL = qualifyToolName(
  HUB_NETUID,
  COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL_NAME,
);

/** Argument names that indicate key material or an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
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

/**
 * Injected coldkey-to-hotkey ownership map.
 *
 * A `Map` binds each SS58 coldkey to the SS58 hotkeys it controls; a plain
 * object (only own enumerable string keys) with the same keys and
 * string-array values is accepted too. The map is read as a snapshot: every
 * entry of every owning coldkey's array is a distinct hotkey, and nothing is
 * looked up on the prototype.
 */
export type ColdkeyHotkeyMap = ReadonlyMap<string, readonly string[]> | Record<string, readonly string[]>;

/** One coldkey and the hotkeys it controls, ascending by hotkey. */
export interface ColdkeyHotkeys {
  coldkey: string;
  /** Hotkeys the coldkey controls, in ascending code-unit order. */
  hotkeys: string[];
  /** Number of hotkeys the coldkey controls. */
  hotkeyCount: number;
}

/** One hotkey and the coldkeys that control it, ascending by coldkey. */
export interface HotkeyOwners {
  hotkey: string;
  /** Coldkeys that control the hotkey, in ascending code-unit order. */
  coldkeys: string[];
  /** Number of coldkeys that control the hotkey. */
  ownerCount: number;
}

/** Deterministic listing of the coldkey-to-hotkey map. */
export interface ColdkeyHotkeyMapReport {
  /** Every coldkey in the map, ascending; includes coldkeys that control no hotkey. */
  coldkeys: string[];
  /** Every distinct hotkey in the map, ascending. */
  hotkeys: string[];
  /** Number of coldkeys in the map. */
  coldkeyCount: number;
  /** Number of distinct hotkeys the map controls. */
  hotkeyCount: number;
  /** Total number of (coldkey, hotkey) pairs the map holds. */
  pairingCount: number;
  /** Whether every hotkey is controlled by exactly one coldkey. */
  allExclusive: boolean;
  /** Per-coldkey hotkey listings, ascending by coldkey. */
  perColdkey: ColdkeyHotkeys[];
  /** Per-hotkey owner listings, ascending by hotkey. */
  perHotkey: HotkeyOwners[];
}

/** Listing of the hotkeys one coldkey controls, read from the map. */
export interface ColdkeyHotkeyListing extends ColdkeyHotkeys {
  /** True when the map has an entry for the coldkey. */
  inMap: boolean;
}

export interface ColdkeyHotkeyMapInspectorDeps {
  /** Coldkey-to-hotkey map, validated when the tool is built. */
  map: ColdkeyHotkeyMap;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL_NAME,
  description:
    "Read-only inspection of the coldkey-to-hotkey map: per-coldkey hotkey listings and counts, " +
    "per-hotkey owner listings, and shared hotkey ownership. Never accepts keys or signs payloads.",
  inputSchema: {
    type: "object",
    properties: {
      coldkey: {
        type: "string",
        description: "Optional SS58 coldkey to list the hotkeys of; omit to list every coldkey",
      },
    },
    required: [],
    additionalProperties: false,
  },
};

/**
 * Whether `value` is a plain object: its prototype is `Object.prototype` or
 * `null`. Class instances, `WeakMap`s, `Set`s and arrays are not plain objects.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Ascending code-unit order, independent of locale. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertAddress(name: string, value: unknown): asserts value is string {
  if (typeof value !== "string") {
    throw new TypeError(`${name} must be an SS58 address string`);
  }
  const result = validateSs58Format(value);
  if (!result.valid) {
    throw new RangeError(`${name} is not a valid SS58 address: ${result.reason}`);
  }
}

/** Whether `coldkey` has an own entry in the map, without consulting the prototype. */
function mapHas(map: unknown, coldkey: string): boolean {
  return map instanceof Map ? map.has(coldkey) : Object.hasOwn(map as object, coldkey);
}

/** Raw hotkey list the map holds for `coldkey`, or `undefined` when the coldkey has no entry. */
function readEntry(map: unknown, coldkey: string): unknown {
  return map instanceof Map ? map.get(coldkey) : (map as Record<string, unknown>)[coldkey];
}

/**
 * Validate one entry value and return its hotkeys. Every item of the list is a
 * distinct pairing with the owning coldkey, so the list is returned as is.
 */
function readHotkeyList(entry: unknown, coldkey: string): readonly string[] {
  if (!Array.isArray(entry)) {
    throw new TypeError(`hotkeys of coldkey ${coldkey} must be an array of SS58 hotkey addresses`);
  }
  for (const hotkey of entry as unknown[]) {
    assertAddress(`hotkey "${String(hotkey)}" of coldkey ${coldkey}`, hotkey);
  }
  return entry as readonly string[];
}

/**
 * Snapshot of the map: every coldkey in ascending code-unit order, each bound
 * to its validated hotkeys. Only own entries are read, so inherited object
 * keys never become entries.
 */
function snapshotMap(map: unknown): { coldkeys: string[]; entries: Map<string, readonly string[]> } {
  const pairs: Array<[string, readonly string[]]> = [];
  if (map instanceof Map) {
    // Iterate through Map.prototype.forEach so subclasses and proxies over a
    // Map are read through their public interface only.
    (map as Map<unknown, unknown>).forEach((entry, coldkey) => {
      assertAddress("coldkey in the coldkey-to-hotkey map", coldkey);
      pairs.push([coldkey, readHotkeyList(entry, String(coldkey))]);
    });
  } else if (isPlainObject(map)) {
    for (const coldkey of Object.keys(map)) {
      assertAddress("coldkey in the coldkey-to-hotkey map", coldkey);
      pairs.push([coldkey, readHotkeyList(map[coldkey], coldkey)]);
    }
  } else {
    throw new TypeError("coldkey-to-hotkey map must be a Map or a plain object of hotkey arrays");
  }
  pairs.sort(([a], [b]) => compareStrings(a, b));
  return { coldkeys: pairs.map(([coldkey]) => coldkey), entries: new Map(pairs) };
}

/**
 * Assert that every coldkey of the coldkey-to-hotkey map is a valid SS58
 * address and that every entry is an array of valid SS58 hotkey addresses.
 *
 * Accepts a `Map` or a plain object and never mutates `map`.
 *
 * @throws TypeError when `map` is not a `Map` or plain object, or an entry is
 *   not an array or holds a non-string hotkey.
 * @throws RangeError when a coldkey or hotkey is not a valid SS58 address.
 */
export function validateColdkeyHotkeyMap(map: unknown): void {
  snapshotMap(map);
}

/**
 * List the hotkeys a coldkey controls from a coldkey-to-hotkey map.
 *
 * Pure and deterministic: the map is not mutated and a coldkey without an
 * entry is reported with an empty listing and `inMap: false`. Only own
 * entries are read, so inherited object keys never become entries.
 *
 * @throws TypeError when `map` is malformed or `coldkey` is not a string.
 * @throws RangeError when the coldkey or an entry's hotkey is not a valid SS58 address.
 */
export function listHotkeysForColdkey(map: ColdkeyHotkeyMap, coldkey: string): ColdkeyHotkeyListing {
  snapshotMap(map);
  assertAddress("coldkey", coldkey);
  const raw: unknown = map;
  if (!mapHas(raw, coldkey)) {
    return { coldkey, hotkeys: [], hotkeyCount: 0, inMap: false };
  }
  const hotkeys = [...readHotkeyList(readEntry(raw, coldkey), coldkey)].sort(compareStrings);
  return { coldkey, hotkeys, hotkeyCount: hotkeys.length, inMap: true };
}

/**
 * Inspect a coldkey-to-hotkey map and report deterministic per-coldkey hotkey
 * listings and counts. Pure and deterministic: the map is not mutated and
 * every array in the report is ascending in code-unit order. Hotkeys shared
 * by several coldkeys appear in each owner's listing, in `hotkeys` once, and
 * in `perHotkey` with every owner.
 *
 * @throws TypeError when `map` is not a `Map` or plain object, or an entry is
 *   not an array or holds a non-string hotkey.
 * @throws RangeError when a coldkey or hotkey is not a valid SS58 address.
 */
export function inspectColdkeyHotkeyMap(map: ColdkeyHotkeyMap): ColdkeyHotkeyMapReport {
  const { coldkeys, entries } = snapshotMap(map);
  const owners = new Map<string, string[]>();
  let pairingCount = 0;
  for (const coldkey of coldkeys) {
    for (const hotkey of entries.get(coldkey)!) {
      pairingCount += 1;
      const list = owners.get(hotkey);
      if (list === undefined) owners.set(hotkey, [coldkey]);
      else if (!list.includes(coldkey)) list.push(coldkey);
    }
  }

  const hotkeys = [...owners.keys()].sort(compareStrings);
  const perColdkey = coldkeys.map((coldkey): ColdkeyHotkeys => {
    const hotkeysOf = [...entries.get(coldkey)!].sort(compareStrings);
    return { coldkey, hotkeys: hotkeysOf, hotkeyCount: hotkeysOf.length };
  });
  const perHotkey = hotkeys.map((hotkey): HotkeyOwners => {
    const coldkeysOf = owners.get(hotkey)!.sort(compareStrings);
    return { hotkey, coldkeys: coldkeysOf, ownerCount: coldkeysOf.length };
  });

  return {
    coldkeys,
    hotkeys,
    coldkeyCount: coldkeys.length,
    hotkeyCount: hotkeys.length,
    pairingCount,
    allExclusive: owners.size === 0 || [...owners.values()].every((list) => list.length === 1),
    perColdkey,
    perHotkey,
  };
}

function readOptionalColdkey(args: Args): string | undefined {
  const { coldkey } = args;
  if (coldkey === undefined) return undefined;
  assertAddress("coldkey", coldkey);
  return coldkey;
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort(compareStrings)) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function coldkeyHotkeyMapInspectorToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return definition;
}

/**
 * Build the `sn0_coldkey_hotkey_map_inspector` tool: its registry definition
 * and `tools/call` handler keyed by its qualified name.
 *
 * The map is validated once, up front. The handler rejects key-material,
 * extrinsic-style, and unknown arguments, validates the optional coldkey,
 * asks the guard to approve a non-mutating hub call, then returns the whole
 * map report or, when a coldkey is given, the listing of that coldkey's
 * hotkeys. Failures are thrown so `handleMcpRequest` reports them as tool
 * errors.
 */
export function buildColdkeyHotkeyMapInspectorTool(deps: ColdkeyHotkeyMapInspectorDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { map, guard, now } = deps;
  validateColdkeyHotkeyMap(map);
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const coldkey = readOptionalColdkey(args);
    const decision = guard.check({
      toolName: COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return coldkey === undefined ? inspectColdkeyHotkeyMap(map) : listHotkeysForColdkey(map, coldkey);
  };

  return {
    definition: coldkeyHotkeyMapInspectorToolDefinition(),
    handlers: { [COLDKEY_HOTKEY_MAP_INSPECTOR_TOOL]: handler },
  };
}
