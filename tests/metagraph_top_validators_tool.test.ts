import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  buildMetagraphTopValidatorsTool,
  DEFAULT_TOP_VALIDATORS_LIMIT,
  MAX_TOP_VALIDATORS_LIMIT,
  METAGRAPH_TOP_VALIDATORS_TOOL,
  rankMetagraphValidators,
  type MetagraphTopValidatorsReport,
  type MetagraphValidator,
  type MetagraphValidatorSnapshot,
} from "../src/metagraph_top_validators_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

function validators(entries: ReadonlyArray<readonly [number, number]>): MetagraphValidator[] {
  return entries.map(([uid, totalStake]) => ({ uid, hotkey: `hk${uid}`, totalStake }));
}

function snapshot(list: readonly MetagraphValidator[], block = 5_000): MetagraphValidatorSnapshot {
  return { block, validators: list };
}

function setup(snap: MetagraphValidatorSnapshot = snapshot(validators([
  [0, 10],
  [1, 300],
  [2, 50],
  [3, 300],
  [4, 0],
])), policy: Partial<GuardPolicy> = {}) {
  const guard = new CallGuard({ ...openPolicy, ...policy });
  const tool = buildMetagraphTopValidatorsTool({ snapshot: snap, guard, now: () => 0 });
  return { tool, guard, handler: tool.handlers[METAGRAPH_TOP_VALIDATORS_TOOL] };
}

