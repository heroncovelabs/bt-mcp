import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  auditValidatorWeights,
  buildValidatorWeightsToolHandlers,
  listValidatorWeightsToolDefinitions,
  VALIDATOR_WEIGHTS_AUDIT_TOOL,
  type SubnetWeightsSnapshot,
  type WeightsReader,
} from "../src/validator_weights_tool.js";

const BLOCK = 10_000;

/** Tempo 99 gives 100-block epochs; reveal period 1 adds 100 blocks of delay. */
function healthySnapshot(overrides: Partial<SubnetWeightsSnapshot> = {}): SubnetWeightsSnapshot {
  return {
    tempo: 99,
    commitRevealEnabled: true,
    revealPeriodEpochs: 1,
    validators: [
      {
        uid: 3,
        hotkey: "hk3",
        lastUpdateBlock: 9_950,
        weights: [
          { uid: 11, weight: 30_000 },
          { uid: 10, weight: 30_000 },
          { uid: 12, weight: 20_000 },
        ],
      },
      {
        uid: 1,
        hotkey: "hk1",
        lastUpdateBlock: 9_900,
        weights: [
          { uid: 10, weight: 1 },
          { uid: 11, weight: 1 },
          { uid: 12, weight: 2 },
        ],
      },
    ],
    ...overrides,
  };
}

