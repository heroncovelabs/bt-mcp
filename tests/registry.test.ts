import { describe, expect, it } from "vitest";
import {
  buildToolRegistry,
  qualifyToolName,
  type RegisteredTool,
  type SubnetManifest,
  type SubnetTool,
} from "../src/registry.js";
import {
  qualifyToolName as indexQualifyToolName,
  type SubnetToolDefinition,
} from "../src/index.js";

function schema(properties: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "object", properties };
}

function manifestTool(
  name: string,
  description: string,
  inputSchema: Record<string, unknown> = schema(),
): SubnetTool {
  return { name, description, inputSchema };
}

describe("qualifyToolName", () => {
  it("re-exports the hub's existing qualifier", () => {
    expect(qualifyToolName).toBe(indexQualifyToolName);
  });

  it("prefixes the netuid and normalizes the raw name", () => {
    expect(qualifyToolName(76, "Prepare PR Fix")).toBe("sn76_prepare_pr_fix");
    expect(qualifyToolName(75, "put-artifact")).toBe("sn75_put_artifact");
  });

  it("is deterministic for the exact boundary netuid 0", () => {
    expect(qualifyToolName(0, "Genesis")).toBe("sn0_genesis");
    expect(qualifyToolName(0, "Genesis")).toBe(qualifyToolName(0, "Genesis"));
  });

  it("collapses separators and trims leading/trailing underscores", () => {
    expect(qualifyToolName(7, "  Hello,  World!  ")).toBe("sn7_hello_world");
    expect(qualifyToolName(7, "__Already_Qualified__")).toBe("sn7_already_qualified");
    expect(qualifyToolName(7, "a---b!!!c")).toBe("sn7_a_b_c");
  });

  it("falls back to 'tool' when nothing usable remains", () => {
    expect(qualifyToolName(3, "")).toBe("sn3_tool");
    expect(qualifyToolName(3, "   ")).toBe("sn3_tool");
    expect(qualifyToolName(3, "!!!")).toBe("sn3_tool");
  });
});

