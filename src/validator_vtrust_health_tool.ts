/**
 * Read-only `sn0_validator_vtrust_health` tool.
 *
 * Classifies validators into deterministic health bands from injected vtrust
 * samples. Each validator's band follows its latest sample (highest block):
 * - `healthy`: vtrust at or above `HEALTHY_MIN_VTRUST`;
 * - `degraded`: vtrust at or above `DEGRADED_MIN_VTRUST`;
 * - `critical`: anything lower.
 *
 * Samples come from an injected `VtrustSampleReader`, time from an injected
 * clock, and calls pass the `CallGuard` as non-mutating requests. Nothing is
 * written, signed, or submitted.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Largest block number representable on chain (u32). */
const MAX_BLOCK = 0xffff_ffff;

/** Lowest latest vtrust of a `healthy` validator. */
export const HEALTHY_MIN_VTRUST = 0.8;
/** Lowest latest vtrust of a `degraded` validator. */
export const DEGRADED_MIN_VTRUST = 0.5;

/** Argument names that indicate an attempt to sign or submit an extrinsic. */
const MUTATING_ARG_KEYS: readonly string[] = [
  "call",
  "extrinsic",
  "mnemonic",
  "privateKey",
  "seed",
  "setWeights",
  "sign",
  "signature",
  "submit",
];

/** One observed vtrust value of a validator at a chain block. */
export interface VtrustSample {
  hotkey: string;
  block: number;
  /** Validator trust in `[0, 1]`. */
  vtrust: number;
}

export type VtrustHealthBand = "healthy" | "degraded" | "critical";

export interface ValidatorVtrustHealthRow {
  hotkey: string;
  band: VtrustHealthBand;
  sampleCount: number;
  latestBlock: number;
  latestVtrust: number;
  minVtrust: number;
  maxVtrust: number;
  /** Mean of the validator's samples, rounded to 6 decimals. */
  meanVtrust: number;
}

export interface ValidatorVtrustHealth {
  /** `warn` when any validator is outside the `healthy` band. */
  status: "ok" | "warn";
  validatorCount: number;
  bandCounts: Record<VtrustHealthBand, number>;
  /** Validators ordered by hotkey. */
  validators: ValidatorVtrustHealthRow[];
}

/** Read-only source of vtrust samples; implementations never submit extrinsics. */
export interface VtrustSampleReader {
  /** Sample records in any order; identical duplicates are collapsed. */
  samples(): readonly VtrustSample[];
}

