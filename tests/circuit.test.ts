import { describe, expect, it } from "vitest";
import {
  RpcCircuitBreaker,
  type CircuitState,
  type RpcCircuitBreakerOptions,
} from "../src/circuit.js";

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

function breaker(
  overrides: Partial<RpcCircuitBreakerOptions> = {},
  clock?: () => number,
): RpcCircuitBreaker {
  return new RpcCircuitBreaker({
    failureThreshold: 3,
    openDurationMs: 1_000,
    clock,
    ...overrides,
  });
}

function fail(circuit: RpcCircuitBreaker, times: number): void {
  for (let i = 0; i < times; i += 1) {
    circuit.recordFailure();
  }
}

describe("RpcCircuitBreaker construction", () => {
  it("starts closed and allows calls", () => {
    const circuit = breaker({}, createClock().clock);

    expect(circuit.state()).toBe("closed");
    expect(circuit.canExecute()).toBe(true);
  });

  it("defaults the clock to Date.now", () => {
    const circuit = new RpcCircuitBreaker({ failureThreshold: 1, openDurationMs: 60_000 });

    circuit.recordFailure();

    expect(circuit.state()).toBe("open");
  });

  it("accepts a zero openDurationMs", () => {
    expect(() => breaker({ openDurationMs: 0 })).not.toThrow();
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid failureThreshold %s",
    (failureThreshold) => {
      expect(() => breaker({ failureThreshold })).toThrow(/failureThreshold/);
    },
  );

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid openDurationMs %s",
    (openDurationMs) => {
      expect(() => breaker({ openDurationMs })).toThrow(/openDurationMs/);
    },
  );

  it("rejects a non-function clock", () => {
    expect(() =>
      breaker({ clock: 42 as unknown as () => number }),
    ).toThrow(/clock/);
  });

  it("rejects non-object options", () => {
    expect(
      () => new RpcCircuitBreaker(null as unknown as RpcCircuitBreakerOptions),
    ).toThrow(/options/);
  });
});

describe("RpcCircuitBreaker closed state", () => {
  it("stays closed below the failure threshold", () => {
    const circuit = breaker({ failureThreshold: 3 }, createClock().clock);

    fail(circuit, 2);

    expect(circuit.state()).toBe("closed");
    expect(circuit.canExecute()).toBe(true);
  });

  it("opens exactly at the failure threshold", () => {
    const circuit = breaker({ failureThreshold: 3 }, createClock().clock);

    fail(circuit, 3);

    expect(circuit.state()).toBe("open");
    expect(circuit.canExecute()).toBe(false);
  });

  it("opens on the first failure when the threshold is one", () => {
    const circuit = breaker({ failureThreshold: 1 }, createClock().clock);

    circuit.recordFailure();

    expect(circuit.state()).toBe("open");
  });

  it("resets the consecutive failure count on success", () => {
    const circuit = breaker({ failureThreshold: 3 }, createClock().clock);

    fail(circuit, 2);
    circuit.recordSuccess();
    fail(circuit, 2);

    expect(circuit.state()).toBe("closed");

    circuit.recordFailure();
    expect(circuit.state()).toBe("open");
  });

  it("keeps closed on repeated successes", () => {
    const circuit = breaker({}, createClock().clock);

    circuit.recordSuccess();
    circuit.recordSuccess();

    expect(circuit.state()).toBe("closed");
    expect(circuit.canExecute()).toBe(true);
  });
});

