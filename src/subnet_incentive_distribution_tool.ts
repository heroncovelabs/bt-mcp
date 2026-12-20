/**
 * Read-only `sn0_subnet_incentive_distribution` tool.
 *
 * Reports how a subnet's incentive vector (one value per uid) is distributed
 * across participants declared by the caller, where each participant owns a
 * set of uids: the incentive and share captured by each participant, and the
 * remainder held by uids no participant declared.
 *
 * The incentive vector comes from an injected `IncentiveVectorReader` and time
 * from an injected clock, so outputs are deterministic plain JSON values. Calls
 * pass the `CallGuard` as non-mutating requests and never sign or submit
 * extrinsics.
 */

import type { CallGuard } from "./guard.js";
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

/** A named participant owning a set of uids in the subnet. */
export interface DeclaredParticipant {
  /** Participant name; must be a non-empty string unique within the declarations. */
  name: string;
  /** Uids owned by the participant; each uid may be declared by one participant only. */
  uids: readonly number[];
}

/** Incentive vector of a subnet at a given block, indexed by uid. */
export interface IncentiveVectorSnapshot {
  block: number;
  /** Non-negative incentive of each uid (normalised float or raw u16). */
  incentives: readonly number[];
}

/** Read-only view of subnet state; implementations must not submit extrinsics. */
export interface IncentiveVectorReader {
  /** Incentive vector of a subnet, or `undefined` when the subnet does not exist. */
  incentiveVector(netuid: number): IncentiveVectorSnapshot | undefined;
}

export interface SubnetIncentiveDistributionToolDeps {
  reader: IncentiveVectorReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface ParticipantIncentiveRecord {
  name: string;
  /** Declared uids in ascending order. */
  uids: number[];
  /** Sum of the participant's uid incentives, rounded to 6 decimals. */
  incentive: number;
  /** Share of total incentive, in [0, 1]; 0 when total incentive is zero. */
  share: number;
  /** Declared uids earning zero incentive, in ascending order. */
  zeroIncentiveUids: number[];
}

export interface SubnetIncentiveDistribution {
  uidCount: number;
  /** Sum of the whole incentive vector, rounded to 6 decimals. */
  totalIncentive: number;
  /** Incentive held by declared uids, rounded to 6 decimals. */
  declaredIncentive: number;
  /** Share of total incentive held by declared uids; 0 when total incentive is zero. */
  declaredShare: number;
  /** Incentive held by uids no participant declared, rounded to 6 decimals. */
  undeclaredIncentive: number;
  /** Share of total incentive held by undeclared uids; 0 when total incentive is zero. */
  undeclaredShare: number;
  /** Uids no participant declared, in ascending order. */
  undeclaredUids: number[];
  /** Participants ordered by share descending, then name ascending. */
  participants: ParticipantIncentiveRecord[];
}

export interface SubnetIncentiveDistributionReport extends SubnetIncentiveDistribution {
  netuid: number;
  block: number;
}

export interface SubnetIncentiveDistributionTool {
  definition: RegisteredTool;
  /** `tools/call` handler keyed by the qualified tool name. */
  handlers: Record<string, ToolHandler>;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "subnet_incentive_distribution",
  description:
    "Report how a subnet's incentive vector is distributed across declared participants (sets of uids), including the undeclared remainder. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
      participants: {
        type: "array",
        description: "Participants and the uids each one owns",
        items: {
          type: "object",
          properties: {
            name: { type: "string", minLength: 1 },
            uids: { type: "array", items: { type: "integer", minimum: 0 } },
          },
          required: ["name", "uids"],
          additionalProperties: false,
        },
      },
    },
    required: ["netuid", "participants"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_subnet_incentive_distribution`. */
export const SUBNET_INCENTIVE_DISTRIBUTION_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

/** Round to 6 decimals; `+ 0` turns `-0` into `0` for stable JSON. */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6 + 0;
}

function share(part: number, total: number): number {
  return total === 0 ? 0 : part / total;
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Summarise how an incentive vector is distributed across declared
 * participants. Pure and deterministic: the result does not depend on the
 * order of participants or of their uids, and the inputs are not mutated.
 *
 * Throws a `RangeError` when any incentive is negative or not finite, or when
 * a declared uid is not an index of the vector, and a `TypeError` for a
 * missing or duplicate participant name, a malformed uid list, or a uid
 * declared more than once.
 */
export function summarizeSubnetIncentiveDistribution(
  incentives: readonly number[],
  participants: readonly DeclaredParticipant[],
): SubnetIncentiveDistribution {
  for (const value of incentives) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new RangeError(`incentive must be a finite non-negative number, got ${String(value)}`);
    }
  }

  const names = new Set<string>();
  const owner = new Map<number, string>();
  for (const { name, uids } of participants) {
    if (typeof name !== "string" || name === "") {
      throw new TypeError("participant name must be a non-empty string");
    }
    if (names.has(name)) {
      throw new TypeError(`duplicate participant "${name}"`);
    }
    names.add(name);
    if (!Array.isArray(uids)) {
      throw new TypeError(`uids of participant "${name}" must be an array`);
    }
    for (const uid of uids) {
      if (typeof uid !== "number" || !Number.isInteger(uid) || uid < 0 || uid >= incentives.length) {
        throw new RangeError(`uid ${String(uid)} of participant "${name}" is not in the incentive vector`);
      }
      const previous = owner.get(uid);
      if (previous !== undefined) {
        throw new TypeError(`uid ${uid} is declared by both "${previous}" and "${name}"`);
      }
      owner.set(uid, name);
    }
  }

  const total = incentives.reduce((sum, x) => sum + x, 0);

  const records = participants
    .map(({ name, uids }) => {
      const sorted = [...uids].sort((a, b) => a - b);
      const incentive = sorted.reduce((sum, uid) => sum + incentives[uid], 0);
      return {
        name,
        uids: sorted,
        incentive: round6(incentive),
        share: round6(share(incentive, total)),
        zeroIncentiveUids: sorted.filter((uid) => incentives[uid] === 0),
      };
    })
    .sort((a, b) => b.share - a.share || compareNames(a.name, b.name));

  const undeclaredUids = incentives.map((_, uid) => uid).filter((uid) => !owner.has(uid));
  const undeclared = undeclaredUids.reduce((sum, uid) => sum + incentives[uid], 0);
  const declared = total - undeclared;

  return {
    uidCount: incentives.length,
    totalIncentive: round6(total),
    declaredIncentive: round6(declared),
    declaredShare: round6(share(declared, total)),
    undeclaredIncentive: round6(undeclared),
    undeclaredShare: round6(share(undeclared, total)),
    undeclaredUids,
    participants: records,
  };
}

function readNetuid(args: Args): number {
  const { netuid } = args;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0 || netuid > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}`);
  }
  return netuid;
}

