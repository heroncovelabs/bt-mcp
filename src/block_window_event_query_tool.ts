/**
 * High-level read-only MCP tool `sn0_block_window_event_query`.
 *
 * Filters a subtensor event list to an inclusive block window
 * `[fromBlock, toBlock]` and, optionally, a single event kind. Matches are
 * returned sorted by block then in-block index, together with boundary counts
 * of same-kind events before, at the edges of, and after the window. Events
 * come from an injected `SubtensorEventReader` and time from an injected clock,
 * so outputs are deterministic plain JSON values. Calls pass the `CallGuard`
 * as non-mutating requests and never sign or submit extrinsics.
 */

import type { CallGuard } from "./guard.js";
import { buildToolRegistry, qualifyToolName, type RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./rpc.js";
import { HUB_NETUID } from "./tools.js";

/** Raw tool name; qualified under the hub netuid as `sn0_block_window_event_query`. */
export const BLOCK_WINDOW_EVENT_QUERY_TOOL_NAME = "block_window_event_query";
export const BLOCK_WINDOW_EVENT_QUERY_QUALIFIED_NAME = qualifyToolName(HUB_NETUID, BLOCK_WINDOW_EVENT_QUERY_TOOL_NAME);

const ALLOWED_ARGS: ReadonlySet<string> = new Set(["fromBlock", "toBlock", "kind"]);

/** One subtensor runtime event. */
export interface SubtensorEvent {
  block: number;
  /** Position of the event within its block. */
  index: number;
  /** Event kind, e.g. `"NeuronRegistered"` or `"StakeAdded"`. */
  kind: string;
  /** Event payload, returned unchanged. */
  data?: Record<string, unknown>;
}

/** Read-only view of subtensor events; implementations must not submit extrinsics. */
export interface SubtensorEventReader {
  /** Known events in any order. */
  subtensorEvents(): readonly SubtensorEvent[];
}

export interface BlockWindowEventQueryToolDeps {
  events: SubtensorEventReader;
  guard: CallGuard;
  /** Clock used for guard rate limiting, in milliseconds. */
  now: () => number;
}

export interface BlockWindowEventQuery {
  /** First block of the window, inclusive. */
  fromBlock: number;
  /** Last block of the window, inclusive. */
  toBlock: number;
  /** Only events of this kind match; omit to match every kind. */
  kind?: string;
}

/** Counts of kind-matching events relative to the window. */
export interface BoundaryCounts {
  beforeWindow: number;
  atFromBlock: number;
  atToBlock: number;
  afterWindow: number;
}

export interface BlockWindowEventQueryResult {
  fromBlock: number;
  toBlock: number;
  /** Requested kind, or `null` when every kind matches. */
  kind: string | null;
  matchCount: number;
  /** Matching events sorted by block, then index. */
  events: SubtensorEvent[];
  boundaryCounts: BoundaryCounts;
}

type Args = Record<string, unknown>;

function isBlockNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validateQuery(query: BlockWindowEventQuery): void {
  const { fromBlock, toBlock, kind } = query;
  if (!isBlockNumber(fromBlock)) {
    throw new RangeError("fromBlock must be a non-negative integer");
  }
  if (!isBlockNumber(toBlock)) {
    throw new RangeError("toBlock must be a non-negative integer");
  }
  if (fromBlock > toBlock) {
    throw new RangeError(`fromBlock ${fromBlock} must not exceed toBlock ${toBlock}`);
  }
  if (kind !== undefined && (typeof kind !== "string" || kind.length === 0)) {
    throw new TypeError("kind must be a non-empty string");
  }
}

function validateEvents(events: readonly SubtensorEvent[]): void {
  events.forEach((event, i) => {
    if (!isBlockNumber(event.block)) {
      throw new RangeError(`events[${i}].block must be a non-negative integer`);
    }
    if (!isBlockNumber(event.index)) {
      throw new RangeError(`events[${i}].index must be a non-negative integer`);
    }
    if (typeof event.kind !== "string" || event.kind.length === 0) {
      throw new TypeError(`events[${i}].kind must be a non-empty string`);
    }
  });
}

/**
 * Filter `events` to the inclusive block window and kind of `query`.
 *
 * Pure and deterministic; the input list is not mutated.
 *
 * @throws RangeError or TypeError for an invalid query or malformed events.
 */
export function queryBlockWindowEvents(
  events: readonly SubtensorEvent[],
  query: BlockWindowEventQuery,
): BlockWindowEventQueryResult {
  validateQuery(query);
  validateEvents(events);
  const { fromBlock, toBlock, kind } = query;

  const boundaryCounts: BoundaryCounts = { beforeWindow: 0, atFromBlock: 0, atToBlock: 0, afterWindow: 0 };
  const matches: SubtensorEvent[] = [];
  for (const event of events) {
    if (kind !== undefined && event.kind !== kind) continue;
    if (event.block < fromBlock) {
      boundaryCounts.beforeWindow += 1;
    } else if (event.block > toBlock) {
      boundaryCounts.afterWindow += 1;
    } else {
      matches.push(event);
      if (event.block === fromBlock) boundaryCounts.atFromBlock += 1;
      if (event.block === toBlock) boundaryCounts.atToBlock += 1;
    }
  }
  matches.sort((a, b) => a.block - b.block || a.index - b.index);

  return {
    fromBlock,
    toBlock,
    kind: kind ?? null,
    matchCount: matches.length,
    events: matches,
    boundaryCounts,
  };
}

function readQuery(args: Args): BlockWindowEventQuery {
  const { fromBlock, toBlock, kind } = args;
  const query = { fromBlock, toBlock, kind } as BlockWindowEventQuery;
  validateQuery(query);
  return query;
}

/** Registry entry for the tool, qualified under the hub netuid. */
export function blockWindowEventQueryToolDefinition(): RegisteredTool {
  const [definition] = buildToolRegistry([
    {
      netuid: HUB_NETUID,
      tools: [
        {
          name: BLOCK_WINDOW_EVENT_QUERY_TOOL_NAME,
          description:
            "Read-only query of subtensor events within an inclusive block window, optionally of one kind; " +
            "returns matches sorted by block and index plus boundary counts. Never signs or submits extrinsics.",
          inputSchema: {
            type: "object",
            properties: {
              fromBlock: { type: "integer", minimum: 0, description: "First block of the window, inclusive" },
              toBlock: { type: "integer", minimum: 0, description: "Last block of the window, inclusive" },
              kind: { type: "string", minLength: 1, description: "Only return events of this kind" },
            },
            required: ["fromBlock", "toBlock"],
            additionalProperties: false,
          },
        },
      ],
    },
  ]);
  return definition;
}

/**
 * Build the `sn0_block_window_event_query` tool: its registry definition and
 * `tools/call` handler.
 *
 * The handler rejects unknown arguments, validates the query, then asks the
 * guard to approve a non-mutating call before reading events. Failures are
 * thrown so `handleMcpRequest` reports them as tool errors.
 */
export function buildBlockWindowEventQueryTool(deps: BlockWindowEventQueryToolDeps): {
  definition: RegisteredTool;
  handlers: Record<string, ToolHandler>;
} {
  const { events, guard, now } = deps;
  const encoder = new TextEncoder();

  const handler: ToolHandler = (args) => {
    for (const key of Object.keys(args).sort()) {
      if (!ALLOWED_ARGS.has(key)) {
        throw new TypeError(`unknown argument "${key}"; ${BLOCK_WINDOW_EVENT_QUERY_QUALIFIED_NAME} is read-only`);
      }
    }
    const query = readQuery(args);
    const decision = guard.check({
      toolName: BLOCK_WINDOW_EVENT_QUERY_QUALIFIED_NAME,
      netuid: HUB_NETUID,
      mutatesState: false,
      payloadBytes: encoder.encode(JSON.stringify(args)).length,
      timestampMs: now(),
    });
    if (!decision.allowed) {
      throw new Error(`guard rejected call: ${decision.reason ?? "not allowed"}`);
    }
    return queryBlockWindowEvents(events.subtensorEvents(), query);
  };

  return {
    definition: blockWindowEventQueryToolDefinition(),
    handlers: { [BLOCK_WINDOW_EVENT_QUERY_QUALIFIED_NAME]: handler },
  };
}
