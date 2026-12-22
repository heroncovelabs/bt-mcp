/**
 * High-level read-only MCP tool `sn0_miner_churn_report`.
 *
 * Compares two metagraph uid snapshots (for example taken one tempo apart) and
 * reports miner registration turnover, the share of uids still protected by
 * the immunity period, and the lowest-incentive non-immune uid that the next
 * registration would replace. The report is a pure function of its inputs:
 * uids are visited in ascending order, ties are broken deterministically and
 * nothing is read from the chain, so the same snapshots always produce the
 * same JSON.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_miner_churn_report`. */
export const MINER_CHURN_REPORT_TOOL_NAME = "miner_churn_report";
export const MINER_CHURN_REPORT_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, MINER_CHURN_REPORT_TOOL_NAME);

/** Uids are stored on chain as u16. */
const MAX_UID = 65_535;

const NEURON_KEYS = ["hotkey", "incentive", "registeredAtBlock", "uid"] as const;
const SNAPSHOT_KEYS = ["block", "immunityPeriod", "neurons"] as const;
const ARGUMENT_KEYS = ["after", "before"] as const;

/** One uid in a metagraph snapshot. */
export interface ChurnNeuron {
  uid: number;
  hotkey: string;
  /** Normalised incentive share in `[0, 1]`. */
  incentive: number;
  /** Block at which the hotkey registered on this uid. */
  registeredAtBlock: number;
}

export interface ChurnSnapshot {
  /** Block at which the snapshot was taken. */
  block: number;
  /** Subnet immunity period in blocks at the snapshot block. */
  immunityPeriod: number;
  neurons: ChurnNeuron[];
}

export interface ChurnRegistration {
  uid: number;
  hotkey: string;
  registeredAtBlock: number;
  /** Hotkey that held the uid in the `before` snapshot, or `null` for a previously empty uid. */
  replacedHotkey: string | null;
}

export interface ReplacementThreshold {
  uid: number;
  hotkey: string;
  incentive: number;
  registeredAtBlock: number;
}

export interface MinerChurnReport {
  /** Blocks elapsed between the two snapshots. */
  blocksElapsed: number;
  beforeUidCount: number;
  afterUidCount: number;
  /** Uids in `after` holding a registration not present in `before`, ascending. */
  registrations: ChurnRegistration[];
  /** Uids present in `before` but missing from `after`, ascending. */
  deregisteredUids: number[];
  /** `registrations / afterUidCount`, or `null` when `after` is empty. */
  turnoverRate: number | null;
  /** Uids in `after` still inside their immunity period, ascending. */
  immuneUids: number[];
  /** `immuneUids / afterUidCount`, or `null` when `after` is empty. */
  immuneShare: number | null;
  /**
   * Lowest-incentive non-immune uid in `after` (ties: oldest registration,
   * then lowest uid), or `null` when every uid is immune or `after` is empty.
   */
  replacementThreshold: ReplacementThreshold | null;
  /** One-line human-readable summary for the agent. */
  summary: string;
}

export interface MinerChurnReportToolDeps {
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface MinerChurnReportTool {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value).sort()) {
    if (!allowed.includes(key)) {
      throw new TypeError(`${field} has unknown field "${key}"`);
    }
  }
}

