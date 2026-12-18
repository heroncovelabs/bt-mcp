/**
 * Deterministic in-process metrics for MCP tool calls.
 *
 * {@link McpMetricsCollector} aggregates per-tool call counts, error counts
 * (broken down by error code) and latency summaries. Snapshots and the
 * Prometheus text exposition list tools and error codes in sorted order, so
 * identical call sequences always produce identical output.
 */

/** Error code recorded for failed calls that did not supply one. */
export const UNKNOWN_ERROR_CODE = "unknown";

/** Latency summary for one tool, in milliseconds. */
export interface LatencySummary {
  count: number;
  sumMs: number;
  minMs: number;
  maxMs: number;
  /** `sumMs / count`. */
  meanMs: number;
}

/** Aggregated metrics for a single tool. */
export interface ToolMetricsSnapshot {
  toolName: string;
  calls: number;
  errors: number;
  /** Failed calls keyed by error code, with keys in sorted order. */
  errorsByCode: Record<string, number>;
  latency: LatencySummary;
}

/** Point-in-time copy of every metric held by a collector. */
export interface MetricsSnapshot {
  totalCalls: number;
  totalErrors: number;
  /** Per-tool metrics sorted by tool name. */
  tools: ToolMetricsSnapshot[];
}

interface ToolState {
  calls: number;
  errors: number;
  errorsByCode: Map<string, number>;
  sumMs: number;
  minMs: number;
  maxMs: number;
}

/** Code-point ordering, independent of the host locale. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Escape a label value per the Prometheus text exposition format. */
export function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function labels(pairs: Array<[string, string]>): string {
  const body = pairs
    .map(([name, value]) => `${name}="${escapeLabelValue(value)}"`)
    .join(",");
  return `{${body}}`;
}

/** Collects per-tool call metrics and renders them as Prometheus text. */
export class McpMetricsCollector {
  private readonly tools = new Map<string, ToolState>();

  /**
   * Record one completed tool call.
   *
   * `errorCode` is only counted for failed calls (`ok === false`); failures
   * without a code are counted under {@link UNKNOWN_ERROR_CODE}.
   */
  recordCall(toolName: string, durationMs: number, ok: boolean, errorCode?: string): void {
    if (typeof toolName !== "string" || toolName.length === 0) {
      throw new TypeError("McpMetricsCollector: toolName must be a non-empty string");
    }
    if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
      throw new RangeError(
        `McpMetricsCollector: durationMs must be a non-negative finite number, got ${String(durationMs)}`,
      );
    }
    if (typeof ok !== "boolean") {
      throw new TypeError("McpMetricsCollector: ok must be a boolean");
    }
    if (errorCode !== undefined && (typeof errorCode !== "string" || errorCode.length === 0)) {
      throw new TypeError("McpMetricsCollector: errorCode must be a non-empty string when given");
    }

    let state = this.tools.get(toolName);
    if (state === undefined) {
      state = {
        calls: 0,
        errors: 0,
        errorsByCode: new Map(),
        sumMs: 0,
        minMs: durationMs,
        maxMs: durationMs,
      };
      this.tools.set(toolName, state);
    }

    state.calls += 1;
    state.sumMs += durationMs;
    state.minMs = Math.min(state.minMs, durationMs);
    state.maxMs = Math.max(state.maxMs, durationMs);

    if (!ok) {
      const code = errorCode ?? UNKNOWN_ERROR_CODE;
      state.errors += 1;
      state.errorsByCode.set(code, (state.errorsByCode.get(code) ?? 0) + 1);
    }
  }

  /** Return a detached copy of all metrics, sorted by tool name. */
  snapshot(): MetricsSnapshot {
    let totalCalls = 0;
    let totalErrors = 0;
    const tools = sortedEntries(this.tools).map(([toolName, state]): ToolMetricsSnapshot => {
      totalCalls += state.calls;
      totalErrors += state.errors;
      const errorsByCode: Record<string, number> = {};
      for (const [code, count] of sortedEntries(state.errorsByCode)) {
        errorsByCode[code] = count;
      }
      return {
        toolName,
        calls: state.calls,
        errors: state.errors,
        errorsByCode,
        latency: {
          count: state.calls,
          sumMs: state.sumMs,
          minMs: state.minMs,
          maxMs: state.maxMs,
          meanMs: state.sumMs / state.calls,
        },
      };
    });
    return { totalCalls, totalErrors, tools };
  }

  /** Render all metrics in the Prometheus text exposition format (v0.0.4). */
  renderPrometheus(): string {
    const tools = sortedEntries(this.tools);
    const lines: string[] = [];
    const family = (name: string, type: string, help: string): void => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    };

    family("mcp_tool_calls_total", "counter", "Total MCP tool calls.");
    for (const [tool, state] of tools) {
      lines.push(`mcp_tool_calls_total${labels([["tool", tool]])} ${state.calls}`);
    }

    family("mcp_tool_errors_total", "counter", "Failed MCP tool calls by error code.");
    for (const [tool, state] of tools) {
      for (const [code, count] of sortedEntries(state.errorsByCode)) {
        lines.push(
          `mcp_tool_errors_total${labels([["tool", tool], ["code", code]])} ${count}`,
        );
      }
    }

    family("mcp_tool_duration_ms", "summary", "MCP tool call latency in milliseconds.");
    for (const [tool, state] of tools) {
      const toolLabels = labels([["tool", tool]]);
      lines.push(`mcp_tool_duration_ms_sum${toolLabels} ${state.sumMs}`);
      lines.push(`mcp_tool_duration_ms_count${toolLabels} ${state.calls}`);
    }

    family("mcp_tool_duration_ms_min", "gauge", "Fastest MCP tool call in milliseconds.");
    for (const [tool, state] of tools) {
      lines.push(`mcp_tool_duration_ms_min${labels([["tool", tool]])} ${state.minMs}`);
    }

    family("mcp_tool_duration_ms_max", "gauge", "Slowest MCP tool call in milliseconds.");
    for (const [tool, state] of tools) {
      lines.push(`mcp_tool_duration_ms_max${labels([["tool", tool]])} ${state.maxMs}`);
    }

    return `${lines.join("\n")}\n`;
  }
}

function sortedEntries<V>(map: Map<string, V>): Array<[string, V]> {
  return [...map.entries()].sort(([a], [b]) => compareStrings(a, b));
}
