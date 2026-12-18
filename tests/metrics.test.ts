import { describe, expect, it } from "vitest";
import {
  McpMetricsCollector,
  UNKNOWN_ERROR_CODE,
  escapeLabelValue,
  type MetricsSnapshot,
} from "../src/metrics.js";

describe("McpMetricsCollector snapshot", () => {
  it("is empty before any call is recorded", () => {
    expect(new McpMetricsCollector().snapshot()).toEqual({
      totalCalls: 0,
      totalErrors: 0,
      tools: [],
    });
  });

  it("aggregates calls, errors and latency per tool", () => {
    const metrics = new McpMetricsCollector();
    metrics.recordCall("search", 10, true);
    metrics.recordCall("search", 30, false, "TIMEOUT");
    metrics.recordCall("search", 20, true);

    expect(metrics.snapshot()).toEqual({
      totalCalls: 3,
      totalErrors: 1,
      tools: [
        {
          toolName: "search",
          calls: 3,
          errors: 1,
          errorsByCode: { TIMEOUT: 1 },
          latency: { count: 3, sumMs: 60, minMs: 10, maxMs: 30, meanMs: 20 },
        },
      ],
    });
  });

  it("sorts tools by name regardless of recording order", () => {
    const metrics = new McpMetricsCollector();
    metrics.recordCall("zeta", 1, true);
    metrics.recordCall("Alpha", 1, true);
    metrics.recordCall("alpha", 1, true);

    expect(metrics.snapshot().tools.map((tool) => tool.toolName)).toEqual([
      "Alpha",
      "alpha",
      "zeta",
    ]);
  });

  it("counts errors per code with sorted keys", () => {
    const metrics = new McpMetricsCollector();
    metrics.recordCall("t", 1, false, "E_RPC");
    metrics.recordCall("t", 1, false, "E_AUTH");
    metrics.recordCall("t", 1, false, "E_RPC");

    const [tool] = metrics.snapshot().tools;
    expect(tool.errors).toBe(3);
    expect(tool.errorsByCode).toEqual({ E_AUTH: 1, E_RPC: 2 });
    expect(Object.keys(tool.errorsByCode)).toEqual(["E_AUTH", "E_RPC"]);
  });

  it("files failures without a code under the unknown code", () => {
    const metrics = new McpMetricsCollector();
    metrics.recordCall("t", 1, false);

    expect(metrics.snapshot().tools[0].errorsByCode).toEqual({
      [UNKNOWN_ERROR_CODE]: 1,
    });
  });

  it("ignores errorCode on successful calls", () => {
    const metrics = new McpMetricsCollector();
    metrics.recordCall("t", 1, true, "IGNORED");

    const [tool] = metrics.snapshot().tools;
    expect(tool.errors).toBe(0);
    expect(tool.errorsByCode).toEqual({});
  });

  it("accepts zero and fractional durations", () => {
    const metrics = new McpMetricsCollector();
    metrics.recordCall("t", 0, true);
    metrics.recordCall("t", 1.5, true);

    expect(metrics.snapshot().tools[0].latency).toEqual({
      count: 2,
      sumMs: 1.5,
      minMs: 0,
      maxMs: 1.5,
      meanMs: 0.75,
    });
  });

  it("returns a detached copy that later calls do not mutate", () => {
    const metrics = new McpMetricsCollector();
    metrics.recordCall("t", 5, false, "E");
    const before = metrics.snapshot();

    before.tools[0].errorsByCode.E = 99;
    metrics.recordCall("t", 7, false, "E");

    expect(before.tools[0].calls).toBe(1);
    expect(metrics.snapshot().tools[0].errorsByCode).toEqual({ E: 2 });
  });

  it("is deterministic for identical call sequences", () => {
    const run = (): [MetricsSnapshot, string] => {
      const metrics = new McpMetricsCollector();
      metrics.recordCall("b", 3, true);
      metrics.recordCall("a", 4, false, "X");
      metrics.recordCall("b", 1, false);
      return [metrics.snapshot(), metrics.renderPrometheus()];
    };

    expect(run()).toEqual(run());
  });
});

describe("McpMetricsCollector validation", () => {
  it.each(["", 42 as unknown as string])("rejects invalid toolName %s", (toolName) => {
    expect(() => new McpMetricsCollector().recordCall(toolName, 1, true)).toThrow(
      /toolName/,
    );
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, "5" as unknown as number])(
    "rejects invalid durationMs %s",
    (durationMs) => {
      expect(() => new McpMetricsCollector().recordCall("t", durationMs, true)).toThrow(
        /durationMs/,
      );
    },
  );

  it("rejects a non-boolean ok flag", () => {
    expect(() =>
      new McpMetricsCollector().recordCall("t", 1, 1 as unknown as boolean),
    ).toThrow(/ok/);
  });

  it.each(["", 7 as unknown as string])("rejects invalid errorCode %s", (errorCode) => {
    expect(() => new McpMetricsCollector().recordCall("t", 1, false, errorCode)).toThrow(
      /errorCode/,
    );
  });

  it("records nothing when validation fails", () => {
    const metrics = new McpMetricsCollector();
    expect(() => metrics.recordCall("t", -1, true)).toThrow();

    expect(metrics.snapshot().tools).toEqual([]);
  });
});

