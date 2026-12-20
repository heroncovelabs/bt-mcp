/**
 * Read-only MCP tool `arbos-skill-manifest`: structured offload and quote tool
 * metadata for Arbos agent messengers.
 *
 * An agent messenger routes a tool call either by offloading it to a local
 * skill (`kind: "offload"`) or by asking the user for a quote (`kind: "quote"`).
 * This module turns the messenger's skill entries into a deterministic manifest:
 * entries are validated, copied into fresh plain objects so later mutation of
 * the input cannot leak into the result, sorted by `name` in ascending UTF-16
 * code-unit order (never locale-dependent), and summarized as
 * `{ count, offloadCount, entries }`.
 *
 * `offloadCount` counts entries that are offload-eligible, i.e. entries with
 * `kind: "offload"` and `offloadEligible: true`. Entry objects carry `name`,
 * `kind`, `offloadEligible` and `description`.
 *
 * `buildArbosSkillManifestTool` returns the `arbos-skill-manifest` MCP tool
 * descriptor: read-only annotations (`readOnlyHint: true`, `destructiveHint:
 * false`, `idempotentHint: true`, `openWorldHint: false`), a JSON Schema with
 * an optional `entries` array, and a handler that builds the manifest from
 * `entries`. The handler rejects every other argument, so the tool stays
 * strictly read-only and cannot be steered into mutating calls.
 */

/** Routing kind of a skill: `offload` runs locally, `quote` asks the user. */
export type SkillKind = "offload" | "quote";

/** A skill entry accepted by `buildManifest` and the tool handler. */
export interface SkillEntry {
  name: string;
  kind: SkillKind;
  /** Whether the messenger is allowed to offload calls to this skill. */
  offloadEligible: boolean;
  description: string;
}

/** One validated manifest entry; a fresh copy of the source entry. */
export interface ManifestEntry {
  name: string;
  kind: SkillKind;
  offloadEligible: boolean;
  description: string;
}

/** Structured manifest returned to the agent messenger. */
export interface ManifestSummary {
  /** Number of entries in the manifest. */
  count: number;
  /** Entries with `kind: "offload"` and `offloadEligible: true`. */
  offloadCount: number;
  /** Entries sorted by `name` in ascending UTF-16 code-unit order. */
  entries: ManifestEntry[];
}

/** MCP-style read-only tool descriptor for `arbos-skill-manifest`. */
export interface ArbosSkillManifestTool {
  name: "arbos-skill-manifest";
  description: string;
  readOnly: true;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
  inputSchema: Record<string, unknown>;
  handler: (args?: Record<string, unknown>) => ManifestSummary;
}

/** MCP tool name reported in the descriptor. */
export const ARBOS_SKILL_MANIFEST_TOOL_NAME = "arbos-skill-manifest" as const;

/** Skill kinds a messenger can route, in schema enum order. */
export const SKILL_KINDS: readonly SkillKind[] = Object.freeze(["offload", "quote"]);

/** Tool name pattern enforced on every entry, so a name is safe to call. */
const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

/** Longest description accepted, keeping manifest responses concise. */
const MAX_DESCRIPTION_LENGTH = 512;

