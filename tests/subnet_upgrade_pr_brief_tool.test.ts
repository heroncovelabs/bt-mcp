import { describe, expect, it } from "vitest";
import {
  buildSubnetUpgradePrBriefTool,
  renderPrBrief,
  type BriefChange,
} from "../src/subnet_upgrade_pr_brief_tool.js";

const CHECKLIST = [
  "## Verification checklist",
  "",
  "- [ ] Test suite passes locally and in CI",
  "- [ ] Breaking changes are documented in the release notes",
  "- [ ] Downstream callers of breaking calls have been notified",
  "- [ ] Public repository link resolves",
  "",
].join("\n");

const CHANGES: BriefChange[] = [
  { callName: "set_weights", breaking: false, summary: "Accept optional version key" },
  { callName: "serve_axon", breaking: true, summary: "Require protocol field" },
  { callName: "add_stake", breaking: false, summary: "Emit StakeAdded event" },
  { callName: "burned_register", breaking: true, summary: "Drop legacy netuid alias" },
];

describe("renderPrBrief", () => {
  it("renders the exact Markdown brief", () => {
    expect(renderPrBrief("opentensor/subtensor", CHANGES)).toBe(
      [
        "# Subnet upgrade PR brief",
        "",
        "## Public repository",
        "",
        "- opentensor/subtensor",
        "",
        "## Breaking changes",
        "",
        "- `burned_register`: Drop legacy netuid alias",
        "- `serve_axon`: Require protocol field",
        "",
        "## Additive changes",
        "",
        "- `add_stake`: Emit StakeAdded event",
        "- `set_weights`: Accept optional version key",
        "",
        CHECKLIST,
      ].join("\n"),
    );
  });

  it("emits sections in a fixed order", () => {
    const markdown = renderPrBrief("owner/repo", CHANGES);
    const headings = markdown.split("\n").filter((line) => line.startsWith("## "));
    expect(headings).toEqual([
      "## Public repository",
      "## Breaking changes",
      "## Additive changes",
      "## Verification checklist",
    ]);
  });

  it("sorts breaking changes first, then by callName, independent of input order", () => {
    const markdown = renderPrBrief("owner/repo", CHANGES);
    const entries = markdown.split("\n").filter((line) => line.startsWith("- `"));
    expect(entries).toEqual([
      "- `burned_register`: Drop legacy netuid alias",
      "- `serve_axon`: Require protocol field",
      "- `add_stake`: Emit StakeAdded event",
      "- `set_weights`: Accept optional version key",
    ]);
    expect(renderPrBrief("owner/repo", [...CHANGES].reverse())).toBe(markdown);
  });

  it("sorts callNames by code unit, not locale", () => {
    const markdown = renderPrBrief("owner/repo", [
      { callName: "b", breaking: false, summary: "lower" },
      { callName: "B", breaking: false, summary: "upper" },
      { callName: "a", breaking: false, summary: "lower a" },
    ]);
    const entries = markdown.split("\n").filter((line) => line.startsWith("- `"));
    expect(entries).toEqual(["- `B`: upper", "- `a`: lower a", "- `b`: lower"]);
  });

  it("renders an explicit none line for every empty change section", () => {
    expect(renderPrBrief("owner/repo", [])).toBe(
      [
        "# Subnet upgrade PR brief",
        "",
        "## Public repository",
        "",
        "- owner/repo",
        "",
        "## Breaking changes",
        "",
        "- None",
        "",
        "## Additive changes",
        "",
        "- None",
        "",
        CHECKLIST,
      ].join("\n"),
    );
  });

  it("renders none only for the empty section", () => {
    const breakingOnly = renderPrBrief("owner/repo", [{ callName: "x", breaking: true, summary: "y" }]);
    expect(breakingOnly).toContain("## Breaking changes\n\n- `x`: y\n\n## Additive changes\n\n- None\n");

    const additiveOnly = renderPrBrief("owner/repo", [{ callName: "x", breaking: false, summary: "y" }]);
    expect(additiveOnly).toContain("## Breaking changes\n\n- None\n\n## Additive changes\n\n- `x`: y\n");
  });

  it("collapses whitespace so each entry stays on one line", () => {
    const markdown = renderPrBrief("  owner/repo ", [
      { callName: " transfer ", breaking: true, summary: "Line one\n  line two" },
    ]);
    expect(markdown).toContain("- owner/repo\n");
    expect(markdown).toContain("- `transfer`: Line one line two\n");
  });

  it("does not mutate the input array", () => {
    const input = [...CHANGES];
    renderPrBrief("owner/repo", input);
    expect(input).toEqual(CHANGES);
  });

  it("rejects invalid input", () => {
    expect(() => renderPrBrief("", [])).toThrow("Invalid repo");
    expect(() => renderPrBrief("   ", [])).toThrow("Invalid repo");
    expect(() => renderPrBrief("owner/repo", null as unknown as BriefChange[])).toThrow("Invalid changes");
    expect(() => renderPrBrief("owner/repo", [null as unknown as BriefChange])).toThrow(
      "Invalid change at index 0: expected an object",
    );
    expect(() => renderPrBrief("owner/repo", [{ callName: " ", breaking: true, summary: "s" }])).toThrow(
      "callName must be a non-empty string",
    );
    expect(() =>
      renderPrBrief("owner/repo", [{ callName: "c", breaking: "yes", summary: "s" } as unknown as BriefChange]),
    ).toThrow("breaking must be a boolean");
    expect(() => renderPrBrief("owner/repo", [CHANGES[0], { callName: "c", breaking: false, summary: "" }])).toThrow(
      "Invalid change at index 1: summary must be a non-empty string",
    );
  });
});

describe("buildSubnetUpgradePrBriefTool", () => {
  it("returns a read-only MCP descriptor with an input schema", () => {
    const tool = buildSubnetUpgradePrBriefTool();
    expect(tool.name).toBe("subnet-upgrade-pr-brief");
    expect(tool.readOnly).toBe(true);
    expect(tool.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(tool.inputSchema).toMatchObject({
      type: "object",
      required: ["repo", "changes"],
      properties: {
        repo: { type: "string" },
        changes: {
          type: "array",
          items: { required: ["callName", "breaking", "summary"] },
        },
      },
    });
    expect(typeof tool.handler).toBe("function");
  });

  it("handler delegates to renderPrBrief", () => {
    const tool = buildSubnetUpgradePrBriefTool();
    expect(tool.handler({ repo: "owner/repo", changes: CHANGES })).toEqual({
      toolName: "subnet-upgrade-pr-brief",
      markdown: renderPrBrief("owner/repo", CHANGES),
    });
  });

  it("handler rejects missing arguments", () => {
    const tool = buildSubnetUpgradePrBriefTool();
    expect(() => tool.handler(undefined as never)).toThrow("Invalid repo");
    expect(() => tool.handler({ repo: "owner/repo" } as never)).toThrow("Invalid changes");
  });
});
