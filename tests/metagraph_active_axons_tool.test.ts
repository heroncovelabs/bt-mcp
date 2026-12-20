import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildMetagraphActiveAxonsTool,
  DEFAULT_ACTIVE_AXONS_LIMIT,
  listActiveAxons,
  MAX_ACTIVE_AXONS_LIMIT,
  METAGRAPH_ACTIVE_AXONS_TOOL,
  type MetagraphActiveAxonsReport,
  type MetagraphAxonNeuron,
  type MetagraphAxonSnapshot,
} from "../src/metagraph_active_axons_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

function neuron(uid: number, active = true, ip = `10.0.0.${uid}`, port = 8_000 + uid): MetagraphAxonNeuron {
  return { uid, hotkey: `hk${uid}`, active, axon: { ip, port } };
}

function snapshot(neurons: readonly MetagraphAxonNeuron[], block = 5_000): MetagraphAxonSnapshot {
  return { block, neurons };
}

const defaultNeurons: MetagraphAxonNeuron[] = [
  neuron(4),
  neuron(1),
  neuron(3, false),
  neuron(0, true, "0.0.0.0", 0),
  neuron(2),
];

function setup(snap: MetagraphAxonSnapshot = snapshot(defaultNeurons), policy: Partial<GuardPolicy> = {}) {
  const guard = new CallGuard({ ...openPolicy, ...policy });
  const tool = buildMetagraphActiveAxonsTool({ snapshot: snap, guard, now: () => 0 });
  return { tool, guard, handler: tool.handlers[METAGRAPH_ACTIVE_AXONS_TOOL] };
}

