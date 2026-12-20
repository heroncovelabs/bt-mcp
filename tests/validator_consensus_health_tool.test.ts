import { describe, expect, it } from "vitest";
import { CallGuard, type GuardPolicy } from "../src/guard.js";
import { handleMcpRequest } from "../src/rpc.js";
import {
  buildValidatorConsensusHealthTool,
  computeValidatorConsensusHealth,
  CONSENSUS_HEALTH_DISCLAIMER,
  DEFAULT_CONSENSUS_SIMILARITY_THRESHOLD,
  MAX_CONSENSUS_SIMILARITY_THRESHOLD,
  validatorConsensusHealthToolDefinition,
  VALIDATOR_CONSENSUS_HEALTH_TOOL,
  VALIDATOR_CONSENSUS_HEALTH_TOOL_NAME,
  YUMA_MAJORITY_SHARE,
  type ConsensusMetagraphSnapshot,
  type ConsensusNeuron,
  type ConsensusValidatorWeights,
  type ConsensusWeightsSnapshot,
  type ValidatorConsensusHealthInput,
  type ValidatorConsensusHealthReport,
} from "../src/validator_consensus_health_tool.js";

const openPolicy: GuardPolicy = { readOnly: true, maxCallsPerMinute: 100, maxPayloadBytes: 10_000 };

type NeuronSpec = Partial<ConsensusNeuron> & { uid: number; hotkey: string };

function neuron(spec: NeuronSpec): ConsensusNeuron {
  return {
    uid: spec.uid,
    hotkey: spec.hotkey,
    stake: spec.stake ?? 0,
    isValidator: spec.isValidator ?? true,
    ...(spec.isBurn === undefined ? {} : { isBurn: spec.isBurn }),
    ...(spec.burn === undefined ? {} : { burn: spec.burn }),
  };
}

function weightRecord(
  hotkey: string,
  weights: Array<[number, number]>,
): ConsensusValidatorWeights {
  return { hotkey, weights: weights.map(([uid, weight]) => ({ uid, weight })) };
}

function metagraph(
  neurons: ConsensusNeuron[],
  options: { netuid?: number; block?: number; burnUid?: number } = {},
): ConsensusMetagraphSnapshot {
  const snapshot: ConsensusMetagraphSnapshot = {
    netuid: options.netuid ?? 5,
    block: options.block ?? 10,
    neurons,
  };
  if (options.burnUid !== undefined) snapshot.burnUid = options.burnUid;
  return snapshot;
}

function weights(
  validators: ConsensusValidatorWeights[],
  options: { netuid?: number; block?: number } = {},
): ConsensusWeightsSnapshot {
  return { netuid: options.netuid ?? 5, block: options.block ?? 10, validators };
}

/**
 * Reference fixture: four equal-stake validators plus a burn neuron at uid 5.
 * hk_a and hk_b set the same vector (9:1 over uid 0 and uid 1); hk_c and
 * hk_d are burn-only (all positive weight on uid 5).
 */
function referenceInput(): ValidatorConsensusHealthInput {
  return {
    metagraph: metagraph([
      neuron({ uid: 0, hotkey: "hk_a", stake: 10 }),
      neuron({ uid: 1, hotkey: "hk_b", stake: 10 }),
      neuron({ uid: 2, hotkey: "hk_c", stake: 10 }),
      neuron({ uid: 3, hotkey: "hk_d", stake: 10 }),
      { uid: 5, hotkey: "hk_burn", stake: 0, isValidator: false, isBurn: true },
    ]),
    weights: weights([
      weightRecord("hk_a", [[0, 9], [1, 1]]),
      weightRecord("hk_b", [[0, 9], [1, 1]]),
      weightRecord("hk_c", [[5, 1]]),
      weightRecord("hk_d", [[5, 1]]),
    ]),
  };
}

function compute(input: ValidatorConsensusHealthInput = referenceInput()): ValidatorConsensusHealthReport {
  return computeValidatorConsensusHealth(input);
}

function setup(
  input: ValidatorConsensusHealthInput = referenceInput(),
  policy: Partial<GuardPolicy> = {},
) {
  const guard = new CallGuard({ ...openPolicy, ...policy });
  const tool = buildValidatorConsensusHealthTool({
    metagraph: input.metagraph,
    weights: input.weights,
    guard,
    now: () => 0,
  });
  return { tool, guard, handler: tool.handlers[VALIDATOR_CONSENSUS_HEALTH_TOOL] };
}

