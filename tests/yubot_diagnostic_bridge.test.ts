import { describe, expect, it } from "vitest";
import {
  buildYubotDiagnosticBridge,
  formatDiagnostic,
  YubotDiagnosticBridgeError,
  YUBOT_DIAGNOSTIC_BRIDGE_NAME,
  type SubnetDiagnostic,
} from "../src/yubot_diagnostic_bridge.js";

function diagnostic(overrides: Partial<SubnetDiagnostic> = {}): SubnetDiagnostic {
  return {
    netuid: 7,
    health: "ok",
    validatorCount: 12,
    minerCount: 180,
    lastBlock: 4_200_123,
    notes: ["alpha", "beta"],
    ...overrides,
  };
}

describe("formatDiagnostic", () => {
  it("renders a deterministic plain-text block with every field", () => {
    const text = formatDiagnostic(diagnostic({ notes: ["beta", "alpha"] }));
    expect(text).toBe(
      [
        "Subnet Diagnostic",
        "netuid: 7",
        "health: ok",
        "validators: 12",
        "miners: 180",
        "lastBlock: 4200123",
        "notes (2):",
        "- alpha",
        "- beta",
        "",
      ].join("\n"),
    );
  });

  it("returns identical bytes for repeated calls and reordered notes", () => {
    const a = formatDiagnostic(diagnostic({ notes: ["z", "a", "m"] }));
    const b = formatDiagnostic(diagnostic({ notes: ["m", "z", "a"] }));
    expect(a).toBe(b);
    expect(formatDiagnostic(diagnostic({ notes: ["z", "a", "m"] }))).toBe(a);
  });

  it("renders each health value and an empty note list", () => {
    for (const health of ["ok", "degraded", "down"] as const) {
      const text = formatDiagnostic(diagnostic({ health, notes: [] }));
      expect(text).toContain(`health: ${health}\n`);
      expect(text.endsWith("notes (0):\n")).toBe(true);
    }
  });

  it("sorts notes in code-unit order without mutating the input array", () => {
    const notes = ["zeta", "Alpha", "alpha", "10", "2", "beta"];
    const snapshot = [...notes];
    const text = formatDiagnostic(diagnostic({ notes }));
    expect(notes).toEqual(snapshot);
    expect(text.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      "- 10",
      "- 2",
      "- Alpha",
      "- alpha",
      "- beta",
      "- zeta",
    ]);
  });

  it("keeps notes on one line and preserves zero values", () => {
    const text = formatDiagnostic(
      diagnostic({
        netuid: 0,
        health: "down",
        validatorCount: 0,
        minerCount: 0,
        lastBlock: 0,
        notes: ["line one\nline two"],
      }),
    );
    expect(text).toBe(
      [
        "Subnet Diagnostic",
        "netuid: 0",
        "health: down",
        "validators: 0",
        "miners: 0",
        "lastBlock: 0",
        "notes (1):",
        "- line one line two",
        "",
      ].join("\n"),
    );
  });

  it("validates diagnostic fields", () => {
    expect(() => formatDiagnostic(diagnostic({ health: "unknown" as never }))).toThrow(
      YubotDiagnosticBridgeError,
    );
    expect(() => formatDiagnostic(diagnostic({ netuid: -1 }))).toThrow(YubotDiagnosticBridgeError);
    expect(() => formatDiagnostic(diagnostic({ netuid: 1.5 }))).toThrow(YubotDiagnosticBridgeError);
    expect(() => formatDiagnostic(diagnostic({ validatorCount: -1 }))).toThrow(
      YubotDiagnosticBridgeError,
    );
    expect(() => formatDiagnostic(diagnostic({ notes: [1 as never] }))).toThrow(
      YubotDiagnosticBridgeError,
    );
    expect(() => formatDiagnostic(null as never)).toThrow(YubotDiagnosticBridgeError);
    expect(() => formatDiagnostic({ ...diagnostic(), extra: true } as never)).toThrow(
      YubotDiagnosticBridgeError,
    );
  });
});

