import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildSubnetHyperparameterInspectorTool,
  formatRaoTao,
  hyperparameterInspectorToolDefinition,
  HYPERPARAMETER_INSPECTOR_TOOL,
  HYPERPARAMETER_INSPECTOR_TOOL_NAME,
  inspectSubnetHyperparameters,
  normalizeSnapshotSource,
  type HyperparameterSnapshotReader,
  type SnapshotSource,
  type SubnetHyperparameterInspector,
  type SubnetHyperparameterSnapshot,
} from "../src/subnet_hyperparameter_inspector_tool.js";

const NETUID = 76;
const BLOCK = 4_200_000;
const BLOCK_HASH = "0x" + "ab".repeat(32);
const TAO = 1_000_000_000n;

function source(overrides: Partial<SnapshotSource> = {}): SnapshotSource {
  return { network: "finney", block: BLOCK, blockHash: BLOCK_HASH, specVersion: 312, ...overrides };
}

function snapshot(overrides: Partial<SubnetHyperparameterSnapshot> = {}): SubnetHyperparameterSnapshot {
  return {
    netuid: NETUID,
    source: source(),
    tempo: 360,
    maxValidators: 64,
    weightsRateLimit: 100,
    activityCutoff: 5_000,
    registrationCostRao: 2n * TAO,
    ...overrides,
  };
}

