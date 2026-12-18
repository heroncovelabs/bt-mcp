import { describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_READ_ONLY_CONFIG,
  FINNEY_ENDPOINT,
  MAX_CALLS_PER_MINUTE,
  MAX_TIMEOUT_MS,
  MIN_CALLS_PER_MINUTE,
  MIN_TIMEOUT_MS,
  parseServerConfig,
} from "../src/config.js";

describe("DEFAULT_READ_ONLY_CONFIG", () => {
  it("is read-only, targets Finney, and stays within bounds", () => {
    expect(DEFAULT_READ_ONLY_CONFIG).toEqual({
      endpoint: FINNEY_ENDPOINT,
      allowMutations: false,
      maxCallsPerMinute: 60,
      timeoutMs: 10_000,
    });
  });

  it("is frozen", () => {
    expect(Object.isFrozen(DEFAULT_READ_ONLY_CONFIG)).toBe(true);
  });

  it("round-trips through parseServerConfig", () => {
    expect(parseServerConfig(DEFAULT_READ_ONLY_CONFIG)).toEqual(DEFAULT_READ_ONLY_CONFIG);
    expect(parseServerConfig(JSON.stringify(DEFAULT_READ_ONLY_CONFIG))).toEqual(
      DEFAULT_READ_ONLY_CONFIG,
    );
  });
});

describe("parseServerConfig happy paths", () => {
  it("fills every omitted field from the defaults", () => {
    expect(parseServerConfig({})).toEqual(DEFAULT_READ_ONLY_CONFIG);
    expect(parseServerConfig("{}")).toEqual(DEFAULT_READ_ONLY_CONFIG);
  });

  it("accepts a full JSON string", () => {
    const config = parseServerConfig(
      JSON.stringify({
        endpoint: "https://finney.example.org/rpc",
        allowMutations: false,
        maxCallsPerMinute: 30,
        timeoutMs: 5_000,
      }),
    );

    expect(config).toEqual({
      endpoint: "https://finney.example.org/rpc",
      allowMutations: false,
      maxCallsPerMinute: 30,
      timeoutMs: 5_000,
    });
  });

  it("overrides only the provided fields", () => {
    expect(parseServerConfig({ maxCallsPerMinute: 10 })).toEqual({
      ...DEFAULT_READ_ONLY_CONFIG,
      maxCallsPerMinute: 10,
    });
  });

  it.each([FINNEY_ENDPOINT, "wss://node.example.org", "https://node.example.org:9944/path"])(
    "accepts endpoint %s",
    (endpoint) => {
      expect(parseServerConfig({ endpoint }).endpoint).toBe(endpoint);
    },
  );

  it("accepts inclusive bounds", () => {
    expect(
      parseServerConfig({ maxCallsPerMinute: MIN_CALLS_PER_MINUTE, timeoutMs: MIN_TIMEOUT_MS }),
    ).toMatchObject({ maxCallsPerMinute: MIN_CALLS_PER_MINUTE, timeoutMs: MIN_TIMEOUT_MS });
    expect(
      parseServerConfig({ maxCallsPerMinute: MAX_CALLS_PER_MINUTE, timeoutMs: MAX_TIMEOUT_MS }),
    ).toMatchObject({ maxCallsPerMinute: MAX_CALLS_PER_MINUTE, timeoutMs: MAX_TIMEOUT_MS });
  });

  it("returns a frozen object and does not alias the input", () => {
    const input = { maxCallsPerMinute: 10 };
    const config = parseServerConfig(input);

    expect(Object.isFrozen(config)).toBe(true);
    expect(config).not.toBe(input);
    input.maxCallsPerMinute = 20;
    expect(config.maxCallsPerMinute).toBe(10);
  });

  it("is deterministic for identical input", () => {
    const raw = '{"endpoint":"wss://node.example.org","timeoutMs":2000}';
    expect(parseServerConfig(raw)).toEqual(parseServerConfig(raw));
  });
});

describe("parseServerConfig read-only enforcement", () => {
  it("rejects allowMutations: true", () => {
    expect(() => parseServerConfig({ allowMutations: true })).toThrow(ConfigError);
    expect(() => parseServerConfig('{"allowMutations":true}')).toThrow(/allowMutations/);
  });

  it.each([null, "false", 0, 1])("rejects non-false allowMutations %s", (allowMutations) => {
    expect(() => parseServerConfig({ allowMutations })).toThrow(/allowMutations/);
  });
});

describe("parseServerConfig input shape", () => {
  it("rejects invalid JSON", () => {
    expect(() => parseServerConfig("{not json")).toThrow(/not valid JSON/);
    expect(() => parseServerConfig("")).toThrow(ConfigError);
  });

  it.each([null, undefined, 42, true, [], "[]", "null", '"text"'])(
    "rejects non-object input %s",
    (raw) => {
      expect(() => parseServerConfig(raw)).toThrow(/must be a JSON object/);
    },
  );

  it("rejects unknown keys", () => {
    expect(() => parseServerConfig({ readOnly: false, extra: 1 })).toThrow(
      /unknown keys: readOnly, extra/,
    );
  });
});

describe("parseServerConfig endpoint validation", () => {
  it.each([
    "ws://node.example.org",
    "http://node.example.org",
    "ftp://node.example.org",
    "file:///etc/hosts",
  ])("rejects insecure or unsupported scheme %s", (endpoint) => {
    expect(() => parseServerConfig({ endpoint })).toThrow(/https: or wss:/);
  });

  it.each(["", "not a url", "entrypoint-finney.opentensor.ai:443"])(
    "rejects malformed URL %j",
    (endpoint) => {
      expect(() => parseServerConfig({ endpoint })).toThrow(ConfigError);
    },
  );

  it("rejects endpoints with embedded credentials", () => {
    expect(() => parseServerConfig({ endpoint: "wss://user:hunter2@node.example.org" })).toThrow(
      /credentials/,
    );
    expect(() => parseServerConfig({ endpoint: "https://user@node.example.org" })).toThrow(
      /credentials/,
    );
  });

  it.each([null, 443, ["wss://node.example.org"]])("rejects non-string endpoint %j", (endpoint) => {
    expect(() => parseServerConfig({ endpoint })).toThrow(/endpoint must be a string/);
  });
});

describe("parseServerConfig numeric bounds", () => {
  it.each([
    MIN_CALLS_PER_MINUTE - 1,
    MAX_CALLS_PER_MINUTE + 1,
    -5,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "60",
    null,
  ])("rejects maxCallsPerMinute %s", (maxCallsPerMinute) => {
    expect(() => parseServerConfig({ maxCallsPerMinute })).toThrow(/maxCallsPerMinute/);
  });

  it.each([
    MIN_TIMEOUT_MS - 1,
    MAX_TIMEOUT_MS + 1,
    0,
    1_500.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "10000",
    null,
  ])("rejects timeoutMs %s", (timeoutMs) => {
    expect(() => parseServerConfig({ timeoutMs })).toThrow(/timeoutMs/);
  });

  it("reports the allowed range in the error message", () => {
    expect(() => parseServerConfig({ timeoutMs: 0 })).toThrow(
      `timeoutMs must be an integer in [${MIN_TIMEOUT_MS}, ${MAX_TIMEOUT_MS}], got 0`,
    );
  });
});