function makeReader(snapshots: Map<number, SubnetWeightsSnapshot>, block = BLOCK): WeightsReader {
  return {
    currentBlock: () => block,
    subnetWeights: (netuid) => snapshots.get(netuid),
  };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(snapshot = healthySnapshot(), policy: Partial<GuardPolicy> = {}) {
  return buildValidatorWeightsToolHandlers({
    reader: makeReader(new Map([[5, snapshot]])),
    guard: new CallGuard({ ...openPolicy, ...policy }),
    now: () => 0,
  });
}

describe("validator weights tool definition", () => {
  it("registers sn0_validator_weights_audit under the hub netuid", () => {
    const defs = listValidatorWeightsToolDefinitions();
    expect(VALIDATOR_WEIGHTS_AUDIT_TOOL).toBe("sn0_validator_weights_audit");
    expect(defs).toHaveLength(1);
    expect(defs[0]).toMatchObject({ qualifiedName: "sn0_validator_weights_audit", subnetUid: 0 });
    expect(defs[0].inputSchema).toMatchObject({ required: ["netuid"], additionalProperties: false });
  });
});

describe("auditValidatorWeights", () => {
  it("reports ok for a healthy subnet, validators sorted by uid", () => {
    const audit = auditValidatorWeights(5, BLOCK, healthySnapshot());
    expect(audit).toEqual({
      netuid: 5,
      block: BLOCK,
      tempo: 99,
      status: "ok",
      commitReveal: { enabled: true, revealPeriodEpochs: 1, revealDelayBlocks: 100 },
      thresholds: { maxWeightShare: 0.5, staleAfterEpochs: 2, staleAfterBlocks: 300 },
      validators: [
        {
          uid: 1,
          hotkey: "hk1",
          lastUpdateBlock: 9_900,
          blocksSinceUpdate: 100,
          stale: false,
          targetCount: 3,
          topTargetUid: 12,
          topTargetShare: 0.5,
        },
        {
          uid: 3,
          hotkey: "hk3",
          lastUpdateBlock: 9_950,
          blocksSinceUpdate: 50,
          stale: false,
          targetCount: 3,
          topTargetUid: 10,
          topTargetShare: 0.375,
        },
      ],
      findings: [],
    });
  });

  it("flags a validator whose top target exceeds maxWeightShare", () => {
    const audit = auditValidatorWeights(5, BLOCK, healthySnapshot(), 0.45);
    expect(audit.status).toBe("warn");
    expect(audit.findings).toEqual([
      {
        code: "weight_concentration",
        severity: "warn",
        uid: 1,
        message: "validator 1 puts 0.5 of its weight on uid 12 (max 0.45)",
      },
    ]);
  });

  it("allows a share exactly at the threshold and full concentration at 1", () => {
    const snapshot = healthySnapshot({
      validators: [{ uid: 0, hotkey: "hk0", lastUpdateBlock: BLOCK, weights: [{ uid: 4, weight: 9 }] }],
    });
    expect(auditValidatorWeights(5, BLOCK, snapshot, 1).findings).toEqual([]);
    expect(auditValidatorWeights(5, BLOCK, snapshot, 0.99).findings.map((f) => f.code)).toEqual([
      "weight_concentration",
    ]);
  });

  it("breaks top-target ties by lowest uid and ignores zero weights", () => {
    const snapshot = healthySnapshot({
      validators: [
        {
          uid: 0,
          hotkey: "hk0",
          lastUpdateBlock: BLOCK,
          weights: [
            { uid: 9, weight: 5 },
            { uid: 2, weight: 5 },
            { uid: 1, weight: 0 },
          ],
        },
      ],
    });
    const [validator] = auditValidatorWeights(5, BLOCK, snapshot).validators;
    expect(validator).toMatchObject({ targetCount: 2, topTargetUid: 2, topTargetShare: 0.5 });
  });

  it("flags validators with no positive weights", () => {
    const snapshot = healthySnapshot({
      validators: [
        { uid: 0, hotkey: "hk0", lastUpdateBlock: BLOCK, weights: [] },
        { uid: 1, hotkey: "hk1", lastUpdateBlock: BLOCK, weights: [{ uid: 3, weight: 0 }] },
      ],
    });
    const audit = auditValidatorWeights(5, BLOCK, snapshot);
    expect(audit.validators.map((v) => [v.topTargetUid, v.topTargetShare, v.targetCount])).toEqual([
      [null, 0, 0],
      [null, 0, 0],
    ]);
    expect(audit.findings).toEqual([
      { code: "empty_weights", severity: "warn", uid: 0, message: "validator 0 has no positive weights set" },
      { code: "empty_weights", severity: "warn", uid: 1, message: "validator 1 has no positive weights set" },
    ]);
  });

  it("marks weights stale only beyond staleAfterEpochs plus the reveal delay", () => {
    const weights = [{ uid: 1, weight: 1 }, { uid: 2, weight: 1 }];
    const snapshot = healthySnapshot({
      validators: [
        { uid: 0, hotkey: "hk0", lastUpdateBlock: BLOCK - 300, weights },
        { uid: 1, hotkey: "hk1", lastUpdateBlock: BLOCK - 301, weights },
      ],
    });
    const audit = auditValidatorWeights(5, BLOCK, snapshot);
    expect(audit.validators.map((v) => v.stale)).toEqual([false, true]);
    expect(audit.findings).toEqual([
      {
        code: "stale_weights",
        severity: "warn",
        uid: 1,
        message: "validator 1 last updated weights 301 blocks ago (max 300)",
      },
    ]);
    expect(auditValidatorWeights(5, BLOCK, snapshot, 0.5, 3).findings).toEqual([]);
  });

  it("clamps future update blocks to zero blocks since update", () => {
    const snapshot = healthySnapshot({
      validators: [{ uid: 0, hotkey: "hk0", lastUpdateBlock: BLOCK + 5, weights: [{ uid: 1, weight: 1 }, { uid: 2, weight: 1 }] }],
    });
    expect(auditValidatorWeights(5, BLOCK, snapshot).validators[0]).toMatchObject({ blocksSinceUpdate: 0, stale: false });
  });

  it("warns when commit-reveal is disabled and drops the reveal delay", () => {
    const audit = auditValidatorWeights(5, BLOCK, healthySnapshot({ commitRevealEnabled: false }));
    expect(audit.status).toBe("warn");
    expect(audit.commitReveal).toEqual({ enabled: false, revealPeriodEpochs: 1, revealDelayBlocks: 0 });
    expect(audit.thresholds.staleAfterBlocks).toBe(200);
    expect(audit.findings).toEqual([
      {
        code: "commit_reveal_disabled",
        severity: "warn",
        message: "commit-reveal is disabled; validator weights are visible to weight copiers when set",
      },
    ]);
  });

  it("fails when commit-reveal is enabled with an invalid reveal period", () => {
    for (const revealPeriodEpochs of [0, -1, 1.5]) {
      const audit = auditValidatorWeights(5, BLOCK, healthySnapshot({ revealPeriodEpochs }));
      expect(audit.status).toBe("fail");
      expect(audit.commitReveal.revealDelayBlocks).toBe(0);
      expect(audit.findings.map((f) => [f.code, f.severity])).toEqual([["invalid_reveal_period", "fail"]]);
    }
  });

  it("scales reveal delay with the reveal period", () => {
    const audit = auditValidatorWeights(5, BLOCK, healthySnapshot({ revealPeriodEpochs: 3 }));
    expect(audit.commitReveal.revealDelayBlocks).toBe(300);
    expect(audit.thresholds.staleAfterBlocks).toBe(500);
  });

  it("returns ok with no validators", () => {
    const audit = auditValidatorWeights(5, BLOCK, healthySnapshot({ validators: [] }));
    expect(audit.status).toBe("ok");
    expect(audit.validators).toEqual([]);
  });

  it("is deterministic and does not mutate the snapshot", () => {
    const snapshot = healthySnapshot();
    const before = JSON.stringify(snapshot);
    expect(auditValidatorWeights(5, BLOCK, snapshot)).toEqual(auditValidatorWeights(5, BLOCK, snapshot));
    expect(JSON.stringify(snapshot)).toBe(before);
  });
});

describe("buildValidatorWeightsToolHandlers", () => {
  it("audits the requested subnet with argument overrides", () => {
    const handler = setup()[VALIDATOR_WEIGHTS_AUDIT_TOOL];
    const result = handler({ netuid: 5, maxWeightShare: 0.45, staleAfterEpochs: 1 }) as ReturnType<
      typeof auditValidatorWeights
    >;
    expect(result.thresholds).toEqual({ maxWeightShare: 0.45, staleAfterEpochs: 1, staleAfterBlocks: 200 });
    expect(result.findings.map((f) => f.code)).toEqual(["weight_concentration"]);
  });

  it("serves the tool through handleMcpRequest", () => {
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_validator_weights_audit", arguments: { netuid: 5 } },
      },
      listValidatorWeightsToolDefinitions(),
      setup(),
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({ netuid: 5, status: "ok" });
  });

  it("rejects invalid arguments", () => {
    const handler = setup()[VALIDATOR_WEIGHTS_AUDIT_TOOL];
    expect(() => handler({})).toThrow(RangeError);
    expect(() => handler({ netuid: -1 })).toThrow("netuid must be an integer");
    expect(() => handler({ netuid: 65_536 })).toThrow(RangeError);
    expect(() => handler({ netuid: 5, maxWeightShare: 0 })).toThrow("maxWeightShare");
    expect(() => handler({ netuid: 5, maxWeightShare: 1.1 })).toThrow("maxWeightShare");
    expect(() => handler({ netuid: 5, maxWeightShare: "0.5" })).toThrow("maxWeightShare");
    expect(() => handler({ netuid: 5, staleAfterEpochs: 0 })).toThrow("staleAfterEpochs");
    expect(() => handler({ netuid: 5, staleAfterEpochs: 1.5 })).toThrow("staleAfterEpochs");
    expect(() => handler({ netuid: 5, verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses extrinsic-style arguments", () => {
    const handler = setup()[VALIDATOR_WEIGHTS_AUDIT_TOOL];
    expect(() => handler({ netuid: 5, setWeights: [] })).toThrow(
      'refusing mutating/extrinsic call: "sn0_validator_weights_audit" is read-only (argument "setWeights")',
    );
    expect(() => handler({ netuid: 5, sign: true })).toThrow("refusing mutating/extrinsic call");
  });

  it("errors on an unknown subnet", () => {
    expect(() => setup()[VALIDATOR_WEIGHTS_AUDIT_TOOL]({ netuid: 6 })).toThrow("subnet 6 does not exist");
  });

  it("honours the guard netuid allow-list and rate limit", () => {
    const denied = setup(healthySnapshot(), { allowedNetuids: [1] })[VALIDATOR_WEIGHTS_AUDIT_TOOL];
    expect(() => denied({ netuid: 5 })).toThrow("guard rejected call: netuid 5 is not in the allowed netuids");

    const limited = setup(healthySnapshot(), { maxCallsPerMinute: 1 })[VALIDATOR_WEIGHTS_AUDIT_TOOL];
    limited({ netuid: 5 });
    expect(() => limited({ netuid: 5 })).toThrow("guard rejected call");
  });

  it("reports handler failures as tool errors over MCP", () => {
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_validator_weights_audit", arguments: { netuid: 6 } },
      },
      listValidatorWeightsToolDefinitions(),
      setup(),
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_validator_weights_audit failed: subnet 6 does not exist",
    });
  });
});
