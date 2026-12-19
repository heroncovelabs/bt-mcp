import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  auditNeuronAxons,
  buildNeuronAxonHealthTool,
  classifyIpv4,
  NEURON_AXON_HEALTH_TOOL,
  type NeuronAxon,
} from "../src/sn0_neuron_axon_health_tool.js";

function axon(uid: number, ip: string, port = 8091, version = 900): NeuronAxon {
  return { uid, hotkey: `hk${uid}`, ip, port, version };
}

/** Three neurons serving distinct public endpoints on the same version. */
function healthyAxons(): NeuronAxon[] {
  return [axon(2, "203.0.113.7", 8093), axon(0, "198.51.100.1"), axon(1, "198.51.100.2", 9000)];
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(axons: readonly NeuronAxon[] = healthyAxons(), guard = new CallGuard(openPolicy)) {
  const subnets = new Map([[5, axons]]);
  return buildNeuronAxonHealthTool({
    reader: { neuronAxons: (netuid) => subnets.get(netuid) },
    guard,
    now: () => 0,
  });
}

function issues(axons: NeuronAxon[], minVersion?: number) {
  return auditNeuronAxons(5, axons, minVersion).neurons.map((n) => [n.uid, n.issues]);
}

describe("neuron axon health tool definition", () => {
  it("registers sn0_neuron_axon_health under the hub netuid", () => {
    const { definition, handlers } = setup();
    expect(NEURON_AXON_HEALTH_TOOL).toBe("sn0_neuron_axon_health");
    expect(definition).toMatchObject({ qualifiedName: "sn0_neuron_axon_health", subnetUid: 0 });
    expect(definition.inputSchema).toMatchObject({ required: ["netuid"], additionalProperties: false });
    expect(Object.keys(handlers)).toEqual(["sn0_neuron_axon_health"]);
  });
});

describe("classifyIpv4", () => {
  it.each([
    ["0.0.0.0", "unspecified"],
    ["0.1.2.3", "unspecified"],
    ["10.0.0.1", "private"],
    ["10.255.255.255", "private"],
    ["172.16.0.1", "private"],
    ["172.31.255.255", "private"],
    ["172.15.0.1", "public"],
    ["172.32.0.1", "public"],
    ["192.168.1.1", "private"],
    ["192.169.1.1", "public"],
    ["127.0.0.1", "loopback"],
    ["169.254.10.10", "link_local"],
    ["8.8.8.8", "public"],
    ["255.255.255.255", "public"],
  ])("classifies %s as %s", (ip, expected) => {
    expect(classifyIpv4(ip)).toBe(expected);
  });

  it.each(["", "1.2.3", "1.2.3.4.5", "256.1.1.1", "01.2.3.4", "1.2.3.-4", "a.b.c.d", " 1.2.3.4", "::1", "1.2.3.1000"])(
    "rejects %j as invalid",
    (ip) => {
      expect(classifyIpv4(ip)).toBe("invalid");
    },
  );
});

describe("auditNeuronAxons", () => {
  it("reports ok for distinct public endpoints on the newest version", () => {
    expect(auditNeuronAxons(5, healthyAxons())).toEqual({
      netuid: 5,
      status: "ok",
      minVersion: 900,
      neuronCount: 3,
      healthyCount: 3,
      neurons: [
        { uid: 0, hotkey: "hk0", endpoint: "198.51.100.1:8091", ipClass: "public", port: 8091, version: 900, issues: [] },
        { uid: 1, hotkey: "hk1", endpoint: "198.51.100.2:9000", ipClass: "public", port: 9000, version: 900, issues: [] },
        { uid: 2, hotkey: "hk2", endpoint: "203.0.113.7:8093", ipClass: "public", port: 8093, version: 900, issues: [] },
      ],
      duplicateClusters: [],
      findings: [],
    });
  });

  it("flags unserved, private, loopback and link-local addresses as unroutable", () => {
    const audit = auditNeuronAxons(5, [
      axon(0, "0.0.0.0", 8091),
      axon(1, "10.1.2.3"),
      axon(2, "172.20.0.5"),
      axon(3, "192.168.0.9"),
      axon(4, "127.0.0.1"),
      axon(5, "169.254.1.1"),
      axon(6, "8.8.4.4"),
    ]);
    expect(audit.status).toBe("warn");
    expect(audit.healthyCount).toBe(1);
    expect(audit.findings.map((f) => [f.code, f.severity, f.uids])).toEqual([
      ["unroutable_ip", "warn", [0]],
      ["unroutable_ip", "warn", [1]],
      ["unroutable_ip", "warn", [2]],
      ["unroutable_ip", "warn", [3]],
      ["unroutable_ip", "warn", [4]],
      ["unroutable_ip", "warn", [5]],
    ]);
    expect(audit.findings[0].message).toBe("neuron 0 advertises unspecified (axon not served) address 0.0.0.0");
    expect(audit.findings[1].message).toBe("neuron 1 advertises private RFC1918 address 10.1.2.3");
  });

  it("fails on an IP that is not dotted-quad IPv4", () => {
    const audit = auditNeuronAxons(5, [axon(0, "999.1.1.1"), axon(1, "8.8.8.8")]);
    expect(audit.status).toBe("fail");
    expect(audit.neurons[0]).toMatchObject({ ipClass: "invalid", issues: ["invalid_ip"] });
    expect(audit.findings).toEqual([
      {
        code: "invalid_ip",
        severity: "fail",
        uids: [0],
        message: 'neuron 0 advertises "999.1.1.1", which is not a dotted-quad IPv4 address',
      },
    ]);
  });

  it("flags zero ports", () => {
    const audit = auditNeuronAxons(5, [axon(0, "8.8.8.8", 0), axon(1, "8.8.8.9", 1)]);
    expect(audit.status).toBe("warn");
    expect(audit.findings).toEqual([
      { code: "zero_port", severity: "warn", uids: [0], message: "neuron 0 advertises port 0" },
    ]);
    expect(issues([axon(0, "8.8.8.8", 0), axon(1, "8.8.8.9", 65_535)])).toEqual([
      [0, ["zero_port"]],
      [1, []],
    ]);
  });

  it("reports a never-served axon as both unroutable and zero port", () => {
    expect(issues([axon(0, "0.0.0.0", 0)])).toEqual([[0, ["unroutable_ip", "zero_port"]]]);
  });

  it("clusters neurons sharing an ip:port", () => {
    const audit = auditNeuronAxons(5, [
      axon(4, "8.8.8.8", 8091),
      axon(1, "8.8.8.8", 8091),
      axon(2, "8.8.8.8", 8092),
      axon(3, "1.1.1.1", 8091),
      axon(0, "1.1.1.1", 8091),
      axon(5, "1.1.1.1", 8091),
    ]);
    expect(audit.duplicateClusters).toEqual([
      { endpoint: "1.1.1.1:8091", uids: [0, 3, 5] },
      { endpoint: "8.8.8.8:8091", uids: [1, 4] },
    ]);
    expect(audit.findings).toEqual([
      {
        code: "duplicate_endpoint",
        severity: "warn",
        uids: [0, 3, 5],
        message: "3 neurons share endpoint 1.1.1.1:8091: uids 0, 3, 5",
      },
      {
        code: "duplicate_endpoint",
        severity: "warn",
        uids: [1, 4],
        message: "2 neurons share endpoint 8.8.8.8:8091: uids 1, 4",
      },
    ]);
    expect(audit.healthyCount).toBe(1);
    expect(audit.neurons.find((n) => n.uid === 2)?.issues).toEqual([]);
  });

  it("clusters duplicated private endpoints alongside the unroutable finding", () => {
    expect(issues([axon(0, "192.168.1.2"), axon(1, "192.168.1.2")])).toEqual([
      [0, ["unroutable_ip", "duplicate_endpoint"]],
      [1, ["unroutable_ip", "duplicate_endpoint"]],
    ]);
  });

  it("does not cluster unserved 0.0.0.0 or zero-port axons", () => {
    const audit = auditNeuronAxons(5, [
      axon(0, "0.0.0.0", 0),
      axon(1, "0.0.0.0", 0),
      axon(2, "0.0.0.0", 8091),
      axon(3, "0.0.0.0", 8091),
      axon(4, "8.8.8.8", 0),
      axon(5, "8.8.8.8", 0),
    ]);
    expect(audit.duplicateClusters).toEqual([]);
    expect(audit.findings.some((f) => f.code === "duplicate_endpoint")).toBe(false);
  });

  it("flags versions below the newest served version by default", () => {
    const audit = auditNeuronAxons(5, [axon(0, "8.8.8.1", 8091, 900), axon(1, "8.8.8.2", 8091, 910), axon(2, "8.8.8.3", 8091, 0)]);
    expect(audit.minVersion).toBe(910);
    expect(audit.findings).toEqual([
      { code: "stale_version", severity: "warn", uids: [0], message: "neuron 0 runs axon version 900, below 910" },
      { code: "stale_version", severity: "warn", uids: [2], message: "neuron 2 runs axon version 0, below 910" },
    ]);
  });

  it("uses an explicit minimum version inclusively", () => {
    const axons = [axon(0, "8.8.8.1", 8091, 899), axon(1, "8.8.8.2", 8091, 900), axon(2, "8.8.8.3", 8091, 950)];
    expect(issues(axons, 900)).toEqual([
      [0, ["stale_version"]],
      [1, []],
      [2, []],
    ]);
    expect(auditNeuronAxons(5, axons, 0).status).toBe("ok");
    expect(issues(axons, 1_000).every(([, codes]) => (codes as string[]).includes("stale_version"))).toBe(true);
  });

  it("warns on an empty subnet", () => {
    expect(auditNeuronAxons(7, [])).toEqual({
      netuid: 7,
      status: "warn",
      minVersion: null,
      neuronCount: 0,
      healthyCount: 0,
      neurons: [],
      duplicateClusters: [],
      findings: [{ code: "empty_subnet", severity: "warn", message: "subnet 7 has no neurons" }],
    });
    expect(auditNeuronAxons(7, [], 900).minVersion).toBe(900);
  });

  it("rejects malformed axons", () => {
    expect(() => auditNeuronAxons(5, [axon(1, "8.8.8.8"), axon(1, "8.8.8.9")])).toThrow("duplicate neuron uid 1");
    expect(() => auditNeuronAxons(5, [axon(1, "8.8.8.8", -1)])).toThrow("neuron 1 has invalid port -1");
    expect(() => auditNeuronAxons(5, [axon(1, "8.8.8.8", 65_536)])).toThrow("invalid port");
    expect(() => auditNeuronAxons(5, [axon(1, "8.8.8.8", 80.5)])).toThrow("invalid port");
    expect(() => auditNeuronAxons(5, [axon(1, "8.8.8.8", 80, -1)])).toThrow("neuron 1 has invalid version -1");
    expect(() => auditNeuronAxons(5, [axon(1, "8.8.8.8", 80, 1.5)])).toThrow("invalid version");
  });

  it("is deterministic, independent of neuron order, and does not mutate its input", () => {
    const axons = [axon(3, "8.8.8.8", 0, 1), axon(1, "10.0.0.1"), axon(0, "8.8.4.4"), axon(2, "8.8.4.4")];
    const before = structuredClone(axons);
    const first = auditNeuronAxons(5, axons);
    expect(auditNeuronAxons(5, axons)).toEqual(first);
    expect(auditNeuronAxons(5, [...axons].reverse())).toEqual(first);
    expect(axons).toEqual(before);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });
});

describe("sn0_neuron_axon_health handler", () => {
  it("serves the tool through handleMcpRequest", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_neuron_axon_health", arguments: { netuid: 5, minVersion: 1_000 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({ netuid: 5, status: "warn", minVersion: 1_000, healthyCount: 0 });
  });

  it("asks the guard to approve a non-mutating call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    const result = setup(healthyAxons(), guard).handlers[NEURON_AXON_HEALTH_TOOL]({ netuid: 5 });
    expect(result).toMatchObject({ status: "ok", minVersion: 900 });
    expect(seen).toEqual([
      {
        toolName: "sn0_neuron_axon_health",
        netuid: 5,
        mutatesState: false,
        payloadBytes: JSON.stringify({ netuid: 5 }).length,
        timestampMs: 0,
      },
    ]);
  });

  it("rejects invalid arguments", () => {
    const handler = setup().handlers[NEURON_AXON_HEALTH_TOOL];
    expect(() => handler({})).toThrow(RangeError);
    expect(() => handler({ netuid: -1 })).toThrow("netuid must be an integer");
    expect(() => handler({ netuid: 65_536 })).toThrow(RangeError);
    expect(() => handler({ netuid: 1.5 })).toThrow(RangeError);
    expect(() => handler({ netuid: 5, minVersion: -1 })).toThrow("minVersion must be a non-negative integer");
    expect(() => handler({ netuid: 5, minVersion: 1.5 })).toThrow("minVersion");
    expect(() => handler({ netuid: 5, minVersion: "900" })).toThrow("minVersion");
    expect(() => handler({ netuid: 5, verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses extrinsic-style arguments before consulting the guard", () => {
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 });
    const handler = setup(healthyAxons(), guard).handlers[NEURON_AXON_HEALTH_TOOL];
    for (const key of ["submit", "sign", "extrinsic", "serve", "mnemonic"]) {
      expect(() => handler({ netuid: 5, [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_neuron_axon_health" is read-only (argument "${key}")`,
      );
    }
  });

  it("throws when the guard rejects the call", () => {
    const guard = new CallGuard({ ...openPolicy, allowedNetuids: [1] });
    const handler = setup(healthyAxons(), guard).handlers[NEURON_AXON_HEALTH_TOOL];
    expect(() => handler({ netuid: 5 })).toThrow("guard rejected call: netuid 5 is not in the allowed netuids");
  });

  it("reports a missing subnet as a tool error", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_neuron_axon_health", arguments: { netuid: 9 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toMatchObject({ code: INTERNAL_ERROR });
    expect(response.error?.message).toContain("subnet 9 does not exist");
  });
});
