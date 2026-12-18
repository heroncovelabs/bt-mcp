import { describe, expect, it } from "vitest";
import { formatBittensorUri, parseBittensorUri } from "../src/resource_uri.js";

describe("parseBittensorUri happy paths", () => {
  it("parses a subnet root URI", () => {
    expect(parseBittensorUri("bittensor://finney/subnet/76")).toEqual({
      network: "finney",
      netuid: 76,
      path: [],
    });
  });

  it("parses nested path segments", () => {
    expect(parseBittensorUri("bittensor://finney/subnet/1/metagraph/neurons")).toEqual({
      network: "finney",
      netuid: 1,
      path: ["metagraph", "neurons"],
    });
  });

  it.each([
    ["bittensor://finney/subnet/0", 0],
    ["bittensor://finney/subnet/65535", 65535],
  ])("accepts boundary netuid in %s", (uri, netuid) => {
    expect(parseBittensorUri(uri).netuid).toBe(netuid);
  });

  it("allows dots, dashes and underscores inside segments", () => {
    expect(parseBittensorUri("bittensor://finney/subnet/7/hyper_params/v1.2-beta/.hidden").path).toEqual([
      "hyper_params",
      "v1.2-beta",
      ".hidden",
    ]);
  });
});

describe("parseBittensorUri rejections", () => {
  it("rejects non-string input", () => {
    expect(() => parseBittensorUri(undefined as unknown as string)).toThrow(TypeError);
    expect(() => parseBittensorUri(76 as unknown as string)).toThrow("uri must be a string");
  });

  it.each([
    "",
    "finney/subnet/1",
    "http://finney/subnet/1",
    "file:///etc/passwd",
    "BITTENSOR://finney/subnet/1",
    "bittensor:finney/subnet/1",
    "bittensor:/finney/subnet/1",
  ])("rejects unknown or malformed scheme in %j", (uri) => {
    expect(() => parseBittensorUri(uri)).toThrow(/unsupported URI scheme/);
  });

  it.each([
    "bittensor://test/subnet/1",
    "bittensor://Finney/subnet/1",
    "bittensor://finney:9944/subnet/1",
    "bittensor://user@finney/subnet/1",
    "bittensor:///subnet/1",
    "bittensor://finney.evil/subnet/1",
  ])("rejects unsupported network in %j", (uri) => {
    expect(() => parseBittensorUri(uri)).toThrow(/unsupported network/);
  });

  it.each([
    "bittensor://finney",
    "bittensor://finney/",
    "bittensor://finney/subnets/1",
    "bittensor://finney/neuron/1",
    "bittensor://finney//subnet/1",
  ])("rejects URIs without the /subnet/ prefix: %j", (uri) => {
    expect(() => parseBittensorUri(uri)).toThrow("URI must start with bittensor://finney/subnet/");
  });

  it.each(["", "-1", "+1", "01", "1.0", "1e3", "0x10", "abc", " 1", "1?x=1", "1#frag", "%31"])(
    "rejects non-decimal netuid %j",
    (netuid) => {
      expect(() => parseBittensorUri(`bittensor://finney/subnet/${netuid}`)).toThrow(
        /is not a decimal integer/,
      );
    },
  );

  it("rejects netuids above 65535", () => {
    expect(() => parseBittensorUri("bittensor://finney/subnet/65536")).toThrow(RangeError);
    expect(() => parseBittensorUri("bittensor://finney/subnet/99999999999999999999")).toThrow(
      RangeError,
    );
  });

  it.each([
    "bittensor://finney/subnet/1/..",
    "bittensor://finney/subnet/1/../2",
    "bittensor://finney/subnet/1/./metagraph",
    "bittensor://finney/subnet/1/a/../../etc",
  ])("rejects traversal segments in %j", (uri) => {
    expect(() => parseBittensorUri(uri)).toThrow(/path traversal segment/);
  });

  it.each([
    "bittensor://finney/subnet/1/",
    "bittensor://finney/subnet/1//metagraph",
    "bittensor://finney/subnet/1/%2e%2e",
    "bittensor://finney/subnet/1/..%2fetc",
    "bittensor://finney/subnet/1/a\\..\\b",
    "bittensor://finney/subnet/1/meta graph",
    "bittensor://finney/subnet/1/metagraph?raw=1",
    "bittensor://finney/subnet/1/metagraph#top",
    "bittensor://finney/subnet/1/meta\ngraph",
    "bittensor://finney/subnet/1/métagraph",
  ])("rejects invalid path segments in %j", (uri) => {
    expect(() => parseBittensorUri(uri)).toThrow(/invalid path segment/);
  });
});

describe("formatBittensorUri", () => {
  it("formats a subnet root URI", () => {
    expect(formatBittensorUri({ netuid: 76 })).toBe("bittensor://finney/subnet/76");
  });

  it("formats an explicit network and nested path", () => {
    expect(formatBittensorUri({ network: "finney", netuid: 3, path: ["metagraph", "neurons"] })).toBe(
      "bittensor://finney/subnet/3/metagraph/neurons",
    );
  });

  it("round-trips through parseBittensorUri", () => {
    const parts = [
      { netuid: 0, path: [] },
      { netuid: 65535, path: ["a"] },
      { netuid: 42, path: ["hyper_params", "v1.2-beta"] },
    ];
    for (const part of parts) {
      const uri = formatBittensorUri(part);
      expect(parseBittensorUri(uri)).toEqual({ network: "finney", ...part });
      expect(formatBittensorUri(parseBittensorUri(uri))).toBe(uri);
    }
  });

  it("rejects unsupported networks", () => {
    expect(() => formatBittensorUri({ network: "test", netuid: 1 })).toThrow(/unsupported network/);
  });

  it.each([-1, 65536, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1" as unknown as number])(
    "rejects invalid netuid %j",
    (netuid) => {
      expect(() => formatBittensorUri({ netuid })).toThrow(RangeError);
    },
  );

  it.each([[".."], ["."], ["a", ".."]])("rejects traversal segments %j", (...path) => {
    expect(() => formatBittensorUri({ netuid: 1, path })).toThrow(/path traversal segment/);
  });

  it.each([[""], ["a/b"], ["%2e%2e"], ["a?b"], [7 as unknown as string]])(
    "rejects invalid segment %j",
    (segment) => {
      expect(() => formatBittensorUri({ netuid: 1, path: [segment] })).toThrow(/invalid path segment/);
    },
  );

  it("rejects a non-array path", () => {
    expect(() => formatBittensorUri({ netuid: 1, path: "metagraph" as unknown as string[] })).toThrow(
      "path must be an array of segments",
    );
  });
});

describe("resource URI determinism", () => {
  it("returns identical results for repeated calls", () => {
    const uris = ["bittensor://finney/subnet/76/metagraph", "bittensor://finney/subnet/1/a/b"];
    const run = () => uris.map((uri) => formatBittensorUri(parseBittensorUri(uri)));

    expect(run()).toEqual(run());
    expect(run()).toEqual(uris);
  });
});