describe("RpcCircuitBreaker open state", () => {
  it("rejects calls until the cool-down elapses", () => {
    const fake = createClock();
    const circuit = breaker({ failureThreshold: 1, openDurationMs: 1_000 }, fake.clock);

    circuit.recordFailure();
    fake.advance(999);

    expect(circuit.state()).toBe("open");
    expect(circuit.canExecute()).toBe(false);
  });

  it("moves to half_open exactly when the cool-down elapses", () => {
    const fake = createClock();
    const circuit = breaker({ failureThreshold: 1, openDurationMs: 1_000 }, fake.clock);

    circuit.recordFailure();
    fake.advance(1_000);

    expect(circuit.state()).toBe("half_open");
  });

  it("measures the cool-down from the tripping failure", () => {
    const fake = createClock(5_000);
    const circuit = breaker({ failureThreshold: 2, openDurationMs: 1_000 }, fake.clock);

    circuit.recordFailure();
    fake.advance(800);
    circuit.recordFailure();
    fake.advance(800);

    expect(circuit.state()).toBe("open");

    fake.advance(200);
    expect(circuit.state()).toBe("half_open");
  });

  it("does not extend the cool-down on failures recorded while open", () => {
    const fake = createClock();
    const circuit = breaker({ failureThreshold: 1, openDurationMs: 1_000 }, fake.clock);

    circuit.recordFailure();
    fake.advance(500);
    circuit.recordFailure();
    fake.advance(500);

    expect(circuit.state()).toBe("half_open");
  });

  it("ignores late successes recorded while open", () => {
    const fake = createClock();
    const circuit = breaker({ failureThreshold: 1, openDurationMs: 1_000 }, fake.clock);

    circuit.recordFailure();
    circuit.recordSuccess();

    expect(circuit.state()).toBe("open");
    expect(circuit.canExecute()).toBe(false);
  });

  it("goes straight to half_open with a zero cool-down", () => {
    const circuit = breaker({ failureThreshold: 1, openDurationMs: 0 }, createClock().clock);

    circuit.recordFailure();

    expect(circuit.state()).toBe("half_open");
  });

  it("stays open when the clock moves backwards", () => {
    const fake = createClock(10_000);
    const circuit = breaker({ failureThreshold: 1, openDurationMs: 1_000 }, fake.clock);

    circuit.recordFailure();
    fake.set(0);

    expect(circuit.state()).toBe("open");
    expect(circuit.canExecute()).toBe(false);
  });
});

describe("RpcCircuitBreaker half_open state", () => {
  function halfOpen(fake: FakeClock): RpcCircuitBreaker {
    const circuit = breaker({ failureThreshold: 2, openDurationMs: 1_000 }, fake.clock);
    fail(circuit, 2);
    fake.advance(1_000);
    return circuit;
  }

  it("admits a single probe call", () => {
    const circuit = halfOpen(createClock());

    expect(circuit.canExecute()).toBe(true);
    expect(circuit.canExecute()).toBe(false);
    expect(circuit.state()).toBe("half_open");
  });

  it("closes and resets the failure count when the probe succeeds", () => {
    const circuit = halfOpen(createClock());

    circuit.canExecute();
    circuit.recordSuccess();

    expect(circuit.state()).toBe("closed");
    expect(circuit.canExecute()).toBe(true);

    circuit.recordFailure();
    expect(circuit.state()).toBe("closed");
  });

  it("re-opens for a full cool-down when the probe fails", () => {
    const fake = createClock();
    const circuit = halfOpen(fake);

    circuit.canExecute();
    circuit.recordFailure();

    expect(circuit.state()).toBe("open");
    expect(circuit.canExecute()).toBe(false);

    fake.advance(999);
    expect(circuit.state()).toBe("open");

    fake.advance(1);
    expect(circuit.state()).toBe("half_open");
    expect(circuit.canExecute()).toBe(true);
  });

  it("re-opens on a single failure regardless of the threshold", () => {
    const circuit = halfOpen(createClock());

    circuit.recordFailure();

    expect(circuit.state()).toBe("open");
  });
});

describe("RpcCircuitBreaker determinism", () => {
  it("produces identical transitions for identical call sequences", () => {
    type Step = { advanceMs: number; action: "fail" | "succeed" | "check" };
    const script: Step[] = [
      { advanceMs: 0, action: "fail" },
      { advanceMs: 10, action: "fail" },
      { advanceMs: 10, action: "check" },
      { advanceMs: 500, action: "check" },
      { advanceMs: 500, action: "check" },
      { advanceMs: 0, action: "check" },
      { advanceMs: 5, action: "fail" },
      { advanceMs: 1_000, action: "check" },
      { advanceMs: 1, action: "succeed" },
      { advanceMs: 1, action: "check" },
    ];

    const run = (): Array<[boolean | undefined, CircuitState]> => {
      const fake = createClock();
      const circuit = breaker({ failureThreshold: 2, openDurationMs: 1_000 }, fake.clock);
      return script.map(({ advanceMs, action }) => {
        fake.advance(advanceMs);
        let allowed: boolean | undefined;
        if (action === "fail") circuit.recordFailure();
        else if (action === "succeed") circuit.recordSuccess();
        else allowed = circuit.canExecute();
        return [allowed, circuit.state()];
      });
    };

    const first = run();
    expect(first).toEqual(run());
    expect(first).toEqual([
      [undefined, "closed"],
      [undefined, "open"],
      [false, "open"],
      [false, "open"],
      [true, "half_open"],
      [false, "half_open"],
      [undefined, "open"],
      [true, "half_open"],
      [undefined, "closed"],
      [true, "closed"],
    ]);
  });
});