describe("rankMetagraphValidators", () => {
  it("ranks validators by total stake descending", () => {
    const ranking = rankMetagraphValidators(validators([[0, 10], [1, 300], [2, 50], [3, 300], [4, 0]]));
    expect(ranking.validatorCount).toBe(5);
    expect(ranking.totalStake).toBe(660);
    expect(ranking.limit).toBe(DEFAULT_TOP_VALIDATORS_LIMIT);
    expect(ranking.validators.map((v) => [v.rank, v.uid, v.totalStake])).toEqual([
      [1, 1, 300],
      [2, 3, 300],
      [3, 2, 50],
      [4, 0, 10],
      [5, 4, 0],
    ]);
  });

  it("breaks stake ties by ascending uid regardless of input order", () => {
    const tied = validators([[9, 100], [2, 100], [5, 100], [0, 100]]);
    const expected = [0, 2, 5, 9];
    expect(rankMetagraphValidators(tied).validators.map((v) => v.uid)).toEqual(expected);
    expect(rankMetagraphValidators([...tied].reverse()).validators.map((v) => v.uid)).toEqual(expected);
    expect(rankMetagraphValidators([tied[2], tied[0], tied[3], tied[1]]).validators.map((v) => v.uid)).toEqual(
      expected,
    );
  });

  it("returns the top `limit` validators and reports the pre-limit count and total", () => {
    const list = validators([[0, 1], [1, 2], [2, 3], [3, 4], [4, 5]]);
    const ranking = rankMetagraphValidators(list, 2);
    expect(ranking.limit).toBe(2);
    expect(ranking.validatorCount).toBe(5);
    expect(ranking.totalStake).toBe(15);
    expect(ranking.validators.map((v) => [v.rank, v.uid])).toEqual([
      [1, 4],
      [2, 3],
    ]);
  });

  it("keeps 1-based ranks from the full ranking when limited", () => {
    const ranking = rankMetagraphValidators(validators([[7, 1], [3, 8], [5, 5], [1, 9]]), 1);
    expect(ranking.validators).toEqual([
      // 9 / 23 = 0.3913043478..., rounded to 6 decimals.
      { rank: 1, uid: 1, hotkey: "hk1", totalStake: 9, stakeShare: 0.391304 },
    ]);
  });

  it("returns every validator when the limit exceeds the validator count", () => {
    const ranking = rankMetagraphValidators(validators([[0, 1], [1, 2]]), MAX_TOP_VALIDATORS_LIMIT);
    expect(ranking.limit).toBe(MAX_TOP_VALIDATORS_LIMIT);
    expect(ranking.validators.map((v) => v.uid)).toEqual([1, 0]);
  });

  it("uses DEFAULT_TOP_VALIDATORS_LIMIT when limit is omitted", () => {
    const many = Array.from({ length: DEFAULT_TOP_VALIDATORS_LIMIT + 5 }, (_, uid) => ({
      uid,
      hotkey: `hk${uid}`,
      totalStake: uid + 1,
    }));
    const ranking = rankMetagraphValidators(many);
    expect(ranking.validators).toHaveLength(DEFAULT_TOP_VALIDATORS_LIMIT);
    expect(ranking.validators[0].uid).toBe(DEFAULT_TOP_VALIDATORS_LIMIT + 4);
    expect(ranking.validatorCount).toBe(DEFAULT_TOP_VALIDATORS_LIMIT + 5);
  });

  it("handles an empty validator list", () => {
    expect(rankMetagraphValidators([], 3)).toEqual({
      validatorCount: 0,
      totalStake: 0,
      limit: 3,
      validators: [],
    });
  });

  it("handles a single validator", () => {
    expect(rankMetagraphValidators(validators([[0, 12.5]]))).toEqual({
      validatorCount: 1,
      totalStake: 12.5,
      limit: DEFAULT_TOP_VALIDATORS_LIMIT,
      validators: [{ rank: 1, uid: 0, hotkey: "hk0", totalStake: 12.5, stakeShare: 1 }],
    });
  });

  it("orders zero-stake validators by ascending uid with a zero stake share", () => {
    const ranking = rankMetagraphValidators(validators([[6, 0], [2, 0], [4, 0]]));
    expect(ranking.totalStake).toBe(0);
    expect(ranking.validators.map((v) => [v.rank, v.uid, v.stakeShare])).toEqual([
      [1, 2, 0],
      [2, 4, 0],
      [3, 6, 0],
    ]);
    for (const validator of ranking.validators) {
      expect(Object.is(validator.stakeShare, -0)).toBe(false);
    }
  });

  it("computes stake shares rounded to 6 decimals", () => {
    const ranking = rankMetagraphValidators(validators([[0, 1], [1, 1], [2, 1]]));
    expect(ranking.validators.map((v) => v.stakeShare)).toEqual([0.333333, 0.333333, 0.333333]);
    expect(Object.is(ranking.validators[0].stakeShare, -0)).toBe(false);

    const uneven = rankMetagraphValidators(validators([[5, 1], [2, 7]]));
    expect(uneven.totalStake).toBe(8);
    expect(uneven.validators.map((v) => [v.uid, v.stakeShare])).toEqual([
      [2, 0.875],
      [5, 0.125],
    ]);
  });

  it("computes consistent shares that sum to the total stake", () => {
    const ranking = rankMetagraphValidators(validators([[0, 100], [1, 200], [2, 300], [3, 400]]));
    expect(ranking.totalStake).toBe(1_000);
    expect(ranking.validators.map((v) => v.stakeShare)).toEqual([0.4, 0.3, 0.2, 0.1]);
  });

  it("accepts `stake` as an alias for `totalStake`", () => {
    const asStake = [{ uid: 1, hotkey: "hk1", stake: 4 }, { uid: 2, hotkey: "hk2", stake: 9 }] as unknown as
      MetagraphValidator[];
    const ranking = rankMetagraphValidators(asStake);
    expect(ranking.validators.map((v) => [v.uid, v.totalStake])).toEqual([
      [2, 9],
      [1, 4],
    ]);
    expect(ranking.totalStake).toBe(13);
  });

  it("ignores additional metagraph fields on validators", () => {
    const list = [
      { uid: 0, hotkey: "hk0", totalStake: 5, stake: 10_000, trust: 0.1 },
      { uid: 1, hotkey: "hk1", totalStake: 7, neuron: { extra: true } },
    ] as unknown as MetagraphValidator[];
    const ranking = rankMetagraphValidators(list);
    expect(ranking.validators.map((v) => [v.uid, v.totalStake])).toEqual([
      [1, 7],
      [0, 5],
    ]);
  });

  it("does not mutate its input and is deterministic across calls", () => {
    const input = validators([[3, 10], [1, 30], [2, 20]]);
    const before = structuredClone(input);
    const first = rankMetagraphValidators(input, 2);
    expect(rankMetagraphValidators(input, 2)).toEqual(first);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
    expect(input).toEqual(before);
  });

  it("normalizes negative zero stake and total without negative zero output", () => {
    const ranking = rankMetagraphValidators([
      { uid: 0, hotkey: "hk0", totalStake: -0 },
      { uid: 1, hotkey: "hk1", totalStake: 0 },
    ]);
    expect(Object.is(ranking.totalStake, -0)).toBe(false);
    for (const validator of ranking.validators) {
      expect(Object.is(validator.totalStake, -0)).toBe(false);
      expect(Object.is(validator.stakeShare, -0)).toBe(false);
    }
    expect(ranking.totalStake).toBe(0);
  });

  it("handles maximum uid and fractional total stake", () => {
    const ranking = rankMetagraphValidators([
      { uid: 65_535, hotkey: "hkmax", totalStake: 0.000000001 },
      { uid: 0, hotkey: "hkzero", totalStake: 0 },
    ]);
    expect(ranking.validators.map((v) => v.uid)).toEqual([65_535, 0]);
    expect(ranking.validators[0].totalStake).toBe(0.000000001);
  });

  it("rejects non-array input", () => {
    expect(() => rankMetagraphValidators(null as unknown as MetagraphValidator[])).toThrow(
      "validators must be an array",
    );
    expect(() => rankMetagraphValidators(undefined as unknown as MetagraphValidator[])).toThrow(
      "validators must be an array",
    );
  });

  it("rejects malformed validators", () => {
    const one = (patch: Record<string, unknown>) => () =>
      rankMetagraphValidators([{ ...validators([[0, 1]])[0], ...patch }] as MetagraphValidator[]);

    expect(() => rankMetagraphValidators([null as unknown as MetagraphValidator])).toThrow(
      "validators[0] must be an object",
    );
    expect(() => rankMetagraphValidators(["x" as unknown as MetagraphValidator])).toThrow(
      "validators[0] must be an object",
    );
    expect(() => rankMetagraphValidators([[] as unknown as MetagraphValidator])).toThrow(
      "validators[0] must be an object",
    );
    for (const uid of [-1, 65_536, 1.5, "0", Number.NaN]) {
      expect(one({ uid })).toThrow("validators[0].uid must be an integer between 0 and 65535");
    }
    for (const hotkey of ["", 7, null, undefined]) {
      expect(one({ hotkey })).toThrow("validators[0].hotkey must be a non-empty string");
    }
    for (const totalStake of [-0.1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, "1"]) {
      expect(one({ totalStake })).toThrow("validators[0].totalStake must be a finite non-negative number");
    }
  });

  it("rejects duplicate uids", () => {
    expect(() =>
      rankMetagraphValidators([
        { uid: 2, hotkey: "hk-a", totalStake: 1 },
        { uid: 2, hotkey: "hk-b", totalStake: 2 },
      ]),
    ).toThrow("duplicate validator uid 2");
  });

  it("rejects invalid limits", () => {
    const list = validators([[0, 1]]);
    for (const limit of [0, -1, 1.5, MAX_TOP_VALIDATORS_LIMIT + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => rankMetagraphValidators(list, limit)).toThrow(
        `limit must be an integer between 1 and ${MAX_TOP_VALIDATORS_LIMIT}`,
      );
    }
    expect(() => rankMetagraphValidators(list, "2" as unknown as number)).toThrow("limit must be an integer");
  });
});

