import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy, type ToolCallRequest } from "../src/guard.js";
import { handleMcpRequest, INTERNAL_ERROR } from "../src/rpc.js";
import {
  auditValidatorPermits,
  buildValidatorPermitAuditTool,
  VALIDATOR_PERMIT_AUDIT_TOOL,
  type PermitMetagraphReader,
  type PermitMetagraphSnapshot,
  type PermitNeuron,
} from "../src/sn0_validator_permit_audit_tool.js";

const BLOCK = 10_000;
const TAO = 1_000_000_000n;

function neuron(uid: number, stakeTao: bigint, validatorPermit: boolean, lastUpdateBlock = 9_900): PermitNeuron {
  return { uid, hotkey: `hk${uid}`, stakeRao: stakeTao * TAO, validatorPermit, lastUpdateBlock };
}

/** Tempo 99 gives 100-block epochs; three permit slots held by the three largest stakes. */
function healthySnapshot(overrides: Partial<PermitMetagraphSnapshot> = {}): PermitMetagraphSnapshot {
  return {
    tempo: 99,
    maxAllowedValidators: 3,
    activityCutoffBlocks: 500,
    neurons: [
      neuron(3, 300n, false),
      neuron(0, 1_000n, true, 9_900),
      neuron(2, 500n, true, 9_990),
      neuron(4, 10n, false),
      neuron(1, 800n, true, 9_950),
    ],
    ...overrides,
  };
}

function withNeurons(neurons: PermitNeuron[], overrides: Partial<PermitMetagraphSnapshot> = {}) {
  return healthySnapshot({ neurons, ...overrides });
}

function makeReader(snapshots: Map<number, PermitMetagraphSnapshot>, block = BLOCK): PermitMetagraphReader {
  return {
    currentBlock: () => block,
    permitMetagraph: (netuid) => snapshots.get(netuid),
  };
}

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 1024 };

function setup(snapshot = healthySnapshot(), guard = new CallGuard(openPolicy)) {
  return buildValidatorPermitAuditTool({
    reader: makeReader(new Map([[5, snapshot]])),
    guard,
    now: () => 0,
  });
}

function turnovers(snapshot: PermitMetagraphSnapshot, margin?: number) {
  return auditValidatorPermits(5, BLOCK, snapshot, margin).validators.map((v) => [v.uid, v.turnover]);
}

describe("validator permit audit tool definition", () => {
  it("registers sn0_validator_permit_audit under the hub netuid", () => {
    const { definition, handlers } = setup();
    expect(VALIDATOR_PERMIT_AUDIT_TOOL).toBe("sn0_validator_permit_audit");
    expect(definition).toMatchObject({ qualifiedName: "sn0_validator_permit_audit", subnetUid: 0 });
    expect(definition.inputSchema).toMatchObject({ required: ["netuid"], additionalProperties: false });
    expect(Object.keys(handlers)).toEqual(["sn0_validator_permit_audit"]);
  });
});