function makeReader(snapshots: Map<number, SubnetHyperparameterSnapshot>): HyperparameterSnapshotReader {
  return { hyperparameterSnapshot: (netuid) => snapshots.get(netuid) };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(subnets: SubnetHyperparameterSnapshot[] = [snapshot()], guard = new CallGuard(openPolicy)) {
  const entries = subnets.map((s): [number, SubnetHyperparameterSnapshot] => [s.netuid, s]);
  return buildSubnetHyperparameterInspectorTool({
    reader: makeReader(new Map(entries)),
    guard,
    now: () => 0,
  });
}

describe("subnet hyperparameter inspector tool definition", () => {
  it("registers sn0_subnet_hyperparameter_inspector under the hub netuid", () => {
    const { definition, handlers } = setup();
    expect(HYPERPARAMETER_INSPECTOR_TOOL_NAME).toBe("subnet_hyperparameter_inspector");
    expect(HYPERPARAMETER_INSPECTOR_TOOL).toBe("sn0_subnet_hyperparameter_inspector");
    expect(definition.qualifiedName).toBe("sn0_subnet_hyperparameter_inspector");
    expect(definition.name).toBe("subnet_hyperparameter_inspector");
    expect(definition.subnetUid).toBe(0);
    expect(definition.inputSchema).toEqual({
      type: "object",
      properties: {
        netuid: { type: "integer", minimum: 0, maximum: 65_535, description: "Subnet netuid" },
      },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(definition.description).toContain("Read-only");
    expect(definition.description).toContain("Never signs or submits extrinsics");
    expect(Object.keys(handlers)).toEqual(["sn0_subnet_hyperparameter_inspector"]);
  });

  it("exposes the registry definition through hyperparameterInspectorToolDefinition", () => {
    expect(hyperparameterInspectorToolDefinition()).toEqual(setup().definition);
  });
});

describe("inspectSubnetHyperparameters", () => {
  it("reports every key hyperparameter with the source block metadata", () => {
    expect(inspectSubnetHyperparameters(snapshot())).toEqual({
      netuid: NETUID,
      source: { network: "finney", block: BLOCK, blockHash: BLOCK_HASH, specVersion: 312 },
      tempo: 360,
      maxValidators: 64,
      weightsRateLimit: 100,
      activityCutoff: 5_000,
      registrationCost: { rao: "2000000000", tao: "2.000000000" },
      summary:
        "SN76 at finney block #4200000: tempo 360 blocks/epoch, max validators 64, " +
        "weights rate limit 100 blocks, activity cutoff 5000 blocks, registration cost 2.000000000 TAO",
    });
  });

  it("preserves the source block for every subnet and boundary values", () => {
    const report = inspectSubnetHyperparameters(
      snapshot({
        netuid: 0,
        source: source({ block: 0, blockHash: null, specVersion: null }),
        tempo: 0,
        maxValidators: 0,
        weightsRateLimit: 65_535,
        activityCutoff: 65_535,
        registrationCostRao: 0n,
      }),
    );
    expect(report).toMatchObject({
      netuid: 0,
      source: { network: "finney", block: 0, blockHash: null, specVersion: null },
      tempo: 0,
      maxValidators: 0,
      weightsRateLimit: 65_535,
      activityCutoff: 65_535,
      registrationCost: { rao: "0", tao: "0.000000000" },
    });
    expect(report.summary).toContain("block #0");
    expect(report.summary).toContain("registration cost 0.000000000 TAO");
  });

  it("handles the largest u16 hyperparameters and largest u32 block", () => {
    const report = inspectSubnetHyperparameters(
      snapshot({
        netuid: 65_535,
        source: source({ block: 0xffff_ffff }),
        tempo: 65_535,
        maxValidators: 65_535,
        weightsRateLimit: 65_535,
        activityCutoff: 65_535,
        registrationCostRao: 123_456_789_012_345_678_901n,
      }),
    );
    expect(report.netuid).toBe(65_535);
    expect(report.source.block).toBe(0xffff_ffff);
    expect(report.tempo).toBe(65_535);
    expect(report.registrationCost).toEqual({
      rao: "123456789012345678901",
      tao: "123456789012.345678901",
    });
  });

  it("formats fractional and sub-TAO registration burns exactly", () => {
    const [oneRao, subTao, wholeTao, fractionalTao] = [
      1n,
      999_999_999n,
      TAO,
      1_500_000_001n,
    ].map((rao) => inspectSubnetHyperparameters(snapshot({ registrationCostRao: rao })).registrationCost);
    expect(oneRao).toEqual({ rao: "1", tao: "0.000000001" });
    expect(subTao).toEqual({ rao: "999999999", tao: "0.999999999" });
    expect(wholeTao).toEqual({ rao: "1000000000", tao: "1.000000000" });
    expect(fractionalTao).toEqual({ rao: "1500000001", tao: "1.500000001" });
  });

  it("accepts a bare block number as the source", () => {
    const report = inspectSubnetHyperparameters(snapshot({ source: 123_456 as unknown as SnapshotSource }));
    expect(report.source).toEqual({ network: "unknown", block: 123_456, blockHash: null, specVersion: null });
  });

  it("defaults missing source metadata fields", () => {
    const partial = { block: 42 } as unknown as SnapshotSource;
    expect(inspectSubnetHyperparameters(snapshot({ source: partial })).source).toEqual({
      network: "unknown",
      block: 42,
      blockHash: null,
      specVersion: null,
    });
    const empty = { block: 42, network: "", blockHash: "", specVersion: -1 } as unknown as SnapshotSource;
    expect(inspectSubnetHyperparameters(snapshot({ source: empty })).source).toEqual({
      network: "unknown",
      block: 42,
      blockHash: null,
      specVersion: null,
    });
  });

  it("rejects invalid netuids and hyperparameters", () => {
    for (const netuid of [-1, 65_536, 1.5, Number.NaN, "76", null, undefined]) {
      expect(() =>
        inspectSubnetHyperparameters(snapshot({ netuid } as unknown as Partial<SubnetHyperparameterSnapshot>)),
      ).toThrow("netuid must be an integer between 0 and 65535");
    }
    for (const field of ["tempo", "maxValidators", "weightsRateLimit", "activityCutoff"] as const) {
      for (const value of [-1, 65_536, 1.5, Number.NaN, "100", true]) {
        expect(() =>
          inspectSubnetHyperparameters(
            snapshot({ [field]: value } as unknown as Partial<SubnetHyperparameterSnapshot>),
          ),
        ).toThrow(`${field} must be an integer between 0 and 65535`);
      }
    }
  });

  it("rejects an invalid registration burn", () => {
    for (const registrationCostRao of [-1n, 2, "2000000000", null, undefined]) {
      expect(() =>
        inspectSubnetHyperparameters(
          snapshot({ registrationCostRao } as unknown as Partial<SubnetHyperparameterSnapshot>),
        ),
      ).toThrow("registrationCostRao must be a non-negative bigint rao amount");
    }
  });

  it("rejects invalid source metadata", () => {
    for (const block of [-1, 0x1_0000_0000, 1.5, Number.NaN, "4200000", null, undefined]) {
      expect(() =>
        inspectSubnetHyperparameters(
          snapshot({ source: source({ block: block as unknown as number }) }),
        ),
      ).toThrow(`source.block of subnet ${NETUID} must be an integer between 0 and 4294967295`);
    }
    for (const bad of [null, "4200000", [], {}]) {
      expect(() =>
        inspectSubnetHyperparameters(snapshot({ source: bad as unknown as SnapshotSource })),
      ).toThrow();
    }
    expect(() =>
      inspectSubnetHyperparameters(snapshot({ source: undefined as unknown as SnapshotSource })),
    ).toThrow(`source of subnet ${NETUID} must be an object with a block number`);
    expect(() =>
      inspectSubnetHyperparameters(snapshot({ source: {} as unknown as SnapshotSource })),
    ).toThrow(`source.block of subnet ${NETUID} must be an integer between 0 and 4294967295`);
  });

  it("rejects non-object snapshots", () => {
    for (const value of [undefined, null, 5, "snapshot", []]) {
      expect(() => inspectSubnetHyperparameters(value as unknown as SubnetHyperparameterSnapshot)).toThrow(
        "snapshot must be an object",
      );
    }
  });

  it("is deterministic, reads no external state, and does not mutate its input", () => {
    const input = snapshot();
    const before = structuredClone(input);
    const first = inspectSubnetHyperparameters(input);
    const second = inspectSubnetHyperparameters(input);
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(input).toEqual(before);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });

  it("echoes independent copies of the source metadata", () => {
    const input = snapshot();
    const report = inspectSubnetHyperparameters(input);
    expect(report.source).not.toBe(input.source);
    report.source.block = 1;
    expect(input.source.block).toBe(BLOCK);
  });
});

describe("normalizeSnapshotSource", () => {
  it("normalizes objects, bare block numbers and partial metadata", () => {
    expect(normalizeSnapshotSource(5, { block: 7 })).toEqual({
      network: "unknown",
      block: 7,
      blockHash: null,
      specVersion: null,
    });
    expect(normalizeSnapshotSource(5, 7)).toEqual({
      network: "unknown",
      block: 7,
      blockHash: null,
      specVersion: null,
    });
    expect(normalizeSnapshotSource(5, source())).toEqual(source());
  });

  it("rejects missing or non-integer block numbers", () => {
    for (const block of [-1, 0x1_0000_0000, 2.5, Number.NaN, "7", null]) {
      expect(() => normalizeSnapshotSource(5, { block })).toThrow(
        "source.block of subnet 5 must be an integer between 0 and 4294967295",
      );
    }
    expect(() => normalizeSnapshotSource(5, 0x1_0000_0000)).toThrow(
      "source block of subnet 5 must be an integer between 0 and 4294967295",
    );
    expect(() => normalizeSnapshotSource(5, null)).toThrow(
      "source of subnet 5 must be an object with a block number",
    );
  });
});

describe("formatRaoTao", () => {
  it("formats rao as a fixed nine-decimal TAO string", () => {
    expect(formatRaoTao(0n)).toBe("0.000000000");
    expect(formatRaoTao(1n)).toBe("0.000000001");
    expect(formatRaoTao(TAO)).toBe("1.000000000");
    expect(formatRaoTao(1_234_567_890_123n)).toBe("1234.567890123");
  });

  it("rejects negative or non-bigint amounts", () => {
    for (const value of [-1n, 5, "5", null, undefined]) {
      expect(() => formatRaoTao(value)).toThrow("rao must be a non-negative bigint rao amount");
    }
  });
});

describe("sn0_subnet_hyperparameter_inspector handler", () => {
  it("returns the same report as inspectSubnetHyperparameters", () => {
    const { handlers } = setup();
    expect(handlers[HYPERPARAMETER_INSPECTOR_TOOL]({ netuid: NETUID })).toEqual(
      inspectSubnetHyperparameters(snapshot()),
    );
  });

  it("serves the tool through handleMcpRequest", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_subnet_hyperparameter_inspector", arguments: { netuid: NETUID } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: Array<{ type: string; text: string }> };
    expect(content[0].type).toBe("text");
    expect(JSON.parse(content[0].text)).toMatchObject({
      netuid: NETUID,
      source: { network: "finney", block: BLOCK },
      tempo: 360,
      maxValidators: 64,
      weightsRateLimit: 100,
      activityCutoff: 5_000,
      registrationCost: { rao: "2000000000", tao: "2.000000000" },
    });
  });

  it("asks the guard to approve a non-mutating call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    setup([snapshot()], guard).handlers[HYPERPARAMETER_INSPECTOR_TOOL]({ netuid: NETUID });
    expect(seen).toEqual([
      {
        toolName: "sn0_subnet_hyperparameter_inspector",
        netuid: NETUID,
        mutatesState: false,
        payloadBytes: JSON.stringify({ netuid: NETUID }).length,
        timestampMs: 0,
      },
    ]);
  });

  it("rejects invalid arguments", () => {
    const handler = setup().handlers[HYPERPARAMETER_INSPECTOR_TOOL];
    expect(() => handler({})).toThrow("netuid must be an integer between 0 and 65535");
    expect(() => handler({ netuid: -1 })).toThrow(RangeError);
    expect(() => handler({ netuid: 65_536 })).toThrow("netuid must be an integer between 0 and 65535");
    expect(() => handler({ netuid: 1.5 })).toThrow("netuid must be an integer between 0 and 65535");
    expect(() => handler({ netuid: "76" })).toThrow("netuid must be an integer between 0 and 65535");
    expect(() => handler({ netuid: null })).toThrow(RangeError);
  });

  it("rejects every argument other than netuid as read-only, before consulting the guard", () => {
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 });
    const handler = setup([snapshot()], guard).handlers[HYPERPARAMETER_INSPECTOR_TOOL];
    for (const key of ["submit", "sign", "extrinsic", "call", "mnemonic", "seed", "privateKey", "verbose"]) {
      expect(() => handler({ netuid: NETUID, [key]: true })).toThrow(
        `unknown argument "${key}"; sn0_subnet_hyperparameter_inspector is read-only`,
      );
    }
    expect(() => handler({ verbose: true, netuid: NETUID })).toThrow('unknown argument "verbose"');
  });

  it("throws when the guard rejects the call", () => {
    const handler = setup([snapshot()], new CallGuard({ ...openPolicy, allowedNetuids: [1] })).handlers[
      HYPERPARAMETER_INSPECTOR_TOOL
    ];
    expect(() => handler({ netuid: NETUID })).toThrow(
      `guard rejected call: netuid ${NETUID} is not in the allowed netuids`,
    );
  });

  it("reports guard payload and rate limits as tool errors", () => {
    const small = setup([snapshot()], new CallGuard({ ...openPolicy, maxPayloadBytes: 5 })).handlers[
      HYPERPARAMETER_INSPECTOR_TOOL
    ];
    expect(() => small({ netuid: NETUID })).toThrow("payload");
    const limited = setup([snapshot()], new CallGuard({ ...openPolicy, maxCallsPerMinute: 1 })).handlers[
      HYPERPARAMETER_INSPECTOR_TOOL
    ];
    limited({ netuid: NETUID });
    expect(() => limited({ netuid: NETUID })).toThrow("rate limit");
  });

  it("reports a missing subnet as a tool error", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_subnet_hyperparameter_inspector", arguments: { netuid: 999 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_hyperparameter_inspector failed: subnet 999 does not exist",
    });
  });

  it("surfaces malformed snapshots from the reader as tool errors", () => {
    const bad = snapshot({ tempo: -1 });
    const { definition, handlers } = setup([bad]);
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "sn0_subnet_hyperparameter_inspector", arguments: { netuid: NETUID } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_subnet_hyperparameter_inspector failed: tempo must be an integer between 0 and 65535",
    });
  });

  it("lists the tool through tools/list", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest({ jsonrpc: "2.0", id: 4, method: "tools/list" }, [definition], handlers);
    expect(response.result).toEqual({
      tools: [
        {
          name: "sn0_subnet_hyperparameter_inspector",
          description: definition.description,
          inputSchema: definition.inputSchema,
        },
      ],
    });
  });

  it("returns a report typed as SubnetHyperparameterInspector", () => {
    const report: SubnetHyperparameterInspector = inspectSubnetHyperparameters(snapshot());
    expect(report.netuid).toBe(NETUID);
  });

  it("falls back to the reader's current block when the snapshot has no source block", () => {
    const snapshotWithoutBlock = { ...snapshot(), source: undefined as unknown as SnapshotSource };
    const reader: HyperparameterSnapshotReader = {
      hyperparameterSnapshot: () => snapshotWithoutBlock,
      currentBlock: () => 77_777,
    };
    const { handlers } = buildSubnetHyperparameterInspectorTool({
      reader,
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    expect(handlers[HYPERPARAMETER_INSPECTOR_TOOL]({ netuid: NETUID })).toMatchObject({
      source: { network: "unknown", block: 77_777, blockHash: null, specVersion: null },
    });
  });

  it("keeps the snapshot's own source block over the reader's current block", () => {
    const reader: HyperparameterSnapshotReader = {
      hyperparameterSnapshot: () => snapshot(),
      currentBlock: () => 77_777,
    };
    const { handlers } = buildSubnetHyperparameterInspectorTool({
      reader,
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    expect(handlers[HYPERPARAMETER_INSPECTOR_TOOL]({ netuid: NETUID })).toMatchObject({
      source: { network: "finney", block: BLOCK, blockHash: BLOCK_HASH, specVersion: 312 },
    });
  });

  it("uses a bare-block-number source as-is and ignores an invalid reader block", () => {
    const bareReader: HyperparameterSnapshotReader = {
      hyperparameterSnapshot: () => ({ ...snapshot(), source: 12_345 as unknown as SnapshotSource }),
      currentBlock: () => 77_777,
    };
    const bare = buildSubnetHyperparameterInspectorTool({
      reader: bareReader,
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    expect(bare.handlers[HYPERPARAMETER_INSPECTOR_TOOL]({ netuid: NETUID })).toMatchObject({
      source: { block: 12_345 },
    });

    const invalidReader: HyperparameterSnapshotReader = {
      hyperparameterSnapshot: () => ({ ...snapshot(), source: undefined as unknown as SnapshotSource }),
      currentBlock: () => -1,
    };
    const invalid = buildSubnetHyperparameterInspectorTool({
      reader: invalidReader,
      guard: new CallGuard(openPolicy),
      now: () => 0,
    });
    expect(() => invalid.handlers[HYPERPARAMETER_INSPECTOR_TOOL]({ netuid: NETUID })).toThrow(
      `source of subnet ${NETUID} must be an object with a block number`,
    );
  });
});