describe("buildMetagraphTopValidatorsTool", () => {
  it("exposes the qualified sn0 tool definition", () => {
    const { tool } = setup();
    expect(METAGRAPH_TOP_VALIDATORS_TOOL).toBe("sn0_metagraph_top_validators");
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "metagraph_top_validators",
      qualifiedName: "sn0_metagraph_top_validators",
    });
    expect(tool.definition.inputSchema).toEqual({
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_TOP_VALIDATORS_LIMIT,
          default: DEFAULT_TOP_VALIDATORS_LIMIT,
          description: `Maximum number of validators to return (default ${DEFAULT_TOP_VALIDATORS_LIMIT})`,
        },
      },
      required: [],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_metagraph_top_validators"]);
  });

  it("ranks the injected snapshot for the default limit", () => {
    const { handler } = setup();
    const report = handler({}) as MetagraphTopValidatorsReport;
    expect(report).toEqual({
      block: 5_000,
      validatorCount: 5,
      totalStake: 660,
      limit: DEFAULT_TOP_VALIDATORS_LIMIT,
      validators: [
        { rank: 1, uid: 1, hotkey: "hk1", totalStake: 300, stakeShare: 0.454545 },
        { rank: 2, uid: 3, hotkey: "hk3", totalStake: 300, stakeShare: 0.454545 },
        { rank: 3, uid: 2, hotkey: "hk2", totalStake: 50, stakeShare: 0.075758 },
        { rank: 4, uid: 0, hotkey: "hk0", totalStake: 10, stakeShare: 0.015152 },
        { rank: 5, uid: 4, hotkey: "hk4", totalStake: 0, stakeShare: 0 },
      ],
    });
  });

  it("honours the configured limit", () => {
    const { handler } = setup();
    const report = handler({ limit: 2 }) as MetagraphTopValidatorsReport;
    expect(report.limit).toBe(2);
    expect(report.validatorCount).toBe(5);
    expect(report.validators.map((v) => [v.rank, v.uid])).toEqual([
      [1, 1],
      [2, 3],
    ]);
  });

  it("is deterministic across repeated calls and does not mutate the snapshot", () => {
    const snap = snapshot(validators([[0, 10], [1, 30], [2, 20]]), 77);
    const before = structuredClone(snap);
    const { handler } = setup(snap);
    expect(handler({ limit: 3 })).toEqual(handler({ limit: 3 }));
    expect(snap).toEqual(before);
  });

  it("reports the same ranking for any snapshot order, breaking ties by uid", () => {
    const tied = validators([[9, 50], [3, 50], [6, 80], [1, 50]]);
    const forward = setup(snapshot(tied)).handler({ limit: 4 });
    const reversed = setup(snapshot([...tied].reverse())).handler({ limit: 4 });
    expect(reversed).toEqual(forward);
    expect((forward as MetagraphTopValidatorsReport).validators.map((v) => v.uid)).toEqual([6, 1, 3, 9]);
  });

  it("handles an empty metagraph snapshot", () => {
    const { handler } = setup(snapshot([], 42));
    expect(handler({})).toEqual({
      block: 42,
      validatorCount: 0,
      totalStake: 0,
      limit: DEFAULT_TOP_VALIDATORS_LIMIT,
      validators: [],
    });
  });

  it("rejects invalid arguments", () => {
    const { handler } = setup();
    expect(() => handler({ limit: 0 })).toThrow(
      `limit must be an integer between 1 and ${MAX_TOP_VALIDATORS_LIMIT}`,
    );
    expect(() => handler({ limit: -1 })).toThrow(RangeError);
    expect(() => handler({ limit: 1.5 })).toThrow(RangeError);
    expect(() => handler({ limit: MAX_TOP_VALIDATORS_LIMIT + 1 })).toThrow(RangeError);
    expect(() => handler({ limit: "3" })).toThrow(RangeError);
    expect(() => handler({ verbose: true })).toThrow('unknown argument "verbose"');
    expect(() => handler({ validators: [] })).toThrow('unknown argument "validators"');
  });

  it("refuses extrinsic-style arguments without consulting the guard", () => {
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 });
    let checks = 0;
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      checks += 1;
      return check(req);
    };
    const handler = buildMetagraphTopValidatorsTool({
      snapshot: snapshot(validators([[0, 1]])),
      guard,
      now: () => 0,
    }).handlers[METAGRAPH_TOP_VALIDATORS_TOOL];
    for (const key of ["call", "extrinsic", "mnemonic", "privateKey", "seed", "sign", "signature", "submit"]) {
      expect(() => handler({ [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_metagraph_top_validators" is read-only (argument "${key}")`,
      );
    }
    expect(checks).toBe(0);
  });

  it("asks the guard to approve a non-mutating hub call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    const tool = buildMetagraphTopValidatorsTool({
      snapshot: snapshot(validators([[0, 1]])),
      guard,
      now: () => 123,
    });
    tool.handlers[METAGRAPH_TOP_VALIDATORS_TOOL]({ limit: 4 });
    expect(seen).toEqual([
      {
        toolName: "sn0_metagraph_top_validators",
        netuid: 0,
        mutatesState: false,
        payloadBytes: JSON.stringify({ limit: 4 }).length,
        timestampMs: 123,
      },
    ]);
  });

  it("honours the guard netuid allow-list, payload limit and rate limit", () => {
    const denied = setup(undefined, { allowedNetuids: [1] });
    expect(() => denied.handler({})).toThrow("guard rejected call: netuid 0 is not in the allowed netuids");

    const small = setup(undefined, { maxPayloadBytes: 1 });
    expect(() => small.handler({})).toThrow("payload of 2 bytes exceeds the limit of 1 bytes");

    const limited = setup(undefined, { maxCallsPerMinute: 1 }).handler;
    limited({});
    expect(() => limited({})).toThrow("guard rejected call");
  });

  it("throws when the snapshot has invalid stake or duplicate uid", () => {
    expect(() => setup(snapshot(validators([[0, 1], [1, -1]]))).handler({})).toThrow(RangeError);
    expect(() => setup(snapshot(validators([[0, 1], [0, 2]]))).handler({})).toThrow(
      "duplicate validator uid 0",
    );
    expect(() => setup(snapshot(validators([[0, Number.NaN]]))).handler({})).toThrow(RangeError);
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_metagraph_top_validators", arguments: { limit: 3 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({
      block: 5_000,
      validatorCount: 5,
      totalStake: 660,
      limit: 3,
      validators: [
        { rank: 1, uid: 1 },
        { rank: 2, uid: 3 },
        { rank: 3, uid: 2 },
      ],
    });
  });

  it("lists the tool through handleMcpRequest tools/list", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({
      tools: [
        {
          name: "sn0_metagraph_top_validators",
          description: tool.definition.description,
          inputSchema: tool.definition.inputSchema,
        },
      ],
    });
  });

  it("reports handler failures as tool errors over MCP", () => {
    const { tool } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "sn0_metagraph_top_validators", arguments: { limit: 0 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message:
        `Tool sn0_metagraph_top_validators failed: limit must be an integer between 1 and ` +
        `${MAX_TOP_VALIDATORS_LIMIT}`,
    });
  });

  it("reports invalid snapshot data as tool errors over MCP", () => {
    const { tool } = setup(snapshot(validators([[0, 1], [0, 5]])));
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "sn0_metagraph_top_validators", arguments: {} },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_metagraph_top_validators failed: duplicate validator uid 0",
    });
  });
});