describe("validator consensus health tool definition", () => {
  it("registers sn0_validator_consensus_health under the hub netuid", () => {
    const { tool } = setup();
    expect(VALIDATOR_CONSENSUS_HEALTH_TOOL_NAME).toBe("validator_consensus_health");
    expect(VALIDATOR_CONSENSUS_HEALTH_TOOL).toBe("sn0_validator_consensus_health");
    expect(tool.definition).toEqual(validatorConsensusHealthToolDefinition());
    expect(tool.definition).toMatchObject({
      subnetUid: 0,
      name: "validator_consensus_health",
      qualifiedName: "sn0_validator_consensus_health",
    });
    expect(tool.definition.inputSchema).toEqual({
      type: "object",
      properties: {
        netuid: {
          type: "integer",
          minimum: 0,
          maximum: 65_535,
          description: "Subnet netuid whose injected snapshots are summarised",
        },
        minSimilarity: {
          type: "number",
          minimum: 0,
          maximum: MAX_CONSENSUS_SIMILARITY_THRESHOLD,
          default: DEFAULT_CONSENSUS_SIMILARITY_THRESHOLD,
          description: "Cosine similarity at or above which a validator counts as aligned",
        },
      },
      required: ["netuid"],
      additionalProperties: false,
    });
    expect(Object.keys(tool.handlers)).toEqual(["sn0_validator_consensus_health"]);
  });

  it("advertises the tool as strictly read-only and non-advisory", () => {
    const { definition } = setup().tool;
    expect(definition.description).toMatch(/read-only/i);
    expect(definition.description).toMatch(/non-advisory/i);
    expect(definition.description).toMatch(/no financial, tax, or investment advice/i);
    expect(definition.description).toMatch(/never signs or submits extrinsics/i);
  });

  it("exposes the default threshold and majority share constants", () => {
    expect(DEFAULT_CONSENSUS_SIMILARITY_THRESHOLD).toBe(0.9);
    expect(MAX_CONSENSUS_SIMILARITY_THRESHOLD).toBe(1);
    expect(YUMA_MAJORITY_SHARE).toBe(0.5);
    expect(CONSENSUS_HEALTH_DISCLAIMER).toMatch(/non-advisory/i);
    expect(CONSENSUS_HEALTH_DISCLAIMER).toMatch(/not financial, tax, or investment advice/i);
  });
});

