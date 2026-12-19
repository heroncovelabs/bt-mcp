/**
 * High-level read-only MCP tool `sn0_subnet_hyperparams_diff`.
 *
 * Compares two snapshots of a subnet's hyperparameters (for example before and
 * after a governance change, or two subnets side by side) and returns typed
 * deltas annotated with their expected impact on miners and validators. The
 * diff is a pure function of its inputs: parameters are visited in a fixed
 * order and nothing is read from the chain, so the same snapshots always
 * produce the same JSON.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_subnet_hyperparams_diff`. */
export const HYPERPARAMS_DIFF_TOOL_NAME = "subnet_hyperparams_diff";
export const HYPERPARAMS_DIFF_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, HYPERPARAMS_DIFF_TOOL_NAME);

/** Numeric hyperparameters are stored on chain as u16. */
const MAX_U16 = 65_535;

/** Numeric hyperparameters, in the order deltas are reported. */
export const NUMERIC_HYPERPARAMS = [
  "tempo",
  "rho",
  "kappa",
  "immunity_period",
  "min_allowed_weights",
  "max_weights_limit",
] as const;
export type NumericHyperparam = (typeof NUMERIC_HYPERPARAMS)[number];

/** Every compared hyperparameter, in the order deltas are reported. */
export const HYPERPARAMS = [...NUMERIC_HYPERPARAMS, "commit_reveal"] as const;
export type Hyperparam = (typeof HYPERPARAMS)[number];

/** A (possibly partial) snapshot of subnet hyperparameters. */
export type SubnetHyperparams = Partial<Record<NumericHyperparam, number> & { commit_reveal: boolean }>;

/**
 * `increased`/`decreased`: numeric value moved; `enabled`/`disabled`: boolean
 * flipped; `added`/`removed`: present in only the `after`/`before` snapshot.
 */
export type HyperparamChange = "increased" | "decreased" | "enabled" | "disabled" | "added" | "removed";

export interface HyperparamDelta {
  param: Hyperparam;
  change: HyperparamChange;
  /** Value in the `before` snapshot, or `null` when absent. */
  before: number | boolean | null;
  /** Value in the `after` snapshot, or `null` when absent. */
  after: number | boolean | null;
  /** `after - before` for numeric parameters present on both sides, otherwise `null`. */
  delta: number | null;
  /** Human-readable note on what the change means for miners and validators. */
  impact: string;
}

export interface HyperparamsDiff {
  /** Changed parameters in {@link HYPERPARAMS} order. */
  deltas: HyperparamDelta[];
  /** Parameters equal on both sides, in {@link HYPERPARAMS} order. */
  unchanged: Hyperparam[];
  /** One-line human-readable summary for the agent. */
  summary: string;
}

