import { describe, expect, it } from "vitest";
import {
  ARBOS_SKILL_MANIFEST_TOOL_NAME,
  buildArbosSkillManifestTool,
  buildManifest,
  SKILL_KINDS,
  SkillManifestError,
  type SkillEntry,
} from "../src/arbos_skill_manifest_tool.js";

/** Build a valid entry, overriding fields per test. */
function entry(overrides: Partial<SkillEntry> & Pick<SkillEntry, "name">): SkillEntry {
  return {
    kind: "offload",
    offloadEligible: true,
    description: `Skill ${overrides.name}`,
    ...overrides,
  };
}

const UNSORTED: SkillEntry[] = [
  entry({ name: "zeta", kind: "offload", offloadEligible: true, description: "last alphabetically" }),
  entry({ name: "alpha", kind: "offload", offloadEligible: false, description: "offload kind but not eligible" }),
  entry({ name: "beta", kind: "quote", offloadEligible: true, description: "quote kind, eligibility ignored" }),
  entry({ name: "gamma", kind: "offload", offloadEligible: true, description: "offload eligible" }),
];

describe("buildManifest", () => {
  it("sorts entries by name in UTF-16 code-unit order", () => {
    const manifest = buildManifest(UNSORTED);
    expect(manifest.entries.map((item) => item.name)).toEqual(["alpha", "beta", "gamma", "zeta"]);
    expect(manifest.count).toBe(4);
  });

  it("keeps the full entry shape and reports count", () => {
    const manifest = buildManifest([entry({ name: "solo", kind: "quote", offloadEligible: false, description: "asks the user" })]);
    expect(manifest).toEqual({
      count: 1,
      offloadCount: 0,
      entries: [{ name: "solo", kind: "quote", offloadEligible: false, description: "asks the user" }],
    });
  });

  it("counts only offload entries that are offload-eligible", () => {
    const manifest = buildManifest(UNSORTED);
    // alpha: offload but ineligible; beta: quote despite eligible=true; gamma and zeta count.
    expect(manifest.offloadCount).toBe(2);
  });

  it("returns an empty manifest for an empty entry list", () => {
    expect(buildManifest([])).toEqual({ count: 0, offloadCount: 0, entries: [] });
  });

  it("sorts deterministically regardless of input order", () => {
    const reversed = [...UNSORTED].reverse();
    expect(buildManifest(reversed)).toEqual(buildManifest(UNSORTED));
    expect(buildManifest(UNSORTED)).toEqual(buildManifest([...UNSORTED]));
  });

  it("does not mutate the input entries and returns fresh objects", () => {
    const input = [entry({ name: "b", description: "  second  " }), entry({ name: "a", description: "first" })];
    const snapshot = structuredClone(input);
    const manifest = buildManifest(input);
    expect(input).toEqual(snapshot);
    expect(manifest.entries[1]).not.toBe(input[0]);
    expect(manifest.entries[0]).not.toBe(input[1]);
  });

  it("trims descriptions", () => {
    const manifest = buildManifest([entry({ name: "trim", description: "  padded description  " })]);
    expect(manifest.entries[0].description).toBe("padded description");
  });

  it("carries kind and eligibility for every entry", () => {
    const manifest = buildManifest(UNSORTED);
    expect(manifest.entries.map((item) => item.kind)).toEqual(["offload", "quote", "offload", "offload"]);
    expect(manifest.entries.map((item) => item.offloadEligible)).toEqual([false, true, true, true]);
  });
});

describe("buildManifest malformed input rejection", () => {
  it("rejects non-array entries", () => {
    for (const bad of [undefined, null, "entries", 42, { name: "x" }, true]) {
      expect(() => buildManifest(bad as unknown as SkillEntry[])).toThrow(SkillManifestError);
    }
  });

  it("rejects non-object entries and names the offending index", () => {
    expect(() => buildManifest([null as unknown as SkillEntry])).toThrow(/entries\[0\] must be a skill entry object, got null/);
    expect(() => buildManifest([entry({ name: "ok" }), "bad" as unknown as SkillEntry])).toThrow(
      /entries\[1\] must be a skill entry object, got string/,
    );
    expect(() => buildManifest(["x" as unknown as SkillEntry])).toThrow(SkillManifestError);
  });

  it("rejects entries with unknown fields", () => {
    const withExtra = { ...entry({ name: "extra" }), priority: 1 } as unknown as SkillEntry;
    expect(() => buildManifest([withExtra])).toThrow(/entries\[0\] has unknown field "priority"/);
  });

  it("rejects invalid names", () => {
    for (const name of ["", " ", "-leading", "has space", "n".repeat(65), 7, null]) {
      expect(() => buildManifest([entry({ name: name as unknown as string })])).toThrow(/entries\[0\]\.name/);
    }
    // Boundary: 64-character names are accepted.
    const maxName = "n".repeat(64);
    expect(buildManifest([entry({ name: maxName })]).entries[0].name).toBe(maxName);
  });

  it("rejects kinds other than offload or quote", () => {
    for (const kind of ["execute", "OFFLOAD", "", 1, null, undefined]) {
      expect(() => buildManifest([entry({ name: "k", kind: kind as unknown as SkillEntry["kind"] })])).toThrow(
        /entries\[0\]\.kind must be "offload" or "quote"/,
      );
    }
    expect(SKILL_KINDS).toEqual(["offload", "quote"]);
  });

  it("rejects non-boolean offloadEligible", () => {
    for (const flag of ["true", 1, 0, null, undefined]) {
      expect(() =>
        buildManifest([entry({ name: "e", offloadEligible: flag as unknown as boolean })]),
      ).toThrow(/entries\[0\]\.offloadEligible must be a boolean/);
    }
  });

  it("rejects missing, non-string, empty and over-long descriptions", () => {
    for (const description of ["", "   ", 12, null, undefined]) {
      expect(() => buildManifest([entry({ name: "d", description: description as unknown as string })])).toThrow(
        /entries\[0\]\.description/,
      );
    }
    expect(() => buildManifest([{ name: "d", kind: "offload", offloadEligible: true } as unknown as SkillEntry])).toThrow(
      /entries\[0\]\.description/,
    );
    expect(() => buildManifest([entry({ name: "d", description: "x".repeat(513) })])).toThrow(
      /entries\[0\]\.description must be at most 512 characters, got 513/,
    );
    // Boundary: a 512-character description is accepted.
    expect(buildManifest([entry({ name: "d", description: "x".repeat(512) })]).entries[0].description).toHaveLength(512);
  });
});

