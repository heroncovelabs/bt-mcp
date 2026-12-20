/**
 * Read-only MCP tool `sn0_subnet_difficulty_trend`.
 *
 * Reports how a subnet's registration difficulty moves over time from an
 * injected difficulty series: the least-squares slope of difficulty per block
 * and a direction classification (`rising`, `falling`, `flat`, or
 * `insufficient_data`). The series comes from an injected
 * {@link DifficultySeriesSource}, so the report depends only on its input and
 * is fully deterministic plain JSON. No clock, network or state is read and
 * nothing is signed or submitted.
 */

import { buildToolRegistry, qualifyToolName, type RegisteredTool, type SubnetTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;

/**
 * A trend is `flat` while the fitted change across the whole series stays
 * within this fraction of the mean difficulty (1%).
 */
export const FLAT_RELATIVE_CHANGE = 0.01;

/** One observed difficulty of a subnet at a chain block. */
export interface DifficultySample {
  block: number;
  /** Non-negative finite difficulty. */
  difficulty: number;
}

export type DifficultyDirection = "rising" | "falling" | "flat" | "insufficient_data";

/** Deterministic difficulty trend of one series; numbers are rounded to 6 decimals. */
export interface DifficultyTrend {
  sampleCount: number;
  /** `null` fields below mean the series is empty. */
  firstBlock: number | null;
  lastBlock: number | null;
  /** `lastBlock - firstBlock`, `0` for fewer than two samples. */
  blockSpan: number;
  firstDifficulty: number | null;
  lastDifficulty: number | null;
  minDifficulty: number | null;
  maxDifficulty: number | null;
  meanDifficulty: number | null;
  /** `lastDifficulty - firstDifficulty`, `0` for fewer than two samples. */
  netChange: number;
  /** `netChange` as a percentage of `firstDifficulty`; `null` when that is `0` or missing. */
  netChangePercent: number | null;
  /** Least-squares slope of difficulty per block; `null` for fewer than two samples. */
  slopePerBlock: number | null;
  /** `slopePerBlock * blockSpan` as a percentage of the mean; `null` when undefined. */
  fittedChangePercent: number | null;
  direction: DifficultyDirection;
}

/** Read-only source of difficulty series; implementations never submit extrinsics. */
export interface DifficultySeriesSource {
  /** Difficulty samples of subnet `netuid` in any order. */
  difficultySeries(netuid: number): readonly DifficultySample[];
}

export interface SubnetDifficultyTrendToolDeps {
  source: DifficultySeriesSource;
}

/** Tool result: the trend of one subnet. */
export interface SubnetDifficultyTrendReport extends DifficultyTrend {
  netuid: number;
}

const TOOL: SubnetTool = {
  name: "subnet_difficulty_trend",
  description:
    "Read-only subnet difficulty trend from an injected difficulty series: least-squares slope per block " +
    "and a rising/falling/flat direction. Never signs or submits extrinsics.",
  inputSchema: {
    type: "object",
    properties: {
      netuid: { type: "integer", minimum: 0, maximum: MAX_NETUID, description: "Subnet netuid" },
    },
    required: ["netuid"],
    additionalProperties: false,
  },
};

/** Qualified MCP name of the tool: `sn0_subnet_difficulty_trend`. */
export const SUBNET_DIFFICULTY_TREND_TOOL = qualifyToolName(HUB_NETUID, TOOL.name);

/** Round to 6 decimals; `-0` is normalised to `0`. */
function round6(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6;
  return rounded === 0 ? 0 : rounded;
}

function readSamples(series: readonly DifficultySample[]): DifficultySample[] {
  if (!Array.isArray(series)) {
    throw new TypeError("series must be an array of difficulty samples");
  }
  const samples = series.map((sample: unknown, index): DifficultySample => {
    if (sample === null || typeof sample !== "object" || Array.isArray(sample)) {
      throw new TypeError(`series[${index}] must be a difficulty sample object`);
    }
    const { block, difficulty } = sample as Record<string, unknown>;
    if (!Number.isSafeInteger(block) || (block as number) < 0) {
      throw new RangeError(`series[${index}].block must be a non-negative integer, got ${String(block)}`);
    }
    if (typeof difficulty !== "number" || !Number.isFinite(difficulty) || difficulty < 0) {
      throw new RangeError(`series[${index}].difficulty must be a non-negative finite number, got ${String(difficulty)}`);
    }
    return { block: block as number, difficulty };
  });
  samples.sort((a, b) => a.block - b.block);
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].block === samples[i - 1].block) {
      throw new RangeError(`series has more than one sample at block ${samples[i].block}`);
    }
  }
  return samples;
}