describe("computeValidatorConsensusHealth alignment", () => {
  it("computes the stake-weighted alignment percentage and aligned count", () => {
    const report = compute();
    expect(report).toMatchObject({
      netuid: 5,
      block: 10,
      burnUid: 5,
      validatorCount: 4,
      weightedValidatorCount: 4,
      alignedCount: 2,
      burnOnlyCount: 2,
      burnOnlyUids: [2, 3],
      totalStake: 40,
      alignedStake: 20,
      burnOnlyStake: 20,
      unalignedStake: 20,
      alignedStakeShare: 0.5,
      majorityThreshold: 0.5,
      yumaMajority: true,
      alignmentPercent: 50,
      similarityThreshold: DEFAULT_CONSENSUS_SIMILARITY_THRESHOLD,
      readOnly: true,
      disclaimer: CONSENSUS_HEALTH_DISCLAIMER,
    });
  });

  it("orders validator rows by ascending uid with stake shares that sum to 1", () => {
    const report = compute();
    expect(report.validators.map((v) => v.uid)).toEqual([0, 1, 2, 3]);
    expect(report.validators.map((v) => v.hotkey)).toEqual(["hk_a", "hk_b", "hk_c", "hk_d"]);
    const shareTotal = report.validators.reduce((sum, v) => sum + v.stakeShare, 0);
    expect(shareTotal).toBe(1);
    expect(report.validators.map((v) => v.stakeShare)).toEqual([0.25, 0.25, 0.25, 0.25]);
  });

  it("reports the aligned validators' similarity, status, and flags", () => {
    const report = compute();
    for (const uid of [0, 1]) {
      const row = report.validators[uid];
      expect(row).toMatchObject({
        uid,
        stake: 10,
        status: "aligned",
        aligned: true,
        burnOnly: false,
        hasWeights: true,
        burnWeightShare: 0,
      });
      expect(row.alignment).toBeGreaterThanOrEqual(DEFAULT_CONSENSUS_SIMILARITY_THRESHOLD);
      expect(row.alignment).toBeLessThanOrEqual(1);
    }
    expect(report.validators[0].alignment).toBe(0.993958);
    expect(report.validators[1].alignment).toBe(0.993958);
  });

  it("treats a validator identical in direction to consensus as aligned at similarity 1", () => {
    // Two validators with the same stake and the same vector: the consensus
    // vector points the same way, so both are fully aligned.
    const report = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 5 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 5 }),
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 3], [1, 1]]),
        weightRecord("hk_b", [[0, 3], [1, 1]]),
      ]),
    });
    expect(report.validators.map((v) => v.alignment)).toEqual([1, 1]);
    expect(report.validators.map((v) => v.aligned)).toEqual([true, true]);
    expect(report.alignmentPercent).toBe(100);
    expect(report.yumaMajority).toBe(true);
  });

  it("is insensitive to weight scale: proportional vectors align identically", () => {
    const scaled = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 5 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 5 }),
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 3], [1, 1]]),
        weightRecord("hk_b", [[0, 30], [1, 10]]),
      ]),
    });
    expect(scaled.validators.map((v) => v.alignment)).toEqual([1, 1]);
  });

  it("reports a validator that shares no positive target with consensus as diverged", () => {
    // Two staked validators agree on uid 0; a zero-stake validator targets uid
    // 4, which nobody else does. Its own vector adds no mass to the consensus,
    // so its cosine similarity is 0 and it is reported as diverged.
    const report = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 100 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 100 }),
        neuron({ uid: 2, hotkey: "hk_c", stake: 0 }),
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 1]]),
        weightRecord("hk_b", [[0, 1]]),
        weightRecord("hk_c", [[4, 1]]),
      ]),
    });
    expect(report.validators[2]).toMatchObject({
      uid: 2,
      alignment: 0,
      status: "diverged",
      aligned: false,
      burnOnly: false,
      hasWeights: true,
      burnWeightShare: 0,
    });
  });

  it("honours a custom minSimilarity threshold on both sides of the boundary", () => {
    const input = referenceInput();
    // Reference aligned similarity is 0.993958; 0.99 keeps them aligned...
    const lenient = computeValidatorConsensusHealth({ ...input, minSimilarity: 0.99 });
    expect(lenient.alignedCount).toBe(2);
    expect(lenient.similarityThreshold).toBe(0.99);
    // ...while 0.995 pushes the 0.993958 validators below the threshold.
    const strict = computeValidatorConsensusHealth({ ...input, minSimilarity: 0.995 });
    expect(strict.alignedCount).toBe(0);
    expect(strict.validators[0]).toMatchObject({ status: "partial", aligned: false });
    expect(strict.alignmentPercent).toBe(0);
    expect(strict.yumaMajority).toBe(false);
  });

  it("aligns every weighted validator at minSimilarity 0 but never unweighted ones", () => {
    const report = computeValidatorConsensusHealth({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 10 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 10 }),
        neuron({ uid: 2, hotkey: "hk_c", stake: 10 }),
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 1]]),
        weightRecord("hk_b", [[1, 1]]),
        // hk_c sets no weight at all.
      ]),
      minSimilarity: 0,
    });
    expect(report.validators.map((v) => [v.uid, v.status, v.aligned])).toEqual([
      [0, "aligned", true],
      [1, "aligned", true],
      [2, "no_weights", false],
    ]);
    expect(report.alignedCount).toBe(2);
  });

  it("never aligns a validator that set no positive weights", () => {
    const report = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 10 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 10 }),
      ]),
      weights: weights([]),
    });
    expect(report.weightedValidatorCount).toBe(0);
    expect(report.alignedCount).toBe(0);
    expect(report.validators.every((v) => v.status === "no_weights" && !v.hasWeights && !v.aligned)).toBe(true);
    expect(report.validators.every((v) => v.alignment === 0 && !v.burnOnly)).toBe(true);
  });
});

