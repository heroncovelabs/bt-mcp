/**
 * Read-only MCP prompt templates for Bittensor operator workflows: subnet
 * diagnostics, epoch-window checks, validator weight audits, hyperparameter
 * comparisons, and governance inspection.
 *
 * Prompts follow the MCP `prompts/list` / `prompts/get` shapes, and
 * {@link handlePromptsList} / {@link handlePromptsGet} wrap them as JSON-RPC
 * responses. Arguments are validated against strict patterns before being
 * interpolated, unknown arguments are rejected, and every rendered message
 * instructs the model to use only the hub's read-only tools and never to sign
 * or submit extrinsics.
 */

import { qualifyToolName } from "./registry.js";
import { INVALID_PARAMS, type JsonRpcResponse } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
const DEFAULT_TOP_LIMIT = 10;
const MAX_TOP_LIMIT = 256;
const DEFAULT_EPOCH_MARGIN_BLOCKS = 10;
const MAX_EPOCH_MARGIN_BLOCKS = 7_200;
const DECIMAL_PATTERN = /^\d{1,5}$/;
const PROPOSAL_HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;

const READ_ONLY_NOTICE =
  "Use only read-only tools. Never sign, submit, or prepare extrinsics, and never ask for " +
  "seeds, mnemonics, or private keys.";

/** One argument accepted by a prompt, as listed by `prompts/list`. */
export interface PromptArgument {
  name: string;
  description: string;
  required: boolean;
}

/** A prompt definition as listed by `prompts/list`. */
export interface PromptDefinition {
  name: string;
  description: string;
  arguments: PromptArgument[];
}

/** A single text message of a rendered prompt. */
export interface PromptMessage {
  role: "user";
  content: { type: "text"; text: string };
}

/** Result of `prompts/get` for a read-only prompt. */
export interface RenderedPrompt {
  description: string;
  messages: PromptMessage[];
}

type Args = Record<string, unknown>;

interface PromptSpec {
  definition: PromptDefinition;
  render: (args: Args) => string;
}

function toolName(name: string): string {
  return qualifyToolName(HUB_NETUID, name);
}

/**
 * Parse an integer argument given as a decimal string (the MCP wire format) or
 * a number, within `[min, max]`.
 */