describe("mutating-field refusal", () => {
  const mutatingKeys = [
    "mutate",
    "mutating",
    "write",
    "add",
    "set",
    "update",
    "delete",
    "submit",
    "extrinsic",
    "sign",
    "transfer",
    "register",
    "setWeights",
    "set_weights",
    "burn",
    "execute",
    "call",
    "readOnly",
    "read_only",
    "ReadOnly",
  ];

  it.each(mutatingKeys)("formatDiagnostic refuses a diagnostic carrying %s", (key) => {
    const value = key.toLowerCase() === "read_only" ? false : true;
    const bad = { ...diagnostic(), [key]: value } as unknown as SubnetDiagnostic;
    expect(() => formatDiagnostic(bad)).toThrow(/refusing mutating\/non-read-only field/);
    expect(() => formatDiagnostic(bad)).toThrow(YubotDiagnosticBridgeError);
  });

  it("refuses mutating fields through the bridge handler", () => {
    const bridge = buildYubotDiagnosticBridge();
    const bad = { ...diagnostic(), sign: true } as unknown as SubnetDiagnostic;
    expect(() => bridge.handler(bad)).toThrow(YubotDiagnosticBridgeError);
    expect(() => bridge.handler({ ...diagnostic(), readOnly: false } as unknown as SubnetDiagnostic)).toThrow(
      /refusing mutating\/non-read-only field/,
    );
  });

  it("refuses nested mutating payloads and non-object input", () => {
    expect(() => formatDiagnostic({ ...diagnostic(), transfer: { amount: 1 } } as never)).toThrow(
      /"transfer"/,
    );
    expect(() => formatDiagnostic([] as never)).toThrow(YubotDiagnosticBridgeError);
    expect(() => formatDiagnostic("diagnostic" as never)).toThrow(YubotDiagnosticBridgeError);
  });
});

describe("buildYubotDiagnosticBridge", () => {
  it("returns a read-only descriptor named yubot-diagnostic-bridge", () => {
    const bridge = buildYubotDiagnosticBridge();
    expect(bridge.name).toBe("yubot-diagnostic-bridge");
    expect(bridge.name).toBe(YUBOT_DIAGNOSTIC_BRIDGE_NAME);
    expect(bridge.readOnly).toBe(true);
    expect(bridge.mutating).toBe(false);
    expect(bridge.transport).toBe("stdio");
    expect(typeof bridge.handler).toBe("function");
  });

  it("describes a closed input schema for the diagnostic fields", () => {
    const { inputSchema } = buildYubotDiagnosticBridge();
    expect(inputSchema.type).toBe("object");
    expect(inputSchema.additionalProperties).toBe(false);
    expect(inputSchema.required).toEqual([
      "netuid",
      "health",
      "validatorCount",
      "minerCount",
      "lastBlock",
      "notes",
    ]);
    expect(Object.keys(inputSchema.properties).sort()).toEqual([...inputSchema.required].sort());
    expect(inputSchema.properties.health).toMatchObject({
      type: "string",
      enum: ["ok", "degraded", "down"],
    });
    expect(inputSchema.properties.notes).toMatchObject({
      type: "array",
      items: { type: "string" },
    });
    for (const field of ["netuid", "validatorCount", "minerCount", "lastBlock"]) {
      expect(inputSchema.properties[field]).toMatchObject({ type: "integer", minimum: 0 });
    }
    expect(inputSchema.properties.netuid).toMatchObject({ maximum: 65_535 });
    expect(JSON.stringify(inputSchema)).not.toMatch(/"(mutate|mutating|write|sign|transfer|submit|extrinsic)"/);
  });

  it("handler returns the formatted diagnostic text", () => {
    const bridge = buildYubotDiagnosticBridge();
    const input = diagnostic({ health: "degraded", notes: ["second", "first"] });
    const text = bridge.handler(input);
    expect(text).toBe(formatDiagnostic(input));
    expect(text).toContain("health: degraded\n");
    expect(text.indexOf("- first")).toBeLessThan(text.indexOf("- second"));
  });

  it("returns independent descriptors per call", () => {
    const a = buildYubotDiagnosticBridge();
    const b = buildYubotDiagnosticBridge();
    expect(a).not.toBe(b);
    expect(a.inputSchema).not.toBe(b.inputSchema);
    expect({ ...a, handler: undefined }).toEqual({ ...b, handler: undefined });
    expect(a.inputSchema).toEqual(b.inputSchema);
    expect(a.handler(diagnostic())).toBe(b.handler(diagnostic()));
  });
});
