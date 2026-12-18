import { describe, expect, it } from "vitest";
import {
  buildServerCapabilities,
  negotiateProtocolVersion,
  SUPPORTED_PROTOCOL_VERSIONS,
  type ToolCollection,
} from "../src/capabilities.js";
import { MCP_PROTOCOL_VERSION } from "../src/rpc.js";
import { listToolDefinitions } from "../src/tools.js";

const VERSIONS = ["2024-11-05", "2025-06-18", "2025-03-26"];

describe("buildServerCapabilities", () => {
  it("declares a static tools capability for a non-empty tool list", () => {
    expect(buildServerCapabilities(listToolDefinitions())).toEqual({ tools: { listChanged: false } });
  });

  it("declares a static tools capability for a non-empty handler map", () => {
    const handlers = { sn0_ping: () => "pong" };
    expect(buildServerCapabilities(handlers)).toEqual({ tools: { listChanged: false } });
  });

  it("omits the tools capability when no tools are exposed", () => {
    expect(buildServerCapabilities([])).toEqual({});
    expect(buildServerCapabilities({})).toEqual({});
  });

  it("returns a fresh object on every call", () => {
    const first = buildServerCapabilities(["a"]);
    const second = buildServerCapabilities(["a"]);
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
  });

  it("does not mutate the tools it is given", () => {
    const tools = ["a", "b"];
    buildServerCapabilities(tools);
    expect(tools).toEqual(["a", "b"]);
  });

  it.each([null, undefined, 3, "tools"])("rejects a non-collection %s", (tools) => {
    expect(() => buildServerCapabilities(tools as unknown as ToolCollection)).toThrow(TypeError);
  });
});

describe("negotiateProtocolVersion", () => {
  it("defaults to the protocol version the server implements", () => {
    expect(SUPPORTED_PROTOCOL_VERSIONS).toEqual([MCP_PROTOCOL_VERSION]);
    expect(Object.isFrozen(SUPPORTED_PROTOCOL_VERSIONS)).toBe(true);
    expect(negotiateProtocolVersion(MCP_PROTOCOL_VERSION)).toEqual({
      supported: true,
      negotiatedVersion: MCP_PROTOCOL_VERSION,
    });
  });

  it("falls back to the server version for an unknown client version by default", () => {
    expect(negotiateProtocolVersion("2099-01-01")).toEqual({
      supported: false,
      negotiatedVersion: MCP_PROTOCOL_VERSION,
    });
  });

  it.each(VERSIONS)("echoes the supported client version %s", (version) => {
    expect(negotiateProtocolVersion(version, VERSIONS)).toEqual({
      supported: true,
      negotiatedVersion: version,
    });
  });

  it("answers with the latest supported version regardless of list order", () => {
    expect(negotiateProtocolVersion("2023-01-01", VERSIONS)).toEqual({
      supported: false,
      negotiatedVersion: "2025-06-18",
    });
  });

  it("does not downgrade a newer unsupported client version", () => {
    expect(negotiateProtocolVersion("2026-01-01", VERSIONS).negotiatedVersion).toBe("2025-06-18");
  });

  it.each([undefined, null, 20241105, {}, "", " 2024-11-05", "2024-11-05 ", "2024-11-5"])(
    "treats client version %j as unsupported",
    (clientVersion) => {
      expect(negotiateProtocolVersion(clientVersion, VERSIONS)).toEqual({
        supported: false,
        negotiatedVersion: "2025-06-18",
      });
    },
  );

  it("tolerates duplicate supported versions", () => {
    expect(negotiateProtocolVersion("2024-11-05", ["2024-11-05", "2024-11-05"])).toEqual({
      supported: true,
      negotiatedVersion: "2024-11-05",
    });
  });

  it("does not mutate the supported versions it is given", () => {
    const versions = [...VERSIONS];
    negotiateProtocolVersion("2023-01-01", versions);
    expect(versions).toEqual(VERSIONS);
  });

  it("is deterministic for identical inputs", () => {
    expect(negotiateProtocolVersion("2025-03-26", VERSIONS)).toEqual(
      negotiateProtocolVersion("2025-03-26", VERSIONS),
    );
  });

  describe("validation", () => {
    it("rejects an empty supported version list", () => {
      expect(() => negotiateProtocolVersion("2024-11-05", [])).toThrow(RangeError);
    });

    it("rejects a non-array supported version list", () => {
      expect(() =>
        negotiateProtocolVersion("2024-11-05", "2024-11-05" as unknown as string[]),
      ).toThrow(RangeError);
    });

    it.each(["", "latest", "2024-11-05T00:00:00Z", "24-11-05", 20241105])(
      "rejects malformed supported version %j",
      (version) => {
        expect(() =>
          negotiateProtocolVersion("2024-11-05", ["2024-11-05", version as string]),
        ).toThrow(/invalid supported version/);
      },
    );
  });
});
