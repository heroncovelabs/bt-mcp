import { describe, expect, it } from "vitest";
import {
  ReadOnlyEndpointPool,
  type ReadOnlyEndpointPoolOptions,
} from "../src/endpoint_pool.js";

const PRIMARY = "wss://entrypoint-finney.opentensor.ai:443";
const SECONDARY = "https://finney-backup.example.org/rpc";
const TERTIARY = "wss://finney-archive.example.net";

interface FakeClock {
  clock: () => number;
  advance: (ms: number) => void;
  set: (ms: number) => void;
}

function createClock(startMs = 0): FakeClock {
  let nowMs = startMs;
  return {
    clock: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
    set: (ms: number) => {
      nowMs = ms;
    },
  };
}

function pool(
  overrides: Partial<ReadOnlyEndpointPoolOptions> = {},
  clock: () => number = createClock().clock,
): ReadOnlyEndpointPool {
  return new ReadOnlyEndpointPool({
    endpoints: [PRIMARY, SECONDARY, TERTIARY],
    failureThreshold: 2,
    cooldownMs: 1_000,
    clock,
    ...overrides,
  });
}

function fail(target: ReadOnlyEndpointPool, endpoint: string, times: number): void {
  for (let i = 0; i < times; i += 1) {
    target.recordFailure(endpoint);
  }
}

describe("ReadOnlyEndpointPool construction", () => {
  it("starts with every endpoint healthy in configured order", () => {
    expect(pool().status()).toEqual([
      { endpoint: PRIMARY, healthy: true, consecutiveFailures: 0, quarantinedUntilMs: null },
      { endpoint: SECONDARY, healthy: true, consecutiveFailures: 0, quarantinedUntilMs: null },
      { endpoint: TERTIARY, healthy: true, consecutiveFailures: 0, quarantinedUntilMs: null },
    ]);
  });

  it("defaults the clock to Date.now", () => {
    const target = new ReadOnlyEndpointPool({
      endpoints: [PRIMARY, SECONDARY],
      failureThreshold: 1,
      cooldownMs: 60_000,
    });

    target.recordFailure(PRIMARY);

    expect(target.select()).toBe(SECONDARY);
  });

  it("accepts a single endpoint and a zero cooldown", () => {
    expect(() => pool({ endpoints: [PRIMARY], cooldownMs: 0 })).not.toThrow();
  });

  it("does not alias the caller's endpoint array", () => {
    const endpoints = [PRIMARY, SECONDARY];
    const target = pool({ endpoints });

    endpoints.reverse();

    expect(target.select()).toBe(PRIMARY);
  });

  it.each([
    "http://finney.example.org",
    "ws://finney.example.org",
    "ftp://finney.example.org",
    "file:///etc/hosts",
    "javascript:alert(1)",
  ])("rejects non-https/wss endpoint %s", (endpoint) => {
    expect(() => pool({ endpoints: [endpoint] })).toThrow(/https: or wss:/);
  });

  it.each(["", "not a url", "wss//missing-colon", "/relative/path"])(
    "rejects malformed endpoint %j",
    (endpoint) => {
      expect(() => pool({ endpoints: [endpoint] })).toThrow(/not a valid URL/);
    },
  );

  it.each(["https://user@finney.example.org", "wss://user:hunter2@finney.example.org"])(
    "rejects endpoint with embedded credentials %s",
    (endpoint) => {
      expect(() => pool({ endpoints: [endpoint] })).toThrow(/credentials/);
    },
  );

  it("rejects a non-string endpoint", () => {
    expect(() => pool({ endpoints: [42 as unknown as string] })).toThrow(/must be a string/);
  });

  it("rejects a bad endpoint even after valid ones", () => {
    expect(() => pool({ endpoints: [PRIMARY, "http://insecure.example.org"] })).toThrow(
      /https: or wss:/,
    );
  });

  it("rejects duplicate endpoints", () => {
    expect(() => pool({ endpoints: [PRIMARY, SECONDARY, PRIMARY] })).toThrow(/duplicate/);
  });

  it("rejects an empty endpoint list", () => {
    expect(() => pool({ endpoints: [] })).toThrow(/non-empty/);
  });

  it("rejects a non-array endpoint list", () => {
    expect(() => pool({ endpoints: PRIMARY as unknown as string[] })).toThrow(/non-empty/);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid failureThreshold %s",
    (failureThreshold) => {
      expect(() => pool({ failureThreshold })).toThrow(/failureThreshold/);
    },
  );

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid cooldownMs %s",
    (cooldownMs) => {
      expect(() => pool({ cooldownMs })).toThrow(/cooldownMs/);
    },
  );

  it("rejects a non-function clock", () => {
    expect(() => pool({ clock: 42 as unknown as () => number })).toThrow(/clock/);
  });

  it("rejects non-object options", () => {
    expect(
      () => new ReadOnlyEndpointPool(null as unknown as ReadOnlyEndpointPoolOptions),
    ).toThrow(/options/);
  });
});

