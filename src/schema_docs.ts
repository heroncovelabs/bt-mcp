/**
 * Markdown reference documentation for MCP tool definitions.
 *
 * Output is deterministic: tools are sorted by name in code-unit order,
 * parameters keep their schema declaration order, and example arguments are
 * derived purely from the schema (`examples`, `default`, `enum`, then bounds
 * and type placeholders).
 */

/** MCP tool annotations relevant to documentation. */
export interface ToolDocAnnotations {
  readOnlyHint?: boolean;
}

/** The subset of an MCP tool definition used to render documentation. */
export interface ToolDocDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: ToolDocAnnotations;
}

type Schema = Record<string, unknown>;

const READ_ONLY_BADGE = "`read-only`";

function isPlainObject(value: unknown): value is Schema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareByName(a: ToolDocDefinition, b: ToolDocDefinition): number {
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return 0;
}

/** Escape text for a single markdown table cell. */
function escapeCell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function formatType(schema: Schema): string {
  const { type } = schema;
  if (typeof type === "string") return type;
  if (Array.isArray(type) && type.length > 0) return type.map(String).join(" | ");
  if (Array.isArray(schema.enum)) return "enum";
  return "any";
}

function formatConstraints(schema: Schema): string[] {
  const notes: string[] = [];
  if (Array.isArray(schema.enum)) {
    notes.push(`one of: ${schema.enum.map((v) => `\`${JSON.stringify(v)}\``).join(", ")}`);
  }
  if (typeof schema.minimum === "number") notes.push(`min: ${schema.minimum}`);
  if (typeof schema.maximum === "number") notes.push(`max: ${schema.maximum}`);
  if (typeof schema.pattern === "string") notes.push(`pattern: \`${schema.pattern}\``);
  if (schema.default !== undefined) notes.push(`default: \`${JSON.stringify(schema.default)}\``);
  return notes;
}

function describeParameter(schema: Schema): string {
  const description = typeof schema.description === "string" ? schema.description.trim() : "";
  const constraints = formatConstraints(schema);
  const parts = description ? [description] : [];
  if (constraints.length > 0) parts.push(`(${constraints.join("; ")})`);
  return parts.join(" ");
}

function exampleValue(schema: Schema): unknown {
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return schema.examples[0];
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];

  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "string":
      return "string";
    case "integer":
    case "number":
      if (typeof schema.minimum === "number") return schema.minimum;
      if (typeof schema.maximum === "number") return Math.min(schema.maximum, 0);
      return 0;
    case "boolean":
      return false;
    case "null":
      return null;
    case "array":
      return isPlainObject(schema.items) ? [exampleValue(schema.items)] : [];
    case "object":
      return exampleObject(schema);
    default:
      return null;
  }
}

function exampleObject(schema: Schema): Record<string, unknown> {
  const example: Record<string, unknown> = {};
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  for (const [name, property] of Object.entries(properties)) {
    example[name] = exampleValue(isPlainObject(property) ? property : {});
  }
  return example;
}

function renderParameters(schema: Schema): string[] {
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  const names = Object.keys(properties);
  if (names.length === 0) return ["_No parameters._"];

  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const lines = ["| Name | Type | Required | Description |", "| --- | --- | --- | --- |"];
  for (const name of names) {
    const property = isPlainObject(properties[name]) ? (properties[name] as Schema) : {};
    const cells = [
      `\`${escapeCell(name)}\``,
      escapeCell(formatType(property)),
      required.has(name) ? "yes" : "no",
      escapeCell(describeParameter(property)),
    ];
    lines.push(`| ${cells.join(" | ")} |`);
  }
  return lines;
}

function renderTool(tool: ToolDocDefinition): string {
  const schema = isPlainObject(tool.inputSchema) ? tool.inputSchema : {};
  const lines = [`## \`${tool.name}\``, ""];
  if (tool.annotations?.readOnlyHint === true) lines.push(READ_ONLY_BADGE, "");
  const description = tool.description?.trim();
  if (description) lines.push(description, "");
  lines.push("### Parameters", "", ...renderParameters(schema), "");
  lines.push("### Example", "", "```json", JSON.stringify(exampleObject(schema), null, 2), "```");
  return lines.join("\n");
}

/**
 * Render markdown reference documentation for a list of MCP tool definitions.
 *
 * Each tool gets a section with its name, a read-only badge when
 * `annotations.readOnlyHint` is `true`, its description, a parameters table
 * built from `inputSchema.properties`, and example JSON arguments.
 */
export function renderToolsMarkdown(toolDefinitions: readonly ToolDocDefinition[]): string {
  if (!Array.isArray(toolDefinitions)) {
    throw new TypeError("renderToolsMarkdown: toolDefinitions must be an array");
  }
  toolDefinitions.forEach((tool, index) => {
    if (!isPlainObject(tool) || typeof tool.name !== "string" || tool.name.trim() === "") {
      throw new TypeError(`renderToolsMarkdown: tool at index ${index} must have a non-empty name`);
    }
  });

  const sections = [...toolDefinitions].sort(compareByName).map(renderTool);
  const body = sections.length > 0 ? sections.join("\n\n") : "_No tools defined._";
  return `# Tool reference\n\n${body}\n`;
}