function parseNeuron(value: unknown, field: string, block: number): ChurnNeuron {
  if (!isObject(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  rejectUnknownKeys(value, NEURON_KEYS, field);
  const { uid, hotkey, incentive, registeredAtBlock } = value;
  if (typeof uid !== "number" || !Number.isInteger(uid) || uid < 0 || uid > MAX_UID) {
    throw new RangeError(`${field}.uid must be an integer between 0 and ${MAX_UID}`);
  }
  if (typeof hotkey !== "string" || hotkey.length === 0) {
    throw new TypeError(`${field}.hotkey must be a non-empty string`);
  }
  if (typeof incentive !== "number" || !Number.isFinite(incentive) || incentive < 0 || incentive > 1) {
    throw new RangeError(`${field}.incentive must be a number between 0 and 1`);
  }
  if (!isNonNegativeInteger(registeredAtBlock) || registeredAtBlock > block) {
    throw new RangeError(`${field}.registeredAtBlock must be an integer between 0 and the snapshot block`);
  }
  return { uid, hotkey, incentive, registeredAtBlock };
}

/**
 * Validate an untrusted churn snapshot, rejecting unknown fields, malformed
 * neurons, registrations after the snapshot block and duplicate uids.
 */
export function parseChurnSnapshot(value: unknown, field: string): ChurnSnapshot {
  if (!isObject(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  rejectUnknownKeys(value, SNAPSHOT_KEYS, field);
  const { block, immunityPeriod, neurons } = value;
  if (!isNonNegativeInteger(block)) {
    throw new RangeError(`${field}.block must be a non-negative integer`);
  }
  if (!isNonNegativeInteger(immunityPeriod)) {
    throw new RangeError(`${field}.immunityPeriod must be a non-negative integer`);
  }
  if (!Array.isArray(neurons)) {
    throw new TypeError(`${field}.neurons must be an array`);
  }
  const seen = new Set<number>();
  const parsed = neurons.map((raw: unknown, index: number) => {
    const neuron = parseNeuron(raw, `${field}.neurons[${index}]`, block);
    if (seen.has(neuron.uid)) {
      throw new TypeError(`${field}.neurons has duplicate uid ${neuron.uid}`);
    }
    seen.add(neuron.uid);
    return neuron;
  });
  return { block, immunityPeriod, neurons: parsed };
}

function byUid(snapshot: ChurnSnapshot): Map<number, ChurnNeuron> {
  return new Map(snapshot.neurons.map((neuron) => [neuron.uid, neuron]));
}

function sortedUids(neurons: Map<number, ChurnNeuron>): number[] {
  return [...neurons.keys()].sort((a, b) => a - b);
}

function share(count: number, total: number): number | null {
  return total === 0 ? null : count / total;
}

function percent(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function summarize(report: Omit<MinerChurnReport, "summary">): string {
  const { registrations, afterUidCount, turnoverRate, immuneUids, immuneShare, replacementThreshold } = report;
  const threshold =
    replacementThreshold === null
      ? "no replaceable uid"
      : `replacement threshold uid ${replacementThreshold.uid} at incentive ${replacementThreshold.incentive}`;
  return [
    `${registrations.length}/${afterUidCount} uids newly registered (turnover ${percent(turnoverRate)})`,
    `${immuneUids.length} immune (${percent(immuneShare)})`,
    threshold,
  ].join(", ");
}

/**
 * Compare two churn snapshots.
 *
 * A uid counts as a new registration when it was empty in `before`, or when
 * its hotkey or registration block changed. A uid is immune while
 * `after.block - registeredAtBlock < after.immunityPeriod`. Throws when
 * `after` was taken before `before`. Inputs are not mutated.
 */
export function analyzeMinerChurn(before: ChurnSnapshot, after: ChurnSnapshot): MinerChurnReport {
  if (after.block < before.block) {
    throw new RangeError("after.block must be >= before.block");
  }
  const beforeByUid = byUid(before);
  const afterByUid = byUid(after);

  const registrations: ChurnRegistration[] = [];
  const immuneUids: number[] = [];
  let threshold: ChurnNeuron | null = null;
  for (const uid of sortedUids(afterByUid)) {
    const next = afterByUid.get(uid)!;
    const prev = beforeByUid.get(uid);
    if (prev === undefined || prev.hotkey !== next.hotkey || prev.registeredAtBlock !== next.registeredAtBlock) {
      registrations.push({
        uid,
        hotkey: next.hotkey,
        registeredAtBlock: next.registeredAtBlock,
        replacedHotkey: prev?.hotkey ?? null,
      });
    }
    if (after.block - next.registeredAtBlock < after.immunityPeriod) {
      immuneUids.push(uid);
    } else if (
      threshold === null ||
      next.incentive < threshold.incentive ||
      (next.incentive === threshold.incentive && next.registeredAtBlock < threshold.registeredAtBlock)
    ) {
      threshold = next;
    }
  }
  const deregisteredUids = sortedUids(beforeByUid).filter((uid) => !afterByUid.has(uid));

  const report = {
    blocksElapsed: after.block - before.block,
    beforeUidCount: beforeByUid.size,
    afterUidCount: afterByUid.size,
    registrations,
    deregisteredUids,
    turnoverRate: share(registrations.length, afterByUid.size),
    immuneUids,
    immuneShare: share(immuneUids.length, afterByUid.size),
    replacementThreshold:
      threshold === null
        ? null
        : {
            uid: threshold.uid,
            hotkey: threshold.hotkey,
            incentive: threshold.incentive,
            registeredAtBlock: threshold.registeredAtBlock,
          },
  };
  return { ...report, summary: summarize(report) };
}

function snapshotSchema(description: string): Record<string, unknown> {
  return {
    type: "object",
    description,
    properties: {
      block: { type: "integer", minimum: 0 },
      immunityPeriod: { type: "integer", minimum: 0 },
      neurons: {
        type: "array",
        items: {
          type: "object",
          properties: {
            uid: { type: "integer", minimum: 0, maximum: MAX_UID },
            hotkey: { type: "string", minLength: 1 },
            incentive: { type: "number", minimum: 0, maximum: 1 },
            registeredAtBlock: { type: "integer", minimum: 0 },
          },
          required: ["uid", "hotkey", "incentive", "registeredAtBlock"],
          additionalProperties: false,
        },
      },
    },
    required: ["block", "immunityPeriod", "neurons"],
    additionalProperties: false,
  };
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function minerChurnReportToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: MINER_CHURN_REPORT_TOOL_NAME,
          description:
            "Read-only miner churn report from two metagraph uid snapshots: registration turnover rate, " +
            "immunity-protected uid share, and the lowest-incentive replacement threshold.",
          inputSchema: {
            type: "object",
            properties: {
              before: snapshotSchema("Baseline metagraph uid snapshot"),
              after: snapshotSchema("Metagraph uid snapshot compared against the baseline"),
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
 * Build the definition and `tools/call` handler for `sn0_miner_churn_report`.
 *
 * The handler rejects any argument other than `before` and `after`, validates
 * the input, asks the guard to approve a non-mutating hub call, then analyzes
 * the snapshots. Failures are thrown so `handleMcpRequest` reports them as
 * tool errors.
 */
export function buildMinerChurnReportTool(deps: MinerChurnReportToolDeps): MinerChurnReportTool {
  const { guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!(ARGUMENT_KEYS as readonly string[]).includes(key)) {
        throw new TypeError(`unknown argument "${key}"; ${MINER_CHURN_REPORT_QUALIFIED_NAME} is read-only`);
      }
    }
    const before = parseChurnSnapshot(args.before, "before");
    const after = parseChurnSnapshot(args.after, "after");
    const decision = guard.check({
      toolName: MINER_CHURN_REPORT_QUALIFIED_NAME,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return analyzeMinerChurn(before, after);
  };

  return {
    definition: minerChurnReportToolDefinition(),
    handlers: { [MINER_CHURN_REPORT_QUALIFIED_NAME]: handler },
  };
}