function readInteger(args: Args, key: string, min: number, max: number): number {
  const value = args[key];
  const parsed =
    typeof value === "string" && DECIMAL_PATTERN.test(value) ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new RangeError(`${key} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function readProposalHash(args: Args): string {
  const { proposalHash } = args;
  if (typeof proposalHash !== "string" || !PROPOSAL_HASH_PATTERN.test(proposalHash)) {
    throw new TypeError("proposalHash must be a 0x-prefixed 32-byte hex hash");
  }
  return proposalHash.toLowerCase();
}

function renderSubnetDiagnostics(args: Args): string {
  const netuid = readInteger(args, "netuid", 0, MAX_NETUID);
  const limit =
    args.limit === undefined ? DEFAULT_TOP_LIMIT : readInteger(args, "limit", 1, MAX_TOP_LIMIT);
  return [
    `Diagnose the health of Bittensor subnet ${netuid}.`,
    "",
    "Steps:",
    `1. Call ${toolName("finney_chain_status")} to record the current block and runtime spec version.`,
    `2. Call ${toolName("subnet_epoch_window")} with {"netuid": ${netuid}} and report the tempo and blocks until the next epoch.`,
    `3. Call ${toolName("subnet_metagraph_summary")} with {"netuid": ${netuid}, "limit": ${limit}} and report neuron, active, and validator counts, total stake, and the top ${limit} neurons by incentive.`,
    "4. Flag anomalies such as disabled epochs, few active neurons, or stake concentrated in a single neuron.",
    "",
    READ_ONLY_NOTICE,
  ].join("\n");
}

function renderGovernanceInspection(args: Args): string {
  const target =
    args.proposalHash === undefined
      ? "all open governance proposals"
      : `governance proposal ${readProposalHash(args)}`;
  return [
    `Inspect ${target} on the Finney network.`,
    "",
    "Steps:",
    `1. Call ${toolName("finney_chain_status")} to anchor the inspection to the current block and runtime spec version.`,
    "2. Summarise each proposal's call, proposer, vote tallies, threshold, and voting deadline from chain state.",
    "3. Explain the effect the proposal would have if enacted, without recommending how to vote.",
    "",
    READ_ONLY_NOTICE,
  ].join("\n");
}

function renderDiagnoseSubnet(args: Args): string {
  const netuid = readInteger(args, "netuid", 0, MAX_NETUID);
  const focus =
    args.uid === undefined
      ? "Identify the neurons with the lowest incentive and possible causes."
      : `Focus on neuron uid ${readInteger(args, "uid", 0, MAX_NETUID)}: report whether it is active, its stake, and its incentive rank.`;
  return [
    `Triage operator issues on Bittensor subnet ${netuid}.`,
    "",
    "Steps:",
    `1. Call ${toolName("finney_chain_status")} to confirm the node is synced and record the current block.`,
    `2. Call ${toolName("subnet_epoch_window")} with {"netuid": ${netuid}} to check that epochs are advancing.`,
    `3. Call ${toolName("subnet_metagraph_summary")} with {"netuid": ${netuid}, "limit": ${MAX_TOP_LIMIT}} to load the metagraph.`,
    `4. ${focus}`,
    "5. Summarise the likely root cause and the read-only checks an operator should repeat next.",
    "",
    READ_ONLY_NOTICE,
  ].join("\n");
}

function renderCheckEpochWindow(args: Args): string {
  const netuid = readInteger(args, "netuid", 0, MAX_NETUID);
  const margin =
    args.marginBlocks === undefined
      ? DEFAULT_EPOCH_MARGIN_BLOCKS
      : readInteger(args, "marginBlocks", 0, MAX_EPOCH_MARGIN_BLOCKS);
  return [
    `Check the epoch window of Bittensor subnet ${netuid}.`,
    "",
    "Steps:",
    `1. Call ${toolName("finney_chain_status")} to record the current block.`,
    `2. Call ${toolName("subnet_epoch_window")} with {"netuid": ${netuid}} and report the tempo, the last and next epoch blocks, and blocks until the next epoch.`,
    `3. State whether the next epoch is within ${margin} blocks; if so, warn that weight updates and registrations may land in the next epoch.`,
    "",
    READ_ONLY_NOTICE,
  ].join("\n");
}

function renderAuditValidatorWeights(args: Args): string {
  const netuid = readInteger(args, "netuid", 0, MAX_NETUID);
  const limit =
    args.limit === undefined ? DEFAULT_TOP_LIMIT : readInteger(args, "limit", 1, MAX_TOP_LIMIT);
  return [
    `Audit validator weights on Bittensor subnet ${netuid}.`,
    "",
    "Steps:",
    `1. Call ${toolName("finney_chain_status")} to anchor the audit to the current block.`,
    `2. Call ${toolName("subnet_epoch_window")} with {"netuid": ${netuid}} to determine how many blocks the current weights have been in effect.`,
    `3. Call ${toolName("subnet_metagraph_summary")} with {"netuid": ${netuid}, "limit": ${limit}} and report the validator count, total stake, and the top ${limit} neurons by incentive.`,
    "4. Flag stake concentrated in few validators and incentive concentrated in few miners, which suggest stale or colluding weights.",
    "",
    READ_ONLY_NOTICE,
  ].join("\n");
}

function renderCompareSubnetHyperparams(args: Args): string {
  const left = readInteger(args, "netuidA", 0, MAX_NETUID);
  const right = readInteger(args, "netuidB", 0, MAX_NETUID);
  if (left === right) {
    throw new RangeError("netuidA and netuidB must be different subnets");
  }
  return [
    `Compare the hyperparameters of Bittensor subnets ${left} and ${right}.`,
    "",
    "Steps:",
    `1. Call ${toolName("finney_chain_status")} to record the current block so both subnets are read at the same height.`,
    `2. Call ${toolName("subnet_epoch_window")} with {"netuid": ${left}} and with {"netuid": ${right}} and compare their tempo and epoch timing.`,
    `3. Call ${toolName("subnet_metagraph_summary")} with {"netuid": ${left}} and with {"netuid": ${right}} and compare neuron, active, and validator counts and total stake.`,
    "4. Present the differences as a side-by-side table and explain their operational impact.",
    "",
    READ_ONLY_NOTICE,
  ].join("\n");
}

const NETUID_ARGUMENT: PromptArgument = {
  name: "netuid",
  description: "Subnet netuid",
  required: true,
};

const PROMPT_SPECS: readonly PromptSpec[] = [
  {
    definition: {
      name: "audit-validator-weights",
      description: "Audit validator stake and weight concentration on a subnet using read-only tools.",
      arguments: [
        NETUID_ARGUMENT,
        {
          name: "limit",
          description: `Number of top neurons to report (1-${MAX_TOP_LIMIT}, default ${DEFAULT_TOP_LIMIT})`,
          required: false,
        },
      ],
    },
    render: renderAuditValidatorWeights,
  },
  {
    definition: {
      name: "check-epoch-window",
      description: "Check how close a subnet is to its next epoch using read-only tools.",
      arguments: [
        NETUID_ARGUMENT,
        {
          name: "marginBlocks",
          description: `Warn when the next epoch is within this many blocks (0-${MAX_EPOCH_MARGIN_BLOCKS}, default ${DEFAULT_EPOCH_MARGIN_BLOCKS})`,
          required: false,
        },
      ],
    },
    render: renderCheckEpochWindow,
  },
  {
    definition: {
      name: "compare-subnet-hyperparams",
      description: "Compare the epoch and metagraph parameters of two subnets using read-only tools.",
      arguments: [
        { name: "netuidA", description: "First subnet netuid", required: true },
        { name: "netuidB", description: "Second subnet netuid", required: true },
      ],
    },
    render: renderCompareSubnetHyperparams,
  },
  {
    definition: {
      name: "diagnose-subnet",
      description: "Triage operator issues on a subnet, optionally focused on one neuron.",
      arguments: [
        NETUID_ARGUMENT,
        { name: "uid", description: "Optional neuron uid to focus on", required: false },
      ],
    },
    render: renderDiagnoseSubnet,
  },
  {
    definition: {
      name: "governance_inspection",
      description: "Inspect Finney governance proposals using read-only chain queries.",
      arguments: [
        {
          name: "proposalHash",
          description: "Optional 0x-prefixed proposal hash; omit to inspect all open proposals",
          required: false,
        },
      ],
    },
    render: renderGovernanceInspection,
  },
  {
    definition: {
      name: "subnet_diagnostics",
      description: "Diagnose a subnet's epoch timing and metagraph health using read-only tools.",
      arguments: [
        NETUID_ARGUMENT,
        {
          name: "limit",
          description: `Number of top neurons to report (1-${MAX_TOP_LIMIT}, default ${DEFAULT_TOP_LIMIT})`,
          required: false,
        },
      ],
    },
    render: renderSubnetDiagnostics,
  },
];

function copyDefinition(definition: PromptDefinition): PromptDefinition {
  return { ...definition, arguments: definition.arguments.map((arg) => ({ ...arg })) };
}

/** Definitions of every read-only prompt, sorted by name. */
export function listReadOnlyPrompts(): PromptDefinition[] {
  return PROMPT_SPECS.map((spec) => copyDefinition(spec.definition));
}

/**
 * Render a read-only prompt by name.
 *
 * Throws for unknown prompts, unknown or missing required arguments, and
 * argument values that fail validation.
 */
export function renderReadOnlyPrompt(name: string, args: Args = {}): RenderedPrompt {
  const spec = PROMPT_SPECS.find((candidate) => candidate.definition.name === name);
  if (spec === undefined) {
    throw new Error(`unknown prompt "${String(name)}"`);
  }
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new TypeError("prompt arguments must be an object");
  }

  const allowed = spec.definition.arguments.map((arg) => arg.name);
  for (const key of Object.keys(args).sort()) {
    if (!allowed.includes(key)) {
      throw new TypeError(`unknown argument "${key}" for prompt "${name}"`);
    }
  }
  for (const arg of spec.definition.arguments) {
    if (arg.required && args[arg.name] === undefined) {
      throw new TypeError(`missing required argument "${arg.name}" for prompt "${name}"`);
    }
  }

  return {
    description: spec.definition.description,
    messages: [{ role: "user", content: { type: "text", text: spec.render(args) } }],
  };
}

/** Handle MCP `prompts/list`: every prompt fits in one page, so no cursor is returned. */
export function handlePromptsList(id: JsonRpcResponse["id"]): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result: { prompts: listReadOnlyPrompts() } };
}

/**
 * Handle MCP `prompts/get` with params `{ name, arguments? }`.
 *
 * Malformed params, unknown prompts, and invalid arguments all yield a -32602
 * Invalid params error; this function never throws.
 */
export function handlePromptsGet(id: JsonRpcResponse["id"], params: unknown): JsonRpcResponse {
  const invalid = (reason: string): JsonRpcResponse => ({
    jsonrpc: "2.0",
    id,
    error: { code: INVALID_PARAMS, message: `Invalid params: ${reason}` },
  });

  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    return invalid("prompts/get params must be an object");
  }
  const { name, arguments: args = {} } = params as Args;
  if (typeof name !== "string") {
    return invalid("prompts/get requires a string name");
  }

  try {
    return { jsonrpc: "2.0", id, result: renderReadOnlyPrompt(name, args as Args) };
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }
}
