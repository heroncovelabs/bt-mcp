/**
 * Deterministic, read-only rao/TAO conversion and epoch timing.
 *
 * Amounts are converted with `bigint` arithmetic only: TAO strings are parsed
 * digit by digit and never pass through a floating-point number, so every
 * conversion is exact and round-trips. Epoch timing builds on
 * `computeFinneyEpoch` and multiplies integer block counts by an integer block
 * time, so wall-clock estimates carry no floating-point drift either.
 */

import { computeFinneyEpoch, type EpochInfo } from "./epoch_math.js";
import { formatRaoToTao } from "./formatters.js";

/** Number of rao in one TAO. */
export const RAO_PER_TAO = 1_000_000_000n;
/** Fractional digits of a TAO amount (1 rao = 10^-9 TAO). */
export const TAO_DECIMALS = 9;
/** Bittensor's target block time in seconds. */
export const BLOCK_TIME_SECONDS = 12;
/**
 * Largest accepted block time (one day). With tempo at most u16, every
 * product of blocks and block time stays far below 2^53, so it is exact.
 */
const MAX_BLOCK_TIME_SECONDS = 86_400;

/** Optional minus sign, whole digits, then an optional point and fractional digits. */
const TAO_PATTERN = /^(-?)([0-9]+)(?:\.([0-9]+))?$/;

/** Epoch position of a block plus wall-clock estimates at a fixed block time. */
export interface EpochTiming extends EpochInfo {
  blockTimeSeconds: number;
  /** Seconds between consecutive epoch blocks: `(tempo + 1) * blockTimeSeconds`. */
  epochDurationSeconds: number;
  /** Estimated seconds until the next epoch block; 0 when `block` runs an epoch. */
  secondsUntilNextEpoch: number;
  /** Estimated seconds since the most recent epoch block; 0 when `block` runs an epoch. */
  secondsSinceLastEpoch: number;
}

/**
 * Parse a decimal TAO string into an exact rao amount, e.g. `"1.5"` ->
 * `1500000000n`, `"-0.000000001"` -> `-1n`.
 *
 * Only plain decimal notation is accepted (no exponent, grouping or bare
 * leading/trailing point), so callers cannot smuggle in float-rounded values.
 *
 * @throws TypeError if `tao` is not a plain decimal string.
 * @throws RangeError if `tao` has more than {@link TAO_DECIMALS} fractional
 *   digits, i.e. is not a whole number of rao.
 */
export function taoToRao(tao: string): bigint {
  const match = typeof tao === "string" ? TAO_PATTERN.exec(tao) : null;
  if (match === null) {
    throw new TypeError(`tao must be a plain decimal string, got ${String(tao)}`);
  }
  const [, sign, whole, fraction = ""] = match;
  if (fraction.length > TAO_DECIMALS) {
    throw new RangeError(`tao has more than ${TAO_DECIMALS} fractional digits, got ${tao}`);
  }
  const rao = BigInt(whole) * RAO_PER_TAO + BigInt(fraction.padEnd(TAO_DECIMALS, "0"));
  return sign === "-" ? -rao : rao;
}

/**
 * Format a rao amount as an exact TAO decimal string with trailing fractional
 * zeros removed, e.g. `1500000000n` -> `"1.5"`.
 *
 * @throws TypeError if `rao` is a string that is not a plain decimal integer.
 */
export function raoToTao(rao: bigint | string): string {
  return formatRaoToTao(rao);
}

/**
 * Locate `block` in the epoch schedule of subnet `netuid` with `tempo` and
 * estimate the time to and since the surrounding epoch blocks.
 *
 * @throws RangeError for out-of-range block, netuid or tempo (see
 *   `computeFinneyEpoch`), or a `blockTimeSeconds` outside 1..86400.
 */
export function computeEpochTiming(
  block: number,
  netuid: number,
  tempo: number,
  blockTimeSeconds: number = BLOCK_TIME_SECONDS,
): EpochTiming {
  if (!Number.isInteger(blockTimeSeconds) || blockTimeSeconds < 1 || blockTimeSeconds > MAX_BLOCK_TIME_SECONDS) {
    throw new RangeError(
      `blockTimeSeconds must be an integer between 1 and ${MAX_BLOCK_TIME_SECONDS}, got ${blockTimeSeconds}`,
    );
  }
  const epoch = computeFinneyEpoch(block, netuid, tempo);
  return {
    ...epoch,
    blockTimeSeconds,
    epochDurationSeconds: (tempo + 1) * blockTimeSeconds,
    secondsUntilNextEpoch: epoch.blocksUntilNextEpoch * blockTimeSeconds,
    secondsSinceLastEpoch: epoch.blocksSinceLastEpoch * blockTimeSeconds,
  };
}
