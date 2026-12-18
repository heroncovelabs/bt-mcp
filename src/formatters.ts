/**
 * Human-readable formatting for chain values.
 *
 * All arithmetic is done on integers (`bigint` where values may exceed the
 * safe-integer range), so results are exact and free of floating-point drift.
 */

const RAO_PER_TAO = 1_000_000_000n;
const TAO_DECIMALS = 9;
const RAO_PATTERN = /^-?[0-9]+$/;

/** Bittensor's target block time in seconds. */
const DEFAULT_BLOCK_TIME_S = 12;

/** Largest valid Bittensor netuid (u16). */
const MAX_NETUID = 65_535;

/** Duration units, largest first, in seconds. */
const DURATION_UNITS: readonly (readonly [string, bigint])[] = [
  ["d", 86_400n],
  ["h", 3_600n],
  ["m", 60n],
  ["s", 1n],
];

function parseRao(rao: bigint | string): bigint {
  if (typeof rao === "bigint") {
    return rao;
  }
  if (typeof rao !== "string" || !RAO_PATTERN.test(rao)) {
    throw new TypeError(
      `formatters: rao must be a bigint or decimal integer string, got ${String(rao)}`,
    );
  }
  return BigInt(rao);
}

function assertNonNegativeInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      `formatters: ${name} must be a non-negative integer, got ${String(value)}`,
    );
  }
}

/**
 * Format a rao amount as an exact TAO decimal string with trailing fractional
 * zeros removed, e.g. `1500000000n` -> `"1.5"`, `1000000000n` -> `"1"`,
 * `"-1"` -> `"-0.000000001"`.
 *
 * @throws TypeError if `rao` is a string that is not a plain decimal integer.
 */
export function formatRaoToTao(rao: bigint | string): string {
  const value = parseRao(rao);
  const sign = value < 0n ? "-" : "";
  const abs = value < 0n ? -value : value;
  const whole = abs / RAO_PER_TAO;
  const fraction = (abs % RAO_PER_TAO)
    .toString()
    .padStart(TAO_DECIMALS, "0")
    .replace(/0+$/, "");
  return fraction === "" ? `${sign}${whole}` : `${sign}${whole}.${fraction}`;
}

/**
 * Format the age of something `blocks` blocks old as a compact duration using
 * its two most significant units, truncated, e.g. `100` -> `"20m ago"`,
 * `306` -> `"1h 1m ago"`. Zero blocks is `"just now"`.
 *
 * @throws RangeError if `blocks` is not a non-negative integer or `blockTimeS`
 *   is not a positive integer.
 */
export function formatBlockAge(
  blocks: number,
  blockTimeS: number = DEFAULT_BLOCK_TIME_S,
): string {
  assertNonNegativeInteger("blocks", blocks);
  if (!Number.isSafeInteger(blockTimeS) || blockTimeS <= 0) {
    throw new RangeError(
      `formatters: blockTimeS must be a positive integer, got ${String(blockTimeS)}`,
    );
  }
  const total = BigInt(blocks) * BigInt(blockTimeS);
  if (total === 0n) {
    return "just now";
  }

  const index = DURATION_UNITS.findIndex(([, seconds]) => total >= seconds);
  const [unit, seconds] = DURATION_UNITS[index]!;
  const parts = [`${total / seconds}${unit}`];
  const next = DURATION_UNITS[index + 1];
  if (next !== undefined) {
    const [nextUnit, nextSeconds] = next;
    const count = (total % seconds) / nextSeconds;
    if (count > 0n) parts.push(`${count}${nextUnit}`);
  }
  return `${parts.join(" ")} ago`;
}

/**
 * Format a subnet label such as `"SN76"` or, with a non-blank name,
 * `"SN76 (Prepare PR)"`. Whitespace in the name is trimmed and collapsed.
 *
 * @throws RangeError if `netuid` is not an integer in `0..65535`.
 */
export function formatSubnetLabel(netuid: number, name?: string): string {
  assertNonNegativeInteger("netuid", netuid);
  if (netuid > MAX_NETUID) {
    throw new RangeError(
      `formatters: netuid must be at most ${MAX_NETUID}, got ${String(netuid)}`,
    );
  }
  const label = `SN${netuid}`;
  const cleanName = typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "";
  return cleanName === "" ? label : `${label} (${cleanName})`;
}