describe("auditValidatorPermits", () => {
  it("reports ok for a healthy subnet with permit holders ranked by stake", () => {
    expect(auditValidatorPermits(5, BLOCK, healthySnapshot())).toEqual({
      netuid: 5,
      block: BLOCK,
      tempo: 99,
      status: "ok",
      nextEpochBlock: 10_093,
      blocksUntilNextEpoch: 93,
      maxAllowedValidators: 3,
      activityCutoffBlocks: 500,
      turnoverMargin: 0.05,
      neuronCount: 5,
      permitCount: 3,
      activePermitCount: 3,
      activeStakeCutoffTao: "500.000000000",
      bestContenderStakeTao: "300.000000000",
      validators: [
        {
          uid: 0,
          hotkey: "hk0",
          rank: 1,
          stakeTao: "1000.000000000",
          validatorPermit: true,
          expectedPermit: true,
          lastUpdateBlock: 9_900,
          blocksSinceUpdate: 100,
          active: true,
          turnover: "secure",
        },
        {
          uid: 1,
          hotkey: "hk1",
          rank: 2,
          stakeTao: "800.000000000",
          validatorPermit: true,
          expectedPermit: true,
          lastUpdateBlock: 9_950,
          blocksSinceUpdate: 50,
          active: true,
          turnover: "secure",
        },
        {
          uid: 2,
          hotkey: "hk2",
          rank: 3,
          stakeTao: "500.000000000",
          validatorPermit: true,
          expectedPermit: true,
          lastUpdateBlock: 9_990,
          blocksSinceUpdate: 10,
          active: true,
          turnover: "secure",
        },
      ],
      findings: [],
    });
  });

  it("flags permit holders whose last_update is past the activity cutoff", () => {
    const snapshot = healthySnapshot();
    const neurons = snapshot.neurons.map((n) => (n.uid === 1 ? { ...n, lastUpdateBlock: 9_499 } : n));
    const audit = auditValidatorPermits(5, BLOCK, withNeurons(neurons));
    expect(audit.status).toBe("warn");
    expect(audit.activePermitCount).toBe(2);
    expect(audit.validators[1]).toMatchObject({ uid: 1, blocksSinceUpdate: 501, active: false });
    expect(audit.findings).toEqual([
      {
        code: "stale_validator",
        severity: "warn",
        uid: 1,
        message: "validator 1 last updated 501 blocks ago (activity cutoff 500)",
      },
    ]);
  });

  it("treats a last_update exactly at the activity cutoff as active", () => {
    const neurons = [neuron(0, 100n, true, BLOCK - 500)];
    const audit = auditValidatorPermits(5, BLOCK, withNeurons(neurons));
    expect(audit.validators[0]).toMatchObject({ blocksSinceUpdate: 500, active: true });
    expect(audit.status).toBe("ok");
  });

  it("ignores stale neurons that hold no permit", () => {
    const neurons = [...healthySnapshot().neurons.filter((n) => n.uid !== 4), neuron(4, 10n, false, 0)];
    expect(auditValidatorPermits(5, BLOCK, withNeurons(neurons)).findings).toEqual([]);
  });

  it("clamps last_update blocks ahead of the snapshot block to zero", () => {
    const audit = auditValidatorPermits(5, BLOCK, withNeurons([neuron(0, 1n, true, BLOCK + 20)]));
    expect(audit.validators[0]).toMatchObject({ blocksSinceUpdate: 0, active: true });
  });

  it("predicts permit loss and gain when a non-holder outranks a holder", () => {
    const neurons = healthySnapshot().neurons.map((n) => (n.uid === 3 ? { ...n, stakeRao: 600n * TAO } : n));
    const audit = auditValidatorPermits(5, BLOCK, withNeurons(neurons));
    expect(audit.status).toBe("warn");
    expect(audit.activeStakeCutoffTao).toBe("600.000000000");
    expect(audit.bestContenderStakeTao).toBe("500.000000000");
    expect(audit.validators.map((v) => [v.uid, v.rank, v.validatorPermit, v.expectedPermit, v.turnover])).toEqual([
      [0, 1, true, true, "secure"],
      [1, 2, true, true, "secure"],
      [3, 3, false, true, "gaining"],
      [2, 4, true, false, "losing"],
    ]);
    expect(audit.findings).toEqual([
      {
        code: "permit_gain_expected",
        severity: "info",
        uid: 3,
        message: "neuron 3 ranks 3 of 3 slots and should gain a permit",
      },
      {
        code: "permit_loss_expected",
        severity: "warn",
        uid: 2,
        message: "validator 2 holds a permit but ranks 4 of 3 slots",
      },
    ]);
  });

  it("keeps status ok when the only change is a gain into a free slot", () => {
    const neurons = [neuron(0, 100n, true), neuron(1, 5n, false)];
    const audit = auditValidatorPermits(5, BLOCK, withNeurons(neurons));
    expect(audit.status).toBe("ok");
    expect(audit.activeStakeCutoffTao).toBeNull();
    expect(audit.bestContenderStakeTao).toBeNull();
    expect(audit.validators.map((v) => [v.uid, v.turnover])).toEqual([
      [0, "secure"],
      [1, "gaining"],
    ]);
  });

  it("marks holders and contenders within the turnover margin of the boundary", () => {
    const neurons = healthySnapshot().neurons.map((n) => (n.uid === 3 ? { ...n, stakeRao: 490n * TAO } : n));
    const snapshot = withNeurons(neurons);
    const audit = auditValidatorPermits(5, BLOCK, snapshot);
    expect(audit.status).toBe("warn");
    expect(audit.validators.map((v) => [v.uid, v.turnover])).toEqual([
      [0, "secure"],
      [1, "secure"],
      [2, "at_risk"],
      [3, "contender"],
    ]);
    expect(audit.findings).toEqual([
      {
        code: "permit_at_risk",
        severity: "warn",
        uid: 2,
        message: "validator 2 leads the best contender by at most 0.05 of stake",
      },
    ]);

    expect(turnovers(snapshot, 0)).toEqual([
      [0, "secure"],
      [1, "secure"],
      [2, "secure"],
    ]);
    expect(turnovers(snapshot, 1)).toEqual([
      [0, "secure"],
      [1, "at_risk"],
      [2, "at_risk"],
      [3, "contender"],
    ]);
  });

  it("applies the margin boundary inclusively and exactly in rao", () => {
    // 500 TAO is exactly 400 TAO * 1.25, so a 0.25 margin is just reached.
    const neurons = [neuron(0, 500n, true), neuron(1, 400n, false)];
    const snapshot = withNeurons(neurons, { maxAllowedValidators: 1 });
    expect(turnovers(snapshot, 0.25)).toEqual([
      [0, "at_risk"],
      [1, "contender"],
    ]);
    const justAbove = withNeurons([neuron(0, 500n, true), { ...neuron(1, 400n, false), stakeRao: 400n * TAO - 1n }], {
      maxAllowedValidators: 1,
    });
    expect(turnovers(justAbove, 0.25)).toEqual([[0, "secure"]]);
  });

  it("breaks stake ties by ascending uid", () => {
    const neurons = [neuron(9, 100n, true), neuron(2, 100n, false), neuron(5, 100n, false)];
    const audit = auditValidatorPermits(5, BLOCK, withNeurons(neurons, { maxAllowedValidators: 2 }));
    expect(audit.validators.map((v) => [v.uid, v.rank, v.turnover])).toEqual([
      [2, 1, "gaining"],
      [5, 2, "gaining"],
      [9, 3, "losing"],
    ]);
  });

  it("fails when more permits are held than slots exist", () => {
    const audit = auditValidatorPermits(5, BLOCK, healthySnapshot({ maxAllowedValidators: 2 }));
    expect(audit.status).toBe("fail");
    expect(audit.findings.map((f) => [f.code, f.severity, f.uid])).toEqual([
      ["permit_loss_expected", "warn", 2],
      ["permit_overflow", "fail", undefined],
    ]);
    expect(audit.findings[1].message).toBe("3 permits are held but only 2 slots exist");
  });

  it("handles zero permit slots", () => {
    const audit = auditValidatorPermits(5, BLOCK, healthySnapshot({ maxAllowedValidators: 0 }));
    expect(audit.activeStakeCutoffTao).toBeNull();
    expect(audit.bestContenderStakeTao).toBe("1000.000000000");
    expect(audit.validators.every((v) => v.turnover === "losing")).toBe(true);
    expect(audit.findings.at(-1)?.code).toBe("permit_overflow");
  });

  it("fails when no permit holder is active", () => {
    const neurons = [neuron(0, 100n, true, 1_000), neuron(1, 50n, false)];
    const audit = auditValidatorPermits(5, BLOCK, withNeurons(neurons, { maxAllowedValidators: 1 }));
    expect(audit.status).toBe("fail");
    expect(audit.findings.map((f) => f.code)).toEqual(["stale_validator", "no_active_validators"]);
    expect(audit.findings[1].message).toBe("subnet 5 has no active validator permit holder");
  });

  it("fails when no neuron holds a permit", () => {
    const audit = auditValidatorPermits(5, BLOCK, withNeurons([neuron(0, 100n, false)]));
    expect(audit.status).toBe("fail");
    expect(audit.permitCount).toBe(0);
    expect(audit.findings.map((f) => f.code)).toEqual(["permit_gain_expected", "no_active_validators"]);
  });

  it("warns on an empty metagraph", () => {
    const audit = auditValidatorPermits(5, BLOCK, withNeurons([]));
    expect(audit).toMatchObject({
      status: "warn",
      neuronCount: 0,
      permitCount: 0,
      activeStakeCutoffTao: null,
      bestContenderStakeTao: null,
      validators: [],
      findings: [{ code: "empty_metagraph", severity: "warn", message: "subnet 5 has no neurons" }],
    });
  });

  it("reports no next epoch when tempo 0 disables epochs", () => {
    const audit = auditValidatorPermits(5, BLOCK, healthySnapshot({ tempo: 0 }));
    expect(audit.nextEpochBlock).toBeNull();
    expect(audit.blocksUntilNextEpoch).toBeNull();
  });

  it("formats fractional rao stakes", () => {
    const audit = auditValidatorPermits(5, BLOCK, withNeurons([{ ...neuron(0, 0n, true), stakeRao: 1_500_000_001n }]));
    expect(audit.validators[0].stakeTao).toBe("1.500000001");
  });

  it("rejects malformed snapshots", () => {
    expect(() => auditValidatorPermits(5, BLOCK, withNeurons([neuron(1, 1n, true), neuron(1, 2n, false)]))).toThrow(
      "duplicate neuron uid 1",
    );
    expect(() =>
      auditValidatorPermits(5, BLOCK, withNeurons([{ ...neuron(1, 0n, true), stakeRao: -1n }])),
    ).toThrow("neuron 1 has negative stake");
    expect(() => auditValidatorPermits(5, BLOCK, healthySnapshot({ maxAllowedValidators: 1.5 }))).toThrow(
      RangeError,
    );
    expect(() => auditValidatorPermits(5, BLOCK, healthySnapshot({ activityCutoffBlocks: -1 }))).toThrow(
      "activityCutoffBlocks",
    );
    expect(() => auditValidatorPermits(5, BLOCK, healthySnapshot({ tempo: -1 }))).toThrow("tempo");
  });

  it("is deterministic, independent of neuron order, and does not mutate its input", () => {
    const snapshot = healthySnapshot();
    const before = structuredClone(snapshot);
    const reversed = withNeurons([...snapshot.neurons].reverse());
    const first = auditValidatorPermits(5, BLOCK, snapshot);
    expect(auditValidatorPermits(5, BLOCK, snapshot)).toEqual(first);
    expect(auditValidatorPermits(5, BLOCK, reversed)).toEqual(first);
    expect(snapshot).toEqual(before);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });
});

