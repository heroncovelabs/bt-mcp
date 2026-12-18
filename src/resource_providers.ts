/**
 * Read-only MCP resources for Finney chain and subnet state.
 *
 * Serves the MCP `resources/list`, `resources/templates/list` and
 * `resources/read` shapes for three URIs:
 *
 * - `bittensor://finney/status`: head-of-chain snapshot.
 * - `bittensor://subnet/{netuid}/epoch`: epoch timing of a subnet.
 * - `bittensor://subnet/{netuid}/metagraph`: neurons and stake of a subnet.
 *
 * URIs are matched exactly (no query strings, fragments, trailing slashes or
 * leading zeros in the netuid). Chain data comes from an injected
 * `ChainReader`, and contents are canonical JSON so reads are deterministic.
 */

import { computeFinneyEpoch } from "./epoch_math.js";
import { canonicalStringify } from "./json_canonical.js";
import { formatTao, type ChainReader, type NeuronInfo } from "./tools.js";

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
const MIME_TYPE = "application/json";

export const FINNEY_STATUS_URI = "bittensor://finney/status";
export const SUBNET_EPOCH_URI_TEMPLATE = "bittensor://subnet/{netuid}/epoch";
export const SUBNET_METAGRAPH_URI_TEMPLATE = "bittensor://subnet/{netuid}/metagraph";

const SUBNET_URI_PATTERN = /^bittensor:\/\/subnet\/(0|[1-9][0-9]*)\/(epoch|metagraph)$/;

/** A concrete resource as listed by `resources/list`. */
export interface ResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

/** A parameterised resource as listed by `resources/templates/list`. */
export interface ResourceTemplateDefinition {
  uriTemplate: string;
  name: string;
  description: string;
  mimeType: string;
}

/** One text content entry of a `resources/read` result. */
export interface ResourceContent {
  uri: string;
  mimeType: string;
  text: string;
}

/** Result of `resources/read`. */
export interface ReadResourceResult {
  contents: ResourceContent[];
}

type SubnetResourceKind = "epoch" | "metagraph";

/** A validated resource URI. */
export type ResolvedResource =
  | { kind: "status" }
  | { kind: SubnetResourceKind; netuid: number };

function assertNetuid(netuid: number): void {
  if (!Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}, got ${String(netuid)}`);
  }
}

function subnetUri(netuid: number, kind: SubnetResourceKind): string {
  return `bittensor://subnet/${netuid}/${kind}`;
}

/**
 * Validate a resource URI and identify the resource it names.
 *
 * @throws TypeError if the URI is not a string or names no known resource.
 * @throws RangeError if the netuid is outside `0..65535`.
 */
export function resolveResourceUri(uri: string): ResolvedResource {
  if (typeof uri !== "string") {
    throw new TypeError("uri must be a string");
  }
  if (uri === FINNEY_STATUS_URI) {
    return { kind: "status" };
  }
  const match = SUBNET_URI_PATTERN.exec(uri);
  if (match === null) {
    throw new TypeError(`unknown resource URI ${JSON.stringify(uri)}`);
  }
  const netuid = Number(match[1]);
  assertNetuid(netuid);
  return { kind: match[2] as SubnetResourceKind, netuid };
}

/**
 * Concrete resources for `resources/list`: the chain status followed by the
 * epoch and metagraph resources of each given netuid, in ascending netuid order
 * with duplicates removed.
 *
 * @throws RangeError if a netuid is outside `0..65535`.
 */