describe("listActiveAxons", () => {
  it("lists active served axons by ascending uid", () => {
    expect(listActiveAxons(defaultNeurons)).toEqual({
      neuronCount: 5,
      activeAxonCount: 3,
      limit: DEFAULT_ACTIVE_AXONS_LIMIT,
      axons: [
        { uid: 1, hotkey: "hk1", ip: "10.0.0.1", port: 8_001, endpoint: "10.0.0.1:8001" },
        { uid: 2, hotkey: "hk2", ip: "10.0.0.2", port: 8_002, endpoint: "10.0.0.2:8002" },
        { uid: 4, hotkey: "hk4", ip: "10.0.0.4", port: 8_004, endpoint: "10.0.0.4:8004" },
      ],
    });
  });

  it("produces the same listing regardless of input order", () => {
    const list = [neuron(9), neuron(2), neuron(5), neuron(0)];
    const expected = [0, 2, 5, 9];
    expect(listActiveAxons(list).axons.map((a) => a.uid)).toEqual(expected);
    expect(listActiveAxons([...list].reverse()).axons.map((a) => a.uid)).toEqual(expected);
    expect(listActiveAxons([list[2], list[0], list[3], list[1]])).toEqual(listActiveAxons(list));
  });

  it("skips inactive neurons and unserved axons", () => {
    const list: MetagraphAxonNeuron[] = [
      neuron(0, false),
      neuron(1, true, "0.0.0.0", 8_091),
      neuron(2, true, "::", 8_092),
      neuron(3, true, "", 8_093),
      neuron(4, true, "10.0.0.4", 0),
      { uid: 5, hotkey: "hk5", active: true, axon: null },
      { uid: 6, hotkey: "hk6", active: true },
      neuron(7),
    ];
    const listing = listActiveAxons(list);
    expect(listing.neuronCount).toBe(8);
    expect(listing.activeAxonCount).toBe(1);
    expect(listing.axons.map((a) => a.uid)).toEqual([7]);
  });

  it("brackets IPv6 endpoints and trims surrounding whitespace from ips", () => {
    const listing = listActiveAxons([neuron(0, true, "2001:db8::1", 443), neuron(1, true, " 192.168.1.5 ", 9_944)]);
    expect(listing.axons.map((a) => [a.ip, a.endpoint])).toEqual([
      ["2001:db8::1", "[2001:db8::1]:443"],
      ["192.168.1.5", "192.168.1.5:9944"],
    ]);
  });

  it("returns the first `limit` axons and reports the pre-limit counts", () => {
    const listing = listActiveAxons([neuron(3), neuron(1), neuron(2), neuron(0, false)], 2);
    expect(listing.limit).toBe(2);
    expect(listing.neuronCount).toBe(4);
    expect(listing.activeAxonCount).toBe(3);
    expect(listing.axons.map((a) => a.uid)).toEqual([1, 2]);
  });

  it("uses DEFAULT_ACTIVE_AXONS_LIMIT when limit is omitted", () => {
    const many = Array.from({ length: DEFAULT_ACTIVE_AXONS_LIMIT + 5 }, (_, uid) => neuron(uid, true, "10.1.1.1"));
    const listing = listActiveAxons(many);
    expect(listing.axons).toHaveLength(DEFAULT_ACTIVE_AXONS_LIMIT);
    expect(listing.activeAxonCount).toBe(DEFAULT_ACTIVE_AXONS_LIMIT + 5);
    expect(listing.axons.at(-1)?.uid).toBe(DEFAULT_ACTIVE_AXONS_LIMIT - 1);
  });

  it("handles an empty list and a list without active axons", () => {
    expect(listActiveAxons([], 3)).toEqual({ neuronCount: 0, activeAxonCount: 0, limit: 3, axons: [] });
    expect(listActiveAxons([neuron(0, false), neuron(1, false)])).toEqual({
      neuronCount: 2,
      activeAxonCount: 0,
      limit: DEFAULT_ACTIVE_AXONS_LIMIT,
      axons: [],
    });
  });

  it("handles boundary uids and ports and normalizes negative zero uid", () => {
    const listing = listActiveAxons([
      neuron(65_535, true, "1.2.3.4", 65_535),
      { uid: -0, hotkey: "hk0", active: true, axon: { ip: "5.6.7.8", port: 1 } },
    ]);
    expect(listing.axons.map((a) => [a.uid, a.endpoint])).toEqual([
      [0, "5.6.7.8:1"],
      [65_535, "1.2.3.4:65535"],
    ]);
    expect(Object.is(listing.axons[0].uid, -0)).toBe(false);
  });

  it("ignores additional metagraph fields", () => {
    const list = [
      { uid: 0, hotkey: "hk0", active: true, axon: { ip: "1.1.1.1", port: 80, protocol: 4 }, stake: 10 },
    ] as unknown as MetagraphAxonNeuron[];
    expect(listActiveAxons(list).axons).toEqual([
      { uid: 0, hotkey: "hk0", ip: "1.1.1.1", port: 80, endpoint: "1.1.1.1:80" },
    ]);
  });

  it("does not mutate its input and is deterministic across calls", () => {
    const input = [neuron(3), neuron(1, true, " 10.0.0.1 "), neuron(2, false)];
    const before = structuredClone(input);
    const first = listActiveAxons(input, 2);
    expect(listActiveAxons(input, 2)).toEqual(first);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
    expect(input).toEqual(before);
  });

  it("rejects non-array input", () => {
    expect(() => listActiveAxons(null as unknown as MetagraphAxonNeuron[])).toThrow("neurons must be an array");
    expect(() => listActiveAxons({} as unknown as MetagraphAxonNeuron[])).toThrow("neurons must be an array");
  });

  it("rejects malformed neurons", () => {
    const one = (patch: Record<string, unknown>) => () =>
      listActiveAxons([{ ...neuron(0), ...patch }] as MetagraphAxonNeuron[]);

    for (const raw of [null, "x", []]) {
      expect(() => listActiveAxons([raw as unknown as MetagraphAxonNeuron])).toThrow("neurons[0] must be an object");
    }
    for (const uid of [-1, 65_536, 1.5, "0", Number.NaN]) {
      expect(one({ uid })).toThrow("neurons[0].uid must be an integer between 0 and 65535");
    }
    for (const hotkey of ["", 7, null, undefined]) {
      expect(one({ hotkey })).toThrow("neurons[0].hotkey must be a non-empty string");
    }
    for (const active of [1, "true", null, undefined]) {
      expect(one({ active })).toThrow("neurons[0].active must be a boolean");
    }
    for (const axon of ["1.2.3.4:80", 7, []]) {
      expect(one({ axon })).toThrow("neurons[0].axon must be an object or null");
    }
    for (const ip of [undefined, 1_234, null]) {
      expect(one({ axon: { ip, port: 80 } })).toThrow("neurons[0].axon.ip must be a string");
    }
    for (const port of [-1, 65_536, 80.5, "80", Number.NaN, undefined]) {
      expect(one({ axon: { ip: "1.2.3.4", port } })).toThrow(
        "neurons[0].axon.port must be an integer between 0 and 65535",
      );
    }
  });

  it("validates inactive neurons too", () => {
    expect(() => listActiveAxons([{ ...neuron(0, false), axon: { ip: "1.2.3.4", port: -5 } }])).toThrow(RangeError);
  });

  it("rejects duplicate uids", () => {
    expect(() => listActiveAxons([neuron(2), neuron(2, false)])).toThrow("duplicate neuron uid 2");
  });

  it("rejects invalid limits", () => {
    const list = [neuron(0)];
    for (const limit of [0, -1, 1.5, MAX_ACTIVE_AXONS_LIMIT + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => listActiveAxons(list, limit)).toThrow(
        `limit must be an integer between 1 and ${MAX_ACTIVE_AXONS_LIMIT}`,
      );
    }
    expect(() => listActiveAxons(list, "2" as unknown as number)).toThrow("limit must be an integer");
  });
});

describe("buildMetagraphActiveAxonsTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(METAGRAPH_ACTIVE_AXONS_TOOL).toBe("sn0_metagraph_active_axons");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "metagraph_active_axons",
      qualifiedName: "sn0_metagraph_active_axons",
    });
    expect(tool.definition.inputSchema).toEqual({
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_ACTIVE_AXONS_LIMIT,
          default: DEFAULT_ACTIVE_AXONS_LIMIT,
          description: `Maximum number of axons to return (default ${DEFAULT_ACTIVE_AXONS_LIMIT})`,
        },
      },
      required: [],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_metagraph_active_axons"]);
  });

  it("lists the injected snapshot's active axons", () => {
    const { handler } = setup();
    expect(handler({})).toEqual({
      block: 5_000,
      neuronCount: 5,
      activeAxonCount: 3,
      limit: DEFAULT_ACTIVE_AXONS_LIMIT,
      axons: [
        { uid: 1, hotkey: "hk1", ip: "10.0.0.1", port: 8_001, endpoint: "10.0.0.1:8001" },
        { uid: 2, hotkey: "hk2", ip: "10.0.0.2", port: 8_002, endpoint: "10.0.0.2:8002" },
        { uid: 4, hotkey: "hk4", ip: "10.0.0.4", port: 8_004, endpoint: "10.0.0.4:8004" },
      ],
    });
  });

  it("honours the configured limit", () => {
    const report = setup().handler({ limit: 2 }) as MetagraphActiveAxonsReport;
    expect(report.limit).toBe(2);
    expect(report.activeAxonCount).toBe(3);
    expect(report.axons.map((a) => a.uid)).toEqual([1, 2]);
  });

  it("is deterministic across calls and snapshot orders without mutating the snapshot", () => {
    const snap = snapshot(defaultNeurons, 77);
    const before = structuredClone(snap);
    const { handler } = setup(snap);
    expect(handler({ limit: 3 })).toEqual(handler({ limit: 3 }));
    expect(setup(snapshot([...defaultNeurons].reverse(), 77)).handler({ limit: 3 })).toEqual(handler({ limit: 3 }));
    expect(snap).toEqual(before);
  });

  it("handles an empty metagraph snapshot", () => {
    expect(setup(snapshot([], 42)).handler({})).toEqual({
      block: 42,
      neuronCount: 0,
      activeAxonCount: 0,
      limit: DEFAULT_ACTIVE_AXONS_LIMIT,
      axons: [],
    });
  });

  it("rejects invalid arguments", () => {
    const { handler } = setup();
    expect(() => handler({ limit: 0 })).toThrow(`limit must be an integer between 1 and ${MAX_ACTIVE_AXONS_LIMIT}`);
    expect(() => handler({ limit: MAX_ACTIVE_AXONS_LIMIT + 1 })).toThrow(RangeError);
    expect(() => handler({ limit: "3" })).toThrow(RangeError);
    expect(() => handler({ verbose: true })).toThrow('unknown argument "verbose"');
    expect(() => handler({ neurons: [] })).toThrow('unknown argument "neurons"');
  });

  it("refuses extrinsic-style arguments without consulting the guard", () => {
    const guard = new CallGuard(openPolicy);
    let checks = 0;
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      checks += 1;
      return check(req);
    };
    const handler = buildMetagraphActiveAxonsTool({ snapshot: snapshot([neuron(0)]), guard, now: () => 0 })
      .handlers[METAGRAPH_ACTIVE_AXONS_TOOL];
    for (const key of ["call", "extrinsic", "mnemonic", "privateKey", "seed", "sign", "signature", "submit"]) {
      expect(() => handler({ [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_metagraph_active_axons" is read-only (argument "${key}")`,
      );
    }
    expect(checks).toBe(0);
  });

  it("asks the guard to approve a non-mutating hub call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    const tool = buildMetagraphActiveAxonsTool({ snapshot: snapshot([neuron(0)]), guard, now: () => 123 });
    tool.handlers[METAGRAPH_ACTIVE_AXONS_TOOL]({ limit: 4 });
    expect(seen).toEqual([
      {
        toolName: "sn0_metagraph_active_axons",
        netuid: 0,
        mutatesState: false,
        payloadBytes: JSON.stringify({ limit: 4 }).length,
        timestampMs: 123,
      },
    ]);
  });

  it("honours the guard netuid allow-list, payload limit and rate limit", () => {
    expect(() => setup(undefined, { allowedNetuids: [1] }).handler({})).toThrow(
      "guard rejected call: netuid 0 is not in the allowed netuids",
    );
    expect(() => setup(undefined, { maxPayloadBytes: 1 }).handler({})).toThrow(
      "payload of 2 bytes exceeds the limit of 1 bytes",
    );
    const limited = setup(undefined, { maxCallsPerMinute: 1 }).handler;
    limited({});
    expect(() => limited({})).toThrow("guard rejected call");
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_metagraph_active_axons", arguments: { limit: 1 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toEqual({
      block: 5_000,
      neuronCount: 5,
      activeAxonCount: 3,
      limit: 1,
      axons: [{ uid: 1, hotkey: "hk1", ip: "10.0.0.1", port: 8_001, endpoint: "10.0.0.1:8001" }],
    });
  });

  it("reports invalid snapshot data as tool errors over MCP", () => {
    const { tool } = setup(snapshot([neuron(0), neuron(0)]));
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_metagraph_active_axons", arguments: {} },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_metagraph_active_axons failed: duplicate neuron uid 0",
    });
  });
});