describe("computeValidatorConsensusHealth burn-only validators", () => {
  it("flags validators whose positive weight is entirely on the burn uid", () => {
    const report = compute();
    for (const uid of [2, 3]) {
      expect(report.validators[uid]).toMatchObject({
        uid,
        status: "burn_only",
        burnOnly: true,
        aligned: false,
        hasWeights: true,
        burnWeightShare: 1,
      });
    }
  });

  it("defaults the burn uid to the metagraph netuid", () => {
    const report = compute({
      metagraph: metagraph(
        [
          neuron({ uid: 0, hotkey: "hk_a", stake: 1 }),
          { uid: 7, hotkey: "hk_burn", stake: 0, isValidator: false },
        ],
        { netuid: 7 },
      ),
      weights: weights([weightRecord("hk_a", [[7, 5]])], { netuid: 7 }),
    });
    expect(report.burnUid).toBe(7);
    expect(report.validators[0]).toMatchObject({ burnOnly: true, status: "burn_only", burnWeightShare: 1 });
  });

  it("respects an explicit burnUid on the metagraph", () => {
    const report = compute({
      metagraph: metagraph(
        [
          neuron({ uid: 0, hotkey: "hk_a", stake: 1 }),
          { uid: 9, hotkey: "hk_burn", stake: 0, isValidator: false },
        ],
        { netuid: 0, burnUid: 9 },
      ),
      weights: weights([weightRecord("hk_a", [[9, 4]])], { netuid: 0 }),
    });
    expect(report.burnUid).toBe(9);
    expect(report.validators[0].burnOnly).toBe(true);
  });

  it("respects per-neuron isBurn and burn flags", () => {
    const report = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 1, isBurn: true }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 1, burn: true }),
        neuron({ uid: 2, hotkey: "hk_c", stake: 1 }),
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 1]]),
        weightRecord("hk_b", [[1, 1]]),
        weightRecord("hk_c", [[2, 1]]),
      ]),
    });
    expect(report.validators.map((v) => v.burnOnly)).toEqual([true, true, false]);
    expect(report.burnOnlyUids).toEqual([0, 1]);
    expect(report.validators[2].status).not.toBe("burn_only");
  });

  it("reports the burn weight share for a mixed vector and never marks it burn-only", () => {
    const report = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 10 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 10 }),
        { uid: 5, hotkey: "hk_burn", stake: 0, isValidator: false, isBurn: true },
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 9], [5, 1]]),
        weightRecord("hk_b", [[0, 9], [5, 1]]),
      ]),
    });
    expect(report.validators[0].burnWeightShare).toBe(0.1);
    expect(report.validators[0].burnOnly).toBe(false);
    expect(report.validators[0].status).not.toBe("burn_only");
    expect(report.burnOnlyCount).toBe(0);
  });

  it("counts burn-only stake separately from aligned stake in the breakdown", () => {
    const report = compute();
    expect(report.alignedStake + report.unalignedStake).toBe(report.totalStake);
    expect(report.burnOnlyStake).toBe(20);
    expect(report.unalignedStake).toBe(20);
    expect(report.validators.filter((v) => v.burnOnly).reduce((sum, v) => sum + v.stake, 0)).toBe(20);
  });

  it("never aligns a burn-only validator, even when its vector is the whole consensus", () => {
    // The only validator sets all its weight on the burn uid, so the consensus
    // vector points at the burn uid with similarity 1; it is still burn-only,
    // never aligned, and the subnet holds no majority.
    const report = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 10 }),
        { uid: 5, hotkey: "hk_burn", stake: 0, isValidator: false, isBurn: true },
      ]),
      weights: weights([weightRecord("hk_a", [[5, 5]])]),
    });
    expect(report.validators[0]).toMatchObject({
      alignment: 1,
      status: "burn_only",
      burnOnly: true,
      aligned: false,
      burnWeightShare: 1,
    });
    expect(report.alignedCount).toBe(0);
    expect(report.alignedStake).toBe(0);
    expect(report.alignmentPercent).toBe(0);
    expect(report.yumaMajority).toBe(false);
    expect(report.burnOnlyUids).toEqual([0]);
  });
});

describe("computeValidatorConsensusHealth majority boundary", () => {
  // Four equal-stake validators: hk_a and hk_b are aligned (50% of stake),
  // hk_c and hk_d are burn-only. The boundary sits exactly at 50%.
  function boundaryInput(burnExtra: number): ValidatorConsensusHealthInput {
    return {
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 10 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 10 }),
        neuron({ uid: 2, hotkey: "hk_c", stake: 10 }),
        neuron({ uid: 3, hotkey: "hk_d", stake: 10 + burnExtra }),
        { uid: 5, hotkey: "hk_burn", stake: 0, isValidator: false, isBurn: true },
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 9], [1, 1]]),
        weightRecord("hk_b", [[0, 9], [1, 1]]),
        weightRecord("hk_c", [[5, 1]]),
        weightRecord("hk_d", [[5, 1]]),
      ]),
    };
  }

  it("holds a Yuma majority when exactly half the stake is aligned", () => {
    const report = compute(boundaryInput(0));
    expect(report.alignedStake).toBe(20);
    expect(report.totalStake).toBe(40);
    expect(report.alignedStakeShare).toBe(0.5);
    expect(report.alignmentPercent).toBe(50);
    expect(report.yumaMajority).toBe(true);
  });

  it("loses the majority just below half the stake", () => {
    const report = compute(boundaryInput(0.01));
    expect(report.alignedStake).toBe(20);
    expect(report.totalStake).toBe(40.01);
    expect(report.alignedStakeShare).toBeLessThan(0.5);
    expect(report.alignedStakeShare).toBe(0.499875);
    expect(report.yumaMajority).toBe(false);
  });

  it("keeps the majority just above half the stake", () => {
    const report = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 10.005 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 10.005 }),
        neuron({ uid: 2, hotkey: "hk_c", stake: 10 }),
        neuron({ uid: 3, hotkey: "hk_d", stake: 10 }),
        { uid: 5, hotkey: "hk_burn", stake: 0, isValidator: false, isBurn: true },
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 9], [1, 1]]),
        weightRecord("hk_b", [[0, 9], [1, 1]]),
        weightRecord("hk_c", [[5, 1]]),
        weightRecord("hk_d", [[5, 1]]),
      ]),
    });
    expect(report.alignedStakeShare).toBe(0.500125);
    expect(report.yumaMajority).toBe(true);
  });

  it("never rounds a sub-majority share up to a majority", () => {
    // 49.99% aligned: the share rounds to 0.4999, still below the boundary.
    const report = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 49.99 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 50.01 }),
        { uid: 5, hotkey: "hk_burn", stake: 0, isValidator: false, isBurn: true },
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 1]]),
        weightRecord("hk_b", [[5, 1]]),
      ]),
    });
    // A single aligned voter against a burn-only voter yields no aligned
    // validator (cosine 0.707 below 0.9), so the majority is not held.
    expect(report.alignedCount).toBe(0);
    expect(report.alignmentPercent).toBe(0);
    expect(report.yumaMajority).toBe(false);
  });

  it("reports the weighted alignment percentage at the 50% boundary as 50", () => {
    const report = compute(boundaryInput(0));
    expect(report.alignmentPercent).toBe(report.alignedStakeShare * 100);
    expect(report.majorityThreshold).toBe(YUMA_MAJORITY_SHARE);
    expect(report.yumaMajority).toBe(report.alignedStakeShare >= YUMA_MAJORITY_SHARE);
  });
});

