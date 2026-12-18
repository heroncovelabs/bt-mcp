import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_BYTES, enforceResponseSizeLimit } from "../src/response_size.js";

const encoder = new TextEncoder();

function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}

describe("enforceResponseSizeLimit small payloads", () => {
  it("returns a small object by reference with its exact byte length", () => {
    const payload = { netuid: 7, name: "alpha", active: true };
    const result = enforceResponseSizeLimit(payload);

    expect(result.data).toBe(payload);
    expect(result.truncated).toBe(false);
    expect(result.byteLength).toBe(jsonBytes(payload));
  });

  it("returns a small array by reference with its exact byte length", () => {
    const payload = [1, "two", false, null, { three: 3 }];
    const result = enforceResponseSizeLimit(payload);

    expect(result.data).toBe(payload);
    expect(result.truncated).toBe(false);
    expect(result.byteLength).toBe(jsonBytes(payload));
  });

  it("returns small primitives unchanged with their exact byte lengths", () => {
    const primitives: unknown[] = ["hello", 42.5, true, null];

    for (const payload of primitives) {
      const result = enforceResponseSizeLimit(payload);
      expect(result.data).toBe(payload);
      expect(result.truncated).toBe(false);
      expect(result.byteLength).toBe(jsonBytes(payload));
    }
  });
});

describe("enforceResponseSizeLimit exact boundary", () => {
  const maxBytes = 64;
  const overhead = jsonBytes({ text: "" });

  it("does not truncate a payload whose JSON is exactly maxBytes", () => {
    const payload = { text: "x".repeat(maxBytes - overhead) };
    expect(jsonBytes(payload)).toBe(maxBytes);

    const result = enforceResponseSizeLimit(payload, { maxBytes });

    expect(result.data).toBe(payload);
    expect(result.truncated).toBe(false);
    expect(result.byteLength).toBe(maxBytes);
  });

  it("truncates a payload whose JSON is one byte over maxBytes", () => {
    const payload = { text: "x".repeat(maxBytes - overhead + 1) };
    expect(jsonBytes(payload)).toBe(maxBytes + 1);

    const result = enforceResponseSizeLimit(payload, { maxBytes });

    expect(result.truncated).toBe(true);
    expect(result.byteLength).toBeLessThanOrEqual(maxBytes);
    expect(result.byteLength).toBe(jsonBytes(result.data));
  });
});

describe("enforceResponseSizeLimit default maxBytes", () => {
  it("exposes a 65536-byte default", () => {
    expect(DEFAULT_MAX_BYTES).toBe(65536);
  });

  it("applies the default when options are omitted", () => {
    const exact = {
      text: "x".repeat(DEFAULT_MAX_BYTES - jsonBytes({ text: "" })),
    };
    expect(jsonBytes(exact)).toBe(DEFAULT_MAX_BYTES);

    const atLimit = enforceResponseSizeLimit(exact);
    expect(atLimit.data).toBe(exact);
    expect(atLimit.truncated).toBe(false);
    expect(atLimit.byteLength).toBe(DEFAULT_MAX_BYTES);

    const oversized = { text: "x".repeat(DEFAULT_MAX_BYTES) };
    const result = enforceResponseSizeLimit(oversized);
    expect(result.truncated).toBe(true);
    expect(result.byteLength).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(result.byteLength).toBe(jsonBytes(result.data));
  });

  it("treats an explicit undefined maxBytes as the default", () => {
    const payload = { text: "y".repeat(DEFAULT_MAX_BYTES + 100) };

    expect(enforceResponseSizeLimit(payload, { maxBytes: undefined })).toEqual(
      enforceResponseSizeLimit(payload),
    );
  });
});

describe("enforceResponseSizeLimit custom maxBytes", () => {
  it("uses the provided budget", () => {
    const payload = { text: "abcdefghijklmnopqrstuvwxyz" };
    const fullBytes = jsonBytes(payload);

    const roomy = enforceResponseSizeLimit(payload, { maxBytes: fullBytes + 1 });
    expect(roomy.data).toBe(payload);
    expect(roomy.truncated).toBe(false);
    expect(roomy.byteLength).toBe(fullBytes);

    const tight = enforceResponseSizeLimit(payload, { maxBytes: 20 });
    expect(tight.truncated).toBe(true);
    expect(tight.byteLength).toBeLessThanOrEqual(20);
    expect(tight.byteLength).toBe(jsonBytes(tight.data));
  });
});