/** Least-squares slope of difficulty over block; blocks are centred on their mean for stability. */
function leastSquaresSlope(samples: readonly DifficultySample[], meanDifficulty: number): number {
  const meanBlock = samples.reduce((sum, sample) => sum + sample.block, 0) / samples.length;
  let covariance = 0;
  let variance = 0;
  for (const { block, difficulty } of samples) {
    const dx = block - meanBlock;
    covariance += dx * (difficulty - meanDifficulty);
    variance += dx * dx;
  }
  return covariance / variance;
}

function classify(fittedChange: number, meanDifficulty: number): DifficultyDirection {
  if (Math.abs(fittedChange) <= meanDifficulty * FLAT_RELATIVE_CHANGE) return "flat";
  return fittedChange > 0 ? "rising" : "falling";
}

/**
 * Compute the difficulty trend of `series`. Pure and deterministic: samples
 * are validated, copied and sorted by block, so input order never matters and
 * the input is never mutated.
 *
 * The direction follows the fitted change `slopePerBlock * blockSpan`: `flat`
 * while its magnitude is at most {@link FLAT_RELATIVE_CHANGE} of the mean
 * difficulty, otherwise `rising` or `falling` by its sign. Fewer than two
 * samples give `insufficient_data`.
 *
 * @throws TypeError for a non-array series or non-object samples, and
 *   RangeError for invalid blocks or difficulties and duplicate blocks.
 */
export function computeDifficultyTrend(series: readonly DifficultySample[]): DifficultyTrend {
  const samples = readSamples(series);
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (first === undefined || last === undefined) {
    return {
      sampleCount: 0,
      firstBlock: null,
      lastBlock: null,
      blockSpan: 0,
      firstDifficulty: null,
      lastDifficulty: null,
      minDifficulty: null,
      maxDifficulty: null,
      meanDifficulty: null,
      netChange: 0,
      netChangePercent: null,
      slopePerBlock: null,
      fittedChangePercent: null,
      direction: "insufficient_data",
    };
  }

  const difficulties = samples.map((sample) => sample.difficulty);
  const mean = difficulties.reduce((sum, difficulty) => sum + difficulty, 0) / samples.length;
  const blockSpan = last.block - first.block;
  const netChange = last.difficulty - first.difficulty;
  const slope = samples.length < 2 ? null : leastSquaresSlope(samples, mean);
  const fittedChange = slope === null ? null : slope * blockSpan;

  return {
    sampleCount: samples.length,
    firstBlock: first.block,
    lastBlock: last.block,
    blockSpan,
    firstDifficulty: round6(first.difficulty),
    lastDifficulty: round6(last.difficulty),
    minDifficulty: round6(difficulties.reduce((min, difficulty) => Math.min(min, difficulty))),
    maxDifficulty: round6(difficulties.reduce((max, difficulty) => Math.max(max, difficulty))),
    meanDifficulty: round6(mean),
    netChange: round6(netChange),
    netChangePercent: first.difficulty === 0 ? null : round6((netChange / first.difficulty) * 100),
    slopePerBlock: slope === null ? null : round6(slope),
    fittedChangePercent: fittedChange === null || mean === 0 ? null : round6((fittedChange / mean) * 100),
    direction: fittedChange === null ? "insufficient_data" : classify(fittedChange, mean),
  };
}

function readNetuid(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_NETUID) {
    throw new RangeError(`netuid must be an integer between 0 and ${MAX_NETUID}, got ${String(value)}`);
  }
  return value;
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function subnetDifficultyTrendToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([{ netuid: HUB_NETUID, tools: [TOOL] }]);
  return definition;
}

/**
 * Build the `sn0_subnet_difficulty_trend` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler accepts only `netuid`, rejecting every other argument before
 * doing any work, reads that subnet's series from the injected source and
 * returns {@link computeDifficultyTrend} of it. It mutates nothing; failures
 * are thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildSubnetDifficultyTrendTool(deps: SubnetDifficultyTrendToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { source } = deps;

  const handler: ToolHandler = (args): SubnetDifficultyTrendReport => {
    for (const key of Object.keys(args).sort()) {
      if (key !== "netuid") {
        throw new TypeError(`unknown argument "${key}"; ${SUBNET_DIFFICULTY_TREND_TOOL} is read-only`);
      }
    }
    const netuid = readNetuid(args.netuid);
    return { netuid, ...computeDifficultyTrend(source.difficultySeries(netuid)) };
  };

  return {
    definition: subnetDifficultyTrendToolDefinition(),
    handlers: { [SUBNET_DIFFICULTY_TREND_TOOL]: handler },
  };
}