/** Thrown when manifest entries or handler arguments are malformed. */
export class SkillManifestError extends Error {
  constructor(message: string) {
    super(`SkillManifest: ${message}`);
    this.name = "SkillManifestError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function isSkillKind(value: unknown): value is SkillKind {
  return value === "offload" || value === "quote";
}

/** Compare strings by UTF-16 code unit, independent of locale settings. */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Allowed fields of a skill entry. */
const ENTRY_FIELDS: readonly string[] = Object.freeze(["description", "kind", "name", "offloadEligible"]);

/** Parse one skill entry into a fresh manifest entry. */
function parseEntry(raw: unknown, index: number): ManifestEntry {
  if (!isPlainObject(raw)) {
    throw new SkillManifestError(`entries[${index}] must be a skill entry object, got ${describeType(raw)}`);
  }
  for (const key of Object.keys(raw).sort(compareCodeUnits)) {
    if (!ENTRY_FIELDS.includes(key)) {
      throw new SkillManifestError(
        `entries[${index}] has unknown field "${key}"; allowed fields are ${ENTRY_FIELDS.join(", ")}`,
      );
    }
  }
  const { name, kind, offloadEligible, description } = raw;
  if (typeof name !== "string" || !SKILL_NAME_PATTERN.test(name)) {
    throw new SkillManifestError(
      `entries[${index}].name must match ${SKILL_NAME_PATTERN.source}, got ${typeof name === "string" ? JSON.stringify(name) : describeType(name)}`,
    );
  }
  if (!isSkillKind(kind)) {
    throw new SkillManifestError(
      `entries[${index}].kind must be "offload" or "quote", got ${typeof kind === "string" ? JSON.stringify(kind) : describeType(kind)}`,
    );
  }
  if (typeof offloadEligible !== "boolean") {
    throw new SkillManifestError(
      `entries[${index}].offloadEligible must be a boolean, got ${describeType(offloadEligible)}`,
    );
  }
  if (typeof description !== "string" || description.trim() === "") {
    throw new SkillManifestError(
      `entries[${index}].description must be a non-blank string, got ${typeof description === "string" ? JSON.stringify(description) : describeType(description)}`,
    );
  }
  const trimmed = description.trim();
  if (trimmed.length > MAX_DESCRIPTION_LENGTH) {
    throw new SkillManifestError(
      `entries[${index}].description must be at most ${MAX_DESCRIPTION_LENGTH} characters, got ${trimmed.length}`,
    );
  }
  return { name, kind, offloadEligible, description: trimmed };
}

/**
 * Validate and sort skill `entries` into a manifest summary.
 *
 * Entries are sorted by `name` with a UTF-16 code-unit comparison, so the
 * result does not depend on the runtime locale. `offloadCount` counts entries
 * whose `kind` is `"offload"` and whose `offloadEligible` is `true`.
 *
 * @throws SkillManifestError when `entries` is not an array or any entry is
 *   malformed (non-object, unknown field, bad name, kind, eligibility flag or
 *   blank description). The message names the offending `entries[i]`.
 */
export function buildManifest(entries: readonly SkillEntry[]): ManifestSummary {
  if (!Array.isArray(entries)) {
    throw new SkillManifestError(`entries must be an array of skill entries, got ${describeType(entries)}`);
  }
  const sorted = entries.map(parseEntry).sort((a, b) => compareCodeUnits(a.name, b.name));
  return {
    count: sorted.length,
    offloadCount: sorted.filter((entry) => entry.kind === "offload" && entry.offloadEligible).length,
    entries: sorted,
  };
}

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true as const,
  destructiveHint: false as const,
  idempotentHint: true as const,
  openWorldHint: false as const,
});

/** Clean copy of the tool descriptor's input schema. */
function manifestInputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      entries: {
        type: "array",
        description: "Skill entries to describe; omitted returns an empty manifest.",
        items: {
          type: "object",
          required: ["name", "kind", "offloadEligible", "description"],
          additionalProperties: false,
          properties: {
            name: { type: "string", minLength: 1, maxLength: 64, pattern: SKILL_NAME_PATTERN.source },
            kind: { type: "string", enum: [...SKILL_KINDS] },
            offloadEligible: { type: "boolean" },
            description: { type: "string", minLength: 1, maxLength: MAX_DESCRIPTION_LENGTH },
          },
        },
      },
    },
    additionalProperties: false,
  };
}

/**
 * Build the read-only MCP-style descriptor for `arbos-skill-manifest`.
 *
 * The descriptor is named `arbos-skill-manifest`, is pinned read-only and
 * carries an input schema with an optional `entries` array together with a
 * handler. The handler validates `entries` from its arguments through
 * `buildManifest`, so malformed arguments are rejected with
 * `SkillManifestError`, and a successful call returns the sorted
 * `ManifestSummary`. Omitted arguments (or an omitted `entries`) return an
 * empty manifest, and any other argument is rejected as read-only.
 */
export function buildArbosSkillManifestTool(): ArbosSkillManifestTool {
  return {
    name: ARBOS_SKILL_MANIFEST_TOOL_NAME,
    description:
      "Read-only skill manifest for Arbos agent messengers: offload and quote routing metadata " +
      "for each skill, sorted by name.",
    readOnly: true,
    annotations: { ...READ_ONLY_ANNOTATIONS },
    inputSchema: manifestInputSchema(),
    handler: (args?: Record<string, unknown>): ManifestSummary => {
      if (args === undefined) return buildManifest([]);
      if (!isPlainObject(args)) {
        throw new SkillManifestError(`arguments must be an object, got ${describeType(args)}`);
      }
      for (const key of Object.keys(args).sort(compareCodeUnits)) {
        if (key !== "entries") {
          throw new SkillManifestError(
            `unknown argument "${key}"; ${ARBOS_SKILL_MANIFEST_TOOL_NAME} is read-only (only "entries" is accepted)`,
          );
        }
      }
      if (!Object.hasOwn(args, "entries") || args.entries === undefined) return buildManifest([]);
      return buildManifest(args.entries as readonly SkillEntry[]);
    },
  };
}
