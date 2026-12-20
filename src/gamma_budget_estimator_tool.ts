/**
 * Read-only `gamma-budget-estimator` tool.
 *
 * Computes indicative Gamma budget ranges from anonymized clearing bands.
 * Each band describes one workload with a low/high Gamma estimate and the
 * number of samples that estimate is based on. The estimate reports the mean
 * of the band midpoints (rounded to 2 decimals), the lowest `lowGamma` and the
 * highest `highGamma` across the bands, and the total sample count.
 *
 * Inputs are read-only informational clearing-band estimates only: `workload`
 * is an anonymous label, nothing is attributed to an identity, nothing is
 * persisted, signed or submitted. Pure and deterministic: no I/O, no clock, no
 * randomness, no dependencies.
 */

import type { ToolHandler } from "./rpc.js";

/** MCP tool name reported in every descriptor and result. */
export const GAMMA_BUDGET_ESTIMATOR_TOOL_NAME = "gamma-budget-estimator" as const;

/** Decimal places of the reported mean. */
export const GAMMA_MEAN_DECIMALS = 2;
const MEAN_FACTOR = 10 ** GAMMA_MEAN_DECIMALS;

/** Largest magnitude a Gamma value may reach; keeps midpoints and totals finite. */
const MAX_GAMMA = 1e12;

/** One anonymized clearing band: an indicative Gamma range for a workload. */
export interface ClearingBand {
  /** Anonymized workload label; contains no user or node identity. */
  workload: string;
  /** Lowest Gamma of the clearing band. */
  lowGamma: number;
  /** Highest Gamma of the clearing band; at least `lowGamma`. */
  highGamma: number;
  /** Number of samples behind the band; a non-negative integer. */
  sampleCount: number;
}

/** Indicative Gamma range summarized over a list of clearing bands. */
export interface BudgetEstimate {
  /** Mean of the band midpoints `(lowGamma + highGamma) / 2`, rounded to 2 decimals; 0 for no bands. */
  mean: number;
  /** Lowest `lowGamma` across the bands; `null` when there are no bands. */
  low: number | null;
  /** Highest `highGamma` across the bands; `null` when there are no bands. */
  high: number | null;
  /** Sum of `sampleCount` across the bands; 0 for no bands. */
  totalSamples: number;
  /** Always `true`: the estimate is informational and never persisted. */
  informational: true;
  /** Always `true`: the estimate is derived from anonymized bands only. */
  anonymized: true;
}

/** MCP-style read-only tool descriptor for `gamma-budget-estimator`. */
export interface GammaBudgetEstimatorTool {
  name: typeof GAMMA_BUDGET_ESTIMATOR_TOOL_NAME;
  description: string;
  readOnly: true;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
  inputSchema: Record<string, unknown>;
  handler: ToolHandler;
}

const CLEARING_BAND_SCHEMA = {
  type: "object",
  description: "Anonymized clearing band: indicative low/high Gamma and its sample count",
  properties: {
    workload: { type: "string", minLength: 1, description: "Anonymized workload label (no identity)" },
    lowGamma: { type: "number", minimum: 0, maximum: MAX_GAMMA, description: "Lowest Gamma of the band" },
    highGamma: {
      type: "number",
      minimum: 0,
      maximum: MAX_GAMMA,
      description: "Highest Gamma of the band (>= lowGamma)",
    },
    sampleCount: { type: "integer", minimum: 0, description: "Number of samples behind the band" },
  },
  required: ["workload", "lowGamma", "highGamma", "sampleCount"],
  additionalProperties: false,
} as const;

const INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    bands: {
      type: "array",
      description: "Read-only informational clearing-band estimates; an empty list yields an empty estimate",
      items: CLEARING_BAND_SCHEMA,
    },
  },
  required: ["bands"],
  additionalProperties: false,
};

/** Round to 2 decimals; normalize `-0` to `0` for stable JSON. */
function roundMean(value: number): number {
  // Shift by the value's exponent so rounding of decimal halves does not depend
  // on binary representation noise; `+ 0` normalizes negative zero.
  const shifted = Number(`${value}e${GAMMA_MEAN_DECIMALS}`);
  return (Number.isFinite(shifted) ? Math.round(shifted) : Math.round(value * MEAN_FACTOR)) / MEAN_FACTOR + 0;
}

