import { describe, expect, it } from "vitest";
import {
  buildSubnetOffloadTriageTool,
  classifyStub,
  SUBNET_OFFLOAD_TRIAGE_TOOL_NAME,
  type BacklogStub,
} from "../src/subnet_offload_triage_tool.js";

function stub(overrides: Partial<BacklogStub> = {}): BacklogStub {
  return { id: "stub-1", filesTouched: 2, linesChanged: 100, hasTests: true, dependsOnCore: false, ...overrides };
}

describe("classifyStub", () => {
  it("offloads small stubs without a core dependency, inclusive of the 3-file and 400-line limits", () => {
    expect(classifyStub(stub({ filesTouched: 3, linesChanged: 400 }))).toEqual({
      id: "stub-1",
      verdict: "offload",
      reason: "offload: 3 files, 400 lines within 3 files and 400 lines, no core dependency; has tests",
    });
    expect(classifyStub(stub({ filesTouched: 0, linesChanged: 0, hasTests: false })).verdict).toBe("offload");
  });

  it("keeps stubs just past the offload limits in-house", () => {
    expect(classifyStub(stub({ filesTouched: 4, linesChanged: 400 }))).toEqual({
      id: "stub-1",
      verdict: "keep-in-house",
      reason: "keep-in-house: 4 files, 400 lines, exceeds 3 files or 400 lines; has tests",
    });
    expect(classifyStub(stub({ filesTouched: 3, linesChanged: 401 })).verdict).toBe("keep-in-house");
  });

  it("keeps small stubs that depend on core in-house", () => {
    expect(classifyStub(stub({ filesTouched: 1, linesChanged: 10, hasTests: false, dependsOnCore: true }))).toEqual({
      id: "stub-1",
      verdict: "keep-in-house",
      reason: "keep-in-house: 1 files, 10 lines, depends on core; no tests",
    });
  });

  it("keeps stubs at exactly 6 files and 900 lines in-house", () => {
    expect(classifyStub(stub({ filesTouched: 6, linesChanged: 900 })).verdict).toBe("keep-in-house");
  });

  it("splits stubs above 6 files or above 900 lines, regardless of core dependency", () => {
    expect(classifyStub(stub({ filesTouched: 7, linesChanged: 10 }))).toEqual({
      id: "stub-1",
      verdict: "split",
      reason: "split: 7 files, 10 lines exceeds 6 files or 900 lines; has tests",
    });
    expect(classifyStub(stub({ filesTouched: 1, linesChanged: 901, dependsOnCore: true })).verdict).toBe("split");
  });

  it("is deterministic and does not mutate its input", () => {
    const input = stub({ filesTouched: 5, linesChanged: 500 });
    const copy = { ...input };
    expect(classifyStub(input)).toEqual(classifyStub(input));
    expect(input).toEqual(copy);
  });

  it("rejects invalid stubs", () => {
    expect(() => classifyStub(null as unknown as BacklogStub)).toThrow(TypeError);
    expect(() => classifyStub(stub({ id: "" }))).toThrow(/stub\.id must be a non-empty string/);
    expect(() => classifyStub(stub({ filesTouched: -1 }))).toThrow(RangeError);
    expect(() => classifyStub(stub({ linesChanged: 1.5 }))).toThrow(/stub\.linesChanged/);
    expect(() => classifyStub(stub({ linesChanged: Number.NaN }))).toThrow(RangeError);
    expect(() => classifyStub(stub({ hasTests: "yes" as unknown as boolean }))).toThrow(/stub\.hasTests/);
    expect(() => classifyStub(stub({ dependsOnCore: undefined as unknown as boolean }))).toThrow(TypeError);
  });
});

describe("buildSubnetOffloadTriageTool", () => {
  it("returns a read-only MCP descriptor with an input schema", () => {
    const tool = buildSubnetOffloadTriageTool();
    expect(tool.name).toBe("subnet-offload-triage");
    expect(tool.name).toBe(SUBNET_OFFLOAD_TRIAGE_TOOL_NAME);
    expect(tool.readOnly).toBe(true);
    expect(tool.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(tool.inputSchema).toMatchObject({ type: "object", required: ["stubs"], additionalProperties: false });
    const items = (tool.inputSchema.properties as Record<string, { items: Record<string, unknown> }>).stubs.items;
    expect(items.required).toEqual(["id", "filesTouched", "linesChanged", "hasTests", "dependsOnCore"]);
    expect(typeof tool.handler).toBe("function");
  });

  it("classifies stubs sorted by id independent of input order, with verdict counts", () => {
    const stubs = [
      stub({ id: "c", filesTouched: 7 }),
      stub({ id: "a", filesTouched: 3, linesChanged: 400 }),
      stub({ id: "b", dependsOnCore: true }),
      stub({ id: "d", linesChanged: 901 }),
    ];
    const { handler } = buildSubnetOffloadTriageTool();
    const result = handler({ stubs });
    expect(result.toolName).toBe("subnet-offload-triage");
    expect(result.decisions.map((d) => [d.id, d.verdict])).toEqual([
      ["a", "offload"],
      ["b", "keep-in-house"],
      ["c", "split"],
      ["d", "split"],
    ]);
    expect(result.counts).toEqual({ offload: 1, split: 2, "keep-in-house": 1 });
    expect(handler({ stubs: [...stubs].reverse() })).toEqual(result);
    expect(result.decisions[0]).toEqual(classifyStub(stubs[1]));
  });

  it("returns empty decisions for an empty backlog", () => {
    expect(buildSubnetOffloadTriageTool().handler({ stubs: [] })).toEqual({
      toolName: "subnet-offload-triage",
      decisions: [],
      counts: { offload: 0, split: 0, "keep-in-house": 0 },
    });
  });

  it("rejects invalid input", () => {
    const { handler } = buildSubnetOffloadTriageTool();
    expect(() => handler(null)).toThrow(/arguments must be an object/);
    expect(() => handler([])).toThrow(TypeError);
    expect(() => handler({})).toThrow(/stubs must be an array/);
    expect(() => handler({ stubs: [], submit: true })).toThrow(/unknown argument "submit"/);
    expect(() => handler({ stubs: [stub(), 3] })).toThrow(/stubs\[1\] must be a backlog stub object/);
    expect(() => handler({ stubs: [stub({ filesTouched: -2 })] })).toThrow(/stubs\[0\]\.filesTouched/);
    expect(() => handler({ stubs: [stub(), stub()] })).toThrow(/stub id "stub-1" appears more than once/);
  });
});
