import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolTimeoutError, withTimeout } from "../src/timeout.js";

/** A promise whose settlement is controlled by the test. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ToolTimeoutError", () => {
  it("carries a name, the deadline and a descriptive message", () => {
    const error = new ToolTimeoutError(250);
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ToolTimeoutError);
    expect(error.name).toBe("ToolTimeoutError");
    expect(error.timeoutMs).toBe(250);
    expect(error.message).toBe("tool handler timed out after 250ms");
  });

  it("accepts a custom message", () => {
    expect(new ToolTimeoutError(10, "too slow").message).toBe("too slow");
  });
});

describe("withTimeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves with the handler result when it settles before the deadline", async () => {
    await expect(withTimeout(async () => "ok", 100)).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts handlers that return plain values", async () => {
    await expect(withTimeout(() => 42, 100)).resolves.toBe(42);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves when the handler settles just before the deadline", async () => {
    const pending = deferred<string>();
    const result = withTimeout(() => pending.promise, 100);
    await vi.advanceTimersByTimeAsync(99);
    pending.resolve("late but in time");
    await expect(result).resolves.toBe("late but in time");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("propagates handler rejections unchanged and clears the timer", async () => {
    const failure = new Error("upstream down");
    await expect(withTimeout(() => Promise.reject(failure), 100)).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("converts synchronous throws into rejections", async () => {
    const failure = new TypeError("bad input");
    const result = withTimeout(() => {
      throw failure;
    }, 100);
    await expect(result).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with ToolTimeoutError once the deadline passes", async () => {
    const result = withTimeout(() => new Promise<never>(() => {}), 100);
    const assertion = expect(result).rejects.toMatchObject({
      name: "ToolTimeoutError",
      timeoutMs: 100,
    });
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    await expect(result).rejects.toBeInstanceOf(ToolTimeoutError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not time out before the deadline elapses", async () => {
    let settled = false;
    const result = withTimeout(() => new Promise<never>(() => {}), 100);
    result.catch(() => {}).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(99);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
  });

  it("ignores results and rejections arriving after the deadline", async () => {
    const late = deferred<string>();
    const result = withTimeout(() => late.promise, 50);
    const assertion = expect(result).rejects.toBeInstanceOf(ToolTimeoutError);
    await vi.advanceTimersByTimeAsync(50);
    await assertion;

    late.reject(new Error("too late"));
    await vi.advanceTimersByTimeAsync(0);
    await expect(result).rejects.toBeInstanceOf(ToolTimeoutError);
  });

  it("invokes the factory exactly once", async () => {
    const factory = vi.fn(async () => "once");
    await withTimeout(factory, 100);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("keeps concurrent calls independent", async () => {
    const fast = deferred<string>();
    const fastResult = withTimeout(() => fast.promise, 50);
    const slowResult = withTimeout(() => new Promise<never>(() => {}), 200);
    const slowAssertion = expect(slowResult).rejects.toMatchObject({ timeoutMs: 200 });

    fast.resolve("fast");
    await expect(fastResult).resolves.toBe("fast");
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(200);
    await slowAssertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, "100" as unknown as number])(
    "rejects invalid timeoutMs %s without invoking the factory",
    async (timeoutMs) => {
      const factory = vi.fn(async () => "never");
      await expect(withTimeout(factory, timeoutMs)).rejects.toBeInstanceOf(RangeError);
      expect(factory).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
