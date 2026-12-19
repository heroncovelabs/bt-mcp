import { describe, expect, it } from "vitest";
import { CallGuard, type ToolCallRequest } from "../src/guard.js";
import {
  classifyRejection,
  RateLimitTelemetry,
  REJECTION_CATEGORIES,
} from "../src/rate_limit_telemetry.js";

function request(overrides: Partial<ToolCallRequest> = {}): ToolCallRequest {
  return { toolName: "subnet_info", netuid: 1, payloadBytes: 10, timestampMs: 0, ...overrides };
}

describe("classifyRejection", () => {
  it("maps every CallGuard rejection reason to its category", () => {
    const guard = new CallGuard({
      readOnly: true,
      maxCallsPerMinute: 1,
      maxPayloadBytes: 100,
      allowedNetuids: [1],
    });
    expect(classifyRejection(guard.check(request({ mutatesState: true })).reason)).toBe(
      "read-only",
    );
    expect(classifyRejection(guard.check(request({ netuid: 7 })).reason)).toBe("netuid");
    expect(classifyRejection(guard.check(request({ payloadBytes: 101 })).reason)).toBe("payload");
    expect(guard.check(request()).allowed).toBe(true);
    expect(classifyRejection(guard.check(request()).reason)).toBe("rate-limit");
  });

  it("falls back to other for missing or unknown reasons", () => {
    expect(classifyRejection(undefined)).toBe("other");
    expect(classifyRejection("")).toBe("other");
    expect(classifyRejection("something odd happened")).toBe("other");
  });
});

