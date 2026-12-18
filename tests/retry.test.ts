import { describe, expect, it } from "vitest";
import {
  computeBackoffDelayMs,
  isTransientError,
  withReadOnlyRetry,
  type RetryOptions,
} from "../src/retry.js";

function errorWith(props: Record<string, unknown>, name = "Error"): Error {
  const error = new Error("boom");
  error.name = name;
  return Object.assign(error, props);
}

function recordingSleep(): { delays: number[]; sleep: (ms: number) => Promise<void> } {
  const delays: number[] = [];
  return { delays, sleep: async (ms) => void delays.push(ms) };
}

/** Returns a function that fails with each error in turn, then resolves `value`. */
function failThen<T>(errors: unknown[], value: T): { fn: () => Promise<T>; calls: () => number } {
  let calls = 0;
  return {
    fn: async () => {
      const error = errors[calls++];
      if (error !== undefined) throw error;
      return value;
    },
    calls: () => calls,
  };
}

describe("computeBackoffDelayMs", () => {
  it("grows exponentially from the base delay with defaults", () => {
    expect([1, 2, 3, 4].map((n) => computeBackoffDelayMs(n))).toEqual([100, 200, 400, 800]);
  });

  it("caps delays at maxDelayMs", () => {
    const options = { baseDelayMs: 100, maxDelayMs: 300 };
    expect([1, 2, 3, 10, 1000].map((n) => computeBackoffDelayMs(n, options))).toEqual([
      100, 200, 300, 300, 300,
    ]);
  });

  it("honours a custom factor and floors fractional delays", () => {
    expect(computeBackoffDelayMs(3, { baseDelayMs: 10, factor: 1.5 })).toBe(22);
    expect(computeBackoffDelayMs(5, { baseDelayMs: 50, factor: 1 })).toBe(50);
  });

  it("applies jitter deterministically from the injected rng", () => {
    const options = { baseDelayMs: 1000, jitter: 0.5 };
    expect(computeBackoffDelayMs(1, { ...options, rng: () => 0 })).toBe(1000);
    expect(computeBackoffDelayMs(1, { ...options, rng: () => 0.5 })).toBe(750);
    expect(computeBackoffDelayMs(1, { ...options, rng: () => 0.999 })).toBe(500);
    expect(computeBackoffDelayMs(1, { ...options, jitter: 1, rng: () => 0.25 })).toBe(750);
  });

  it("keeps jittered delays within bounds even for out-of-range rng values", () => {
    const options = { baseDelayMs: 1000, jitter: 0.5 };
    expect(computeBackoffDelayMs(1, { ...options, rng: () => -3 })).toBe(1000);
    expect(computeBackoffDelayMs(1, { ...options, rng: () => 7 })).toBe(500);
  });

  it("does not consult rng when jitter is zero", () => {
    const rng = () => {
      throw new Error("rng should not be called");
    };
    expect(computeBackoffDelayMs(2, { rng })).toBe(200);
  });

  it("returns zero delays for a zero base", () => {
    expect(computeBackoffDelayMs(4, { baseDelayMs: 0 })).toBe(0);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects attempt %s", (attempt) => {
    expect(() => computeBackoffDelayMs(attempt)).toThrow(RangeError);
  });

  it.each([
    { baseDelayMs: -1 },
    { baseDelayMs: Number.NaN },
    { maxDelayMs: -5 },
    { maxDelayMs: Number.POSITIVE_INFINITY },
    { factor: 0.5 },
    { jitter: -0.1 },
    { jitter: 1.1 },
    { jitter: Number.NaN },
  ])("rejects invalid options %o", (options) => {
    expect(() => computeBackoffDelayMs(1, options)).toThrow(RangeError);
  });
});

describe("isTransientError", () => {
  it.each([
    ["ECONNRESET", errorWith({ code: "ECONNRESET" })],
    ["ETIMEDOUT", errorWith({ code: "ETIMEDOUT" })],
    ["EAI_AGAIN", errorWith({ code: "EAI_AGAIN" })],
    ["undici socket", errorWith({ code: "UND_ERR_SOCKET" })],
    ["HTTP 429", errorWith({ status: 429 })],
    ["HTTP 503", errorWith({ statusCode: 503 })],
    ["JSON-RPC server error", errorWith({ code: -32000 })],
    ["explicit transient flag", errorWith({ transient: true })],
    ["timeout", errorWith({}, "TimeoutError")],
    ["plain object", { code: "ECONNREFUSED" }],
  ])("retries %s", (_label, error) => {
    expect(isTransientError(error)).toBe(true);
  });

  it.each([
    ["permission error", errorWith({ code: "ECONNRESET" }, "PermissionError")],
    ["guard error", errorWith({ transient: true }, "GuardError")],
    ["validation error", errorWith({ status: 503 }, "ValidationError")],
    ["config error", errorWith({}, "ConfigError")],
    ["type error", new TypeError("bad arg")],
    ["range error", new RangeError("out of range")],
    ["abort", errorWith({}, "AbortError")],
    ["HTTP 401", errorWith({ status: 401 })],
    ["HTTP 403", errorWith({ status: 403 })],
    ["HTTP 400", errorWith({ status: 400 })],
    ["JSON-RPC invalid params", errorWith({ code: -32602 })],
    ["JSON-RPC invalid request", errorWith({ code: -32600 })],
    ["unknown error code", errorWith({ code: "EACCES" })],
    ["plain error", new Error("unknown")],
    ["string", "ECONNRESET"],
    ["null", null],
    ["undefined", undefined],
  ])("does not retry %s", (_label, error) => {
    expect(isTransientError(error)).toBe(false);
  });
});

