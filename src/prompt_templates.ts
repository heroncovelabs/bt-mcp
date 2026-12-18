/**
 * Read-only MCP prompt templates for subnet diagnostics and governance inspection.
 *
 * Prompts follow the MCP `prompts/list` / `prompts/get` shapes. Arguments are
 * validated against strict patterns before being interpolated, unknown
 * arguments are rejected, and every rendered message instructs the model to use
 * only the hub's read-only tools and never to sign or submit extrinsics.
 */

import { qualifyToolName } from "./registry.js";
import { HUB_NETUID } from "./tools.js";

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;
const DEFAULT_TOP_LIMIT = 10;
const MAX_TOP_LIMIT = 256;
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

const PROMPT_SPECS: readonly PromptSpec[] = [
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
        { name: "netuid", description: "Subnet netuid", required: true },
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
