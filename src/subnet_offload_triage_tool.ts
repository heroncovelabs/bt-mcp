/**
 * Strictly read-only MCP tool `subnet-offload-triage`.
 *
 * Classifies public-repo backlog stubs into work that can be offloaded to the
 * subnet, work that must be split first, and work to keep in-house:
 *
 * - `offload` when the stub touches at most 3 files and at most 400 lines and
 *   does not depend on core code;
 * - `split` when the stub touches more than 6 files or more than 900 lines;
 * - `keep-in-house` otherwise.
 *
 * The output depends only on the injected stubs; no clock, network or state is
 * read and nothing is written.
 */

/** MCP tool name of the triage tool. */
export const SUBNET_OFFLOAD_TRIAGE_TOOL_NAME = "subnet-offload-triage" as const;

const OFFLOAD_MAX_FILES = 3;
const OFFLOAD_MAX_LINES = 400;
const SPLIT_MIN_FILES_EXCLUSIVE = 6;
const SPLIT_MIN_LINES_EXCLUSIVE = 900;

/** One backlog stub of a public repository. */
export interface BacklogStub {
  /** Non-empty identifier, unique within one triage call. */
  id: string;
  /** Number of files the change touches (non-negative integer). */
  filesTouched: number;
  /** Number of lines the change adds or removes (non-negative integer). */
  linesChanged: number;
  /** Whether the stub already ships with tests. */
  hasTests: boolean;
  /** Whether the change depends on core, in-house code. */
  dependsOnCore: boolean;
}

export type TriageVerdict = "offload" | "split" | "keep-in-house";

export interface TriageDecision {
  id: string;
  verdict: TriageVerdict;
  /** Deterministic explanation of the verdict. */
  reason: string;
}

/** Arguments accepted by the tool handler. */
export interface SubnetOffloadTriageArgs {
  stubs: BacklogStub[];
}

export interface SubnetOffloadTriageResult {
  toolName: typeof SUBNET_OFFLOAD_TRIAGE_TOOL_NAME;
  /** Decisions sorted by ascending stub id (code-unit order). */
  decisions: TriageDecision[];
  counts: Record<TriageVerdict, number>;
}

/** MCP-style read-only tool descriptor for `subnet-offload-triage`. */
export interface SubnetOffloadTriageTool {
  name: typeof SUBNET_OFFLOAD_TRIAGE_TOOL_NAME;
  description: string;
  readOnly: true;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
  inputSchema: Record<string, unknown>;
  handler: (args: unknown) => SubnetOffloadTriageResult;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readCount(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${field} must be a boolean, got ${String(value)}`);
  }
  return value;
}

function readStub(value: unknown, label: string): BacklogStub {
  if (!isPlainObject(value)) {
    throw new TypeError(`${label} must be a backlog stub object`);
  }
  if (typeof value.id !== "string" || value.id.length === 0) {
    throw new TypeError(`${label}.id must be a non-empty string`);
  }
  return {
    id: value.id,
    filesTouched: readCount(value.filesTouched, `${label}.filesTouched`),
    linesChanged: readCount(value.linesChanged, `${label}.linesChanged`),
    hasTests: readBoolean(value.hasTests, `${label}.hasTests`),
    dependsOnCore: readBoolean(value.dependsOnCore, `${label}.dependsOnCore`),
  };
}

function decide(stub: BacklogStub): TriageDecision {
  const { id, filesTouched: files, linesChanged: lines, dependsOnCore } = stub;
  const size = `${files} files, ${lines} lines`;
  const tests = stub.hasTests ? "has tests" : "no tests";

  if (files <= OFFLOAD_MAX_FILES && lines <= OFFLOAD_MAX_LINES && !dependsOnCore) {
    return {
      id,
      verdict: "offload",
      reason: `offload: ${size} within ${OFFLOAD_MAX_FILES} files and ${OFFLOAD_MAX_LINES} lines, no core dependency; ${tests}`,
    };
  }
  if (files > SPLIT_MIN_FILES_EXCLUSIVE || lines > SPLIT_MIN_LINES_EXCLUSIVE) {
    return {
      id,
      verdict: "split",
      reason: `split: ${size} exceeds ${SPLIT_MIN_FILES_EXCLUSIVE} files or ${SPLIT_MIN_LINES_EXCLUSIVE} lines; ${tests}`,
    };
  }
  const why = dependsOnCore ? "depends on core" : `exceeds ${OFFLOAD_MAX_FILES} files or ${OFFLOAD_MAX_LINES} lines`;
  return { id, verdict: "keep-in-house", reason: `keep-in-house: ${size}, ${why}; ${tests}` };
}

/**
 * Classify one backlog stub. Pure and deterministic.
 *
 * @throws TypeError when the stub is not an object, `id` is not a non-empty
 *   string or a flag is not a boolean.
 * @throws RangeError when a count is not a non-negative integer.
 */
export function classifyStub(stub: BacklogStub): TriageDecision {
  return decide(readStub(stub, "stub"));
}

function triage(args: unknown): SubnetOffloadTriageResult {
  if (!isPlainObject(args)) {
    throw new TypeError("arguments must be an object");
  }
  for (const key of Object.keys(args).sort()) {
    if (key !== "stubs") {
      throw new TypeError(`unknown argument "${key}"; ${SUBNET_OFFLOAD_TRIAGE_TOOL_NAME} is read-only`);
    }
  }
  if (!Array.isArray(args.stubs)) {
    throw new TypeError("stubs must be an array of backlog stubs");
  }

  const stubs = args.stubs.map((stub, index) => readStub(stub, `stubs[${index}]`));
  const seen = new Set<string>();
  for (const { id } of stubs) {
    if (seen.has(id)) {
      throw new RangeError(`stub id "${id}" appears more than once`);
    }
    seen.add(id);
  }

  const decisions = stubs.map(decide).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const counts: Record<TriageVerdict, number> = { offload: 0, split: 0, "keep-in-house": 0 };
  for (const { verdict } of decisions) {
    counts[verdict] += 1;
  }
  return { toolName: SUBNET_OFFLOAD_TRIAGE_TOOL_NAME, decisions, counts };
}

/**
 * Build the read-only MCP-style descriptor for `subnet-offload-triage`. The
 * handler rejects malformed stubs, duplicate ids and any argument other than
 * `stubs` by throwing.
 */
export function buildSubnetOffloadTriageTool(): SubnetOffloadTriageTool {
  return {
    name: SUBNET_OFFLOAD_TRIAGE_TOOL_NAME,
    description:
      "Classify public-repo backlog stubs as offload, split or keep-in-house from their size and core " +
      "dependency. Read-only; decisions are sorted by stub id.",
    readOnly: true,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["stubs"],
      additionalProperties: false,
      properties: {
        stubs: {
          type: "array",
          description: "Backlog stubs with unique ids",
          items: {
            type: "object",
            required: ["id", "filesTouched", "linesChanged", "hasTests", "dependsOnCore"],
            additionalProperties: false,
            properties: {
              id: { type: "string", minLength: 1 },
              filesTouched: { type: "integer", minimum: 0 },
              linesChanged: { type: "integer", minimum: 0 },
              hasTests: { type: "boolean" },
              dependsOnCore: { type: "boolean" },
            },
          },
        },
      },
    },
    handler: triage,
  };
}