describe("enforceResponseSizeLimit UTF-8 byte counting", () => {
  it("counts bytes rather than UTF-16 code units for multi-byte text", () => {
    const cases: Array<{ value: string; bytes: number }> = [
      { value: "hello", bytes: 7 },
      { value: "汉字", bytes: 8 },
      { value: "🙂", bytes: 6 },
      { value: '中"\n🙂', bytes: 13 },
    ];

    for (const { value, bytes } of cases) {
      const result = enforceResponseSizeLimit(value);
      expect(result.data).toBe(value);
      expect(result.truncated).toBe(false);
      expect(result.byteLength).toBe(bytes);
      expect(result.byteLength).toBe(jsonBytes(value));
    }

    expect(jsonBytes("汉字")).not.toBe(JSON.stringify("汉字").length);
    expect(jsonBytes("🙂")).not.toBe(JSON.stringify("🙂").length);
  });

  it("counts mixed ASCII, CJK, emoji, and escaped characters as UTF-8 bytes", () => {
    const payload = {
      ascii: "abc",
      cjk: "汉字",
      emoji: "🙂",
      escaped: '中"\n🙂',
    };
    const result = enforceResponseSizeLimit(payload);

    expect(result.data).toBe(payload);
    expect(result.truncated).toBe(false);
    expect(result.byteLength).toBe(jsonBytes(payload));
    expect(result.byteLength).toBeGreaterThan(JSON.stringify(payload).length);
  });
});

describe("enforceResponseSizeLimit structural truncation", () => {
  it("preserves scalar fields and shortens a large array to a prefix of full elements", () => {
    const neurons = Array.from({ length: 400 }, (_, uid) => ({
      uid,
      hotkey: `5Hotkey${uid.toString().padStart(4, "0")}`,
      coldkey: `5Coldkey${uid.toString().padStart(4, "0")}`,
      stake: uid * 12.5,
      incentive: (uid % 100) / 100,
      dividends: (uid % 17) / 100,
      active: uid % 2 === 0,
    }));
    const payload = {
      netuid: 1,
      block: 4_500_000,
      count: neurons.length,
      totalStake: 123456.789,
      topByIncentive: neurons,
    };
    const before = JSON.stringify(payload);
    const maxBytes = 2048;

    const result = enforceResponseSizeLimit(payload, { maxBytes });

    expect(result.truncated).toBe(true);
    expect(result.byteLength).toBeLessThanOrEqual(maxBytes);
    expect(result.byteLength).toBe(jsonBytes(result.data));

    const data = result.data as typeof payload;
    expect(data.netuid).toBe(payload.netuid);
    expect(data.block).toBe(payload.block);
    expect(data.count).toBe(payload.count);
    expect(data.totalStake).toBe(payload.totalStake);
    expect(Array.isArray(data.topByIncentive)).toBe(true);
    expect(data.topByIncentive.length).toBeGreaterThan(0);
    expect(data.topByIncentive.length).toBeLessThan(neurons.length);
    expect(data.topByIncentive).toEqual(
      neurons.slice(0, data.topByIncentive.length),
    );

    const repeat = enforceResponseSizeLimit(payload, { maxBytes });
    expect(repeat).toEqual(result);
    expect(JSON.stringify(payload)).toBe(before);
  });

  it("truncates a top-level array to a prefix", () => {
    const payload = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const result = enforceResponseSizeLimit(payload, { maxBytes: 12 });

    expect(result.truncated).toBe(true);
    expect(Array.isArray(result.data)).toBe(true);

    const data = result.data as number[];
    expect(data.length).toBeGreaterThan(0);
    expect(data.length).toBeLessThan(payload.length);
    expect(data).toEqual(payload.slice(0, data.length));
    expect(result.byteLength).toBe(jsonBytes(data));
    expect(result.byteLength).toBeLessThanOrEqual(12);
  });

  it("returns an empty array when the budget only fits an empty array", () => {
    const result = enforceResponseSizeLimit([1, 2, 3], { maxBytes: 2 });

    expect(result.truncated).toBe(true);
    expect(result.data).toEqual([]);
    expect(result.byteLength).toBe(2);
  });

  it("truncates top-level strings on code-point boundaries", () => {
    const ascii = "a".repeat(200);
    const asciiResult = enforceResponseSizeLimit(ascii, { maxBytes: 20 });

    expect(asciiResult.truncated).toBe(true);
    expect(typeof asciiResult.data).toBe("string");
    const asciiData = asciiResult.data as string;
    expect(ascii.startsWith(asciiData)).toBe(true);
    expect(asciiData.length).toBeGreaterThan(0);
    expect(asciiData.length).toBeLessThan(ascii.length);
    expect(asciiResult.byteLength).toBe(jsonBytes(asciiData));
    expect(asciiResult.byteLength).toBeLessThanOrEqual(20);

    const emoji = "🙂".repeat(50);
    const emojiResult = enforceResponseSizeLimit(emoji, { maxBytes: 21 });

    expect(emojiResult.truncated).toBe(true);
    expect(typeof emojiResult.data).toBe("string");
    const emojiData = emojiResult.data as string;
    expect(emoji.startsWith(emojiData)).toBe(true);
    expect(emojiData.length).toBeGreaterThan(0);
    expect(emojiData.length).toBeLessThan(emoji.length);
    expect(emojiResult.byteLength).toBe(jsonBytes(emojiData));
    expect(emojiResult.byteLength).toBeLessThanOrEqual(21);
    expect(Array.from(emojiData).every((char) => char === "🙂")).toBe(true);
    expect(JSON.stringify(emojiData)).not.toMatch(/\\u[dD][89abAB][0-9a-fA-F]{2}/);
  });

  it("keeps sibling keys when truncating a nested object with a huge string", () => {
    const payload = {
      metadata: { name: "root", version: 1 },
      huge: "x".repeat(10_000),
      keep: 42,
      tail: "end",
    };
    const maxBytes = 256;

    const result = enforceResponseSizeLimit(payload, { maxBytes });

    expect(result.truncated).toBe(true);
    expect(result.byteLength).toBeLessThanOrEqual(maxBytes);
    expect(result.byteLength).toBe(jsonBytes(result.data));

    const data = result.data as typeof payload;
    expect(Object.keys(data)).toEqual(Object.keys(payload));
    expect(data.metadata).toEqual(payload.metadata);
    expect(data.keep).toBe(42);
    expect(data.tail).toBe("end");
    expect(typeof data.huge).toBe("string");
    expect(data.huge.length).toBeLessThan(payload.huge.length);
  });
});

