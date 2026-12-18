import { describe, expect, it } from "vitest";
import { canonicalStringify } from "../src/json_canonical.js";

describe("canonicalStringify primitives", () => {
  it.each([
    [null, "null"],
    [true, "true"],
    [false, "false"],
    [0, "0"],
    [-0, "0"],
    [42, "42"],
    [-1.5, "-1.5"],
    [1e21, "1e+21"],
    [Number.MAX_SAFE_INTEGER, "9007199254740991"],
    ["", '""'],
    ["hello", '"hello"'],
  ])("serializes %j as %s", (input, expected) => {
    expect(canonicalStringify(input)).toBe(expected);
  });

  it("escapes strings the same way as JSON.stringify", () => {
    const input = 'quote " backslash \\ newline \n tab \t control \u0001 emoji 🙂 lone \ud800';
    expect(canonicalStringify(input)).toBe(JSON.stringify(input));
  });

  it("unwraps boxed primitives", () => {
    expect(canonicalStringify(new Number(3))).toBe("3");
    expect(canonicalStringify(new String("x"))).toBe('"x"');
    expect(canonicalStringify(new Boolean(false))).toBe("false");
  });
});

describe("canonicalStringify objects and arrays", () => {
  it("serializes empty containers", () => {
    expect(canonicalStringify({})).toBe("{}");
    expect(canonicalStringify([])).toBe("[]");
  });

  it("sorts object keys", () => {
    expect(canonicalStringify({ b: 1, a: 2, c: 3 })).toBe('{"a":2,"b":1,"c":3}');
  });

  it("sorts keys recursively, including objects nested in arrays", () => {
    const input = { z: { y: 1, x: [{ b: 2, a: 1 }] }, a: null };
    expect(canonicalStringify(input)).toBe('{"a":null,"z":{"x":[{"a":1,"b":2}],"y":1}}');
  });

  it("preserves array order", () => {
    expect(canonicalStringify([3, 1, 2])).toBe("[3,1,2]");
  });

  it("orders keys by UTF-16 code units", () => {
    const input = { b: 1, B: 2, "10": 3, "9": 4, é: 5, "": 6, "😀": 7, "￿": 8 };
    expect(canonicalStringify(input)).toBe(
      '{"":6,"10":3,"9":4,"B":2,"b":1,"é":5,"😀":7,"￿":8}',
    );
  });

  it("escapes keys", () => {
    expect(canonicalStringify({ 'a"b': 1, "c\nd": 2 })).toBe('{"a\\"b":1,"c\\nd":2}');
  });

  it("produces identical output regardless of insertion order", () => {
    const first = { a: 1, b: { c: 2, d: [1, { e: 3, f: 4 }] } };
    const second = { b: { d: [1, { f: 4, e: 3 }], c: 2 }, a: 1 };
    expect(canonicalStringify(first)).toBe(canonicalStringify(second));
  });

  it("round-trips through JSON.parse", () => {
    const input = { list: [1, "two", false, null, { nested: true }], text: "ok", n: -3.25 };
    expect(JSON.parse(canonicalStringify(input))).toEqual(input);
  });

  it("omits undefined, function, and symbol properties", () => {
    const input = { a: undefined, b: () => 1, c: Symbol("s"), d: 1 };
    expect(canonicalStringify(input)).toBe('{"d":1}');
  });

  it("writes undefined, function, and symbol array items as null", () => {
    expect(canonicalStringify([undefined, () => 1, Symbol("s"), 1])).toBe("[null,null,null,1]");
  });

  it("writes array holes as null", () => {
    // eslint-disable-next-line no-sparse-arrays
    expect(canonicalStringify([1, , 3])).toBe("[1,null,3]");
  });

  it("ignores symbol keys and non-enumerable properties", () => {
    const input: Record<string | symbol, unknown> = { a: 1, [Symbol("hidden")]: 2 };
    Object.defineProperty(input, "secret", { value: 3, enumerable: false });
    expect(canonicalStringify(input)).toBe('{"a":1}');
  });

  it("ignores inherited properties", () => {
    const input = Object.create({ inherited: 1 }) as Record<string, unknown>;
    input.own = 2;
    expect(canonicalStringify(input)).toBe('{"own":2}');
  });

  it("serializes objects without a prototype", () => {
    const input = Object.create(null) as Record<string, unknown>;
    input.b = 1;
    input.a = 2;
    expect(canonicalStringify(input)).toBe('{"a":2,"b":1}');
  });

  it("honours toJSON and sorts its result", () => {
    const input = {
      when: new Date(Date.UTC(2024, 0, 2, 3, 4, 5)),
      custom: { toJSON: () => ({ y: 1, x: 2 }) },
    };
    expect(canonicalStringify(input)).toBe(
      '{"custom":{"x":2,"y":1},"when":"2024-01-02T03:04:05.000Z"}',
    );
  });

  it("passes the property key to toJSON", () => {
    const keys: string[] = [];
    const probe = { toJSON: (key: string) => (keys.push(key), key) };
    expect(canonicalStringify({ a: probe, list: [probe] })).toBe('{"a":"a","list":["0"]}');
    expect(keys).toEqual(["a", "0"]);
  });

  it("allows shared references that are not circular", () => {
    const shared = { v: 1 };
    expect(canonicalStringify({ a: shared, b: [shared, shared] })).toBe(
      '{"a":{"v":1},"b":[{"v":1},{"v":1}]}',
    );
  });
});

