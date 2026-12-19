/**
 * Ready-to-paste Bitts Agent integration manifests for Bittensor subnet monitoring.
 *
 * `generateBittsIntegration` renders two JSON documents: a Bitts Agent skill
 * that polls a fixed set of subnets, and the MCP bridge manifest that launches
 * bt-mcp over stdio for that skill. The bridge is pinned read-only, exposes only
 * the monitoring tools, and never carries secrets: the endpoint is validated
 * through `parseServerConfig` and must not embed credentials, query strings or
 * fragments. Output depends only on the options, so it is byte-for-byte stable.
 */

import { DEFAULT_ARGS, DEFAULT_COMMAND, DEFAULT_SERVER_NAME } from "./client_config.js";
import { FINNEY_ENDPOINT, parseServerConfig } from "./config.js";
import { listToolDefinitions } from "./tools.js";

export interface BittsIntegrationOptions {
  /** Subnets to monitor; integers in [0, 65535]. Sorted and de-duplicated. */
  netuids: readonly number[];
  /** Skill identifier; lowercase letters, digits and `-` only. */
  skillName?: string;
  /** Key the MCP bridge is registered under; letters, digits, `_` and `-` only. */
  serverName?: string;
  /** Subtensor endpoint; must be an `https:` or `wss:` URL without credentials. */
  endpoint?: string;
  /** Seconds between monitoring runs. */
  pollIntervalSeconds?: number;
  /** Number of top neurons requested per metagraph summary. */
  topNeurons?: number;
}

export interface BittsToolRef {
  name: string;
  description: string;
}

export interface BittsSkillStep {
  tool: string;
  arguments: Record<string, number>;
}

export interface BittsSkillManifest {
  schemaVersion: 1;
  kind: "skill";
  name: string;
  description: string;
  bridge: string;
  netuids: number[];
  schedule: { everySeconds: number };
  permissions: { readOnly: true; signing: false; transfers: false };
  tools: BittsToolRef[];
  steps: BittsSkillStep[];
}

export interface BittsBridgeManifest {
  schemaVersion: 1;
  kind: "mcp-bridge";
  name: string;
  transport: "stdio";
  command: string;
  args: string[];
  env: Record<string, string>;
  readOnly: true;
  allowedTools: string[];
}

export interface BittsIntegration {
  skill: string;
  bridge: string;
}

export const DEFAULT_SKILL_NAME = "bittensor-subnet-monitor";
export const DEFAULT_POLL_INTERVAL_SECONDS = 300;
export const MIN_POLL_INTERVAL_SECONDS = 12;
export const MAX_POLL_INTERVAL_SECONDS = 86_400;
export const DEFAULT_TOP_NEURONS = 10;
export const MAX_TOP_NEURONS = 256;
export const MAX_MONITORED_SUBNETS = 64;

/** Unqualified names of the read-only tools a monitoring skill needs. */
const CHAIN_STATUS_TOOL = "finney_chain_status";
const PER_SUBNET_TOOLS: readonly string[] = ["subnet_epoch_window", "subnet_metagraph_summary"];
const MONITORING_TOOLS: readonly string[] = [CHAIN_STATUS_TOOL, ...PER_SUBNET_TOOLS];

const MAX_NETUID = 65_535;
const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Thrown when Bitts integration options are invalid. */
export class BittsIntegrationError extends Error {
  constructor(message: string) {
    super(`BittsIntegration: ${message}`);
    this.name = "BittsIntegrationError";
  }
}

function parseNetuids(value: unknown): number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new BittsIntegrationError("netuids must be a non-empty array");
  }
  for (const [index, netuid] of value.entries()) {
    if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
      throw new BittsIntegrationError(
        `netuids[${index}] must be an integer in [0, ${MAX_NETUID}], got ${String(netuid)}`,
      );
    }
  }
  const unique = [...new Set(value as number[])].sort((a, b) => a - b);
  if (unique.length > MAX_MONITORED_SUBNETS) {
    throw new BittsIntegrationError(`at most ${MAX_MONITORED_SUBNETS} subnets can be monitored`);
  }
  return unique;
}

function parseName(field: string, value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new BittsIntegrationError(`${field} must match ${pattern.source}, got ${String(value)}`);
  }
  return value;
}

function parseBoundedInteger(field: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new BittsIntegrationError(`${field} must be an integer in [${min}, ${max}], got ${String(value)}`);
  }
  return value;
}