describe("ReadOnlyEndpointPool selection", () => {
  it("prefers the first endpoint while it is healthy", () => {
    const target = pool();

    expect(target.select()).toBe(PRIMARY);
    expect(target.select()).toBe(PRIMARY);
  });

  it("keeps an endpoint selectable below the failure threshold", () => {
    const target = pool({ failureThreshold: 3 });

    fail(target, PRIMARY, 2);

    expect(target.select()).toBe(PRIMARY);
    expect(target.status()[0]).toMatchObject({ healthy: true, consecutiveFailures: 2 });
  });

  it("fails over to the next endpoint in order once quarantined", () => {
    const target = pool();

    fail(target, PRIMARY, 2);
    expect(target.select()).toBe(SECONDARY);

    fail(target, SECONDARY, 2);
    expect(target.select()).toBe(TERTIARY);
  });

  it("skips a quarantined middle endpoint", () => {
    const target = pool();

    fail(target, SECONDARY, 2);

    expect(target.select()).toBe(PRIMARY);
    fail(target, PRIMARY, 2);
    expect(target.select()).toBe(TERTIARY);
  });

  it("returns null when every endpoint is quarantined", () => {
    const target = pool({ failureThreshold: 1 });

    target.recordFailure(PRIMARY);
    target.recordFailure(SECONDARY);
    target.recordFailure(TERTIARY);

    expect(target.select()).toBeNull();
  });

  it("throws when recording outcomes for an unknown endpoint", () => {
    const target = pool();

    expect(() => target.recordFailure("wss://unknown.example.org")).toThrow(/unknown endpoint/);
    expect(() => target.recordSuccess("wss://unknown.example.org")).toThrow(/unknown endpoint/);
  });
});

describe("ReadOnlyEndpointPool health tracking", () => {
  it("resets consecutive failures on success", () => {
    const target = pool({ failureThreshold: 3 });

    fail(target, PRIMARY, 2);
    target.recordSuccess(PRIMARY);
    fail(target, PRIMARY, 2);

    expect(target.select()).toBe(PRIMARY);

    target.recordFailure(PRIMARY);
    expect(target.select()).toBe(SECONDARY);
  });

  it("tracks failures per endpoint independently", () => {
    const target = pool();

    target.recordFailure(PRIMARY);
    target.recordFailure(SECONDARY);

    expect(target.select()).toBe(PRIMARY);
    expect(target.status().map((s) => s.consecutiveFailures)).toEqual([1, 1, 0]);
  });

  it("reports quarantine details in the status snapshot", () => {
    const fake = createClock(5_000);
    const target = pool({}, fake.clock);

    fail(target, SECONDARY, 2);

    expect(target.status()[1]).toEqual({
      endpoint: SECONDARY,
      healthy: false,
      consecutiveFailures: 0,
      quarantinedUntilMs: 6_000,
    });
  });

  it("returns independent status snapshots", () => {
    const target = pool();
    const before = target.status();

    fail(target, PRIMARY, 2);

    expect(before[0]?.healthy).toBe(true);
    expect(target.status()[0]?.healthy).toBe(false);
  });
});