describe("buildArbosSkillManifestTool", () => {
  it("returns a read-only descriptor named arbos-skill-manifest", () => {
    const tool = buildArbosSkillManifestTool();
    expect(tool.name).toBe("arbos-skill-manifest");
    expect(tool.name).toBe(ARBOS_SKILL_MANIFEST_TOOL_NAME);
    expect(tool.readOnly).toBe(true);
    expect(tool.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(typeof tool.handler).toBe("function");
    expect(tool.description.length).toBeGreaterThan(0);
  });

  it("exposes an object input schema that accepts only optional entries", () => {
    const { inputSchema } = buildArbosSkillManifestTool();
    expect(inputSchema.type).toBe("object");
    expect(inputSchema.additionalProperties).toBe(false);
    expect(inputSchema.required).toBeUndefined();
    const properties = inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(properties)).toEqual(["entries"]);
    expect(properties.entries.type).toBe("array");
    const items = properties.entries.items as Record<string, unknown>;
    expect(items.type).toBe("object");
    expect(items.required).toEqual(["name", "kind", "offloadEligible", "description"]);
    expect(items.additionalProperties).toBe(false);
    const itemProperties = items.properties as Record<string, Record<string, unknown>>;
    expect(itemProperties.kind.enum).toEqual(["offload", "quote"]);
    expect(itemProperties.offloadEligible.type).toBe("boolean");
  });

  it("builds a fresh descriptor on every call", () => {
    const first = buildArbosSkillManifestTool();
    const second = buildArbosSkillManifestTool();
    expect(first).not.toBe(second);
    expect(first.inputSchema).not.toBe(second.inputSchema);
    expect(first.annotations).not.toBe(second.annotations);
    expect({ ...first, handler: undefined }).toEqual({ ...second, handler: undefined });
  });

  it("handler builds the manifest from entries", () => {
    const tool = buildArbosSkillManifestTool();
    expect(tool.handler({ entries: UNSORTED })).toEqual(buildManifest(UNSORTED));
    expect(tool.handler({ entries: [] })).toEqual({ count: 0, offloadCount: 0, entries: [] });
  });

  it("handler returns an empty manifest for omitted arguments", () => {
    const tool = buildArbosSkillManifestTool();
    const expected = { count: 0, offloadCount: 0, entries: [] };
    expect(tool.handler()).toEqual(expected);
    expect(tool.handler({})).toEqual(expected);
  });

  it("handler rejects every argument other than entries, keeping the tool read-only", () => {
    const tool = buildArbosSkillManifestTool();
    for (const key of ["action", "mutate", "sign", "netuid", "extrinsic"]) {
      expect(() => tool.handler({ [key]: true })).toThrow(/is read-only/);
      expect(() => tool.handler({ [key]: true })).toThrow(SkillManifestError);
    }
  });

  it("handler rejects malformed argument containers and entries", () => {
    const tool = buildArbosSkillManifestTool();
    for (const bad of [null, [], "entries", 42]) {
      expect(() => tool.handler(bad as unknown as Record<string, unknown>)).toThrow(SkillManifestError);
    }
    expect(() => tool.handler({ entries: "not-an-array" })).toThrow(/entries must be an array/);
    expect(() => tool.handler({ entries: null })).toThrow(/entries must be an array of skill entries, got null/);
    expect(() => tool.handler({ entries: { name: "x" } })).toThrow(/entries must be an array/);
    expect(() => tool.handler({ entries: [entry({ name: "ok" }), { name: "bad" }] })).toThrow(/entries\[1\]\.kind/);
  });

  it("handler is deterministic across repeated calls", () => {
    const tool = buildArbosSkillManifestTool();
    expect(tool.handler({ entries: UNSORTED })).toEqual(tool.handler({ entries: [...UNSORTED].reverse() }));
  });
});