describe("canonicalStringify rejections", () => {
  it.each([NaN, Infinity, -Infinity])("rejects the top-level number %s", (input) => {
    expect(() => canonicalStringify(input)).toThrow(RangeError);
    expect(() => canonicalStringify(input)).toThrow(`non-finite number ${input} at $`);
  });

  it("rejects nested non-finite numbers with their path", () => {
    expect(() => canonicalStringify({ a: { b: [1, NaN] } })).toThrow(
      new RangeError("non-finite number NaN at $.a.b[1]"),
    );
    expect(() => canonicalStringify(new Number(Infinity))).toThrow(RangeError);
  });

  it("rejects non-finite numbers returned by toJSON", () => {
    expect(() => canonicalStringify({ x: { toJSON: () => -Infinity } })).toThrow(
      new RangeError("non-finite number -Infinity at $.x"),
    );
  });

  it("rejects a self-referencing object", () => {
    const input: Record<string, unknown> = { a: 1 };
    input.self = input;
    expect(() => canonicalStringify(input)).toThrow(new TypeError("circular reference at $.self"));
  });

  it("rejects a self-referencing array", () => {
    const input: unknown[] = [1];
    input.push(input);
    expect(() => canonicalStringify(input)).toThrow(new TypeError("circular reference at $[1]"));
  });

  it("rejects indirect cycles", () => {
    const a: Record<string, unknown> = {};
    const b: Record<string, unknown> = { list: [a] };
    a.b = b;
    expect(() => canonicalStringify({ root: a })).toThrow(
      new TypeError("circular reference at $.root.b.list[0]"),
    );
  });

  it("rejects BigInt values", () => {
    expect(() => canonicalStringify({ n: 1n })).toThrow(
      new TypeError("BigInt value at $.n cannot be serialized to JSON"),
    );
  });

  it.each([
    [undefined, "undefined"],
    [() => 1, "function"],
    [Symbol("s"), "symbol"],
  ])("rejects the unserializable top-level value %#", (input, type) => {
    expect(() => canonicalStringify(input)).toThrow(
      new TypeError(`value of type ${type} cannot be serialized to JSON`),
    );
  });

  it("can serialize an object again after a rejection", () => {
    const input = { ok: 1, bad: NaN as number };
    expect(() => canonicalStringify(input)).toThrow(RangeError);
    input.bad = 2;
    expect(canonicalStringify(input)).toBe('{"bad":2,"ok":1}');
  });
});

describe("canonicalStringify determinism", () => {
  it("returns identical results for repeated calls", () => {
    const input = { b: [3, { d: 4, c: 3 }], a: "x", e: null };
    const run = () => canonicalStringify(input);
    expect(run()).toBe(run());
    expect(run()).toBe('{"a":"x","b":[3,{"c":3,"d":4}],"e":null}');
  });

  it("does not mutate its input", () => {
    const input = { b: 1, a: [2, 1] };
    canonicalStringify(input);
    expect(Object.keys(input)).toEqual(["b", "a"]);
    expect(input.a).toEqual([2, 1]);
  });
});