describe("sn0_validator_permit_audit handler", () => {
  it("serves the tool through handleMcpRequest", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sn0_validator_permit_audit", arguments: { netuid: 5, turnoverMargin: 0.1 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toBeUndefined();
    const { content } = response.result as { content: { type: string; text: string }[] };
    expect(JSON.parse(content[0].text)).toMatchObject({ netuid: 5, status: "ok", turnoverMargin: 0.1 });
  });

  it("asks the guard to approve a non-mutating call", () => {
    const guard = new CallGuard(openPolicy);
    const seen: ToolCallRequest[] = [];
    const check = guard.check.bind(guard);
    guard.check = (req) => {
      seen.push(req);
      return check(req);
    };
    setup(healthySnapshot(), guard).handlers[VALIDATOR_PERMIT_AUDIT_TOOL]({ netuid: 5 });
    expect(seen).toEqual([
      {
        toolName: "sn0_validator_permit_audit",
        netuid: 5,
        mutatesState: false,
        payloadBytes: JSON.stringify({ netuid: 5 }).length,
        timestampMs: 0,
      },
    ]);
  });

  it("rejects invalid arguments", () => {
    const handler = setup().handlers[VALIDATOR_PERMIT_AUDIT_TOOL];
    expect(() => handler({})).toThrow(RangeError);
    expect(() => handler({ netuid: -1 })).toThrow("netuid must be an integer");
    expect(() => handler({ netuid: 65_536 })).toThrow(RangeError);
    expect(() => handler({ netuid: 1.5 })).toThrow(RangeError);
    expect(() => handler({ netuid: 5, turnoverMargin: -0.1 })).toThrow("turnoverMargin");
    expect(() => handler({ netuid: 5, turnoverMargin: 1.1 })).toThrow("turnoverMargin");
    expect(() => handler({ netuid: 5, turnoverMargin: Number.NaN })).toThrow("turnoverMargin");
    expect(() => handler({ netuid: 5, turnoverMargin: "0.1" })).toThrow("turnoverMargin");
    expect(() => handler({ netuid: 5, verbose: true })).toThrow('unknown argument "verbose"');
  });

  it("refuses extrinsic-style arguments before consulting the guard", () => {
    const guard = new CallGuard({ ...openPolicy, maxCallsPerMinute: 0 });
    const handler = setup(healthySnapshot(), guard).handlers[VALIDATOR_PERMIT_AUDIT_TOOL];
    for (const key of ["submit", "sign", "extrinsic", "stake", "mnemonic"]) {
      expect(() => handler({ netuid: 5, [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_validator_permit_audit" is read-only (argument "${key}")`,
      );
    }
  });

  it("throws when the guard rejects the call", () => {
    const guard = new CallGuard({ ...openPolicy, allowedNetuids: [1] });
    const handler = setup(healthySnapshot(), guard).handlers[VALIDATOR_PERMIT_AUDIT_TOOL];
    expect(() => handler({ netuid: 5 })).toThrow("guard rejected call: netuid 5 is not in the allowed netuids");
  });

  it("reports a missing subnet as a tool error", () => {
    const { definition, handlers } = setup();
    const response = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sn0_validator_permit_audit", arguments: { netuid: 6 } },
      },
      [definition],
      handlers,
    );
    expect(response.error).toEqual({
      code: INTERNAL_ERROR,
      message: "Tool sn0_validator_permit_audit failed: subnet 6 does not exist",
    });
  });
});