function parseEndpoint(value: unknown): string {
  let endpoint: string;
  try {
    endpoint = parseServerConfig({ endpoint: value }).endpoint;
  } catch (error) {
    throw new BittsIntegrationError((error as Error).message);
  }
  const url = new URL(endpoint);
  if (url.search !== "" || url.hash !== "") {
    throw new BittsIntegrationError("endpoint must not carry a query string or fragment");
  }
  return endpoint;
}

function assertOptions(options: unknown): asserts options is BittsIntegrationOptions {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new BittsIntegrationError("options must be an object");
  }
}

/** Registered monitoring tools keyed by their unqualified name. */
function monitoringTools(): Map<string, BittsToolRef> {
  const tools = new Map<string, BittsToolRef>();
  for (const tool of listToolDefinitions()) {
    if (MONITORING_TOOLS.includes(tool.name)) {
      tools.set(tool.name, { name: tool.qualifiedName, description: tool.description });
    }
  }
  return tools;
}

function qualifiedName(tools: Map<string, BittsToolRef>, name: string): string {
  return (tools.get(name) as BittsToolRef).name;
}

/** Build the Bitts Agent skill manifest that monitors `options.netuids`. */
export function buildBittsSkillManifest(options: BittsIntegrationOptions): BittsSkillManifest {
  assertOptions(options);
  const netuids = parseNetuids(options.netuids);
  const name = parseName("skillName", options.skillName ?? DEFAULT_SKILL_NAME, SKILL_NAME_PATTERN);
  const bridge = parseName("serverName", options.serverName ?? DEFAULT_SERVER_NAME, SERVER_NAME_PATTERN);
  const everySeconds = parseBoundedInteger(
    "pollIntervalSeconds",
    options.pollIntervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS,
    MIN_POLL_INTERVAL_SECONDS,
    MAX_POLL_INTERVAL_SECONDS,
  );
  const limit = parseBoundedInteger("topNeurons", options.topNeurons ?? DEFAULT_TOP_NEURONS, 1, MAX_TOP_NEURONS);

  const tools = monitoringTools();
  const steps: BittsSkillStep[] = [{ tool: qualifiedName(tools, CHAIN_STATUS_TOOL), arguments: {} }];
  for (const netuid of netuids) {
    steps.push(
      { tool: qualifiedName(tools, "subnet_epoch_window"), arguments: { netuid } },
      { tool: qualifiedName(tools, "subnet_metagraph_summary"), arguments: { netuid, limit } },
    );
  }

  const subnets = `subnet${netuids.length === 1 ? "" : "s"} ${netuids.join(", ")}`;
  return {
    schemaVersion: 1,
    kind: "skill",
    name,
    description: `Monitor Bittensor ${subnets} through the read-only ${bridge} MCP bridge.`,
    bridge,
    netuids,
    schedule: { everySeconds },
    permissions: { readOnly: true, signing: false, transfers: false },
    tools: MONITORING_TOOLS.map((tool) => tools.get(tool) as BittsToolRef),
    steps,
  };
}

/** Build the read-only MCP bridge manifest the skill connects through. */
export function buildBittsBridgeManifest(options: BittsIntegrationOptions): BittsBridgeManifest {
  assertOptions(options);
  const tools = monitoringTools();
  return {
    schemaVersion: 1,
    kind: "mcp-bridge",
    name: parseName("serverName", options.serverName ?? DEFAULT_SERVER_NAME, SERVER_NAME_PATTERN),
    transport: "stdio",
    command: DEFAULT_COMMAND,
    args: [...DEFAULT_ARGS],
    env: {
      BT_MCP_ENDPOINT: parseEndpoint(options.endpoint ?? FINNEY_ENDPOINT),
      BT_MCP_READ_ONLY: "true",
      BT_MCP_ALLOW_MUTATIONS: "false",
    },
    readOnly: true,
    allowedTools: MONITORING_TOOLS.map((tool) => qualifiedName(tools, tool)),
  };
}

function renderJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Render the skill and bridge manifests as ready-to-paste JSON documents. */
export function generateBittsIntegration(options: BittsIntegrationOptions): BittsIntegration {
  const skill = buildBittsSkillManifest(options);
  const bridge = buildBittsBridgeManifest(options);
  return { skill: renderJson(skill), bridge: renderJson(bridge) };
}
