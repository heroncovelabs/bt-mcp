/**
 * Read-only `sn0_netuid_metadata_lookup` tool.
 *
 * Looks up the metadata of a single subnet by netuid in an injected catalog of
 * normalized {@link SubnetMetadata}. The catalog is never mutated and results
 * are fresh plain JSON values, so repeated lookups are deterministic. Calls
 * pass the `CallGuard` as non-mutating requests and never sign or submit
 * extrinsics.
 */

import type { CallGuard } from "./guard.js";
import type { SubnetMetadata } from "./netuid_catalog.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

const MAX_NETUID = 65_535;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "sign",
  "signature",
  "submit",
];

export interface NetuidMetadataLookupToolDeps {
  /** Normalized subnet metadata, for example from `normalizeSubnetMetadata`. */
  catalog: readonly SubnetMetadata[];
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

/** Outcome of looking up one netuid; `metadata` is `null` when not found. */
export interface NetuidMetadataLookupResult {
  netuid: number;
  found: boolean;
  metadata: SubnetMetadata | null;
}

export interface NetuidMetadataLookupTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "netuid_metadata_lookup",
  description:
    "Look up subnet metadata (name, symbol, description, tags) by netuid in the subnet metadata catalog. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_netuid_metadata_lookup`. */
export const NETUID_METADATA_LOOKUP_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function assertNetuid(netuid: unknown): asserts netuid is number {
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
}

/**
 * Look up subnet `netuid` in `catalog`. Pure and deterministic: the catalog is
 * not mutated and a found entry is returned as a copy.
 *
 * Throws a `RangeError` when `netuid` is not a valid u16 integer or when the
 * catalog holds more than one entry for it, since the lookup would be ambiguous.
 */
export function lookupNetuidMetadata(catalog: readonly SubnetMetadata[], netuid: number): NetuidMetadataLookupResult {
  assertNetuid(netuid);
  const matches = catalog.filter((subnet) => subnet.netuid === netuid);
  if (matches.length > 1) {
    throw new RangeError(`catalog holds ${matches.length} entries for netuid ${netuid}`);
  }
  if (matches.length === 0) {
    return { netuid, found: false, metadata: null };
  }
  const [subnet] = matches;
  return {
    netuid,
    found: true,
    metadata: {
      netuid: subnet.netuid,
      name: subnet.name,
      symbol: subnet.symbol,
      description: subnet.description,
      tags: [...subnet.tags],
    },
  };
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${NETUID_METADATA_LOOKUP_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the tool definition and its `tools/call` handler.
 *
 * The handler rejects extrinsic-style and unknown arguments, asks the guard to
 * approve a non-mutating call, then looks the netuid up in the catalog. An
 * unknown netuid is reported as `found: false` rather than an error. Failures
 * are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildNetuidMetadataLookupTool(deps: NetuidMetadataLookupToolDeps): NetuidMetadataLookupTool {
  const { catalog, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): NetuidMetadataLookupResult => {
    assertReadOnlyArgs(args);
    const { netuid } = args;
    assertNetuid(netuid);
    const decision = guard.check({
      toolName: NETUID_METADATA_LOOKUP_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return lookupNetuidMetadata(catalog, netuid);
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [NETUID_METADATA_LOOKUP_TOOL]: handler } };
}