describe("ReadOnlyEndpointPool cooldown quarantine", () => {
  it("holds the quarantine until the cooldown elapses", () => {
    const fake = createClock();
    const target = pool({}, fake.clock);

    fail(target, PRIMARY, 2);
    fake.advance(999);

    expect(target.select()).toBe(SECONDARY);
  });

  it("restores the endpoint exactly when the cooldown elapses", () => {
    const fake = createClock();
    const target = pool({}, fake.clock);

    fail(target, PRIMARY, 2);
    fake.advance(1_000);

    expect(target.select()).toBe(PRIMARY);
    expect(target.status()[0]).toEqual({
      endpoint: PRIMARY,
      healthy: true,
      consecutiveFailures: 0,
      quarantinedUntilMs: null,
    });
  });

  it("measures the cooldown from the quarantining failure", () => {
    const fake = createClock();
    const target = pool({}, fake.clock);

    target.recordFailure(PRIMARY);
    fake.advance(800);
    target.recordFailure(PRIMARY);
    fake.advance(800);

    expect(target.select()).toBe(SECONDARY);

    fake.advance(200);
    expect(target.select()).toBe(PRIMARY);
  });

  it("does not extend the cooldown on failures recorded while quarantined", () => {
    const fake = createClock();
    const target = pool({ failureThreshold: 1 }, fake.clock);

    target.recordFailure(PRIMARY);
    fake.advance(500);
    target.recordFailure(PRIMARY);
    fake.advance(500);

    expect(target.select()).toBe(PRIMARY);
    expect(target.status()[0]?.consecutiveFailures).toBe(0);
  });

  it("ignores late successes recorded while quarantined", () => {
    const fake = createClock();
    const target = pool({}, fake.clock);

    fail(target, PRIMARY, 2);
    target.recordSuccess(PRIMARY);

    expect(target.select()).toBe(SECONDARY);
  });

  it("requires a full threshold of new failures after the cooldown", () => {
    const fake = createClock();
    const target = pool({}, fake.clock);

    fail(target, PRIMARY, 2);
    fake.advance(1_000);
    target.recordFailure(PRIMARY);

    expect(target.select()).toBe(PRIMARY);

    target.recordFailure(PRIMARY);
    expect(target.select()).toBe(SECONDARY);
  });

  it("never quarantines with a zero cooldown", () => {
    const target = pool({ failureThreshold: 1, cooldownMs: 0 });

    target.recordFailure(PRIMARY);

    expect(target.select()).toBe(PRIMARY);
  });

  it("recovers from total quarantine in configured order", () => {
    const fake = createClock();
    const target = pool({ failureThreshold: 1 }, fake.clock);

    target.recordFailure(TERTIARY);
    fake.advance(100);
    target.recordFailure(SECONDARY);
    fake.advance(100);
    target.recordFailure(PRIMARY);

    expect(target.select()).toBeNull();

    fake.advance(800);
    expect(target.select()).toBe(TERTIARY);

    fake.advance(100);
    expect(target.select()).toBe(SECONDARY);

    fake.advance(100);
    expect(target.select()).toBe(PRIMARY);
  });

  it("stays quarantined when the clock moves backwards", () => {
    const fake = createClock(10_000);
    const target = pool({}, fake.clock);

    fail(target, PRIMARY, 2);
    fake.set(0);

    expect(target.select()).toBe(SECONDARY);
  });
});

describe("ReadOnlyEndpointPool determinism", () => {
  it("produces identical selections for identical call sequences", () => {
    type Step = {
      advanceMs: number;
      action: "fail" | "succeed" | "select";
      endpoint?: string;
    };
    const script: Step[] = [
      { advanceMs: 0, action: "select" },
      { advanceMs: 0, action: "fail", endpoint: PRIMARY },
      { advanceMs: 10, action: "fail", endpoint: PRIMARY },
      { advanceMs: 0, action: "select" },
      { advanceMs: 100, action: "fail", endpoint: SECONDARY },
      { advanceMs: 0, action: "succeed", endpoint: SECONDARY },
      { advanceMs: 0, action: "fail", endpoint: SECONDARY },
      { advanceMs: 0, action: "select" },
      { advanceMs: 900, action: "select" },
      { advanceMs: 0, action: "fail", endpoint: PRIMARY },
      { advanceMs: 0, action: "fail", endpoint: PRIMARY },
      { advanceMs: 0, action: "select" },
    ];

    const run = (): Array<string | null | undefined> => {
      const fake = createClock();
      const target = pool({}, fake.clock);
      return script.map(({ advanceMs, action, endpoint = "" }) => {
        fake.advance(advanceMs);
        if (action === "fail") target.recordFailure(endpoint);
        else if (action === "succeed") target.recordSuccess(endpoint);
        else return target.select();
        return undefined;
      });
    };

    const first = run();
    expect(first).toEqual(run());
    expect(first.filter((value) => value !== undefined)).toEqual([
      PRIMARY,
      SECONDARY,
      SECONDARY,
      PRIMARY,
      SECONDARY,
    ]);
  });
});