function readClearingBand(value: unknown, index: number): ClearingBand {
  const where = `bands[${index}]`;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${where} must be an object`);
  }
  const band = value as Record<string, unknown>;
  if (typeof band.workload !== "string" || band.workload.trim() === "") {
    throw new TypeError(`${where}.workload must be a non-empty string`);
  }
  const { lowGamma, highGamma, sampleCount } = band;
  if (typeof lowGamma !== "number" || !Number.isFinite(lowGamma) || lowGamma < 0 || lowGamma > MAX_GAMMA) {
    throw new RangeError(
      `${where}.lowGamma must be a finite number between 0 and ${MAX_GAMMA}, got ${String(lowGamma)}`,
    );
  }
  if (typeof highGamma !== "number" || !Number.isFinite(highGamma) || highGamma < 0 || highGamma > MAX_GAMMA) {
    throw new RangeError(
      `${where}.highGamma must be a finite number between 0 and ${MAX_GAMMA}, got ${String(highGamma)}`,
    );
  }
  if (highGamma < lowGamma) {
    throw new RangeError(`${where}.highGamma (${highGamma}) must be at least lowGamma (${lowGamma})`);
  }
  if (typeof sampleCount !== "number" || !Number.isSafeInteger(sampleCount) || sampleCount < 0) {
    throw new RangeError(`${where}.sampleCount must be a non-negative integer, got ${String(sampleCount)}`);
  }
  return { workload: band.workload, lowGamma, highGamma, sampleCount };
}

/**
 * Summarize anonymized clearing bands into an indicative Gamma budget range.
 * Pure; the input is not mutated and band order does not matter.
 *
 * The mean is the mean of the band midpoints `(lowGamma + highGamma) / 2`,
 * rounded to 2 decimals. `low` is the minimum `lowGamma`, `high` the maximum
 * `highGamma`, and `totalSamples` the sum of `sampleCount`. An empty list
 * yields `{ mean: 0, low: null, high: null, totalSamples: 0 }`.
 *
 * @throws TypeError when `bands` is not an array or a band is malformed.
 * @throws RangeError when a band holds out-of-range or inconsistent values.
 */
export function estimateBudget(bands: readonly ClearingBand[]): BudgetEstimate {
  if (!Array.isArray(bands)) {
    throw new TypeError("bands must be an array");
  }
  // Validate and collect every band before aggregating, so an invalid band
  // never contributes to the totals.
  const parsed = bands.map(readClearingBand);
  const seen = new Set<string>();
  parsed.forEach((band, index) => {
    if (seen.has(band.workload)) {
      throw new RangeError(
        `bands[${index}].workload duplicates "${band.workload}"; each anonymized workload may appear at most once`,
      );
    }
    seen.add(band.workload);
  });

  let midpointTotal = 0;
  let low: number | null = null;
  let high: number | null = null;
  let totalSamples = 0;
  for (const { lowGamma, highGamma, sampleCount } of parsed) {
    midpointTotal += (lowGamma + highGamma) / 2;
    low = low === null || lowGamma < low ? lowGamma : low;
    high = high === null || highGamma > high ? highGamma : high;
    totalSamples += sampleCount;
  }

  if (!Number.isFinite(midpointTotal)) {
    throw new RangeError("the sum of band midpoints exceeds the representable numeric range");
  }
  if (!Number.isSafeInteger(totalSamples)) {
    throw new RangeError(`totalSamples must be a safe integer, got ${totalSamples}`);
  }
  const mean = parsed.length === 0 ? 0 : roundMean(midpointTotal / parsed.length);
  return { mean, low, high, totalSamples, informational: true, anonymized: true };
}

/** Build the read-only MCP descriptor for `gamma-budget-estimator`. */
export function buildGammaBudgetEstimatorTool(): GammaBudgetEstimatorTool {
  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args)) {
      if (key !== "bands") {
        throw new TypeError(`unknown argument "${key}"; ${GAMMA_BUDGET_ESTIMATOR_TOOL_NAME} is read-only`);
      }
    }
    if (!Array.isArray(args.bands)) {
      throw new TypeError("bands must be an array");
    }
    return estimateBudget(args.bands as ClearingBand[]);
  };

  return {
    name: GAMMA_BUDGET_ESTIMATOR_TOOL_NAME,
    description:
      "Estimate an indicative Gamma budget range from anonymized clearing bands: mean of band midpoints " +
      "(2 decimals), lowest lowGamma, highest highGamma and total samples. Informational and read-only.",
    readOnly: true,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: INPUT_SCHEMA,
    handler,
  };
}
