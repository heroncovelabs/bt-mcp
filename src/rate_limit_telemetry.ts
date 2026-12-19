/**
 * Secret-free rate-limit telemetry for `bt-mcp doctor` diagnostics.
 *
 * {@link RateLimitTelemetry} tracks per-tool call counts, cache hit rates and
 * `CallGuard` rejections. Rejection reasons are reduced to a fixed set of
 * categories and the raw reason text is never stored, so nothing a caller put
 * into a request (tokens, URLs, payload fragments) can reach the report. Tools
 * are listed in sorted order, so identical event sequences always produce
 * identical snapshots and reports.
 */

import type { GuardDecision } from "./guard.js";

/** Why a {@link CallGuard} rejected a call. */
export type RejectionCategory = "read-only" | "netuid" | "payload" | "rate-limit" | "other";

/** Every rejection category, in report order. */
export const REJECTION_CATEGORIES: readonly RejectionCategory[] = [
  "read-only",
  "netuid",
  "payload",
  "rate-limit",
  "other",
];

/** Telemetry for a single tool. */
export interface ToolTelemetrySnapshot {
  toolName: string;
  /** Calls the guard allowed. */
  calls: number;
  /** Calls the guard rejected. */
  rejections: number;
  /** Rejections keyed by category; every category is present. */
  rejectionsByCategory: Record<RejectionCategory, number>;
  cacheHits: number;
  cacheMisses: number;
  /** `cacheHits / (cacheHits + cacheMisses)`, or `null` with no cache lookups. */
  cacheHitRate: number | null;
}

/** Point-in-time copy of all telemetry held by a collector. */
export interface TelemetrySnapshot {
  totalCalls: number;
  totalRejections: number;
  totalCacheHits: number;
  totalCacheMisses: number;
  /** Overall hit rate, or `null` with no cache lookups. */
  cacheHitRate: number | null;
  /** Per-tool telemetry sorted by tool name. */
  tools: ToolTelemetrySnapshot[];
}

interface ToolState {
  calls: number;
  rejectionsByCategory: Record<RejectionCategory, number>;
  cacheHits: number;
  cacheMisses: number;
}

const REASON_PATTERNS: ReadonlyArray<[RegExp, RejectionCategory]> = [
  [/mutates state but the guard is read-only$/, "read-only"],
  [/^netuid \d+ is not in the allowed netuids$/, "netuid"],
  [/^payload of \d+ bytes exceeds the limit/, "payload"],
  [/^rate limit of \d+ calls per minute exceeded$/, "rate-limit"],
];

/**
 * Map a {@link GuardDecision} rejection reason to its category. Unrecognised
 * or missing reasons map to `"other"`.
 */
export function classifyRejection(reason: string | undefined): RejectionCategory {
  if (reason === undefined) return "other";
  const match = REASON_PATTERNS.find(([pattern]) => pattern.test(reason));
  return match === undefined ? "other" : match[1];
}

function emptyRejections(): Record<RejectionCategory, number> {
  return { "read-only": 0, netuid: 0, payload: 0, "rate-limit": 0, other: 0 };
}

function hitRate(hits: number, misses: number): number | null {
  const lookups = hits + misses;
  return lookups === 0 ? null : hits / lookups;
}

function formatRate(rate: number | null): string {
  return rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`;
}

/** Code-point ordering, independent of the host locale. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Collects per-tool call, cache and guard-rejection counts. */
export class RateLimitTelemetry {
  private readonly tools = new Map<string, ToolState>();

  /** Record a call the guard allowed. */
  recordCall(toolName: string): void {
    this.state(toolName).calls += 1;
  }

  /**
   * Record a guard rejection. Only the category derived from `reason` is
   * kept; the reason text itself is discarded.
   */
  recordRejection(toolName: string, reason?: string): void {
    this.state(toolName).rejectionsByCategory[classifyRejection(reason)] += 1;
  }

  /** Record a `CallGuard` decision as either a call or a rejection. */
  recordDecision(toolName: string, decision: GuardDecision): void {
    if (decision.allowed) {
      this.recordCall(toolName);
    } else {
      this.recordRejection(toolName, decision.reason);
    }
  }

  /** Record one cache lookup for a tool. */
  recordCacheLookup(toolName: string, hit: boolean): void {
    if (typeof hit !== "boolean") {
      throw new TypeError("RateLimitTelemetry: hit must be a boolean");
    }
    const state = this.state(toolName);
    if (hit) {
      state.cacheHits += 1;
    } else {
      state.cacheMisses += 1;
    }
  }

  /** Return a detached copy of all telemetry, sorted by tool name. */
  snapshot(): TelemetrySnapshot {
    let totalCalls = 0;
    let totalRejections = 0;
    let totalCacheHits = 0;
    let totalCacheMisses = 0;
    const tools = [...this.tools.entries()]
      .sort(([a], [b]) => compareStrings(a, b))
      .map(([toolName, state]): ToolTelemetrySnapshot => {
        const rejections = REJECTION_CATEGORIES.reduce(
          (sum, category) => sum + state.rejectionsByCategory[category],
          0,
        );
        totalCalls += state.calls;
        totalRejections += rejections;
        totalCacheHits += state.cacheHits;
        totalCacheMisses += state.cacheMisses;
        return {
          toolName,
          calls: state.calls,
          rejections,
          rejectionsByCategory: { ...state.rejectionsByCategory },
          cacheHits: state.cacheHits,
          cacheMisses: state.cacheMisses,
          cacheHitRate: hitRate(state.cacheHits, state.cacheMisses),
        };
      });
    return {
      totalCalls,
      totalRejections,
      totalCacheHits,
      totalCacheMisses,
      cacheHitRate: hitRate(totalCacheHits, totalCacheMisses),
      tools,
    };
  }

  /** Render a plain-text summary for `bt-mcp doctor`. */
  renderDoctorReport(): string {
    const snap = this.snapshot();
    const lines = [
      "rate-limit telemetry:",
      `  calls: ${snap.totalCalls}, rejections: ${snap.totalRejections}, ` +
        `cache hit rate: ${formatRate(snap.cacheHitRate)}`,
    ];
    if (snap.tools.length === 0) {
      lines.push("  no tool activity recorded");
    }
    for (const tool of snap.tools) {
      const rejected = REJECTION_CATEGORIES.filter((c) => tool.rejectionsByCategory[c] > 0)
        .map((c) => `${c}=${tool.rejectionsByCategory[c]}`)
        .join(", ");
      lines.push(
        `  ${tool.toolName}: calls=${tool.calls} rejections=${tool.rejections}` +
          (rejected === "" ? "" : ` (${rejected})`) +
          ` cache=${tool.cacheHits}/${tool.cacheHits + tool.cacheMisses}` +
          ` (${formatRate(tool.cacheHitRate)})`,
      );
    }
    return `${lines.join("\n")}\n`;
  }

  /** Forget all recorded telemetry. */
  reset(): void {
    this.tools.clear();
  }

  private state(toolName: string): ToolState {
    if (typeof toolName !== "string" || toolName.length === 0) {
      throw new TypeError("RateLimitTelemetry: toolName must be a non-empty string");
    }
    let state = this.tools.get(toolName);
    if (state === undefined) {
      state = { calls: 0, rejectionsByCategory: emptyRejections(), cacheHits: 0, cacheMisses: 0 };
      this.tools.set(toolName, state);
    }
    return state;
  }
}
