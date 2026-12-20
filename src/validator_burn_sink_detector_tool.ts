/**
 * Read-only `validator-burn-sink-detector` MCP tool.
 *
 * Flags validators whose weight vector routes 100 percent of its weight to
 * UID 0 — the burn sink on Bittensor subnets, where weight is deliberately sent
 * to the root uid rather than to miners. A validator is flagged when:
 *
 * - the weight for uid `"0"` is strictly positive, and
 * - every other uid in the vector has a weight that is zero within a
 *   tolerance of 1e-9, i.e. `|weight| <= 1e-9`.
 *
 * The report lists the flagged validators sorted ascending by validatorId,
 * each with its uid 0 weight, and the number of unflagged validators.
 *
 * Pure and deterministic: no I/O, no clock, no randomness, and inputs are
 * never mutated. The tool is read-only and its handler takes no arguments.
 */

import type { ToolHandler } from "./rpc.js";

/** Name of the MCP tool. */
export const VALIDATOR_BURN_SINK_DETECTOR_TOOL_NAME = "validator-burn-sink-detector";

/** Tolerance within which a non-zero uid weight is treated as zero. */
export const BURN_SINK_WEIGHT_TOLERANCE = 1e-9;

/** Key of the uid that acts as the burn sink. */
const BURN_SINK_UID_KEY = "0";

/** Weight vector of one validator, keyed by target uid (canonical non-negative integer strings). */
export interface ValidatorWeights {
  /** Unique identifier of the validator (for example its hotkey). */
  validatorId: string;
  /** Weight assigned to each target uid, keyed by uid string (for example `{ "0": 1 }`). */
  uidWeights: Record<string, number>;
}

/** One flagged validator: its identifier and the weight it routes to uid 0. */
export interface FlaggedValidator {
  validatorId: string;
  /** Weight the validator assigns to uid 0. */
  uid0Weight: number;
}

/** Result of scanning validator weight vectors for burn sinks. */
export interface BurnSinkReport {
  /** Flagged validators sorted ascending by validatorId. */
  flagged: FlaggedValidator[];
  /** Number of validators examined and found flagged. */
  flaggedCount: number;
  /** Number of validators examined and not flagged. */
  unflaggedCount: number;
  /** Weight tolerance applied to non-zero uids. */
  tolerance: number;
}

/** Read-only MCP descriptor for `validator-burn-sink-detector`. */
export interface ValidatorBurnSinkDetectorTool {
  name: string;
  description: string;
  readOnly: true;
  inputSchema: Record<string, unknown>;
  handler: ToolHandler;
}

const INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    validators: {
      type: "array",
      description: "Validator weight vectors to scan for burn sinks",
      items: {
        type: "object",
        properties: {
          validatorId: { type: "string", minLength: 1, description: "Validator identifier" },
          uidWeights: {
            type: "object",
            description: "Weight per target uid; keys are non-negative integer uid strings",
            additionalProperties: { type: "number" },
          },
        },
        required: ["validatorId", "uidWeights"],
        additionalProperties: false,
      },
    },
  },
  required: ["validators"],
  additionalProperties: false,
};

const TOOL_DESCRIPTION =
  "Flag validators whose weight vector routes 100 percent of weight to UID 0 (the burn sink): " +
  "uid 0 weight strictly positive while every other uid is zero within 1e-9. " +
  "Reports flagged validatorIds sorted ascending with the uid 0 weight, plus the unflagged count. " +
  "Strictly read-only; takes no arguments beyond the validator list and never sets weights.";

const UID_KEY_PATTERN = /^(0|[1-9][0-9]*)$/;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "commit",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "reveal",
  "seed",
  "setWeights",
  "sign",
  "signature",
  "submit",
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function readWeights(value: unknown, where: string): Record<string, number> {
  if (!isPlainObject(value)) {
    throw new TypeError(`${where}.uidWeights must be an object mapping uid strings to weights`);
  }
  const weights: Record<string, number> = {};
  for (const key of Object.keys(value).sort()) {
    if (!UID_KEY_PATTERN.test(key)) {
      throw new TypeError(`${where}.uidWeights has non-uid key "${key}"; expected a non-negative integer string`);
    }
    const weight = value[key];
    if (typeof weight !== "number" || !Number.isFinite(weight)) {
      throw new TypeError(`${where}.uidWeights["${key}"] must be a finite number`);
    }
    weights[key] = weight;
  }
  return weights;
}