export interface HyperparamsDiffToolDeps {
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface HyperparamsDiffTool {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
}

/** Impact notes for numeric parameters moving up or down. */
const NUMERIC_IMPACT: Record<NumericHyperparam, { increased: string; decreased: string }> = {
  tempo: {
    increased: "epochs run less often: emissions and weight updates settle more slowly",
    decreased: "epochs run more often: emissions and weight updates settle faster",
  },
  rho: {
    increased: "steeper incentive curve: rewards concentrate more sharply on in-consensus miners",
    decreased: "flatter incentive curve: rewards spread more evenly across miners",
  },
  kappa: {
    increased: "higher stake majority needed for consensus: weight clipping becomes stricter",
    decreased: "lower stake majority needed for consensus: weight clipping becomes looser",
  },
  immunity_period: {
    increased: "newly registered neurons stay protected from deregistration for longer",
    decreased: "newly registered neurons can be deregistered sooner",
  },
  min_allowed_weights: {
    increased: "validators must set weights on more uids per submission",
    decreased: "validators may set weights on fewer uids per submission",
  },
  max_weights_limit: {
    increased: "validators may concentrate more weight on a single uid",
    decreased: "validators must spread weight more evenly across uids",
  },
};

const COMMIT_REVEAL_IMPACT = {
  enabled: "weights are committed then revealed later, hiding them from weight copiers",
  disabled: "weights are published immediately and become visible to weight copiers",
} as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate an untrusted hyperparameter snapshot, rejecting unknown keys,
 * non-u16 numeric values and a non-boolean `commit_reveal`.
 */
export function parseSubnetHyperparams(value: unknown, field: string): SubnetHyperparams {
  if (!isObject(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  const params: SubnetHyperparams = {};
  for (const key of Object.keys(value).sort()) {
    const raw = value[key];
    if (key === "commit_reveal") {
      if (typeof raw !== "boolean") {
        throw new TypeError(`${field}.commit_reveal must be a boolean`);
      }
      params.commit_reveal = raw;
    } else if ((NUMERIC_HYPERPARAMS as readonly string[]).includes(key)) {
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > MAX_U16) {
        throw new RangeError(`${field}.${key} must be an integer between 0 and ${MAX_U16}`);
      }
      params[key as NumericHyperparam] = raw;
    } else {
      throw new TypeError(`${field} has unknown hyperparameter "${key}"`);
    }
  }
  return params;
}

function describeChange(param: Hyperparam, change: HyperparamChange, after: number | boolean | null): string {
  if (change === "added") return `${param} is only set in the after snapshot`;
  if (change === "removed") return `${param} is only set in the before snapshot`;
  if (change === "enabled" || change === "disabled") return COMMIT_REVEAL_IMPACT[change];
  const impact = NUMERIC_IMPACT[param as NumericHyperparam][change];
  return param === "tempo" && after === 0 ? `${impact}; tempo 0 disables epochs entirely` : impact;
}

function diffParam(param: Hyperparam, before: SubnetHyperparams, after: SubnetHyperparams): HyperparamDelta | null {
  const a = before[param] ?? null;
  const b = after[param] ?? null;
  if (a === b) return null;

  let change: HyperparamChange;
  let delta: number | null = null;
  if (a === null) {
    change = "added";
  } else if (b === null) {
    change = "removed";
  } else if (typeof a === "boolean") {
    change = b ? "enabled" : "disabled";
  } else {
    delta = (b as number) - a;
    change = delta > 0 ? "increased" : "decreased";
  }
  return { param, change, before: a, after: b, delta, impact: describeChange(param, change, b) };
}

function summarize(deltas: readonly HyperparamDelta[]): string {
  if (deltas.length === 0) return "No hyperparameter changes";
  const parts = deltas.map((d) => `${d.param} ${d.change}`);
  return `${deltas.length} hyperparameter change${deltas.length === 1 ? "" : "s"}: ${parts.join(", ")}`;
}

/**
 * Diff two hyperparameter snapshots.
 *
 * Only parameters set on at least one side are compared; deltas and the
 * unchanged list follow {@link HYPERPARAMS} order. Inputs are not mutated.
 */
export function diffSubnetHyperparams(before: SubnetHyperparams, after: SubnetHyperparams): HyperparamsDiff {
  const deltas: HyperparamDelta[] = [];
  const unchanged: Hyperparam[] = [];
  for (const param of HYPERPARAMS) {
    if (before[param] === undefined && after[param] === undefined) continue;
    const delta = diffParam(param, before, after);
    if (delta === null) unchanged.push(param);
    else deltas.push(delta);
  }
  return { deltas, unchanged, summary: summarize(deltas) };
}

function hyperparamsSchema(description: string): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const param of NUMERIC_HYPERPARAMS) {
    properties[param] = { type: "integer", minimum: 0, maximum: MAX_U16 };
  }
  properties.commit_reveal = { type: "boolean" };
  return { type: "object", properties, additionalProperties: false, description };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function hyperparamsDiffToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: HYPERPARAMS_DIFF_TOOL_NAME,
          description:
            "Read-only diff of two subnet hyperparameter snapshots (tempo, rho, kappa, immunity_period, " +
            "min_allowed_weights, max_weights_limit, commit_reveal) with typed deltas and impact notes.",
          inputSchema: {
            type: "object",
            properties: {
              before: hyperparamsSchema("Baseline hyperparameter snapshot"),
              after: hyperparamsSchema("Hyperparameter snapshot compared against the baseline"),
            },
            required: ["before", "after"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the definition and `tools/call` handler for `sn0_subnet_hyperparams_diff`.
 *
 * The handler rejects any argument other than `before` and `after`, validates
 * both snapshots, asks the guard to approve a non-mutating hub call, then
 * diffs them. Failures are thrown so `handleMcpRequest` reports them as tool
 * errors.
 */
export function buildHyperparamsDiffTool(deps: HyperparamsDiffToolDeps): HyperparamsDiffTool {
  const { guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (key !== "before" && key !== "after") {
        throw new TypeError(`unknown argument "${key}"; ${HYPERPARAMS_DIFF_QUALIFIED_NAME} is read-only`);
      }
    }
    const before = parseSubnetHyperparams(args.before, "before");
    const after = parseSubnetHyperparams(args.after, "after");
    const decision = guard.check({
      toolName: HYPERPARAMS_DIFF_QUALIFIED_NAME,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return diffSubnetHyperparams(before, after);
  };

  return {
    definition: hyperparamsDiffToolDefinition(),
    handlers: { [HYPERPARAMS_DIFF_QUALIFIED_NAME]: handler },
  };
}
