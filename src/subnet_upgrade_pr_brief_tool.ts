/**
 * `subnet-upgrade-pr-brief`: render a maintainer-ready Markdown PR summary for
 * a subnet upgrade.
 *
 * The brief always contains the same sections in the same order: public
 * repository, breaking changes, additive changes and a verification checklist.
 * Changes are sorted by breaking flag (breaking first) and then by call name
 * using code-unit order, so the output is byte-for-byte deterministic. An empty
 * section renders an explicit `- None` line. The MCP-style tool descriptor is
 * read-only and its handler delegates to `renderPrBrief`.
 */

/** One runtime call touched by the upgrade. */
export interface BriefChange {
  /** Runtime call name, e.g. `set_weights`. */
  callName: string;
  /** Whether the change breaks existing callers. */
  breaking: boolean;
  /** One-line description of the change. */
  summary: string;
}

/** Parameters accepted by the `subnet-upgrade-pr-brief` tool. */
export interface SubnetUpgradePrBriefArgs {
  /** Public repository the PR targets, e.g. `owner/repo`. */
  repo: string;
  /** Changes included in the upgrade. */
  changes: BriefChange[];
}

/** Result returned by the `subnet-upgrade-pr-brief` tool handler. */
export interface SubnetUpgradePrBriefResult {
  toolName: string;
  markdown: string;
}

/** MCP-style read-only tool descriptor for `subnet-upgrade-pr-brief`. */
export interface SubnetUpgradePrBriefTool {
  name: "subnet-upgrade-pr-brief";
  description: string;
  readOnly: true;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
  inputSchema: Record<string, unknown>;
  handler: (args: SubnetUpgradePrBriefArgs) => SubnetUpgradePrBriefResult;
}

/** MCP tool name reported in every result. */
export const SUBNET_UPGRADE_PR_BRIEF_TOOL_NAME = "subnet-upgrade-pr-brief" as const;

const NONE_LINE = "- None";

const VERIFICATION_CHECKLIST: readonly string[] = [
  "- [ ] Test suite passes locally and in CI",
  "- [ ] Breaking changes are documented in the release notes",
  "- [ ] Downstream callers of breaking calls have been notified",
  "- [ ] Public repository link resolves",
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Collapse whitespace so every entry renders as a single Markdown line. */
function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function validateChange(change: unknown, index: number): BriefChange {
  if (!isPlainObject(change)) {
    throw new Error(`Invalid change at index ${index}: expected an object`);
  }
  const { callName, breaking, summary } = change;
  if (typeof callName !== "string" || callName.trim() === "") {
    throw new Error(`Invalid change at index ${index}: callName must be a non-empty string`);
  }
  if (typeof breaking !== "boolean") {
    throw new Error(`Invalid change at index ${index}: breaking must be a boolean`);
  }
  if (typeof summary !== "string" || summary.trim() === "") {
    throw new Error(`Invalid change at index ${index}: summary must be a non-empty string`);
  }
  return { callName: singleLine(callName), breaking, summary: singleLine(summary) };
}

/** Order breaking changes first, then by call name in code-unit order. */
function compareChanges(a: BriefChange, b: BriefChange): number {
  if (a.breaking !== b.breaking) return a.breaking ? -1 : 1;
  return a.callName < b.callName ? -1 : a.callName > b.callName ? 1 : 0;
}

function renderSection(title: string, lines: readonly string[]): string[] {
  return [`## ${title}`, "", ...(lines.length > 0 ? lines : [NONE_LINE]), ""];
}

/**
 * Render the Markdown PR brief for `repo` and `changes`.
 *
 * Throws when `repo` is blank, `changes` is not an array, or any change is
 * missing a non-empty `callName`, a boolean `breaking` flag or a non-empty
 * `summary`.
 */
export function renderPrBrief(repo: string, changes: readonly BriefChange[]): string {
  if (typeof repo !== "string" || repo.trim() === "") {
    throw new Error("Invalid repo: expected a non-empty string");
  }
  if (!Array.isArray(changes)) {
    throw new Error("Invalid changes: expected an array");
  }

  const sorted = changes.map(validateChange).sort(compareChanges);
  const entry = (change: BriefChange): string => `- \`${change.callName}\`: ${change.summary}`;
  const breaking = sorted.filter((change) => change.breaking).map(entry);
  const additive = sorted.filter((change) => !change.breaking).map(entry);

  return [
    "# Subnet upgrade PR brief",
    "",
    ...renderSection("Public repository", [`- ${singleLine(repo)}`]),
    ...renderSection("Breaking changes", breaking),
    ...renderSection("Additive changes", additive),
    ...renderSection("Verification checklist", VERIFICATION_CHECKLIST),
  ].join("\n");
}

/** Build the read-only MCP-style descriptor for the `subnet-upgrade-pr-brief` tool. */
export function buildSubnetUpgradePrBriefTool(): SubnetUpgradePrBriefTool {
  return {
    name: SUBNET_UPGRADE_PR_BRIEF_TOOL_NAME,
    description:
      "Render a deterministic Markdown PR brief for a subnet upgrade with repository, breaking changes, additive changes and a verification checklist.",
    readOnly: true,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["repo", "changes"],
      additionalProperties: false,
      properties: {
        repo: { type: "string", minLength: 1, description: "Public repository the PR targets, e.g. owner/repo." },
        changes: {
          type: "array",
          description: "Runtime calls changed by the upgrade.",
          items: {
            type: "object",
            required: ["callName", "breaking", "summary"],
            additionalProperties: false,
            properties: {
              callName: { type: "string", minLength: 1 },
              breaking: { type: "boolean" },
              summary: { type: "string", minLength: 1 },
            },
          },
        },
      },
    },
    handler: (args: SubnetUpgradePrBriefArgs): SubnetUpgradePrBriefResult => {
      const input = isPlainObject(args) ? args : ({} as Partial<SubnetUpgradePrBriefArgs>);
      return {
        toolName: SUBNET_UPGRADE_PR_BRIEF_TOOL_NAME,
        markdown: renderPrBrief(input.repo as string, input.changes as BriefChange[]),
      };
    },
  };
}
