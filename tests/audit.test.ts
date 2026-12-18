import { describe, expect, it } from "vitest";
import {
  createAuditEntry,
  formatAuditJsonl,
  isRawPrivateKey,
  isSensitiveKey,
  REDACTED,
  redactArgs,
  type AuditEntry,
  type AuditEntryInput,
} from "../src/audit.js";

/** Built from parts so no credential-shaped literal appears in source. */
const RAW_SEED_HEX = "0x" + "ab".repeat(32);
const RAW_SECRET_HEX = "cd".repeat(64);

function input(overrides: Partial<AuditEntryInput> = {}): AuditEntryInput {
  return {
    timestamp: Date.UTC(2026, 0, 2, 3, 4, 5, 6),
    toolName: "sn0_chain_status",
    args: {},
    allowed: true,
    durationMs: 12,
    ...overrides,
  };
}

describe("isSensitiveKey", () => {
  it("matches every sensitive word regardless of case or separator style", () => {
    for (const name of [
      "token",
      "accessToken",
      "API_TOKEN",
      "clientSecret",
      "key",
      "privateKey",
      "APIKey",
      "x-api-key",
      "password",
      "Authorization",
      "mnemonic",
      "seed",
      "seedPhrase",
      "secrets",
    ]) {
      expect(isSensitiveKey(name), name).toBe(true);
    }
  });

  it("does not match public fields that merely contain a sensitive substring", () => {
    for (const name of ["hotkey", "coldkey", "netuid", "address", "limit", "monkey", "seeding"]) {
      expect(isSensitiveKey(name), name).toBe(false);
    }
  });
});

describe("isRawPrivateKey", () => {
  it("detects 32- and 64-byte hex keys with or without 0x prefix", () => {
    expect(isRawPrivateKey(RAW_SEED_HEX)).toBe(true);
    expect(isRawPrivateKey(RAW_SEED_HEX.slice(2))).toBe(true);
    expect(isRawPrivateKey(RAW_SECRET_HEX)).toBe(true);
    expect(isRawPrivateKey(`  ${RAW_SEED_HEX}  `)).toBe(true);
  });

  it("ignores ordinary strings and wrong-length hex", () => {
    expect(isRawPrivateKey("hunter2")).toBe(false);
    expect(isRawPrivateKey("0x" + "ab".repeat(31))).toBe(false);
    expect(isRawPrivateKey("0x" + "ab".repeat(33))).toBe(false);
    expect(isRawPrivateKey("0x" + "zz".repeat(32))).toBe(false);
    expect(isRawPrivateKey("5" + "F".repeat(47))).toBe(false);
  });
});

describe("redactArgs", () => {
  it("redacts sensitive keys recursively through objects and arrays", () => {
    const args = {
      netuid: 1,
      token: "hunter2",
      nested: { password: "hunter2", inner: { apiKey: "hunter2", keep: "ok" } },
      list: [{ mnemonic: "word ".repeat(12).trim() }, { seed: "hunter2", name: "a" }],
      Authorization: "Bearer hunter2",
    };
    expect(redactArgs(args)).toEqual({
      netuid: 1,
      token: REDACTED,
      nested: { password: REDACTED, inner: { apiKey: REDACTED, keep: "ok" } },
      list: [{ mnemonic: REDACTED }, { seed: REDACTED, name: "a" }],
      Authorization: REDACTED,
    });
  });

  it("redacts whole subtrees under a sensitive key, including non-string values", () => {
    expect(redactArgs({ secret: { a: 1, b: [2, 3] }, key: 42, token: null })).toEqual({
      secret: REDACTED,
      key: REDACTED,
      token: REDACTED,
    });
  });

  it("does not mutate the input and returns a fresh copy", () => {
    const args = { password: "hunter2", nested: { token: "hunter2", list: [1, 2] } };
    const snapshot = structuredClone(args);
    const out = redactArgs(args) as Record<string, unknown>;
    expect(args).toEqual(snapshot);
    expect(out.nested).not.toBe(args.nested);
    expect((out.nested as Record<string, unknown>).list).not.toBe(args.nested.list);
  });

  it("rejects raw private keys that would otherwise be logged", () => {
    expect(() => redactArgs({ wallet: RAW_SEED_HEX })).toThrow(/raw private key in args\.wallet/);
    expect(() => redactArgs({ deep: [{ value: RAW_SECRET_HEX }] })).toThrow(
      /args\.deep\[0\]\.value/,
    );
    expect(() => redactArgs(RAW_SEED_HEX)).toThrow(/raw private key/);
  });

  it("redacts rather than rejects raw keys stored under a sensitive key", () => {
    expect(redactArgs({ privateKey: RAW_SEED_HEX })).toEqual({ privateKey: REDACTED });
  });

  it("converts non-JSON values to deterministic JSON equivalents", () => {
    expect(
      redactArgs({
        stake: 10n,
        when: new Date(Date.UTC(2026, 0, 1)),
        nan: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        missing: undefined,
        fn: () => 1,
        list: [undefined, Symbol("s"), 1],
      }),
    ).toEqual({
      stake: "10",
      when: "2026-01-01T00:00:00.000Z",
      nan: null,
      inf: null,
      list: [null, null, 1],
    });
    expect(redactArgs(undefined)).toBeNull();
    expect(redactArgs("plain")).toBe("plain");
  });

  it("allows shared references but rejects circular ones", () => {
    const shared = { a: 1 };
    expect(redactArgs({ x: shared, y: shared })).toEqual({ x: { a: 1 }, y: { a: 1 } });

    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(() => redactArgs(cyclic)).toThrow(/circular reference at args\.self/);
  });
});