describe("withReadOnlyRetry", () => {
  it("returns the first successful result without sleeping", async () => {
    const { delays, sleep } = recordingSleep();
    const { fn, calls } = failThen([], "ok");
    await expect(withReadOnlyRetry(fn, { sleep })).resolves.toBe("ok");
    expect(calls()).toBe(1);
    expect(delays).toEqual([]);
  });

  it("accepts synchronous functions", async () => {
    await expect(withReadOnlyRetry(() => 42)).resolves.toBe(42);
  });

  it("retries transient failures with exponential backoff until success", async () => {
    const { delays, sleep } = recordingSleep();
    const transient = errorWith({ code: "ECONNRESET" });
    const { fn, calls } = failThen([transient, transient], { block: 7 });
    await expect(withReadOnlyRetry(fn, { sleep, maxAttempts: 3 })).resolves.toEqual({ block: 7 });
    expect(calls()).toBe(3);
    expect(delays).toEqual([100, 200]);
  });

  it("rethrows the last transient error once attempts are exhausted", async () => {
    const { delays, sleep } = recordingSleep();
    const errors = [1, 2, 3, 4].map((n) => errorWith({ status: 503, attemptNo: n }));
    const { fn, calls } = failThen(errors, "never");
    await expect(withReadOnlyRetry(fn, { sleep, maxAttempts: 4, maxDelayMs: 250 })).rejects.toBe(
      errors[3],
    );
    expect(calls()).toBe(4);
    expect(delays).toEqual([100, 200, 250]);
  });

  it.each([
    ["permission", errorWith({}, "PermissionError")],
    ["guard", errorWith({}, "GuardError")],
    ["validation", errorWith({}, "ValidationError")],
    ["invalid params", errorWith({ code: -32602 })],
    ["unknown", new Error("unknown")],
  ])("never retries %s errors", async (_label, error) => {
    const { delays, sleep } = recordingSleep();
    const { fn, calls } = failThen([error], "never");
    await expect(withReadOnlyRetry(fn, { sleep, maxAttempts: 5 })).rejects.toBe(error);
    expect(calls()).toBe(1);
    expect(delays).toEqual([]);
  });

  it("stops retrying when a permanent error follows a transient one", async () => {
    const { delays, sleep } = recordingSleep();
    const permanent = errorWith({}, "GuardError");
    const { fn, calls } = failThen([errorWith({ code: "ETIMEDOUT" }), permanent], "never");
    await expect(withReadOnlyRetry(fn, { sleep, maxAttempts: 5 })).rejects.toBe(permanent);
    expect(calls()).toBe(2);
    expect(delays).toEqual([100]);
  });

  it("makes a single attempt when maxAttempts is 1", async () => {
    const { delays, sleep } = recordingSleep();
    const transient = errorWith({ code: "ECONNRESET" });
    const { fn, calls } = failThen([transient], "never");
    await expect(withReadOnlyRetry(fn, { sleep, maxAttempts: 1 })).rejects.toBe(transient);
    expect(calls()).toBe(1);
    expect(delays).toEqual([]);
  });

  it("produces identical jittered schedules for identical rng sequences", async () => {
    const run = async (): Promise<number[]> => {
      const { delays, sleep } = recordingSleep();
      const samples = [0.1, 0.6, 0.9];
      let i = 0;
      const options: RetryOptions = {
        sleep,
        maxAttempts: 4,
        baseDelayMs: 1000,
        jitter: 0.5,
        rng: () => samples[i++]!,
      };
      const transient = errorWith({ code: -32001 });
      const { fn } = failThen([transient, transient, transient], "ok");
      await withReadOnlyRetry(fn, options);
      return delays;
    };
    const first = await run();
    expect(first).toEqual([950, 1400, 2200]);
    expect(await run()).toEqual(first);
  });

  it("uses a real timer-based sleep by default", async () => {
    const { fn, calls } = failThen([errorWith({ code: "ECONNRESET" })], "ok");
    await expect(withReadOnlyRetry(fn, { baseDelayMs: 0 })).resolves.toBe("ok");
    expect(calls()).toBe(2);
  });

  it.each([{ maxAttempts: 0 }, { maxAttempts: 2.5 }, { baseDelayMs: -1 }, { jitter: 2 }])(
    "rejects invalid options %o before calling fn",
    async (options) => {
      const { fn, calls } = failThen([], "ok");
      await expect(withReadOnlyRetry(fn, options)).rejects.toThrow(RangeError);
      expect(calls()).toBe(0);
    },
  );
});
