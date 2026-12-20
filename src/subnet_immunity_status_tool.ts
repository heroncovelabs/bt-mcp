/**
 * Strictly read-only MCP tool `subnet_immunity_status`.
 *
 * Reports whether a subnet is still inside its immunity period, mirroring
 * subtensor's rule that a subnet is immune while
 * `currentBlock - registeredAtBlock < immunityPeriod`. Registration blocks,
 * immunity periods and the current block are all injected, so every output is
 * a deterministic plain JSON value. The tool never signs or submits extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified in `buildSubnetImmunityStatusTool` under the hub netuid. */
export const SUBNET_IMMUNITY_STATUS_TOOL_NAME = "subnet_immunity_status";

const MAX_BLOCK = 0xffff_ffff;
const MAX_NETUID = 65_535;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["netuid", "block"]);

/** Arguments that would indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "sign",
  "signature",
  "stake",
  "submit",
  "transfer",
  "unstake",
];

/** Injected registration record for one subnet. */
export interface SubnetRegistration {
  /** Subnet identifier (u16). */
  netuid: number;
  /** Block at which the subnet was registered (u32). */
  registeredAtBlock: number;
  /** Immunity period in blocks (u32); 0 means the subnet is never immune. */
  immunityPeriod: number;
}

/** Injected registration and block state the status is computed from. */
export interface SubnetImmunityState extends SubnetRegistration {
  /** Current block height (u32); must not precede `registeredAtBlock`. */
  currentBlock: number;
  /** Optional network label echoed in the summary. */
  network?: string;
}

/** Deterministic immunity status for one subnet at one block. */
export interface SubnetImmunityStatus {
  netuid: number;
  registeredAtBlock: number;
  currentBlock: number;
  immunityPeriod: number;
  /** `currentBlock - registeredAtBlock`. */
  blocksSinceRegistration: number;
  /** First block at which the subnet is no longer immune: `registeredAtBlock + immunityPeriod`. */
  immunityEndBlock: number;
  /** True while `blocksSinceRegistration < immunityPeriod`. */
  inImmunity: boolean;
  /** Blocks until immunity ends; 0 once it has ended. */
  blocksRemaining: number;
  /** Human-readable one-line summary. */
  summary: string;
}

const TOOL: SubnetTool = {
  name: SUBNET_IMMUNITY_STATUS_TOOL_NAME,
  description:
    "Strictly read-only subnet immunity status: whether a subnet is inside its immunity period and how " +
    "many blocks remain, from injected registration and block state. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
      block: {
        type: "integer",
        minimum: 0,
        maximum: MAX_BLOCK,
        description: "Block height to evaluate; defaults to the injected current block",
      },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetImmunityStatusToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    { netuid: HUB_NETUID, tools: [{ ...TOOL, inputSchema: { ...TOOL.inputSchema } }] },
  ]);
  return definition;
}

export const SUBNET_IMMUNITY_STATUS_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

function assertInteger(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, got ${String(value)}`);
  }
  return value;
}

function summarize(s: Omit<SubnetImmunityStatus, "summary">, network: string | undefined): string {
  const prefix = network === undefined ? `SN${s.netuid}` : `SN${s.netuid} (${network})`;
  if (s.inImmunity) {
    return `${prefix} at block #${s.currentBlock}: immune for ${s.blocksRemaining} more blocks (until #${s.immunityEndBlock})`;
  }
  return `${prefix} at block #${s.currentBlock}: not immune (immunity ended at #${s.immunityEndBlock})`;
}

/**
 * Evaluate the immunity status of the subnet described by `state`.
 *
 * @throws TypeError when `state` is not an object.
 * @throws RangeError when `netuid` is not a u16 integer, a block or the
 *   immunity period is not a u32 integer, or `currentBlock` precedes
 *   `registeredAtBlock`.
 */
export function evaluateSubnetImmunity(state: SubnetImmunityState): SubnetImmunityStatus {
  if (state === null || typeof state !== "object") {
    throw new TypeError("state must be an object");
  }
  const netuid = assertInteger("netuid", state.netuid, 0, MAX_NETUID);
  const registeredAtBlock = assertInteger("registeredAtBlock", state.registeredAtBlock, 0, MAX_BLOCK);
  const currentBlock = assertInteger("currentBlock", state.currentBlock, 0, MAX_BLOCK);
  const immunityPeriod = assertInteger("immunityPeriod", state.immunityPeriod, 0, MAX_BLOCK);
  if (currentBlock < registeredAtBlock) {
    throw new RangeError(
      `currentBlock ${currentBlock} precedes registeredAtBlock ${registeredAtBlock} for netuid ${netuid}`,
    );
  }

  const blocksSinceRegistration = currentBlock - registeredAtBlock;
  const immunityEndBlock = registeredAtBlock + immunityPeriod;
  const inImmunity = blocksSinceRegistration < immunityPeriod;
  const status = {
    netuid,
    registeredAtBlock,
    currentBlock,
    immunityPeriod,
    blocksSinceRegistration,
    immunityEndBlock,
    inImmunity,
    blocksRemaining: inImmunity ? immunityEndBlock - currentBlock : 0,
  };
  return { ...status, summary: summarize(status, state.network) };
}

export interface SubnetImmunityStatusToolDeps {
  /** Injected subnet registrations; looked up by netuid on every tools/call. */
  registrations: readonly SubnetRegistration[];
  /** Injected current block height used when a call omits `block`. */
  currentBlock: number;
  /** Optional network label echoed in summaries. */
  network?: string;
  guard: CallGuard;
  /** Injected clock used for guard rate limiting. */
  now: () => number;
}

/**
 * Build the `sn0_subnet_immunity_status` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler rejects unknown (including mutating-looking) arguments, validates
 * `netuid` and `block`, then asks the guard to approve a non-mutating call
 * before evaluating the injected registration. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetImmunityStatusTool(deps: SubnetImmunityStatusToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { registrations, currentBlock, network, guard, now } = deps;
  const encoder = new TextEncoder();
  const definition = subnetImmunityStatusToolDefinition();
  const qualifiedName = definition.qualifiedName;

  const handler: ToolHandler = (args) => {
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      throw new TypeError("arguments must be an object");
    }
    for (const key of Object.keys(args).sort()) {
      if (MUTATING_ARG_KEYS.includes(key)) {
        throw new TypeError(`argument "${key}" is not accepted; ${qualifiedName} is read-only`);
      }
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${qualifiedName} is read-only`);
      }
    }
    const netuid = assertInteger("netuid", args.netuid, 0, MAX_NETUID);
    const block = args.block === undefined ? undefined : assertInteger("block", args.block, 0, MAX_BLOCK);

    const decision = guard.check({
      toolName: qualifiedName,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const registration = registrations.find((entry) => entry.netuid === netuid);
    if (registration === undefined) {
      throw new RangeError(`netuid ${netuid} has no injected registration`);
    }
    return evaluateSubnetImmunity({
      netuid,
      registeredAtBlock: registration.registeredAtBlock,
      immunityPeriod: registration.immunityPeriod,
      currentBlock: block ?? currentBlock,
      network,
    });
  };

  return {
    definition,
    handlers: { [qualifiedName]: handler },
  };
}
