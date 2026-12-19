/**
 * High-level read-only MCP tool `sn0_list_subnets`.
 *
 * Lists the active Bittensor subnets with their tempo, active neuron count and
 * public links, so an agent can discover subnets from a single call. Registered
 * netuids and published identities come from an injected `SubnetDirectoryReader`,
 * chain state from an injected `ChainReader` and time from an injected clock, so
 * outputs are deterministic plain JSON values.
 */

import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID, type ChainReader, type ReadOnlyToolDeps } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_list_subnets`. */
export const SUBNET_DIRECTORY_TOOL_NAME = "list_subnets";
export const SUBNET_DIRECTORY_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, SUBNET_DIRECTORY_TOOL_NAME);

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
/** Most subnets returned in one call, keeping responses concise. */
export const MAX_LIST_SUBNETS = 256;

/** Link kinds a subnet may publish, in output order. */
const LINK_KINDS = ["website", "github", "discord"] as const;
type LinkKind = (typeof LINK_KINDS)[number];

/** Public identity a subnet owner published on chain; every field is optional. */
export interface SubnetIdentity {
  name?: string;
  website?: string;
  github?: string;
  discord?: string;
}

/** Read-only view of the subnet registry and published subnet identities. */
export interface SubnetDirectoryReader {
  /** Netuids currently registered on chain, in any order. */
  subnetNetuids(): readonly number[];
  /** Identity published for subnet `netuid`, or `undefined` when there is none. */
  subnetIdentity(netuid: number): SubnetIdentity | undefined;
}

export interface SubnetDirectoryDeps extends ReadOnlyToolDeps {
  directory: SubnetDirectoryReader;
}

/** Public links of a subnet; `null` when absent or not an http(s) URL. */
export type SubnetLinks = Record<LinkKind, string | null>;

/** One active subnet of the directory. */
export interface SubnetDirectoryEntry {
  netuid: number;
  /** Published name, falling back to `sn<netuid>`. */
  name: string;
  tempo: number;
  activeNeurons: number;
  neuronCount: number;
  links: SubnetLinks;
}

/** Active subnets at the current head block, ordered by netuid. */
export interface SubnetDirectory {
  network: string;
  headBlock: number;
  /** Active subnets found, before `limit` is applied. */
  totalActive: number;
  /** True when `limit` dropped some active subnets. */
  truncated: boolean;
  subnets: SubnetDirectoryEntry[];
}

function readLimit(args: Record<string, unknown>): number {
  const { limit = MAX_LIST_SUBNETS } = args;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_SUBNETS) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_LIST_SUBNETS}`);
  }
  return limit;
}

/** Keep only absolute http(s) URLs, so agents never receive script or file links. */
function publicLink(value: string | undefined): string | null {
  if (value === undefined) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function readLinks(identity: SubnetIdentity | undefined): SubnetLinks {
  const links = {} as SubnetLinks;
  for (const kind of LINK_KINDS) {
    links[kind] = publicLink(identity?.[kind]);
  }
  return links;
}

/**
 * Describe subnet `netuid`, or return `null` when it is not active: it no longer
 * exists on chain, tempo 0 disables its epochs, or no neuron is active.
 */
function describeSubnet(
  chain: ChainReader,
  directory: SubnetDirectoryReader,
  netuid: number,
): SubnetDirectoryEntry | null {
  const tempo = chain.subnetTempo(netuid);
  const neurons = chain.metagraph(netuid);
  if (tempo === undefined || neurons === undefined || tempo === 0) return null;
  const activeNeurons = neurons.filter((n) => n.active).length;
  if (activeNeurons === 0) return null;

  const identity = directory.subnetIdentity(netuid);
  return {
    netuid,
    name: identity?.name?.trim() || `sn${netuid}`,
    tempo,
    activeNeurons,
    neuronCount: neurons.length,
    links: readLinks(identity),
  };
}

/**
 * List the active subnets at the current head block, ordered by netuid and
 * capped at `limit`. Duplicate registry netuids are listed once; throws when
 * the registry reports a netuid outside the u16 range.
 */
export function buildSubnetDirectory(
  chain: ChainReader,
  directory: SubnetDirectoryReader,
  limit: number = MAX_LIST_SUBNETS,
): SubnetDirectory {
  const netuids = [...new Set(directory.subnetNetuids())].sort((a, b) => a - b);
  for (const netuid of netuids) {
    if (!Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
      throw new RangeError(`registry returned invalid netuid ${netuid}`);
    }
  }
  const { network, blockNumber: headBlock } = chain.chainStatus();

  const active: SubnetDirectoryEntry[] = [];
  for (const netuid of netuids) {
    const entry = describeSubnet(chain, directory, netuid);
    if (entry !== null) active.push(entry);
  }
  return {
    network,
    headBlock,
    totalActive: active.length,
    truncated: active.length > limit,
    subnets: active.slice(0, limit),
  };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetDirectoryToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: SUBNET_DIRECTORY_TOOL_NAME,
          description:
            "Read-only directory of active Bittensor subnets: tempo, active neuron " +
            "count and public links (website, GitHub, Discord), ordered by netuid.",
          inputSchema: {
            type: "object",
            properties: {
              limit: {
                type: "integer",
                minimum: 1,
                maximum: MAX_LIST_SUBNETS,
                description: "Most subnets to return",
              },
            },
            required: [],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `tools/call` handler for `sn0_list_subnets`.
 *
 * The handler rejects any argument other than `limit`, asks the guard to
 * approve a non-mutating hub-level call, then reads chain state. Failures are
 * thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetDirectoryToolHandler(deps: SubnetDirectoryDeps): Record<string, ToolHandler> {
  const { chain, directory, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (key !== "limit") {
        throw new TypeError(`unknown argument "${key}"; ${SUBNET_DIRECTORY_QUALIFIED_NAME} is read-only`);
      }
    }
    const limit = readLimit(args);
    const decision = guard.check({
      toolName: SUBNET_DIRECTORY_QUALIFIED_NAME,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return buildSubnetDirectory(chain, directory, limit);
  };

  return { [SUBNET_DIRECTORY_QUALIFIED_NAME]: handler };
}
