import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildMetagraphAxonAuditTool,
  computeMetagraphAxonAudit,
  METAGRAPH_AXON_AUDIT_TOOL,
  type MetagraphAxonRecord,
} from "../src/metagraph_axon_audit_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

function record(
  uid: number,
  responsive = true,
  ip: string | null = `10.0.0.${uid}`,
  port: number | null = 8_000 + uid,
): MetagraphAxonRecord {
  return { uid, hotkey: `hk${uid}`, ip, port, responsive };
}

const defaultRecords: MetagraphAxonRecord[] = [
  record(4),
  record(1, false),
  record(3, true, "0.0.0.0", 0),
  record(0),
  record(2, false, null, 8_002),
];

const defaultReport = {
  status: "issues",
  total: 5,
  healthy: 2,
  missingAddress: 2,
  unresponsive: 1,
  findings: [
    {
      uid: 1,
      hotkey: "hk1",
      endpoint: "10.0.0.1:8001",
      issue: "unresponsive",
      reason: "10.0.0.1:8001 did not respond",
    },
    { uid: 2, hotkey: "hk2", endpoint: null, issue: "missing_address", reason: "axon ip not set" },
    { uid: 3, hotkey: "hk3", endpoint: null, issue: "missing_address", reason: "axon ip and port not set" },
  ],
};

function setup(records: readonly MetagraphAxonRecord[] = defaultRecords, policy: Partial<GuardPolicy> = {}) {
  const guard = new CallGuard({ ...openPolicy, ...policy });
  const tool = buildMetagraphAxonAuditTool({ records, guard, now: () => 0 });
  return { tool, guard, handler: tool.handlers[METAGRAPH_AXON_AUDIT_TOOL] };
}

