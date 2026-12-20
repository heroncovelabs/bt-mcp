/**
 * Read-only `sn3-eval-bpb-summary` tool.
 *
 * Summarizes offline bits-per-byte (BPB) evaluation fixtures against their
 * baselines, together with the paired-bootstrap lower confidence bound (LCB)
 * of each comparison. Per fixture it reports the BPB delta (fixture minus
 * baseline, rounded to 4 decimals) and a win flag when that delta is strictly
 * negative; overall it reports the minimum LCB across fixtures.
 *
 * Pure and deterministic: no I/O, no clock, no randomness.
 */

import type { ToolHandler } from "./rpc.js";

const TOOL_NAME = "sn3-eval-bpb-summary";
const DELTA_DECIMALS = 4;

/** One offline evaluation fixture compared against its baseline. */
export interface FixtureEval {
  name: string;
  bpb: number;
  baselineBpb: number;
  /** Paired-bootstrap lower confidence bound of the fixture. */
  lcb: number;
  baselineLcb: number;
  seed: number;
}

export interface FixtureSummary extends FixtureEval {
  /** `bpb - baselineBpb`, rounded to 4 decimals. */
  deltaBpb: number;
  /** `true` when `deltaBpb` is strictly negative (lower BPB is better). */
  win: boolean;
}

export interface EvalSummary {
  fixtureCount: number;
  winCount: number;
  /** Minimum `lcb` across fixtures, or `null` when there are none. */
  pairedBootstrapLcb: number | null;
  /** Fixtures by ascending `deltaBpb`, ties broken by `name`. */
  fixtures: FixtureSummary[];
}

export interface Sn3EvalBpbSummaryTool {
  name: string;
  description: string;
  readOnly: true;
  inputSchema: Record<string, unknown>;
  handler: ToolHandler;
}

const NUMBER_FIELDS = ["bpb", "baselineBpb", "lcb", "baselineLcb"] as const;

function roundDelta(value: number): number {
  const factor = 10 ** DELTA_DECIMALS;
  const rounded = Math.round(value * factor) / factor;
  // Normalize -0 so a vanishing delta serializes and compares as 0.
  return rounded === 0 ? 0 : rounded;
}

function compareSummaries(a: FixtureSummary, b: FixtureSummary): number {
  if (a.deltaBpb !== b.deltaBpb) return a.deltaBpb - b.deltaBpb;
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return 0;
}

/** Summarize fixtures against their baselines. Does not mutate its input. */
export function summarizeEval(fixtures: readonly FixtureEval[]): EvalSummary {
  const summaries = fixtures
    .map((fixture): FixtureSummary => {
      const deltaBpb = roundDelta(fixture.bpb - fixture.baselineBpb);
      return { ...fixture, deltaBpb, win: deltaBpb < 0 };
    })
    .sort(compareSummaries);

  return {
    fixtureCount: summaries.length,
    winCount: summaries.filter((s) => s.win).length,
    pairedBootstrapLcb: fixtures.length === 0 ? null : Math.min(...fixtures.map((f) => f.lcb)),
    fixtures: summaries,
  };
}

function readFixture(value: unknown, index: number): FixtureEval {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`fixtures[${index}] must be an object`);
  }
  const fixture = value as Record<string, unknown>;
  if (typeof fixture.name !== "string" || fixture.name === "") {
    throw new TypeError(`fixtures[${index}].name must be a non-empty string`);
  }
  for (const field of NUMBER_FIELDS) {
    if (typeof fixture[field] !== "number" || !Number.isFinite(fixture[field])) {
      throw new TypeError(`fixtures[${index}].${field} must be a finite number`);
    }
  }
  if (typeof fixture.seed !== "number" || !Number.isInteger(fixture.seed)) {
    throw new TypeError(`fixtures[${index}].seed must be an integer`);
  }
  return {
    name: fixture.name,
    bpb: fixture.bpb as number,
    baselineBpb: fixture.baselineBpb as number,
    lcb: fixture.lcb as number,
    baselineLcb: fixture.baselineLcb as number,
    seed: fixture.seed,
  };
}

/** Build the read-only MCP descriptor for `sn3-eval-bpb-summary`. */
export function buildSn3EvalBpbSummaryTool(): Sn3EvalBpbSummaryTool {
  const handler: ToolHandler = (args) => {
    if (!Array.isArray(args.fixtures)) {
      throw new TypeError("fixtures must be an array");
    }
    return summarizeEval(args.fixtures.map(readFixture));
  };

  return {
    name: TOOL_NAME,
    description:
      "Summarize offline BPB evaluation fixtures against baselines: 4-decimal BPB deltas, win flags, and the minimum paired-bootstrap LCB. Read-only.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        fixtures: {
          type: "array",
          description: "Evaluation fixtures to compare against their baselines",
          items: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1 },
              bpb: { type: "number" },
              baselineBpb: { type: "number" },
              lcb: { type: "number" },
              baselineLcb: { type: "number" },
              seed: { type: "integer" },
            },
            required: ["name", "bpb", "baselineBpb", "lcb", "baselineLcb", "seed"],
            additionalProperties: false,
          },
        },
      },
      required: ["fixtures"],
      additionalProperties: false,
    },
    handler,
  };
}