describe("enforceResponseSizeLimit tiny budgets", () => {
  it.each([1, 2])("returns valid JSON within maxBytes=%s", (maxBytes) => {
    const payloads: unknown[] = [
      { text: "x".repeat(100), nested: { a: 1 } },
      Array.from({ length: 50 }, (_, index) => index),
      "a long string ".repeat(20),
    ];

    for (const payload of payloads) {
      const result = enforceResponseSizeLimit(payload, { maxBytes });

      expect(result.truncated).toBe(true);
      expect(result.byteLength).toBeLessThanOrEqual(maxBytes);
      expect(result.byteLength).toBe(jsonBytes(result.data));

      const serialized = JSON.stringify(result.data);
      expect(serialized).toBeDefined();
      expect(encoder.encode(serialized).length).toBeLessThanOrEqual(maxBytes);
    }
  });
});

describe("enforceResponseSizeLimit empty payloads", () => {
  it("returns an empty object unchanged", () => {
    const payload = {};
    const result = enforceResponseSizeLimit(payload);

    expect(result.data).toBe(payload);
    expect(result.truncated).toBe(false);
    expect(result.byteLength).toBe(2);
  });

  it("returns an empty array unchanged", () => {
    const payload: unknown[] = [];
    const result = enforceResponseSizeLimit(payload);

    expect(result.data).toBe(payload);
    expect(result.truncated).toBe(false);
    expect(result.byteLength).toBe(2);
  });

  it("returns an empty string unchanged", () => {
    const payload = "";
    const result = enforceResponseSizeLimit(payload);

    expect(result.data).toBe(payload);
    expect(result.truncated).toBe(false);
    expect(result.byteLength).toBe(2);
  });
});

describe("enforceResponseSizeLimit unserializable top-level values", () => {
  it("returns undefined, functions, and symbols unchanged with zero byte length", () => {
    const fn = () => "x";
    const symbol = Symbol("x");

    for (const payload of [undefined, fn, symbol]) {
      const result = enforceResponseSizeLimit(payload);
      expect(result.data).toBe(payload);
      expect(result.truncated).toBe(false);
      expect(result.byteLength).toBe(0);
    }
  });
});

describe("enforceResponseSizeLimit invalid maxBytes", () => {
  it.each([
    0,
    -1,
    -0.5,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    "65536",
    null,
    1n,
  ])("throws RangeError for %s", (maxBytes) => {
    expect(() =>
      enforceResponseSizeLimit({ ok: true }, { maxBytes: maxBytes as number }),
    ).toThrow(RangeError);
  });

  it("accepts Number.MAX_SAFE_INTEGER", () => {
    const payload = { ok: true };
    const result = enforceResponseSizeLimit(payload, {
      maxBytes: Number.MAX_SAFE_INTEGER,
    });

    expect(result.data).toBe(payload);
    expect(result.truncated).toBe(false);
    expect(result.byteLength).toBe(jsonBytes(payload));
  });
});

describe("enforceResponseSizeLimit native JSON errors", () => {
  it("throws a TypeError for circular payloads", () => {
    const payload: Record<string, unknown> = { a: 1 };
    payload.self = payload;

    expect(() => enforceResponseSizeLimit(payload)).toThrow(TypeError);
  });

  it("throws a TypeError for BigInt payloads", () => {
    expect(() => enforceResponseSizeLimit({ value: 1n })).toThrow(TypeError);
  });
});

describe("enforceResponseSizeLimit determinism", () => {
  it("returns deeply equal results for repeated calls with the same input", () => {
    const payload = {
      netuid: 5,
      neurons: Array.from({ length: 100 }, (_, uid) => ({
        uid,
        label: `neuron-${uid}`,
        values: [uid, uid + 1],
      })),
      note: "z".repeat(500),
    };
    const options = { maxBytes: 512 };

    const first = enforceResponseSizeLimit(payload, options);
    const second = enforceResponseSizeLimit(payload, options);

    expect(first.truncated).toBe(true);
    expect(first).toEqual(second);
    expect(first.data).toEqual(second.data);
    expect(first.byteLength).toBe(second.byteLength);
    expect(first.truncated).toBe(second.truncated);
  });
});
