import { describe, expect, it } from "vitest";
import {
  CallGuard,
  type GuardDecision,
  type GuardPolicy,
  type ToolCallRequest,
} from "../src/guard.js";

function policy(overrides: Partial<GuardPolicy> = {}): GuardPolicy {
  return {
    readOnly: true,
    maxCallsPerMinute: 3,
    maxPayloadBytes: 1024,
    ...overrides,
  };
}

function request(overrides: Partial<ToolCallRequest> = {}): ToolCallRequest {
  return {
    toolName: "sn1_status",
    netuid: 1,
    payloadBytes: 100,
    timestampMs: 0,
    ...overrides,
  };
}

describe("CallGuard read-only enforcement", () => {
  it("rejects mutating calls when readOnly is true", () => {
    const guard = new CallGuard(policy({ readOnly: true }));

    const decision = guard.check(request({ toolName: "sn1_transfer", mutatesState: true }));

    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/read-only/);
    expect(decision.reason).toContain("sn1_transfer");
  });

  it("allows non-mutating calls when readOnly is true, including omitted mutatesState", () => {
    const guard = new CallGuard(policy({ readOnly: true }));

    expect(guard.check(request({ mutatesState: false })).allowed).toBe(true);
    expect(guard.check(request()).allowed).toBe(true);
  });

  it("allows mutating calls when readOnly is false", () => {
    const guard = new CallGuard(policy({ readOnly: false }));

    expect(guard.check(request({ mutatesState: true }))).toEqual({
      allowed: true,
      remainingCalls: 2,
    });
  });
});

describe("CallGuard netuid allow-list", () => {
  it("allows every netuid when allowedNetuids is omitted", () => {
    const guard = new CallGuard(policy({ maxCallsPerMinute: 10 }));

    for (const netuid of [0, 1, 76, 1000]) {
      expect(guard.check(request({ netuid })).allowed).toBe(true);
    }
  });

  it("allows listed netuids and rejects others", () => {
    const guard = new CallGuard(policy({ allowedNetuids: [0, 76] }));

    expect(guard.check(request({ netuid: 0 })).allowed).toBe(true);
    expect(guard.check(request({ netuid: 76 })).allowed).toBe(true);

    const rejected = guard.check(request({ netuid: 75 }));
    expect(rejected.allowed).toBe(false);
    expect(rejected.reason).toMatch(/netuid 75/);
  });

  it("rejects every netuid when allowedNetuids is empty", () => {
    const guard = new CallGuard(policy({ allowedNetuids: [] }));

    expect(guard.check(request({ netuid: 0 })).allowed).toBe(false);
    expect(guard.check(request({ netuid: 1 })).allowed).toBe(false);
  });

  it("is unaffected by later mutation of the policy's allowedNetuids array", () => {
    const allowedNetuids = [1];
    const guard = new CallGuard(policy({ allowedNetuids }));
    allowedNetuids.push(2);

    expect(guard.check(request({ netuid: 2 })).allowed).toBe(false);
  });
});

describe("CallGuard payload budget", () => {
  it("allows payloads up to and including maxPayloadBytes", () => {
    const guard = new CallGuard(policy({ maxPayloadBytes: 1024 }));

    expect(guard.check(request({ payloadBytes: 0 })).allowed).toBe(true);
    expect(guard.check(request({ payloadBytes: 1024 })).allowed).toBe(true);
  });

  it("rejects payloads larger than maxPayloadBytes", () => {
    const guard = new CallGuard(policy({ maxPayloadBytes: 1024 }));

    const decision = guard.check(request({ payloadBytes: 1025 }));

    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/1025 bytes exceeds the limit of 1024/);
  });

  it("rejects any non-empty payload when maxPayloadBytes is 0", () => {
    const guard = new CallGuard(policy({ maxPayloadBytes: 0 }));

    expect(guard.check(request({ payloadBytes: 0 })).allowed).toBe(true);
    expect(guard.check(request({ payloadBytes: 1 })).allowed).toBe(false);
  });
});

