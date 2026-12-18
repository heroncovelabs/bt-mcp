import { describe, expect, it } from "vitest";
import {
  GUARD_DENIED,
  mapToJsonRpcError,
  RATE_LIMITED,
  redactSecrets,
  TIMEOUT_ERROR,
  UPSTREAM_ERROR,
  VALIDATION_ERROR,
} from "../src/error_map.js";
import { CallGuard } from "../src/guard.js";
import { TokenBucketLimiter } from "../src/ratelimit.js";
import { INTERNAL_ERROR } from "../src/rpc.js";

function namedError(name: string, message: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), { name }, extra);
}

describe("mapToJsonRpcError", () => {
  describe("response envelope", () => {
    it("echoes string and numeric request ids", () => {
      expect(mapToJsonRpcError(new Error("x"), "req-1").id).toBe("req-1");
      expect(mapToJsonRpcError(new Error("x"), 7).id).toBe(7);
    });

    it("uses null for missing or invalid request ids", () => {
      expect(mapToJsonRpcError(new Error("x")).id).toBeNull();
      expect(mapToJsonRpcError(new Error("x"), null).id).toBeNull();
      expect(mapToJsonRpcError(new Error("x"), { id: 1 }).id).toBeNull();
    });

    it("produces a complete JSON-RPC 2.0 error response", () => {
      expect(mapToJsonRpcError(new Error("boom"), 1)).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: { code: INTERNAL_ERROR, message: "Internal error: boom", data: { kind: "internal" } },
      });
    });

    it("is deterministic for identical inputs", () => {
      const err = namedError("TimeoutError", "slow");
      expect(mapToJsonRpcError(err, 3)).toEqual(mapToJsonRpcError(err, 3));
    });
  });

  describe("timeouts", () => {
    it.each([
      ["TimeoutError name", namedError("TimeoutError", "operation timed out")],
      ["ETIMEDOUT code", Object.assign(new Error("connect failed"), { code: "ETIMEDOUT" })],
      ["HTTP 504", { status: 504, message: "gateway timeout" }],
      ["HTTP 408", { statusCode: 408, message: "request timeout" }],
    ])("maps %s to TIMEOUT_ERROR", (_label, err) => {
      const { error } = mapToJsonRpcError(err, 1);
      expect(error.code).toBe(TIMEOUT_ERROR);
      expect(error.data).toEqual({ kind: "timeout" });
      expect(error.message.startsWith("Request timed out: ")).toBe(true);
    });

    it("falls back to the label when the message is empty", () => {
      expect(mapToJsonRpcError(namedError("TimeoutError", "  ")).error.message).toBe(
        "Request timed out",
      );
    });
  });

  describe("rate limits", () => {
    it("maps HTTP 429 and RateLimitError", () => {
      expect(mapToJsonRpcError({ status: 429 }).error.code).toBe(RATE_LIMITED);
      expect(mapToJsonRpcError(namedError("RateLimitError", "slow down")).error).toEqual({
        code: RATE_LIMITED,
        message: "Rate limit exceeded: slow down",
        data: { kind: "rate_limited" },
      });
    });

    it("maps a denied TokenBucketLimiter decision with retryAfterMs", () => {
      const limiter = new TokenBucketLimiter({ capacity: 1, refillPerSecond: 2, clock: () => 0 });
      limiter.allow("k");
      const decision = limiter.allow("k");
      expect(mapToJsonRpcError(decision, "r").error).toEqual({
        code: RATE_LIMITED,
        message: "Rate limit exceeded",
        data: { kind: "rate_limited", retryAfterMs: 500 },
      });
    });

    it("omits non-finite or negative retryAfterMs and rounds fractions up", () => {
      const infinite = { allowed: false, remaining: 0, retryAfterMs: Number.POSITIVE_INFINITY };
      expect(mapToJsonRpcError(infinite).error.data).toEqual({ kind: "rate_limited" });
      expect(mapToJsonRpcError({ status: 429, retryAfterMs: -5 }).error.data).toEqual({
        kind: "rate_limited",
      });
      expect(mapToJsonRpcError({ status: 429, retryAfterMs: 1.2 }).error.data).toEqual({
        kind: "rate_limited",
        retryAfterMs: 2,
      });
    });

    it("maps a CallGuard rate-limit denial to RATE_LIMITED", () => {
      const guard = new CallGuard({ readOnly: true, maxCallsPerMinute: 0, maxPayloadBytes: 10 });
      const decision = guard.check({ toolName: "t", netuid: 1, payloadBytes: 1, timestampMs: 0 });
      const { error } = mapToJsonRpcError(decision);
      expect(error.code).toBe(RATE_LIMITED);
      expect(error.message).toBe("Rate limit exceeded: rate limit of 0 calls per minute exceeded");
    });
  });

  describe("guard denials", () => {
    it("maps a CallGuard policy denial to GUARD_DENIED with its reason", () => {
      const guard = new CallGuard({ readOnly: true, maxCallsPerMinute: 5, maxPayloadBytes: 10 });
      const decision = guard.check({
        toolName: "set_weights",
        netuid: 1,
        mutatesState: true,
        payloadBytes: 1,
        timestampMs: 0,
      });
      expect(mapToJsonRpcError(decision, 9)).toEqual({
        jsonrpc: "2.0",
        id: 9,
        error: {
          code: GUARD_DENIED,
          message:
            'Request denied by guard: tool "set_weights" mutates state but the guard is read-only',
          data: { kind: "guard_denied" },
        },
      });
    });

    it("maps GuardDeniedError", () => {
      expect(mapToJsonRpcError(namedError("GuardDeniedError", "netuid blocked")).error.code).toBe(
        GUARD_DENIED,
      );
    });

    it("uses the label for a denial without a reason", () => {
      expect(mapToJsonRpcError({ allowed: false }).error.message).toBe("Request denied by guard");
    });
  });

  describe("validation", () => {
    it.each(["ValidationError", "InvalidCursorError"])("maps %s to INVALID_PARAMS", (name) => {
      const { error } = mapToJsonRpcError(namedError(name, "netuid must be an integer"));
      expect(error).toEqual({
        code: VALIDATION_ERROR,
        message: "Invalid params: netuid must be an integer",
        data: { kind: "validation" },
      });
    });

    it("uses the canonical invalid params code", () => {
      expect(VALIDATION_ERROR).toBe(-32602);
    });
  });

  describe("upstream errors", () => {
    it("passes through a JSON-RPC error object's code and message", () => {
      expect(mapToJsonRpcError({ code: -32000, message: "header not found" }, 2).error).toEqual({
        code: -32000,
        message: "Upstream error: header not found",
        data: { kind: "upstream" },
      });
    });

    it("unwraps a full upstream JSON-RPC response", () => {
      const upstream = { jsonrpc: "2.0", id: 5, error: { code: -32601, message: "no such method" } };
      expect(mapToJsonRpcError(upstream, "mine").error).toEqual({
        code: -32601,
        message: "Upstream error: no such method",
        data: { kind: "upstream" },
      });
    });

    it("uses the label when the upstream message is missing", () => {
      expect(mapToJsonRpcError({ code: -32010 }).error.message).toBe("Upstream error");
    });

    it("maps upstream HTTP 5xx without a JSON-RPC code to UPSTREAM_ERROR", () => {
      expect(mapToJsonRpcError({ status: 502, message: "bad gateway" }).error).toEqual({
        code: UPSTREAM_ERROR,
        message: "Upstream error: bad gateway",
        data: { kind: "upstream" },
      });
    });

    it("ignores non-integer codes", () => {
      const err = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      expect(mapToJsonRpcError(err).error.code).toBe(INTERNAL_ERROR);
      expect(mapToJsonRpcError({ code: 1.5, message: "odd" }).error.code).toBe(INTERNAL_ERROR);
    });
  });

  describe("unknown values", () => {
    it.each([
      [undefined, "Internal error"],
      [null, "Internal error"],
      [42, "Internal error"],
      ["plain failure", "Internal error: plain failure"],
      [{}, "Internal error"],
      [{ status: 404, message: "not found" }, "Internal error: not found"],
    ])("maps %j to INTERNAL_ERROR", (err, message) => {
      expect(mapToJsonRpcError(err).error).toEqual({
        code: INTERNAL_ERROR,
        message,
        data: { kind: "internal" },
      });
    });
  });

  describe("secret stripping", () => {
    it("strips URL credentials from messages", () => {
      const err = namedError("TimeoutError", "calling wss://alice:hunter2@rpc.example.com/ws");
      const { message } = mapToJsonRpcError(err).error;
      expect(message).toBe("Request timed out: calling wss://[REDACTED]@rpc.example.com/ws");
      expect(message).not.toContain("hunter2");
      expect(message).not.toContain("alice");
    });

    it("strips secrets from upstream messages", () => {
      const upstream = { code: -32000, message: "denied for https://rpc.example.com/?api_key=hunter2" };
      const { message } = mapToJsonRpcError(upstream).error;
      expect(message).toBe("Upstream error: denied for https://rpc.example.com/?api_key=[REDACTED]");
    });

    it("strips secrets from guard reasons and thrown strings", () => {
      expect(mapToJsonRpcError({ allowed: false, reason: "bad token=hunter2" }).error.message).toBe(
        "Request denied by guard: bad token=[REDACTED]",
      );
      expect(mapToJsonRpcError("password: hunter2").error.message).toBe(
        "Internal error: password: [REDACTED]",
      );
    });
  });
});

describe("redactSecrets", () => {
  it.each([
    ["https://user:hunter2@host/path", "https://[REDACTED]@host/path"],
    ["https://token@host", "https://[REDACTED]@host"],
    ["Authorization header Bearer abc.def-ghi", "Authorization header Bearer [REDACTED]"],
    ["basic dXNlcjpwYXNz", "basic [REDACTED]"],
    ["?a=1&access_token=hunter2&b=2", "?a=1&access_token=[REDACTED]&b=2"],
    ['{"secret": "hunter2"}', '{"secret": "[REDACTED]"}'],
    ["API-KEY=hunter2", "API-KEY=[REDACTED]"],
  ])("redacts %s", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
  });

  it("leaves text without secrets unchanged", () => {
    const text = "upstream https://rpc.example.com:9944 returned 503; tokens remaining 0";
    expect(redactSecrets(text)).toBe(text);
  });

  it("does not treat email addresses as URL credentials", () => {
    expect(redactSecrets("contact ops@example.com")).toBe("contact ops@example.com");
  });
});