function readParticipants(args: Args): DeclaredParticipant[] {
  const { participants } = args;
  if (!Array.isArray(participants)) {
    throw new TypeError("participants must be an array");
  }
  return participants.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new TypeError("each participant must be an object with name and uids");
    }
    const { name, uids, ...rest } = entry as Args;
    const [extra] = Object.keys(rest).sort();
    if (extra !== undefined) {
      throw new TypeError(`unknown participant field "${extra}"`);
    }
    return { name, uids } as DeclaredParticipant;
  });
}

function assertReadOnlyArgs(args: Args): void {
  const allowed = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${SUBNET_INCENTIVE_DISTRIBUTION_TOOL}" is read-only (argument "${key}")`,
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
 * approve a non-mutating call, then reads the subnet's incentive vector and
 * summarises it across the declared participants. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetIncentiveDistributionTool(
  deps: SubnetIncentiveDistributionToolDeps,
): SubnetIncentiveDistributionTool {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args): SubnetIncentiveDistributionReport => {
    assertReadOnlyArgs(args);
    const netuid = readNetuid(args);
    const participants = readParticipants(args);
    const decision = guard.check({
      toolName: SUBNET_INCENTIVE_DISTRIBUTION_TOOL,
      netuid,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const snapshot = reader.incentiveVector(netuid);
    if (snapshot === undefined) {
      throw new Error(`subnet ${netuid} does not exist`);
    }
    const summary = summarizeSubnetIncentiveDistribution(snapshot.incentives, participants);
    return { netuid, block: snapshot.block, ...summary };
  };

  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return { definition, handlers: { [SUBNET_INCENTIVE_DISTRIBUTION_TOOL]: handler } };
}