describe("CallGuard sliding-window rate limit", () => {
  it("counts down remainingCalls and rejects once the budget is spent", () => {
    const guard = new CallGuard(policy({ maxCallsPerMinute: 3 }));

    const decisions: GuardDecision[] = [0, 10, 20, 30].map((timestampMs) =>
      guard.check(request({ timestampMs })),
    );

    expect(decisions).toEqual([
      { allowed: true, remainingCalls: 2 },
      { allowed: true, remainingCalls: 1 },
      { allowed: true, remainingCalls: 0 },
      {
        allowed: false,
        reason: "rate limit of 3 calls per minute exceeded",
        remainingCalls: 0,
      },
    ]);
  });

  it("frees a slot exactly 60_000ms after the oldest call", () => {
    const guard = new CallGuard(policy({ maxCallsPerMinute: 2 }));
    guard.check(request({ timestampMs: 1_000 }));
    guard.check(request({ timestampMs: 2_000 }));

    expect(guard.check(request({ timestampMs: 60_999 })).allowed).toBe(false);
    expect(guard.check(request({ timestampMs: 61_000 }))).toEqual({
      allowed: true,
      remainingCalls: 0,
    });
    expect(guard.check(request({ timestampMs: 61_999 })).allowed).toBe(false);
    expect(guard.check(request({ timestampMs: 62_000 })).allowed).toBe(true);
  });

  it("rolls the whole window over after a long gap", () => {
    const guard = new CallGuard(policy({ maxCallsPerMinute: 2 }));
    guard.check(request({ timestampMs: 0 }));
    guard.check(request({ timestampMs: 1 }));

    expect(guard.check(request({ timestampMs: 10 * 60_000 }))).toEqual({
      allowed: true,
      remainingCalls: 1,
    });
  });

  it("does not count rejected calls toward the rate limit", () => {
    const guard = new CallGuard(
      policy({ maxCallsPerMinute: 1, maxPayloadBytes: 10, allowedNetuids: [1] }),
    );

    expect(guard.check(request({ mutatesState: true })).allowed).toBe(false);
    expect(guard.check(request({ netuid: 2 })).allowed).toBe(false);
    expect(guard.check(request({ payloadBytes: 11 })).allowed).toBe(false);
    expect(guard.check(request({ payloadBytes: 10 })).allowed).toBe(true);
    expect(guard.check(request({ payloadBytes: 10, timestampMs: 1 })).allowed).toBe(false);
  });

  it("rejects every call when maxCallsPerMinute is 0", () => {
    const guard = new CallGuard(policy({ maxCallsPerMinute: 0 }));

    expect(guard.check(request())).toEqual({
      allowed: false,
      reason: "rate limit of 0 calls per minute exceeded",
      remainingCalls: 0,
    });
  });

  it("is deterministic for identical request sequences", () => {
    const sequence = [0, 100, 200, 60_050, 60_150, 120_000].map((timestampMs) =>
      request({ timestampMs }),
    );
    const run = (): GuardDecision[] => {
      const guard = new CallGuard(policy({ maxCallsPerMinute: 2 }));
      return sequence.map((req) => guard.check(req));
    };

    expect(run()).toEqual(run());
  });
});

describe("CallGuard reset", () => {
  it("restores the full rate-limit budget", () => {
    const guard = new CallGuard(policy({ maxCallsPerMinute: 2 }));
    guard.check(request({ timestampMs: 0 }));
    guard.check(request({ timestampMs: 1 }));
    expect(guard.check(request({ timestampMs: 2 })).allowed).toBe(false);

    guard.reset();

    expect(guard.check(request({ timestampMs: 3 }))).toEqual({
      allowed: true,
      remainingCalls: 1,
    });
  });

  it("keeps the policy rules in force", () => {
    const guard = new CallGuard(policy({ allowedNetuids: [1] }));
    guard.reset();

    expect(guard.check(request({ netuid: 2 })).allowed).toBe(false);
    expect(guard.check(request({ mutatesState: true })).allowed).toBe(false);
  });
});

describe("CallGuard policy validation", () => {
  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid maxCallsPerMinute %s",
    (maxCallsPerMinute) => {
      expect(() => new CallGuard(policy({ maxCallsPerMinute }))).toThrow(
        /maxCallsPerMinute/,
      );
    },
  );

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid maxPayloadBytes %s",
    (maxPayloadBytes) => {
      expect(() => new CallGuard(policy({ maxPayloadBytes }))).toThrow(/maxPayloadBytes/);
    },
  );
});
