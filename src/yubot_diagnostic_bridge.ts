/**
 * Read-only Yubot diagnostic bridge for Bittensor subnets.
 *
 * `buildYubotDiagnosticBridge()` returns a plain MCP descriptor named
 * `yubot-diagnostic-bridge`. The descriptor is pinned read-only and its
 * handler only formats a `SubnetDiagnostic` snapshot supplied by the caller;
 * it never reads the chain, signs or submits extrinsics.
 *
 * `formatDiagnostic` renders a deterministic plain-text block: the same
 * diagnostic always yields the same bytes, and notes are sorted with a
 * code-unit comparison so the order never depends on locale or input order.
 *
 * Any mutating or non-read-only field on the diagnostic or the bridge
 * handler input is rejected. Output depends only on its inputs.
 */

export type SubnetHealth = "ok" | "degraded" | "down";

export interface SubnetDiagnostic {
  /** Subnet identifier; an integer in [0, 65535]. */
  netuid: number;
  /** Aggregate subnet health. */
  health: SubnetHealth;
  /** Number of validators on the subnet; a non-negative integer. */
  validatorCount: number;
  /** Number of miners on the subnet; a non-negative integer. */
  minerCount: number;
  /** Last observed block number; a non-negative integer. */
  lastBlock: number;
  /** Free-form operator notes; rendered sorted. */
  notes: readonly string[];
}

export type DiagnosticArguments = SubnetDiagnostic;

export interface DiagnosticInputSchema {
  type: "object";
  additionalProperties: false;
  required: string[];
  properties: Record<string, unknown>;
}

export interface YubotDiagnosticBridge {
  name: "yubot-diagnostic-bridge";
  version: string;
  description: string;
  readOnly: true;
  mutating: false;
  transport: "stdio";
  inputSchema: DiagnosticInputSchema;
  handler: (args: DiagnosticArguments) => string;
}

/** Thrown when diagnostic data or bridge arguments are rejected. */
export class YubotDiagnosticBridgeError extends Error {
  constructor(message: string) {
    super(`YubotDiagnosticBridge: ${message}`);
    this.name = "YubotDiagnosticBridgeError";
  }
}

export const YUBOT_DIAGNOSTIC_BRIDGE_NAME = "yubot-diagnostic-bridge";
export const YUBOT_DIAGNOSTIC_BRIDGE_VERSION = "1.0.0";

const HEALTH_VALUES: readonly SubnetHealth[] = ["ok", "degraded", "down"];
const MAX_NETUID = 65_535;
const MAX_SAFE_COUNT = Number.MAX_SAFE_INTEGER;

const DIAGNOSTIC_FIELDS: readonly string[] = [
  "netuid",
  "health",
  "validatorCount",
  "minerCount",
  "lastBlock",
  "notes",
];

/**
 * Field names that request a write or override the read-only guarantee.
 * Inputs carrying any of them are always refused.
 */
const MUTATING_FIELDS: readonly string[] = [
  "mutate",
  "mutating",
  "mutation",
  "mutations",
  "write",
  "add",
  "set",
  "update",
  "delete",
  "remove",
  "submit",
  "extrinsic",
  "extrinsics",
  "sign",
  "signing",
  "signer",
  "transfer",
  "transfers",
  "register",
  "set_weights",
  "burn",
  "execute",
  "executeCall",
  "call",
  "rpc_call",
  "read_only",
  "dryRun",
  "offline",
];

const MUTATING_FIELD_KEYS: ReadonlySet<string> = new Set(
  MUTATING_FIELDS.flatMap((field) => [field, field.toLowerCase()]),
);

const DIAGNOSTIC_FIELD_KEYS: ReadonlySet<string> = new Set(DIAGNOSTIC_FIELDS);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Throw if any own enumerable key of `value` requests a mutation or a
 * non-read-only mode. Listed keys are refused as written and in snake case,
 * so `setWeights`, `set_weights` and `ReadOnly` are all caught.
 */
function rejectMutatingFields(value: Record<string, unknown>, subject: string): void {
  for (const key of Object.keys(value).sort()) {
    const snakeKey = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    if (MUTATING_FIELD_KEYS.has(key) || MUTATING_FIELD_KEYS.has(snakeKey)) {
      throw new YubotDiagnosticBridgeError(
        `refusing mutating/non-read-only field "${key}" on ${subject}`,
      );
    }
  }
}

function parseInteger(field: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new YubotDiagnosticBridgeError(
      `${field} must be an integer in [${min}, ${max}], got ${String(value)}`,
    );
  }
  return value === 0 ? 0 : value;
}