describe("computeMetagraphAxonAudit", () => {
  it("reports missing addresses and unresponsive endpoints by ascending uid", () => {
    expect(computeMetagraphAxonAudit(defaultRecords)).toEqual(defaultReport);
  });

  it("reports ok when every served endpoint responds", () => {
    expect(computeMetagraphAxonAudit([record(1), record(0)])).toEqual({
      status: "ok",
      total: 2,
      healthy: 2,
      missingAddress: 0,
      unresponsive: 0,
      findings: [],
    });
  });

  it("reports empty for no records", () => {
    expect(computeMetagraphAxonAudit([])).toEqual({
      status: "empty",
      total: 0,
      healthy: 0,
      missingAddress: 0,
      unresponsive: 0,
      findings: [],
    });
  });

  it("treats absent, null and unspecified ips or ports as missing addresses", () => {
    const records: MetagraphAxonRecord[] = [
      record(0, true, "0.0.0.0"),
      record(1, true, "::"),
      record(2, true, ""),
      record(3, true, "   "),
      record(4, true, null),
      { uid: 5, hotkey: "hk5", responsive: true },
      record(6, true, "10.0.0.6", 0),
      record(7, true, "10.0.0.7", null),
      { uid: 8, hotkey: "hk8", ip: "10.0.0.8", responsive: true },
    ];
    const report = computeMetagraphAxonAudit(records);
    expect(report.missingAddress).toBe(9);
    expect(report.findings.map((f) => [f.uid, f.reason])).toEqual([
      [0, "axon ip not set"],
      [1, "axon ip not set"],
      [2, "axon ip not set"],
      [3, "axon ip not set"],
      [4, "axon ip not set"],
      [5, "axon ip and port not set"],
      [6, "axon port not set"],
      [7, "axon port not set"],
      [8, "axon port not set"],
    ]);
    expect(report.findings.every((f) => f.endpoint === null && f.issue === "missing_address")).toBe(true);
  });

  it("reports a missing address only once even when the record is unresponsive", () => {
    const report = computeMetagraphAxonAudit([record(0, false, "0.0.0.0", 0)]);
    expect(report.missingAddress).toBe(1);
    expect(report.unresponsive).toBe(0);
    expect(report.findings.map((f) => f.issue)).toEqual(["missing_address"]);
  });

  it("brackets IPv6 endpoints and trims surrounding whitespace from ips", () => {
    const report = computeMetagraphAxonAudit([
      record(0, false, "2001:db8::1", 443),
      record(1, false, " 192.168.1.5 ", 9_944),
    ]);
    expect(report.findings.map((f) => f.endpoint)).toEqual(["[2001:db8::1]:443", "192.168.1.5:9944"]);
  });

  it("handles boundary uids and ports and normalizes negative zero uid", () => {
    const report = computeMetagraphAxonAudit([
      record(65_535, false, "1.2.3.4", 65_535),
      { uid: -0, hotkey: "hk0", ip: "5.6.7.8", port: 1, responsive: false },
    ]);
    expect(report.findings.map((f) => [f.uid, f.endpoint])).toEqual([
      [0, "5.6.7.8:1"],
      [65_535, "1.2.3.4:65535"],
    ]);
    expect(Object.is(report.findings[0].uid, -0)).toBe(false);
  });

  it("ignores additional metagraph fields", () => {
    const records = [
      { uid: 0, hotkey: "hk0", ip: "1.1.1.1", port: 80, responsive: false, stake: 10, protocol: 4 },
    ] as unknown as MetagraphAxonRecord[];
    expect(computeMetagraphAxonAudit(records).findings).toEqual([
      { uid: 0, hotkey: "hk0", endpoint: "1.1.1.1:80", issue: "unresponsive", reason: "1.1.1.1:80 did not respond" },
    ]);
  });

  it("is independent of record order, deterministic and does not mutate its input", () => {
    const input = [...defaultRecords];
    const before = structuredClone(input);
    const first = computeMetagraphAxonAudit(input);
    expect(computeMetagraphAxonAudit(input)).toEqual(first);
    expect(computeMetagraphAxonAudit([...input].reverse())).toEqual(first);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
    expect(input).toEqual(before);
  });

  it("rejects non-array input", () => {
    for (const bad of [null, undefined, {}, "x"]) {
      expect(() => computeMetagraphAxonAudit(bad as unknown as MetagraphAxonRecord[])).toThrow(
        "records must be an array",
      );
    }
  });

  it("rejects malformed records", () => {
    const one = (patch: Record<string, unknown>) => () =>
      computeMetagraphAxonAudit([{ ...record(0), ...patch }] as MetagraphAxonRecord[]);

    for (const raw of [null, "x", [], 3]) {
      expect(() => computeMetagraphAxonAudit([raw as unknown as MetagraphAxonRecord])).toThrow(
        "records[0] must be an object",
      );
    }
    for (const uid of [-1, 65_536, 1.5, "0", Number.NaN, undefined]) {
      expect(one({ uid })).toThrow("records[0].uid must be an integer between 0 and 65535");
    }
    for (const hotkey of ["", 7, null, undefined]) {
      expect(one({ hotkey })).toThrow("records[0].hotkey must be a non-empty string");
    }
    for (const ip of [1_234, true, {}]) {
      expect(one({ ip })).toThrow("records[0].ip must be a string or null");
    }
    for (const port of [-1, 65_536, 80.5, "80", Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(one({ port })).toThrow("records[0].port must be an integer between 0 and 65535 or null");
    }
    for (const responsive of [1, "true", null, undefined]) {
      expect(one({ responsive })).toThrow("records[0].responsive must be a boolean");
    }
  });

  it("reports the index of the malformed record", () => {
    expect(() => computeMetagraphAxonAudit([record(0), { ...record(1), port: -5 }])).toThrow(
      "records[1].port must be an integer",
    );
  });

  it("rejects duplicate uids", () => {
    expect(() => computeMetagraphAxonAudit([record(2), record(2, false)])).toThrow("duplicate record uid 2");
  });
});

describe("buildMetagraphAxonAuditTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(METAGRAPH_AXON_AUDIT_TOOL).toBe("sn0_metagraph_axon_audit");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "metagraph_axon_audit",
      qualifiedName: "sn0_metagraph_axon_audit",
    });
    expect(tool.definition.inputSchema).toEqual({ type: "object", properties: {}, additionalProperties: false });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_metagraph_axon_audit"]);
  });

  it("audits the injected records", () => {
    expect(setup().handler({})).toEqual(defaultReport);
  });

  it("is deterministic across calls without mutating the records", () => {
    const records = structuredClone(defaultRecords);
    const { handler } = setup(records);
    expect(handler({})).toEqual(handler({}));
    expect(records).toEqual(defaultRecords);
  });

  it("rejects unknown arguments", () => {
    const { handler } = setup();
    expect(() => handler({ verbose: true })).toThrow('unknown argument "verbose"');
    expect(() => handler({ records: [] })).toThrow('unknown argument "records"');
  });

  it("refuses extrinsic-style arguments without consulting the guard", () => {
    const guard = new CallGuard(openPolicy);
    let checks = 0;
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      checks += 1;
      return check(req);
    };
    const handler = buildMetagraphAxonAuditTool({ records: [record(0)], guard, now: () => 0 }).handlers[
      METAGRAPH_AXON_AUDIT_TOOL
    ];
    for (const key of ["call", "extrinsic", "mnemonic", "privateKey", "seed", "sign", "signature", "submit"]) {
      expect(() => handler({ [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_metagraph_axon_audit" is read-only (argument "${key}")`,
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
    const tool = buildMetagraphAxonAuditTool({ records: [record(0)], guard, now: () => 123 });
    tool.handlers[METAGRAPH_AXON_AUDIT_TOOL]({});
    expect(seen).toEqual([
      {
        toolName: "sn0_metagraph_axon_audit",
        netuid: 0,
        mutatesState: false,
        payloadBytes: 2,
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
        params: { name: "sn0_metagraph_axon_audit", arguments: {} },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toEqual(defaultReport);
  });

  it("reports invalid records as tool errors over MCP", () => {
    const { tool } = setup([record(0), record(0)]);
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_metagraph_axon_audit", arguments: {} },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_metagraph_axon_audit failed: duplicate record uid 0",
    });
  });
});