describe("computeValidatorConsensusHealth edge cases", () => {
  it("handles an empty metagraph without validators", () => {
    const report = compute({
      metagraph: metagraph([]),
      weights: weights([]),
    });
    expect(report).toMatchObject({
      validatorCount: 0,
      weightedValidatorCount: 0,
      alignedCount: 0,
      burnOnlyCount: 0,
      burnOnlyUids: [],
      totalStake: 0,
      alignedStake: 0,
      burnOnlyStake: 0,
      unalignedStake: 0,
      alignedStakeShare: 0,
      alignmentPercent: 0,
      yumaMajority: false,
      validators: [],
    });
  });

  it("handles a metagraph with no validator neurons", () => {
    const report = compute({
      metagraph: metagraph([
        { uid: 0, hotkey: "hk_miner_a", stake: 100, isValidator: false },
        { uid: 1, hotkey: "hk_miner_b", stake: 50, isValidator: false },
      ]),
      weights: weights([]),
    });
    expect(report.validatorCount).toBe(0);
    expect(report.totalStake).toBe(0);
    expect(report.yumaMajority).toBe(false);
  });

  it("handles validators whose stake is all zero", () => {
    const report = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 0 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 0 }),
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 1]]),
        weightRecord("hk_b", [[0, 1]]),
      ]),
    });
    expect(report.totalStake).toBe(0);
    expect(report.alignedStakeShare).toBe(0);
    expect(report.alignmentPercent).toBe(0);
    expect(report.yumaMajority).toBe(false);
    expect(report.validators.every((v) => v.stakeShare === 0)).toBe(true);
  });

  it("ignores zero weights and treats an all-zero vector as no weights", () => {
    const report = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 5 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 5 }),
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 0], [1, 0]]),
        weightRecord("hk_b", [[0, 0]]),
      ]),
    });
    expect(report.weightedValidatorCount).toBe(0);
    expect(report.validators.map((v) => [v.status, v.hasWeights, v.alignment, v.aligned])).toEqual([
      ["no_weights", false, 0, false],
      ["no_weights", false, 0, false],
    ]);
  });

  it("sums duplicate target uids within one validator's weights", () => {
    const report = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 5 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 5 }),
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 4], [0, 5], [1, 1]]),
        weightRecord("hk_b", [[0, 9], [1, 1]]),
      ]),
    });
    expect(report.validators.map((v) => v.alignment)).toEqual([1, 1]);
  });

  it("accepts weightsByUid as an object and as a Map", () => {
    const asObject = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 5 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 5 }),
      ]),
      weights: weights([
        { hotkey: "hk_a", weightsByUid: { "0": 3, "1": 1 } },
        { hotkey: "hk_b", weightsByUid: new Map([[0, 3], [1, 1]]) },
      ]),
    });
    expect(asObject.validators.map((v) => v.alignment)).toEqual([1, 1]);
    expect(asObject.alignedCount).toBe(2);
  });

  it("ignores weight targets that are absent from the metagraph when checking burns", () => {
    // A zero-stake validator targets uid 99, which is not a neuron of the
    // metagraph: it is neither a burn uid nor a consensus target, so the
    // validator diverges and carries no burn weight.
    const report = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 100 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 0 }),
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 1]]),
        weightRecord("hk_b", [[99, 1]]),
      ]),
    });
    expect(report.validators[1]).toMatchObject({ burnOnly: false, burnWeightShare: 0, alignment: 0 });
    expect(report.validators[1].status).toBe("diverged");
  });

  it("handles maximum u16 uid and weight values", () => {
    const report = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 1 }),
        neuron({ uid: 65_535, hotkey: "hk_b", stake: 1 }),
      ]),
      weights: weights([
        weightRecord("hk_a", [[65_535, 65_535]]),
        weightRecord("hk_b", [[65_535, 65_535]]),
      ]),
    });
    expect(report.alignmentPercent).toBe(100);
    expect(report.yumaMajority).toBe(true);
    expect(report.validators[1].uid).toBe(65_535);
  });

  it("is deterministic regardless of neuron and weight-record input order", () => {
    const input = referenceInput();
    const forward = compute(input);
    const reversed = compute({
      metagraph: { ...input.metagraph, neurons: [...input.metagraph.neurons].reverse() },
      weights: { ...input.weights, validators: [...input.weights.validators].reverse() },
    });
    expect(reversed).toEqual(forward);
  });

  it("does not mutate its inputs", () => {
    const input = referenceInput();
    const before = JSON.stringify(input);
    compute(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  it("produces a one-line summary mentioning the subnet and majority outcome", () => {
    const report = compute();
    expect(report.summary).toContain("SN5");
    expect(report.summary).toContain("2 of 4 validators aligned");
    expect(report.summary).toContain("Yuma majority holds");
    expect(report.summary).toContain("non-advisory");
    expect(report.summary.includes("\n")).toBe(false);
    const failing = compute({
      metagraph: metagraph([
        neuron({ uid: 0, hotkey: "hk_a", stake: 10 }),
        neuron({ uid: 1, hotkey: "hk_b", stake: 10 }),
        neuron({ uid: 2, hotkey: "hk_c", stake: 10 }),
        neuron({ uid: 3, hotkey: "hk_d", stake: 10 }),
        { uid: 5, hotkey: "hk_burn", stake: 0, isValidator: false, isBurn: true },
      ]),
      weights: weights([
        weightRecord("hk_a", [[0, 9], [1, 1]]),
        weightRecord("hk_b", [[5, 1]]),
        weightRecord("hk_c", [[5, 1]]),
        weightRecord("hk_d", [[5, 1]]),
      ]),
    });
    expect(failing.alignedCount).toBe(1);
    expect(failing.yumaMajority).toBe(false);
    expect(failing.summary).toContain("Yuma majority does not hold");
  });
});

describe("computeValidatorConsensusHealth input validation", () => {
  const base = referenceInput;

  /** Mutable view of the input used only to build malformed fixtures. */
  type MutableNeuron = Record<string, unknown>;
  type MutableRecord = Record<string, unknown>;
  interface MutableInput {
    metagraph: {
      netuid: unknown;
      block: unknown;
      burnUid?: unknown;
      neurons: MutableNeuron[] | unknown;
    };
    weights: {
      netuid: unknown;
      block: unknown;
      validators: MutableRecord[] | unknown;
    };
    minSimilarity?: unknown;
  }

  const withPatch = (patch: (input: MutableInput) => void) => {
    const input = base() as unknown as MutableInput;
    patch(input);
    return () => computeValidatorConsensusHealth(input as unknown as ValidatorConsensusHealthInput);
  };

  it("rejects a non-object input", () => {
    expect(() => computeValidatorConsensusHealth(null as unknown as ValidatorConsensusHealthInput)).toThrow(
      "input must be an object",
    );
    expect(() => computeValidatorConsensusHealth([] as unknown as ValidatorConsensusHealthInput)).toThrow(
      "input must be an object",
    );
  });

  it("rejects malformed metagraph snapshots", () => {
    expect(withPatch((i) => { (i as { metagraph: unknown }).metagraph = null; })).toThrow(
      "metagraph must be an object",
    );
    expect(withPatch((i) => { i.metagraph.netuid = "5"; })).toThrow(
      "metagraph.netuid must be an integer between 0 and 65535",
    );
    expect(withPatch((i) => { i.metagraph.block = -1; })).toThrow(
      "metagraph.block must be a non-negative integer",
    );
    expect(withPatch((i) => { i.metagraph.neurons = null; })).toThrow(
      "metagraph.neurons must be an array",
    );
    expect(withPatch((i) => { (i.metagraph.neurons as MutableNeuron[])[0] = null as unknown as MutableNeuron; })).toThrow(
      "metagraph.neurons[0] must be an object",
    );
    expect(withPatch((i) => { (i.metagraph.neurons as MutableNeuron[])[0].uid = -1; })).toThrow(
      "metagraph.neurons[0].uid must be an integer between 0 and 65535",
    );
    expect(withPatch((i) => { (i.metagraph.neurons as MutableNeuron[])[0].hotkey = ""; })).toThrow(
      "metagraph.neurons[0].hotkey must be a non-empty string",
    );
    for (const stake of [-1, Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
      expect(withPatch((i) => { (i.metagraph.neurons as MutableNeuron[])[0].stake = stake; })).toThrow(
        "metagraph.neurons[0].stake must be a finite non-negative number",
      );
    }
    expect(withPatch((i) => { (i.metagraph.neurons as MutableNeuron[])[0].isValidator = "yes"; })).toThrow(
      "metagraph.neurons[0].isValidator must be a boolean",
    );
  });

  it("rejects duplicate neuron uids and hotkeys", () => {
    expect(withPatch((i) => { (i.metagraph.neurons as MutableNeuron[]).push(neuron({ uid: 0, hotkey: "hk_other" }) as unknown as MutableNeuron); })).toThrow(
      "duplicate neuron uid 0",
    );
    expect(withPatch((i) => { (i.metagraph.neurons as MutableNeuron[]).push(neuron({ uid: 77, hotkey: "hk_a" }) as unknown as MutableNeuron); })).toThrow(
      "duplicate neuron hotkey hk_a",
    );
  });

  it("rejects malformed weight snapshots", () => {
    expect(withPatch((i) => { (i as { weights: unknown }).weights = null; })).toThrow("weights must be an object");
    expect(withPatch((i) => { i.weights.validators = null; })).toThrow("weights.validators must be an array");
    expect(withPatch((i) => { (i.weights.validators as MutableRecord[])[0] = null as unknown as MutableRecord; })).toThrow(
      "weights.validators[0] must be an object",
    );
    expect(withPatch((i) => { (i.weights.validators as MutableRecord[])[0].hotkey = ""; })).toThrow(
      "weights.validators[0].hotkey must be a non-empty string",
    );
  });

  it("rejects weight records that do not belong to a metagraph validator", () => {
    expect(withPatch((i) => { (i.weights.validators as MutableRecord[])[0].hotkey = "hk_missing"; })).toThrow(
      "weights record for hotkey hk_missing is not a validator of the metagraph",
    );
    expect(withPatch((i) => { (i.weights.validators as MutableRecord[])[0].hotkey = "hk_burn"; })).toThrow(
      "weights record for hotkey hk_burn is not a validator of the metagraph",
    );
  });

  it("rejects duplicate weight records for the same hotkey", () => {
    expect(withPatch((i) => { (i.weights.validators as MutableRecord[]).push(weightRecord("hk_a", [[0, 1]]) as unknown as MutableRecord); })).toThrow(
      "duplicate weight record for hotkey hk_a",
    );
  });

  it("rejects snapshots taken at a different netuid or block", () => {
    expect(withPatch((i) => { i.weights.netuid = 6; })).toThrow("weights.netuid 6 does not match metagraph.netuid 5");
    expect(withPatch((i) => { i.weights.block = 11; })).toThrow("weights.block 11 does not match metagraph.block 10");
  });

  it("rejects malformed weight entries", () => {
    expect(withPatch((i) => { (i.weights.validators as MutableRecord[])[0].weights = "x"; })).toThrow(
      "weights.validators[0].weights must be an array of { uid, weight } entries",
    );
    expect(withPatch((i) => { ((i.weights.validators as MutableRecord[])[0].weights as unknown[])[0] = null; })).toThrow(
      "weights.validators[0].weights[0] must be an object",
    );
    for (const weight of [-1, 65_536, Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
      expect(
        withPatch((i) => {
          (((i.weights.validators as MutableRecord[])[0].weights as MutableRecord[])[0]).weight = weight;
        }),
      ).toThrow("weights.validators[0].weights[0].weight must be a finite number between 0 and 65535");
    }
  });

  it("rejects records that set both weights and weightsByUid, or neither", () => {
    expect(withPatch((i) => { (i.weights.validators as MutableRecord[])[0].weightsByUid = { "0": 1 }; })).toThrow(
      "weights.validators[0] must not provide both weights and weightsByUid",
    );
    expect(withPatch((i) => { delete (i.weights.validators as MutableRecord[])[0].weights; })).toThrow(
      "weights.validators[0] must provide weights or weightsByUid",
    );
  });

  it("rejects malformed weightsByUid maps", () => {
    expect(withPatch((i) => { (i.weights.validators as MutableRecord[])[0] = { hotkey: "hk_a", weightsByUid: { abc: 1 } }; })).toThrow(
      'weights.validators[0].weightsByUid has non-uid key "abc"',
    );
    expect(withPatch((i) => { (i.weights.validators as MutableRecord[])[0] = { hotkey: "hk_a", weightsByUid: "nope" }; })).toThrow(
      "weights.validators[0].weightsByUid must be an object mapping target uids to weights",
    );
  });

  it("rejects an invalid minSimilarity", () => {
    for (const minSimilarity of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, "0.5"]) {
      expect(
        () => computeValidatorConsensusHealth({ ...base(), minSimilarity: minSimilarity as unknown as number }),
      ).toThrow("minSimilarity must be a finite number between 0 and 1");
    }
  });
});

describe("buildValidatorConsensusHealthTool handler", () => {
  it("returns the report for the injected subnet", () => {
    const { handler } = setup();
    const report = handler({ netuid: 5 }) as ValidatorConsensusHealthReport;
    expect(report).toEqual(compute());
  });

  it("applies a minSimilarity argument", () => {
    const { handler } = setup();
    const report = handler({ netuid: 5, minSimilarity: 0.999 }) as ValidatorConsensusHealthReport;
    expect(report.similarityThreshold).toBe(0.999);
    expect(report.alignedCount).toBe(0);
  });

  it("requires a valid netuid argument", () => {
    const { handler } = setup();
    expect(() => handler({})).toThrow("netuid must be an integer between 0 and 65535");
    expect(() => handler({ netuid: -1 })).toThrow("netuid must be an integer between 0 and 65535");
    expect(() => handler({ netuid: 1.5 })).toThrow("netuid must be an integer between 0 and 65535");
  });

  it("rejects a netuid that does not match the injected snapshots", () => {
    const { handler } = setup();
    expect(() => handler({ netuid: 6 })).toThrow("subnet 6 does not match the injected snapshots");
  });

  it("refuses extrinsic-style arguments before consulting the guard", () => {
    const { handler, guard } = setup();
    for (const key of ["submit", "sign", "signature", "seed", "mnemonic", "privateKey", "extrinsic", "setWeights", "call", "commit"]) {
      expect(() => handler({ netuid: 5, [key]: true })).toThrow(
        `refusing mutating/extrinsic call: "sn0_validator_consensus_health" is read-only (argument "${key}")`,
      );
    }
    // None of the rejected calls reached the guard, so its budget is untouched.
    expect(guard.check({ toolName: "probe", netuid: 0, mutatesState: false, payloadBytes: 1, timestampMs: 0 })).toMatchObject({
      allowed: true,
      remainingCalls: 99,
    });
  });

  it("rejects unknown arguments", () => {
    const { handler } = setup();
    expect(() => handler({ netuid: 5, extra: 1 })).toThrow('unknown argument "extra"');
  });

  it("fails when the guard rejects the call", () => {
    const rateLimited = setup(referenceInput(), { maxCallsPerMinute: 0 });
    expect(() => rateLimited.handler({ netuid: 5 })).toThrow("guard rejected call: rate limit");
    const wrongNetuid = setup(referenceInput(), { allowedNetuids: [0] });
    expect(() => wrongNetuid.handler({ netuid: 5 })).toThrow("guard rejected call: netuid 5 is not in the allowed netuids");
  });

  it("asks the guard for a non-mutating call on the requested netuid", () => {
    const { handler, guard } = setup();
    handler({ netuid: 5 });
    // The allowed call consumed exactly one slot of the budget.
    expect(guard.check({ toolName: "probe", netuid: 0, mutatesState: false, payloadBytes: 1, timestampMs: 0 })).toMatchObject({
      allowed: true,
      remainingCalls: 98,
    });
  });

  it("serves the tool through handleMcpRequest", () => {
    const { tool, handler } = setup();
    const ok = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: VALIDATOR_CONSENSUS_HEALTH_TOOL, arguments: { netuid: 5 } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(ok.error).toBeUndefined();
    const payload = ok.result as { content: Array<{ type: string; text: string }> };
    expect(JSON.parse(payload.content[0].text)).toEqual(compute());

    const failed = handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: VALIDATOR_CONSENSUS_HEALTH_TOOL, arguments: { netuid: 5, submit: true } },
      },
      [tool.definition],
      tool.handlers,
    );
    expect(failed.error).toMatchObject({ code: -32603 });
    expect(failed.error?.message).toMatch(/refusing mutating\/extrinsic call/);
    expect(handler).toBeTypeOf("function");
  });

  it("lists the tool through handleMcpRequest tools/list", () => {
    const { tool } = setup();
    const listed = handleMcpRequest({ jsonrpc: "2.0", id: 3, method: "tools/list" }, [tool.definition], tool.handlers);
    const tools = (listed.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual(["sn0_validator_consensus_health"]);
  });
});
