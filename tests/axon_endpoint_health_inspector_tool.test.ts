import { describe, expect, it } from "vitest";
import {
  AXON_ENDPOINT_HEALTH_TOOL,
  buildAxonEndpointHealthTool,
  DEGRADED_LATENCY_MS,
  inspectAxonEndpointHealth,
  type AxonEndpointObservation,
} from "../src/axon_endpoint_health_inspector_tool.js";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";

function observation(overrides: Partial<AxonEndpointObservation> = {}): AxonEndpointObservation {
  return { endpoint: "1.2.3.4:8091", reachable: true, latency_ms: 120, protocol: "http", ...overrides };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(observations: AxonEndpointObservation[] = [observation()], guard = new CallGuard(openPolicy)) {
  return buildAxonEndpointHealthTool({
    reader: { axonEndpointObservations: () => observations },
    guard,
    now: () => 0,
  });
}

describe("axon endpoint health tool definition", () => {
  it("registers sn0_axon_endpoint_health under the hub netuid with no arguments", () => {
    const { definition, handlers } = setup();
    expect(AXON_ENDPOINT_HEALTH_TOOL).toBe("sn0_axon_endpoint_health");
    expect(definition.qualifiedName).toBe("sn0_axon_endpoint_health");
    expect(definition.name).toBe("axon_endpoint_health");
    expect(definition.subnetUid).toBe(0);
    expect(definition.inputSchema).toEqual({ type: "object", properties: {}, additionalProperties: false });
    expect(definition.description).toContain("Read-only");
    expect(Object.keys(handlers)).toEqual(["sn0_axon_endpoint_health"]);
  });
});

describe("inspectAxonEndpointHealth", () => {
  it("classifies healthy, degraded and down endpoints and summarizes them", () => {
    const report = inspectAxonEndpointHealth([
      observation({ endpoint: "c:1", reachable: false, latency_ms: null, protocol: "HTTP" }),
      observation({ endpoint: "a:1", latency_ms: 100 }),
      observation({ endpoint: "b:1", latency_ms: 900, protocol: "grpc" }),
      observation({ endpoint: "d:1", latency_ms: null }),
    ]);
    expect(report).toEqual({
      endpoints: [
        { endpoint: "a:1", protocol: "http", reachable: true, latency_ms: 100, health: "healthy", reason: "" },
        {
          endpoint: "b:1",
          protocol: "grpc",
          reachable: true,
          latency_ms: 900,
          health: "degraded",
          reason: "latency 900 ms exceeds 500 ms",
        },
        {
          endpoint: "c:1",
          protocol: "http",
          reachable: false,
          latency_ms: null,
          health: "down",
          reason: "endpoint is unreachable",
        },
        {
          endpoint: "d:1",
          protocol: "http",
          reachable: true,
          latency_ms: null,
          health: "degraded",
          reason: "latency was not measured",
        },
      ],
      summary: {
        status: "degraded",
        total: 4,
        healthy: 1,
        degraded: 2,
        down: 1,
        protocols: { grpc: 1, http: 3 },
        meanLatencyMs: 500,
        maxLatencyMs: 900,
      },
    });
  });

  it("treats the latency threshold as inclusive for healthy endpoints", () => {
    const [atLimit, overLimit, zero] = inspectAxonEndpointHealth([
      observation({ endpoint: "a", latency_ms: DEGRADED_LATENCY_MS }),
      observation({ endpoint: "b", latency_ms: DEGRADED_LATENCY_MS + 0.5 }),
      observation({ endpoint: "c", latency_ms: 0 }),
    ]).endpoints;
    expect(atLimit.health).toBe("healthy");
    expect(overLimit.health).toBe("degraded");
    expect(zero.health).toBe("healthy");
  });

  it("reports ok when every endpoint is healthy", () => {
    const { summary } = inspectAxonEndpointHealth([
      observation({ endpoint: "a", latency_ms: 10 }),
      observation({ endpoint: "b", latency_ms: 30 }),
    ]);
    expect(summary).toMatchObject({ status: "ok", total: 2, healthy: 2, meanLatencyMs: 20, maxLatencyMs: 30 });
  });

  it("reports down when no endpoint is reachable and ignores their latencies", () => {
    const { summary } = inspectAxonEndpointHealth([
      observation({ endpoint: "a", reachable: false, latency_ms: 50 }),
      observation({ endpoint: "b", reachable: false, latency_ms: null }),
    ]);
    expect(summary).toMatchObject({ status: "down", down: 2, meanLatencyMs: null, maxLatencyMs: null });
  });

  it("reports an empty summary without observations", () => {
    expect(inspectAxonEndpointHealth([])).toEqual({
      endpoints: [],
      summary: {
        status: "empty",
        total: 0,
        healthy: 0,
        degraded: 0,
        down: 0,
        protocols: {},
        meanLatencyMs: null,
        maxLatencyMs: null,
      },
    });
  });

  it("rejects non-array input and malformed observations", () => {
    for (const value of [undefined, null, {}, "a"]) {
      expect(() => inspectAxonEndpointHealth(value as unknown as AxonEndpointObservation[])).toThrow(
        "observations must be an array",
      );
    }
    expect(() => inspectAxonEndpointHealth([null as unknown as AxonEndpointObservation])).toThrow(
      "observation 0 must be an object",
    );
    for (const endpoint of ["", "  ", 5, undefined]) {
      expect(() => inspectAxonEndpointHealth([observation({ endpoint } as unknown as AxonEndpointObservation)])).toThrow(
        "observation 0 must have a non-empty string endpoint",
      );
    }
    for (const reachable of ["yes", 1, undefined]) {
      expect(() => inspectAxonEndpointHealth([observation({ reachable } as unknown as AxonEndpointObservation)])).toThrow(
        "endpoint 1.2.3.4:8091 must have a boolean reachable flag",
      );
    }
    for (const latency_ms of [-1, Number.NaN, Number.POSITIVE_INFINITY, "10", undefined]) {
      expect(() =>
        inspectAxonEndpointHealth([observation({ latency_ms } as unknown as AxonEndpointObservation)]),
      ).toThrow("endpoint 1.2.3.4:8091 latency_ms must be a non-negative finite number or null");
    }
    for (const protocol of ["", " ", 4, null]) {
      expect(() => inspectAxonEndpointHealth([observation({ protocol } as unknown as AxonEndpointObservation)])).toThrow(
        "endpoint 1.2.3.4:8091 must have a non-empty string protocol",
      );
    }
  });

  it("rejects duplicate endpoints", () => {
    expect(() => inspectAxonEndpointHealth([observation(), observation({ latency_ms: 5 })])).toThrow(
      "duplicate observation for endpoint 1.2.3.4:8091",
    );
  });

  it("is deterministic and does not mutate its input", () => {
    const input = [observation({ endpoint: "b", protocol: " HTTPS " }), observation({ endpoint: "a" })];
    const before = structuredClone(input);
    const first = inspectAxonEndpointHealth(input);
    expect(inspectAxonEndpointHealth([...input].reverse())).toEqual(first);
    expect(input).toEqual(before);
    expect(first.endpoints[1].protocol).toBe("https");
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });
});

describe("sn0_axon_endpoint_health handler", () => {
  it("returns the same report as inspectAxonEndpointHealth", () => {
    const observations = [observation(), observation({ endpoint: "5.6.7.8:8091", reachable: false })];
    expect(setup(observations).handlers[AXON_ENDPOINT_HEALTH_TOOL]({})).toEqual(
      inspectAxonEndpointHealth(observations),
    );
  });

  it("serves the tool through handleMcpRequest", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sn0_axon_endpoint_health", arguments: {} } },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(content[0].text)).toMatchObject({ summary: { status: "ok", total: 1 } });
  });

  it("asks the guard to approve a non-mutating hub call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    setup([observation()], guard).handlers[AXON_ENDPOINT_HEALTH_TOOL]({});
    expect(seen).toEqual([
      { toolName: "sn0_axon_endpoint_health", netuid: 0, mutatesState: false, payloadBytes: 2, timestampMs: 0 },
    ]);
  });

  it("rejects any argument as read-only before consulting the guard", () => {
    const handler = setup([observation()], new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 })).handlers[
      AXON_ENDPOINT_HEALTH_TOOL
    ];
    for (const key of ["submit", "sign", "extrinsic", "probe"]) {
      expect(() => handler({ [key]: true })).toThrow(
        `unknown argument "${key}"; sn0_axon_endpoint_health is read-only`,
      );
    }
  });

  it("throws when the guard rejects the call", () => {
    const handler = setup([observation()], new CallGuard({ ...openPolicy, allowedNetuids: [1] })).handlers[
      AXON_ENDPOINT_HEALTH_TOOL
    ];
    expect(() => handler({})).toThrow("guard rejected call");
  });

  it("surfaces malformed observations as tool errors", () => {
    const { definition, handlers } = setup([observation({ latency_ms: -5 })]);
    const response = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sn0_axon_endpoint_health", arguments: {} } },
      [definition],
      handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message:
        "Tool sn0_axon_endpoint_health failed: endpoint 1.2.3.4:8091 latency_ms must be a non-negative finite number or null",
    });
  });
});