export function listResources(netuids: readonly number[] = []): ResourceDefinition[] {
  netuids.forEach(assertNetuid);
  const resources: ResourceDefinition[] = [
    {
      uri: FINNEY_STATUS_URI,
      name: "finney_status",
      description: "Current Finney head block, hash, and runtime spec version.",
      mimeType: MIME_TYPE,
    },
  ];
  for (const netuid of [...new Set(netuids)].sort((a, b) => a - b)) {
    resources.push(
      {
        uri: subnetUri(netuid, "epoch"),
        name: `subnet_${netuid}_epoch`,
        description: `Epoch timing of subnet ${netuid}.`,
        mimeType: MIME_TYPE,
      },
      {
        uri: subnetUri(netuid, "metagraph"),
        name: `subnet_${netuid}_metagraph`,
        description: `Metagraph of subnet ${netuid}: neurons, stake, and incentive.`,
        mimeType: MIME_TYPE,
      },
    );
  }
  return resources;
}

/** Parameterised subnet resources for `resources/templates/list`. */
export function listResourceTemplates(): ResourceTemplateDefinition[] {
  return [
    {
      uriTemplate: SUBNET_EPOCH_URI_TEMPLATE,
      name: "subnet_epoch",
      description: "Epoch timing of a subnet: tempo, last and next epoch blocks.",
      mimeType: MIME_TYPE,
    },
    {
      uriTemplate: SUBNET_METAGRAPH_URI_TEMPLATE,
      name: "subnet_metagraph",
      description: "Metagraph of a subnet: neurons, stake, and incentive.",
      mimeType: MIME_TYPE,
    },
  ];
}

function readStatus(chain: ChainReader): unknown {
  const { network, blockNumber, blockHash, specVersion } = chain.chainStatus();
  return { network, blockNumber, blockHash, specVersion };
}

/** A tempo of zero disables epochs, reported as `null` epoch fields. */
function readEpoch(chain: ChainReader, netuid: number): unknown {
  const tempo = chain.subnetTempo(netuid);
  if (tempo === undefined) {
    throw new Error(`subnet ${netuid} does not exist`);
  }
  const block = chain.chainStatus().blockNumber;
  if (tempo === 0) {
    return {
      netuid,
      tempo,
      block,
      epochIndex: null,
      blocksSinceLastEpoch: null,
      blocksUntilNextEpoch: null,
      lastEpochBlock: null,
      nextEpochBlock: null,
    };
  }
  return computeFinneyEpoch(block, netuid, tempo);
}

function neuronJson(neuron: NeuronInfo): unknown {
  return {
    uid: neuron.uid,
    hotkey: neuron.hotkey,
    stakeRao: neuron.stakeRao.toString(),
    incentive: neuron.incentive,
    validatorPermit: neuron.validatorPermit,
    active: neuron.active,
  };
}

function readMetagraph(chain: ChainReader, netuid: number): unknown {
  const neurons = chain.metagraph(netuid);
  if (neurons === undefined) {
    throw new Error(`subnet ${netuid} does not exist`);
  }
  const totalStakeRao = neurons.reduce((sum, n) => sum + n.stakeRao, 0n);
  return {
    netuid,
    block: chain.chainStatus().blockNumber,
    neuronCount: neurons.length,
    activeCount: neurons.filter((n) => n.active).length,
    validatorCount: neurons.filter((n) => n.validatorPermit).length,
    totalStakeRao: totalStakeRao.toString(),
    totalStakeTao: formatTao(totalStakeRao),
    neurons: [...neurons].sort((a, b) => a.uid - b.uid).map(neuronJson),
  };
}

/**
 * Handle `resources/read`: resolve `uri` and return its JSON contents.
 *
 * @throws TypeError or RangeError for unknown or malformed URIs.
 * @throws Error when the subnet named by the URI does not exist.
 */
export function readResource(chain: ChainReader, uri: string): ReadResourceResult {
  const resource = resolveResourceUri(uri);
  let value: unknown;
  switch (resource.kind) {
    case "status":
      value = readStatus(chain);
      break;
    case "epoch":
      value = readEpoch(chain, resource.netuid);
      break;
    case "metagraph":
      value = readMetagraph(chain, resource.netuid);
      break;
  }
  return { contents: [{ uri, mimeType: MIME_TYPE, text: canonicalStringify(value) }] };
}