describe("buildToolRegistry", () => {
  it("returns an empty registry for empty input", () => {
    expect(buildToolRegistry([])).toEqual([]);
  });

  it("registers a tool at the exact boundary netuid 0 with the full shape", () => {
    const inputSchema = schema({ prompt: { type: "string" } });

    const result = buildToolRegistry([
      {
        netuid: 0,
        tools: [
          {
            name: "Generate",
            description: "Generate text",
            inputSchema,
          },
        ],
      },
    ]);

    const expected: RegisteredTool[] = [
      {
        subnetUid: 0,
        name: "Generate",
        description: "Generate text",
        inputSchema,
        qualifiedName: "sn0_generate",
      },
    ];
    expect(result).toEqual(expected);
  });

  it("preserves raw tool names and schemas while assigning subnetUid and qualifiedName", () => {
    const firstSchema = schema({ issue: { type: "number" } });
    const secondSchema = schema({ path: { type: "string" } });

    const result = buildToolRegistry([
      {
        netuid: 76,
        tools: [
          {
            name: "Prepare PR Fix",
            description: "Prepare a pull-request fix",
            inputSchema: firstSchema,
          },
        ],
      },
      {
        netuid: 75,
        tools: [
          {
            name: "put-artifact",
            description: "Store an artifact",
            inputSchema: secondSchema,
          },
        ],
      },
    ]);

    const expected: RegisteredTool[] = [
      {
        subnetUid: 75,
        name: "put-artifact",
        description: "Store an artifact",
        inputSchema: secondSchema,
        qualifiedName: "sn75_put_artifact",
      },
      {
        subnetUid: 76,
        name: "Prepare PR Fix",
        description: "Prepare a pull-request fix",
        inputSchema: firstSchema,
        qualifiedName: "sn76_prepare_pr_fix",
      },
    ];
    expect(result).toEqual(expected);
  });

  it("returns records that satisfy the existing SubnetToolDefinition contract", () => {
    const [registered] = buildToolRegistry([
      {
        netuid: 9,
        tools: [
          {
            name: "Subnet Info",
            description: "Read subnet info",
            inputSchema: schema({ netuid: { type: "number" } }),
          },
        ],
      },
    ]);

    const expected: RegisteredTool = {
      subnetUid: 9,
      name: "Subnet Info",
      description: "Read subnet info",
      inputSchema: schema({ netuid: { type: "number" } }),
      qualifiedName: "sn9_subnet_info",
    };
    const definition: SubnetToolDefinition = registered;

    expect(registered).toEqual(expected);
    expect(definition.subnetUid).toBe(9);
    expect(definition.name).toBe("Subnet Info");
  });

  it("sorts deterministically by qualifiedName regardless of input order", () => {
    const manifests: SubnetManifest[] = [
      {
        netuid: 5,
        tools: [manifestTool("Zulu", "z"), manifestTool("Alpha", "a")],
      },
      {
        netuid: 2,
        tools: [manifestTool("Beta", "b")],
      },
    ];

    const forward = buildToolRegistry(manifests);
    const reversed = buildToolRegistry([manifests[1], manifests[0]]);

    expect(forward.map((entry) => entry.qualifiedName)).toEqual([
      "sn2_beta",
      "sn5_alpha",
      "sn5_zulu",
    ]);
    expect(reversed).toEqual(forward);
  });

  it("returns unique qualified names and does not mutate the input manifests", () => {
    const manifests: SubnetManifest[] = [
      {
        netuid: 1,
        tools: [manifestTool("Bravo", "b"), manifestTool("Alpha", "a")],
      },
      {
        netuid: 2,
        tools: [manifestTool("Charlie", "c")],
      },
    ];
    const snapshot = JSON.stringify(manifests);

    const result = buildToolRegistry(manifests);

    expect(new Set(result.map((entry) => entry.qualifiedName)).size).toBe(
      result.length,
    );
    expect(JSON.stringify(manifests)).toBe(snapshot);
  });

  it("allows the same raw tool name on different netuids", () => {
    const result = buildToolRegistry([
      { netuid: 1, tools: [manifestTool("Status", "one")] },
      { netuid: 2, tools: [manifestTool("Status", "two")] },
    ]);

    expect(
      result.map((entry) => ({
        subnetUid: entry.subnetUid,
        name: entry.name,
        qualifiedName: entry.qualifiedName,
      })),
    ).toEqual([
      { subnetUid: 1, name: "Status", qualifiedName: "sn1_status" },
      { subnetUid: 2, name: "Status", qualifiedName: "sn2_status" },
    ]);
  });

  it("rejects a negative netuid", () => {
    expect(() => buildToolRegistry([{ netuid: -1, tools: [] }])).toThrow(/netuid/i);
  });

  it("rejects non-integer and non-numeric netuids", () => {
    const invalidNetuids: unknown[] = [
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "1",
      null,
      undefined,
    ];

    for (const netuid of invalidNetuids) {
      expect(() =>
        buildToolRegistry([{ netuid, tools: [] } as unknown as SubnetManifest]),
      ).toThrow(/netuid/i);
    }
  });

  it("rejects a non-array manifests argument", () => {
    expect(() => buildToolRegistry(null as unknown as SubnetManifest[])).toThrow(
      TypeError,
    );
    expect(() => buildToolRegistry({} as unknown as SubnetManifest[])).toThrow(
      TypeError,
    );
  });

  it("rejects a manifest that is not an object", () => {
    expect(() => buildToolRegistry([null] as unknown as SubnetManifest[])).toThrow(
      TypeError,
    );
    expect(() => buildToolRegistry([42] as unknown as SubnetManifest[])).toThrow(
      TypeError,
    );
  });

  it("rejects manifests whose tools are missing or not an array", () => {
    expect(() =>
      buildToolRegistry([{ netuid: 1 } as unknown as SubnetManifest]),
    ).toThrow(/tools/i);
    expect(() =>
      buildToolRegistry([{ netuid: 1, tools: {} } as unknown as SubnetManifest]),
    ).toThrow(/tools/i);
  });

  it("rejects malformed tool entries", () => {
    expect(() =>
      buildToolRegistry([
        { netuid: 1, tools: [null] },
      ] as unknown as SubnetManifest[]),
    ).toThrow(TypeError);
    expect(() =>
      buildToolRegistry([
        { netuid: 1, tools: [{ description: "no name", inputSchema: schema() }] },
      ] as unknown as SubnetManifest[]),
    ).toThrow(/name/i);
    expect(() =>
      buildToolRegistry([
        { netuid: 1, tools: [{ name: 42, inputSchema: schema() }] },
      ] as unknown as SubnetManifest[]),
    ).toThrow(/name/i);
    expect(() =>
      buildToolRegistry([
        {
          netuid: 1,
          tools: [{ name: "Bad", description: 42, inputSchema: schema() }],
        },
      ] as unknown as SubnetManifest[]),
    ).toThrow(/description/i);
  });

  it("rejects a tool with a missing inputSchema", () => {
    expect(() =>
      buildToolRegistry([
        { netuid: 1, tools: [{ name: "NoSchema", description: "missing" }] },
      ] as unknown as SubnetManifest[]),
    ).toThrow(/missing inputSchema/i);
  });

  it("rejects null and non-object inputSchema values", () => {
    const invalidSchemas: unknown[] = [null, "schema", 42, [], true];

    for (const inputSchema of invalidSchemas) {
      expect(() =>
        buildToolRegistry([
          {
            netuid: 1,
            tools: [{ name: "Bad", description: "bad schema", inputSchema }],
          },
        ] as unknown as SubnetManifest[]),
      ).toThrow(/inputSchema/i);
    }
  });

  it("rejects a normalization collision within one manifest", () => {
    expect(() =>
      buildToolRegistry([
        {
          netuid: 4,
          tools: [
            { name: "Foo Bar", description: "first", inputSchema: schema() },
            { name: "foo_bar", description: "second", inputSchema: schema() },
          ],
        },
      ]),
    ).toThrow(/duplicate.*sn4_foo_bar/i);
  });

  it("rejects a normalization collision across manifests with the same netuid", () => {
    expect(() =>
      buildToolRegistry([
        {
          netuid: 4,
          tools: [{ name: "Foo Bar", description: "first", inputSchema: schema() }],
        },
        {
          netuid: 4,
          tools: [{ name: "foo bar", description: "second", inputSchema: schema() }],
        },
      ]),
    ).toThrow(/duplicate.*sn4_foo_bar/i);
  });

  it("rejects collisions created by the fallback tool name", () => {
    expect(() =>
      buildToolRegistry([
        {
          netuid: 0,
          tools: [
            { name: "!!!", description: "first", inputSchema: schema() },
            { name: "tool", description: "second", inputSchema: schema() },
          ],
        },
      ]),
    ).toThrow(/duplicate.*sn0_tool/i);
  });
});