describe("RateLimitTelemetry", () => {
  it("starts empty", () => {
    const telemetry = new RateLimitTelemetry();
    expect(telemetry.snapshot()).toEqual({
      totalCalls: 0,
      totalRejections: 0,
      totalCacheHits: 0,
      totalCacheMisses: 0,
      cacheHitRate: null,
      tools: [],
    });
    expect(telemetry.renderDoctorReport()).toBe(
      "rate-limit telemetry:\n" +
        "  calls: 0, rejections: 0, cache hit rate: n/a\n" +
        "  no tool activity recorded\n",
    );
  });

  it("tracks per-tool calls, rejections and cache lookups", () => {
    const telemetry = new RateLimitTelemetry();
    telemetry.recordCall("subnet_info");
    telemetry.recordCall("subnet_info");
    telemetry.recordCall("neuron_info");
    telemetry.recordRejection("subnet_info", "rate limit of 2 calls per minute exceeded");
    telemetry.recordCacheLookup("subnet_info", true);
    telemetry.recordCacheLookup("subnet_info", true);
    telemetry.recordCacheLookup("subnet_info", true);
    telemetry.recordCacheLookup("subnet_info", false);
    telemetry.recordCacheLookup("neuron_info", false);

    const snap = telemetry.snapshot();
    expect(snap.totalCalls).toBe(3);
    expect(snap.totalRejections).toBe(1);
    expect(snap.totalCacheHits).toBe(3);
    expect(snap.totalCacheMisses).toBe(2);
    expect(snap.cacheHitRate).toBeCloseTo(0.6);
    expect(snap.tools.map((t) => t.toolName)).toEqual(["neuron_info", "subnet_info"]);
    expect(snap.tools[1]).toEqual({
      toolName: "subnet_info",
      calls: 2,
      rejections: 1,
      rejectionsByCategory: { "read-only": 0, netuid: 0, payload: 0, "rate-limit": 1, other: 0 },
      cacheHits: 3,
      cacheMisses: 1,
      cacheHitRate: 0.75,
    });
    expect(snap.tools[0]?.cacheHitRate).toBe(0);
  });

  it("reports a null hit rate for tools without cache lookups", () => {
    const telemetry = new RateLimitTelemetry();
    telemetry.recordCall("a");
    expect(telemetry.snapshot().tools[0]?.cacheHitRate).toBeNull();
    expect(telemetry.snapshot().cacheHitRate).toBeNull();
  });

  it("records CallGuard decisions end to end", () => {
    const guard = new CallGuard({ readOnly: true, maxCallsPerMinute: 2, maxPayloadBytes: 50 });
    const telemetry = new RateLimitTelemetry();
    const requests = [
      request({ timestampMs: 0 }),
      request({ timestampMs: 1 }),
      request({ timestampMs: 2 }),
      request({ toolName: "set_weights", mutatesState: true, timestampMs: 3 }),
      request({ payloadBytes: 51, timestampMs: 4 }),
      request({ timestampMs: 60_000 }),
    ];
    for (const req of requests) {
      telemetry.recordDecision(req.toolName, guard.check(req));
    }

    const snap = telemetry.snapshot();
    expect(snap.totalCalls).toBe(3);
    expect(snap.totalRejections).toBe(3);
    expect(snap.tools).toEqual([
      expect.objectContaining({
        toolName: "set_weights",
        calls: 0,
        rejections: 1,
        rejectionsByCategory: { "read-only": 1, netuid: 0, payload: 0, "rate-limit": 0, other: 0 },
      }),
      expect.objectContaining({
        toolName: "subnet_info",
        calls: 3,
        rejections: 2,
        rejectionsByCategory: { "read-only": 0, netuid: 0, payload: 1, "rate-limit": 1, other: 0 },
      }),
    ]);
  });

  it("counts a rejection without a reason as other", () => {
    const telemetry = new RateLimitTelemetry();
    telemetry.recordDecision("a", { allowed: false });
    telemetry.recordRejection("a");
    expect(telemetry.snapshot().tools[0]?.rejectionsByCategory.other).toBe(2);
  });

  it("never retains or renders raw rejection reasons", () => {
    const secret = "hunter2";
    const telemetry = new RateLimitTelemetry();
    telemetry.recordRejection("subnet_info", `upstream said password=${secret}`);
    telemetry.recordRejection("subnet_info", `Bearer ${secret}`);

    const snap = telemetry.snapshot();
    expect(snap.tools[0]?.rejectionsByCategory.other).toBe(2);
    expect(JSON.stringify(snap)).not.toContain(secret);
    expect(telemetry.renderDoctorReport()).not.toContain(secret);
  });

  it("renders a deterministic doctor report", () => {
    const telemetry = new RateLimitTelemetry();
    telemetry.recordCall("zeta");
    telemetry.recordCacheLookup("zeta", true);
    telemetry.recordCacheLookup("zeta", false);
    telemetry.recordCacheLookup("zeta", false);
    telemetry.recordRejection("alpha", "netuid 9 is not in the allowed netuids");
    telemetry.recordRejection("alpha", "rate limit of 1 calls per minute exceeded");
    telemetry.recordRejection("alpha", "rate limit of 1 calls per minute exceeded");

    expect(telemetry.renderDoctorReport()).toBe(
      "rate-limit telemetry:\n" +
        "  calls: 1, rejections: 3, cache hit rate: 33.3%\n" +
        "  alpha: calls=0 rejections=3 (netuid=1, rate-limit=2) cache=0/0 (n/a)\n" +
        "  zeta: calls=1 rejections=0 cache=1/3 (33.3%)\n",
    );
  });

  it("returns detached snapshots", () => {
    const telemetry = new RateLimitTelemetry();
    telemetry.recordRejection("a", "rate limit of 1 calls per minute exceeded");
    const snap = telemetry.snapshot();
    const tool = snap.tools[0];
    if (tool === undefined) throw new Error("expected a tool");
    tool.rejectionsByCategory["rate-limit"] = 99;
    tool.calls = 99;
    expect(telemetry.snapshot().tools[0]?.rejectionsByCategory["rate-limit"]).toBe(1);
    expect(telemetry.snapshot().tools[0]?.calls).toBe(0);
  });

  it("reset forgets everything", () => {
    const telemetry = new RateLimitTelemetry();
    telemetry.recordCall("a");
    telemetry.recordCacheLookup("a", true);
    telemetry.recordRejection("a");
    telemetry.reset();
    expect(telemetry.snapshot().tools).toEqual([]);
    expect(telemetry.snapshot().totalCalls).toBe(0);
  });

  it("rejects invalid tool names and hit flags", () => {
    const telemetry = new RateLimitTelemetry();
    expect(() => telemetry.recordCall("")).toThrow(TypeError);
    expect(() => telemetry.recordRejection(undefined as unknown as string)).toThrow(TypeError);
    expect(() => telemetry.recordCacheLookup("a", "yes" as unknown as boolean)).toThrow(TypeError);
    expect(telemetry.snapshot().tools).toEqual([]);
  });

  it("lists every rejection category once", () => {
    expect(new Set(REJECTION_CATEGORIES).size).toBe(REJECTION_CATEGORIES.length);
    expect([...REJECTION_CATEGORIES]).toEqual(["read-only", "netuid", "payload", "rate-limit", "other"]);
  });
});
