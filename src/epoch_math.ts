/**
 * Deterministic Bittensor (Finney) subnet epoch scheduling math.
 *
 * Mirrors subtensor's `blocks_until_next_epoch`: a subnet with `netuid` and
 * `tempo` runs its epoch at every block where
 * `(block + netuid + 1) % (tempo + 1) === tempo`. Block numbers are u32 and
 * netuid/tempo are u16 on chain, so every intermediate value stays well inside
 * the safe-integer range and plain number arithmetic is exact.
 */

/** Largest block number representable on chain (u32). */
const MAX_BLOCK = 0xffff_ffff;
/** Largest netuid or tempo representable on chain (u16). */
const MAX_U16 = 0xffff;

/**
 * Period of the mortal era used for MEV-sensitive extrinsics: a transaction
 * signed at block `b` is only valid for blocks `b` through `b + 7`.
 */
export const MEV_MORTAL_ERA_PERIOD = 8;

/** Position of a block within its subnet's epoch schedule. */
export interface EpochInfo {
  block: number;
  netuid: number;
  tempo: number;
  /** Epoch boundaries on the subnet's schedule up to and including `block`. */
  epochIndex: number;
  /** Blocks since the most recent epoch block; 0 when `block` runs an epoch. */
  blocksSinceLastEpoch: number;
  /** Blocks until the next epoch block; 0 when `block` runs an epoch. */
  blocksUntilNextEpoch: number;
  /** Most recent epoch block at or before `block`, or null before the first one. */
  lastEpochBlock: number | null;
  /** Next epoch block at or after `block`. */
  nextEpochBlock: number;
}

/** Validity window of a mortal-era extrinsic; `deathBlock` is exclusive. */
export interface MortalEraWindow {
  period: number;
  phase: number;
  birthBlock: number;
  deathBlock: number;
}

function assertIntegerInRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}, got ${value}`);
  }
}

/**
 * Locate `block` within the epoch schedule of subnet `netuid` with `tempo`.
 *
 * Tempo 0 disables epochs on chain and is rejected with a RangeError.
 */
export function computeFinneyEpoch(block: number, netuid: number, tempo: number): EpochInfo {
  assertIntegerInRange("block", block, 0, MAX_BLOCK);
  assertIntegerInRange("netuid", netuid, 0, MAX_U16);
  assertIntegerInRange("tempo", tempo, 1, MAX_U16);

  const period = tempo + 1;
  const remainder = (block + netuid + 1) % period;
  const blocksUntilNextEpoch = tempo - remainder;
  const blocksSinceLastEpoch = (remainder + 1) % period;
  const lastEpochBlock = block - blocksSinceLastEpoch;

  return {
    block,
    netuid,
    tempo,
    // Epoch blocks b satisfy (b + netuid + 2) % period === 0; count those in [0, block].
    epochIndex: Math.floor((block + netuid + 2) / period) - Math.floor((netuid + 1) / period),
    blocksSinceLastEpoch,
    blocksUntilNextEpoch,
    lastEpochBlock: lastEpochBlock >= 0 ? lastEpochBlock : null,
    nextEpochBlock: block + blocksUntilNextEpoch,
  };
}

/**
 * True when the next epoch block falls within the `marginBlocks` blocks starting
 * at `block`. With the default margin, this is exactly when an extrinsic signed
 * now with the MEV mortal era could land on an epoch block.
 */
export function isNearEpochBoundary(
  block: number,
  netuid: number,
  tempo: number,
  marginBlocks: number = MEV_MORTAL_ERA_PERIOD,
): boolean {
  assertIntegerInRange("marginBlocks", marginBlocks, 0, MAX_U16);
  return computeFinneyEpoch(block, netuid, tempo).blocksUntilNextEpoch < marginBlocks;
}

/**
 * Mortal-era window for an MEV-sensitive extrinsic signed at `block`.
 *
 * With a period of 8 Substrate applies no phase quantization, so the era is
 * born at `block` and dies `MEV_MORTAL_ERA_PERIOD` blocks later.
 */
export function mevMortalEra(block: number): MortalEraWindow {
  assertIntegerInRange("block", block, 0, MAX_BLOCK);
  return {
    period: MEV_MORTAL_ERA_PERIOD,
    phase: block % MEV_MORTAL_ERA_PERIOD,
    birthBlock: block,
    deathBlock: block + MEV_MORTAL_ERA_PERIOD,
  };
}