describe("createAuditEntry", () => {
  it("builds an entry with an ISO timestamp and redacted args", () => {
    const entry = createAuditEntry(
      input({ args: { netuid: 3, token: "hunter2" }, allowed: false, errorCode: -32001 }),
    );
    expect(entry).toEqual({
      timestamp: "2026-01-02T03:04:05.006Z",
      toolName: "sn0_chain_status",
      args: { netuid: 3, token: REDACTED },
      allowed: false,
      durationMs: 12,
      errorCode: -32001,
    });
  });

  it("omits errorCode when absent and accepts string codes", () => {
    expect("errorCode" in createAuditEntry(input())).toBe(false);
    expect(createAuditEntry(input({ errorCode: "RATE_LIMITED" })).errorCode).toBe("RATE_LIMITED");
  });

  it("does not mutate the input", () => {
    const raw = input({ args: { password: "hunter2", list: [{ seed: "hunter2" }] } });
    const snapshot = structuredClone(raw);
    createAuditEntry(raw);
    expect(raw).toEqual(snapshot);
  });

  it("rejects raw private keys in args", () => {
    expect(() => createAuditEntry(input({ args: { note: RAW_SEED_HEX } }))).toThrow(
      /raw private key/,
    );
  });

  it("validates fields", () => {
    expect(() => createAuditEntry(input({ timestamp: Number.NaN }))).toThrow(RangeError);
    expect(() => createAuditEntry(input({ toolName: "" }))).toThrow(TypeError);
    expect(() => createAuditEntry(input({ durationMs: -1 }))).toThrow(RangeError);
    expect(() => createAuditEntry(input({ durationMs: Number.POSITIVE_INFINITY }))).toThrow(
      RangeError,
    );
    expect(() => createAuditEntry(input({ allowed: "yes" as unknown as boolean }))).toThrow(
      TypeError,
    );
    expect(() => createAuditEntry(input({ errorCode: {} as unknown as string }))).toThrow(
      TypeError,
    );
  });
});

describe("formatAuditJsonl", () => {
  it("returns an empty string for no entries", () => {
    expect(formatAuditJsonl([])).toBe("");
  });

  it("emits one newline-terminated JSON object per entry with a fixed field order", () => {
    const entries = [
      createAuditEntry(input({ args: { netuid: 1 } })),
      createAuditEntry(input({ toolName: "sn0_balance", allowed: false, errorCode: 429 })),
    ];
    expect(formatAuditJsonl(entries)).toBe(
      '{"timestamp":"2026-01-02T03:04:05.006Z","toolName":"sn0_chain_status","args":{"netuid":1},"allowed":true,"durationMs":12}\n' +
        '{"timestamp":"2026-01-02T03:04:05.006Z","toolName":"sn0_balance","args":{},"allowed":false,"durationMs":12,"errorCode":429}\n',
    );
  });

  it("is deterministic and round-trips through JSON.parse", () => {
    const entries = [createAuditEntry(input({ args: { a: [1, { secret: "hunter2" }] } }))];
    const first = formatAuditJsonl(entries);
    expect(formatAuditJsonl(entries)).toBe(first);
    const lines = first.trimEnd().split("\n");
    expect(lines.map((line) => JSON.parse(line))).toEqual(entries);
  });

  it("re-redacts hand-built entries without mutating them", () => {
    const entry: AuditEntry = {
      timestamp: "2026-01-02T03:04:05.006Z",
      toolName: "sn0_chain_status",
      args: { nested: { password: "hunter2" } },
      allowed: true,
      durationMs: 1,
    };
    const snapshot = structuredClone(entry);
    const out = formatAuditJsonl([entry]);
    expect(out).not.toContain("hunter2");
    expect(JSON.parse(out).args).toEqual({ nested: { password: REDACTED } });
    expect(entry).toEqual(snapshot);
  });

  it("rejects hand-built entries carrying raw private keys", () => {
    const entry: AuditEntry = {
      timestamp: "2026-01-02T03:04:05.006Z",
      toolName: "sn0_chain_status",
      args: { leaked: RAW_SECRET_HEX },
      allowed: true,
      durationMs: 1,
    };
    expect(() => formatAuditJsonl([entry])).toThrow(/raw private key/);
  });
});