export interface ValidatorVtrustHealthToolDeps {
  reader: VtrustSampleReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

type Args = Record<string, unknown>;

const TOOL: SubnetTool = {
  name: "validator_vtrust_health",
  description:
    "Classify validators into healthy, degraded or critical bands from their latest vtrust sample. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      hotkey: {
        type: "string",
        minLength: 1,
        description: "Only classify this validator hotkey; defaults to every hotkey",
      },
    },
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_validator_vtrust_health`. */
export const VALIDATOR_VTRUST_HEALTH_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

const ARG_KEYS: readonly string[] = Object.keys(TOOL.inputSchema.properties as Record<string, unknown>);

/** Round to 6 decimals; `-0` is normalised to `0`. */
function round6(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readOptionalHotkey(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError("hotkey must be a non-empty string");
  }
  return value;
}

/** Validated samples with identical duplicates collapsed, ordered by hotkey then block. */
function readSamples(samples: readonly VtrustSample[]): VtrustSample[] {
  if (!Array.isArray(samples)) {
    throw new TypeError("samples must be an array of sample records");
  }
  const byKey = new Map<string, VtrustSample>();
  for (let index = 0; index < samples.length; index += 1) {
    const record: unknown = samples[index];
    if (!isPlainObject(record)) {
      throw new TypeError(`sample at index ${index} must be an object`);
    }
    const { hotkey, block, vtrust } = record;
    if (typeof hotkey !== "string" || hotkey.length === 0) {
      throw new TypeError(`sample at index ${index} must have a non-empty string hotkey`);
    }
    if (typeof block !== "number" || !Number.isInteger(block) || block < 0 || block > MAX_BLOCK) {
      throw new RangeError(`sample at index ${index} has invalid block ${String(block)}`);
    }
    if (typeof vtrust !== "number" || !(vtrust >= 0 && vtrust <= 1)) {
      throw new RangeError(`sample at index ${index} has invalid vtrust ${String(vtrust)}`);
    }
    const key = `${hotkey}\u0000${block}`;
    const existing = byKey.get(key);
    if (existing !== undefined && existing.vtrust !== vtrust) {
      throw new RangeError(`sample at index ${index} conflicts with an earlier vtrust for ${hotkey} at block ${block}`);
    }
    byKey.set(key, { hotkey, block, vtrust });
  }
  return [...byKey.values()].sort((a, b) =>
    a.hotkey === b.hotkey ? a.block - b.block : a.hotkey < b.hotkey ? -1 : 1,
  );
}

/** Health band of a vtrust value; thresholds are inclusive lower bounds. */
export function classifyVtrust(vtrust: number): VtrustHealthBand {
  if (vtrust >= HEALTHY_MIN_VTRUST) return "healthy";
  if (vtrust >= DEGRADED_MIN_VTRUST) return "degraded";
  return "critical";
}

function summarizeValidator(samples: readonly VtrustSample[]): ValidatorVtrustHealthRow {
  const latest = samples[samples.length - 1];
  const values = samples.map((sample) => sample.vtrust);
  const total = values.reduce((sum, value) => sum + value, 0);
  return {
    hotkey: latest.hotkey,
    band: classifyVtrust(latest.vtrust),
    sampleCount: samples.length,
    latestBlock: latest.block,
    latestVtrust: round6(latest.vtrust),
    minVtrust: round6(Math.min(...values)),
    maxVtrust: round6(Math.max(...values)),
    meanVtrust: round6(total / samples.length),
  };
}

/**
 * Classify every validator in `samples` by its latest vtrust. Pure and
 * deterministic: equal samples always yield equal reports, regardless of
 * input order.
 *
 * Throws `TypeError` for malformed samples and `RangeError` for out-of-range
 * blocks or vtrust values and for conflicting duplicates.
 */
export function computeValidatorVtrustHealth(samples: readonly VtrustSample[]): ValidatorVtrustHealth {
  const groups = new Map<string, VtrustSample[]>();
  for (const sample of readSamples(samples)) {
    const group = groups.get(sample.hotkey);
    if (group === undefined) {
      groups.set(sample.hotkey, [sample]);
    } else {
      group.push(sample);
    }
  }

  const validators = [...groups.values()].map(summarizeValidator);
  const bandCounts: Record<VtrustHealthBand, number> = { healthy: 0, degraded: 0, critical: 0 };
  for (const validator of validators) {
    bandCounts[validator.band] += 1;
  }

  return {
    status: bandCounts.healthy === validators.length ? "ok" : "warn",
    validatorCount: validators.length,
    bandCounts,
    validators,
  };
}

function assertReadOnlyArgs(args: Args): void {
  for (const key of Object.keys(args).sort()) {
    if (MUTATING_ARG_KEYS.includes(key)) {
      throw new Error(
        `refusing mutating/extrinsic call: "${VALIDATOR_VTRUST_HEALTH_TOOL}" is read-only (argument "${key}")`,
      );
    }
    if (!ARG_KEYS.includes(key)) {
      throw new TypeError(`unknown argument "${key}"`);
    }
  }
}

/**
 * Build the tool's registry definition and its `tools/call` handler keyed by
 * the qualified name `sn0_validator_vtrust_health`.
 *
 * The handler rejects extrinsic-style and unknown arguments, asks the guard to
 * approve a non-mutating call, then reads the injected samples (optionally
 * restricted to one hotkey) and classifies them. Failures are thrown so
 * `handleMcpRequest` reports them as tool errors.
 */
export function buildValidatorVtrustHealthTool(deps: ValidatorVtrustHealthToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { reader, guard, now } = deps;
  const encoder = new TextEncoder();
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);

  const handler: ToolHandler = (args) => {
    assertReadOnlyArgs(args);
    const hotkey = readOptionalHotkey(args.hotkey);

    const decision = guard.check({
      toolName: VALIDATOR_VTRUST_HEALTH_TOOL,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }

    const samples = reader.samples();
    const selected = hotkey === undefined ? samples : samples.filter((sample) => sample.hotkey === hotkey);
    return computeValidatorVtrustHealth(selected);
  };

  return { definition, handlers: { [VALIDATOR_VTRUST_HEALTH_TOOL]: handler } };
}