describe("McpMetricsCollector renderPrometheus", () => {
  it("renders only metadata when nothing was recorded", () => {
    expect(new McpMetricsCollector().renderPrometheus()).toBe(
      [
        "# HELP mcp_tool_calls_total Total MCP tool calls.",
        "# TYPE mcp_tool_calls_total counter",
        "# HELP mcp_tool_errors_total Failed MCP tool calls by error code.",
        "# TYPE mcp_tool_errors_total counter",
        "# HELP mcp_tool_duration_ms MCP tool call latency in milliseconds.",
        "# TYPE mcp_tool_duration_ms summary",
        "# HELP mcp_tool_duration_ms_min Fastest MCP tool call in milliseconds.",
        "# TYPE mcp_tool_duration_ms_min gauge",
        "# HELP mcp_tool_duration_ms_max Slowest MCP tool call in milliseconds.",
        "# TYPE mcp_tool_duration_ms_max gauge",
        "",
      ].join("\n"),
    );
  });

  it("renders every family in sorted, stable order", () => {
    const metrics = new McpMetricsCollector();
    metrics.recordCall("sn76_put", 12.5, true);
    metrics.recordCall("sn75_get", 3, false, "E_RPC");
    metrics.recordCall("sn75_get", 5, false);
    metrics.recordCall("sn76_put", 7.5, true);

    expect(metrics.renderPrometheus()).toBe(
      [
        "# HELP mcp_tool_calls_total Total MCP tool calls.",
        "# TYPE mcp_tool_calls_total counter",
        'mcp_tool_calls_total{tool="sn75_get"} 2',
        'mcp_tool_calls_total{tool="sn76_put"} 2',
        "# HELP mcp_tool_errors_total Failed MCP tool calls by error code.",
        "# TYPE mcp_tool_errors_total counter",
        'mcp_tool_errors_total{tool="sn75_get",code="E_RPC"} 1',
        'mcp_tool_errors_total{tool="sn75_get",code="unknown"} 1',
        "# HELP mcp_tool_duration_ms MCP tool call latency in milliseconds.",
        "# TYPE mcp_tool_duration_ms summary",
        'mcp_tool_duration_ms_sum{tool="sn75_get"} 8',
        'mcp_tool_duration_ms_count{tool="sn75_get"} 2',
        'mcp_tool_duration_ms_sum{tool="sn76_put"} 20',
        'mcp_tool_duration_ms_count{tool="sn76_put"} 2',
        "# HELP mcp_tool_duration_ms_min Fastest MCP tool call in milliseconds.",
        "# TYPE mcp_tool_duration_ms_min gauge",
        'mcp_tool_duration_ms_min{tool="sn75_get"} 3',
        'mcp_tool_duration_ms_min{tool="sn76_put"} 7.5',
        "# HELP mcp_tool_duration_ms_max Slowest MCP tool call in milliseconds.",
        "# TYPE mcp_tool_duration_ms_max gauge",
        'mcp_tool_duration_ms_max{tool="sn75_get"} 5',
        'mcp_tool_duration_ms_max{tool="sn76_put"} 12.5',
        "",
      ].join("\n"),
    );
  });

  it("escapes backslashes, quotes and newlines in label values", () => {
    const metrics = new McpMetricsCollector();
    metrics.recordCall('we"ird\\tool\nname', 1, false, 'bad "code"');

    const output = metrics.renderPrometheus();
    expect(output).toContain('mcp_tool_calls_total{tool="we\\"ird\\\\tool\\nname"} 1');
    expect(output).toContain(
      'mcp_tool_errors_total{tool="we\\"ird\\\\tool\\nname",code="bad \\"code\\""} 1',
    );
    // Raw newlines only ever separate lines, never split a sample.
    for (const line of output.trimEnd().split("\n")) {
      expect(line).toMatch(/^(# (HELP|TYPE) |mcp_tool_)/);
    }
  });
});

describe("escapeLabelValue", () => {
  it.each([
    ["plain", "plain"],
    ["a\\b", "a\\\\b"],
    ['a"b', 'a\\"b'],
    ["a\nb", "a\\nb"],
    ['\\"\n', '\\\\\\"\\n'],
    ["", ""],
  ])("escapes %j as %j", (input, expected) => {
    expect(escapeLabelValue(input)).toBe(expected);
  });
});