function parseHealth(value: unknown): SubnetHealth {
  if (typeof value !== "string" || !HEALTH_VALUES.includes(value as SubnetHealth)) {
    throw new YubotDiagnosticBridgeError(
      `health must be one of ${HEALTH_VALUES.join(", ")}, got ${String(value)}`,
    );
  }
  return value as SubnetHealth;
}

function parseNotes(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new YubotDiagnosticBridgeError("notes must be an array of strings");
  }
  const notes: string[] = [];
  for (const [index, note] of value.entries()) {
    if (typeof note !== "string") {
      throw new YubotDiagnosticBridgeError(`notes[${index}] must be a string, got ${typeof note}`);
    }
    // Single-line notes keep the block layout deterministic; sort by code unit.
    notes.push(note.replace(/[\r\n]+/g, " "));
  }
  return notes.sort(compareCodeUnits);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface NormalizedDiagnostic {
  netuid: number;
  health: SubnetHealth;
  validatorCount: number;
  minerCount: number;
  lastBlock: number;
  notes: string[];
}

/** Validate a diagnostic object, refusing mutating flags and unknown fields. */
function normalizeDiagnostic(diagnostic: unknown): NormalizedDiagnostic {
  if (!isPlainObject(diagnostic)) {
    throw new YubotDiagnosticBridgeError("diagnostic must be an object");
  }
  rejectMutatingFields(diagnostic, "diagnostic");
  for (const key of Object.keys(diagnostic).sort()) {
    if (!DIAGNOSTIC_FIELD_KEYS.has(key)) {
      throw new YubotDiagnosticBridgeError(`unknown diagnostic field "${key}"`);
    }
  }
  return {
    netuid: parseInteger("netuid", diagnostic.netuid, 0, MAX_NETUID),
    health: parseHealth(diagnostic.health),
    validatorCount: parseInteger("validatorCount", diagnostic.validatorCount, 0, MAX_SAFE_COUNT),
    minerCount: parseInteger("minerCount", diagnostic.minerCount, 0, MAX_SAFE_COUNT),
    lastBlock: parseInteger("lastBlock", diagnostic.lastBlock, 0, MAX_SAFE_COUNT),
    notes: parseNotes(diagnostic.notes),
  };
}

/**
 * Render a read-only subnet diagnostic as a deterministic plain-text block.
 *
 * The block carries the `netuid`, `health`, `validators`, `miners` and
 * `lastBlock` lines followed by the sorted notes (code-unit order). Any
 * non-read-only or mutating flag is refused with
 * `YubotDiagnosticBridgeError`.
 */
export function formatDiagnostic(diagnostic: SubnetDiagnostic): string {
  const normalized = normalizeDiagnostic(diagnostic);
  const lines = [
    "Subnet Diagnostic",
    `netuid: ${normalized.netuid}`,
    `health: ${normalized.health}`,
    `validators: ${normalized.validatorCount}`,
    `miners: ${normalized.minerCount}`,
    `lastBlock: ${normalized.lastBlock}`,
    `notes (${normalized.notes.length}):`,
    ...normalized.notes.map((note) => `- ${note}`),
  ];
  return `${lines.join("\n")}\n`;
}

function buildInputSchema(): DiagnosticInputSchema {
  return {
    type: "object",
    additionalProperties: false,
    required: [...DIAGNOSTIC_FIELDS],
    properties: {
      netuid: {
        type: "integer",
        minimum: 0,
        maximum: MAX_NETUID,
        description: "Subnet identifier in [0, 65535].",
      },
      health: {
        type: "string",
        enum: [...HEALTH_VALUES],
        description: "Aggregate subnet health.",
      },
      validatorCount: {
        type: "integer",
        minimum: 0,
        description: "Number of validators on the subnet.",
      },
      minerCount: {
        type: "integer",
        minimum: 0,
        description: "Number of miners on the subnet.",
      },
      lastBlock: {
        type: "integer",
        minimum: 0,
        description: "Last observed block number.",
      },
      notes: {
        type: "array",
        items: { type: "string" },
        description: "Operator notes; rendered sorted.",
      },
    },
  };
}

/**
 * Build the read-only MCP descriptor `yubot-diagnostic-bridge`.
 *
 * Each call returns a fresh descriptor. The handler validates its input
 * (refusing mutating fields and unknown properties) and returns the text
 * produced by `formatDiagnostic`.
 */
export function buildYubotDiagnosticBridge(): YubotDiagnosticBridge {
  return {
    name: YUBOT_DIAGNOSTIC_BRIDGE_NAME,
    version: YUBOT_DIAGNOSTIC_BRIDGE_VERSION,
    description: "Format read-only Bittensor subnet diagnostics for partner bot invocation.",
    readOnly: true,
    mutating: false,
    transport: "stdio",
    inputSchema: buildInputSchema(),
    handler(args: DiagnosticArguments): string {
      return formatDiagnostic(args);
    },
  };
}