function readValidator(value: unknown, index: number): ValidatorWeights {
  const where = `validators[${index}]`;
  if (!isPlainObject(value)) {
    throw new TypeError(`${where} must be an object`);
  }
  for (const key of Object.keys(value).sort()) {
    if (key !== "validatorId" && key !== "uidWeights") {
      throw new TypeError(`${where} has unknown field "${key}"`);
    }
  }
  const { validatorId, uidWeights } = value;
  if (typeof validatorId !== "string" || validatorId.trim().length === 0) {
    throw new TypeError(`${where}.validatorId must be a non-empty string`);
  }
  return { validatorId, uidWeights: readWeights(uidWeights, where) };
}

/**
 * True when the vector sends a strictly positive weight to uid 0 and every
 * other uid is zero within {@link BURN_SINK_WEIGHT_TOLERANCE}.
 */
function isBurnSink(weights: Record<string, number>, tolerance: number): boolean {
  for (const key of Object.keys(weights)) {
    if (key === BURN_SINK_UID_KEY) continue;
    if (Math.abs(weights[key]) > tolerance) return false;
  }
  // Absent uid 0 counts as zero weight and is therefore never flagged.
  const uid0 = weights[BURN_SINK_UID_KEY];
  return uid0 !== undefined && uid0 > 0;
}

/**
 * Scan validator weight vectors for burn sinks.
 *
 * A validator is flagged when its uid 0 weight is strictly positive and every
 * other uid weight is zero within `tolerance` (1e-9). Malformed input throws
 * `TypeError` (or `RangeError` for an invalid tolerance). Inputs are not
 * mutated. Duplicate validatorIds are rejected.
 */
export function detectBurnSinks(
  validators: readonly ValidatorWeights[],
  tolerance: number = BURN_SINK_WEIGHT_TOLERANCE,
): BurnSinkReport {
  if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < 0) {
    throw new RangeError("tolerance must be a finite non-negative number");
  }
  if (!Array.isArray(validators)) {
    throw new TypeError("validators must be an array");
  }
  const parsed = validators.map((raw: unknown, index: number) => readValidator(raw, index));
  const seen = new Set<string>();
  for (const validator of parsed) {
    if (seen.has(validator.validatorId)) {
      throw new TypeError(`validators has duplicate validatorId "${validator.validatorId}"`);
    }
    seen.add(validator.validatorId);
  }

  const flagged: FlaggedValidator[] = [];
  for (const validator of parsed) {
    if (isBurnSink(validator.uidWeights, tolerance)) {
      flagged.push({ validatorId: validator.validatorId, uid0Weight: validator.uidWeights[BURN_SINK_UID_KEY] });
    }
  }
  flagged.sort((a, b) => compareStrings(a.validatorId, b.validatorId));

  return {
    flagged,
    flaggedCount: flagged.length,
    unflaggedCount: parsed.length - flagged.length,
    tolerance,
  };
}

/**
 * Build the read-only MCP descriptor for `validator-burn-sink-detector`.
 *
 * The handler accepts only `{ validators }` (no mutating or extrinsic
 * arguments) and returns the {@link BurnSinkReport}. Failures are thrown so
 * the MCP dispatcher reports them as tool errors.
 */
export function buildValidatorBurnSinkDetectorTool(): ValidatorBurnSinkDetectorTool {
  const handler: ToolHandler = (args) => {
    if (!isPlainObject(args)) {
      throw new TypeError("arguments must be an object");
    }
    for (const key of Object.keys(args).sort()) {
      if (MUTATING_ARG_KEYS.includes(key)) {
        throw new TypeError(
          `refusing mutating/extrinsic call: ${VALIDATOR_BURN_SINK_DETECTOR_TOOL_NAME} is read-only and does not accept "${key}"`,
        );
      }
      if (key !== "validators") {
        throw new TypeError(
          `unknown argument "${key}"; ${VALIDATOR_BURN_SINK_DETECTOR_TOOL_NAME} only accepts "validators"`,
        );
      }
    }
    const validators = (args as Record<string, unknown>).validators;
    if (validators === undefined) {
      throw new TypeError("validators is required");
    }
    return detectBurnSinks(validators as readonly ValidatorWeights[]);
  };

  return {
    name: VALIDATOR_BURN_SINK_DETECTOR_TOOL_NAME,
    description: TOOL_DESCRIPTION,
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        validators: {
          type: "array",
          description: "Validator weight vectors to scan for burn sinks",
          items: {
            type: "object",
            properties: {
              validatorId: { type: "string", minLength: 1, description: "Validator identifier" },
              uidWeights: {
                type: "object",
                description: "Weight per target uid; keys are non-negative integer uid strings",
                additionalProperties: { type: "number" },
              },
            },
            required: ["validatorId", "uidWeights"],
            additionalProperties: false,
          },
        },
      },
      required: ["validators"],
      additionalProperties: false,
    },
    handler,
  };
}
