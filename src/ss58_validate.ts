/**
 * Deterministic SS58 address format checks for read-only wallet balance queries.
 *
 * Validation covers the base58 character set and the decoded byte layout of an
 * SS58 address for a 32-byte account id: a 1- or 2-byte network prefix, the
 * account id, and a 2-byte checksum. The checksum value itself is not verified.
 */

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_PATTERN = /^[1-9A-HJ-NP-Za-km-z]+$/;

/** Byte length of the account id encoded in a balance-query address. */
const ACCOUNT_ID_BYTES = 32;
/** Byte length of the checksum that follows a 32-byte account id. */
const CHECKSUM_BYTES = 2;
/** Longest base58 encoding of a valid layout: 36 bytes whose first byte is below 128. */
const MAX_ADDRESS_LENGTH = 49;

/** Outcome of validating an SS58 address. */
export interface Ss58ValidationResult {
  valid: boolean;
  /** Why the address was rejected; absent when valid. */
  reason?: string;
}

/** True when `input` is a non-empty string made only of base58 characters. */
export function isValidBase58(input: string): boolean {
  return typeof input === "string" && BASE58_PATTERN.test(input);
}

/** Decode a string already known to be valid base58 into big-endian bytes. */
function decodeBase58(input: string): number[] {
  const bytes: number[] = [];
  for (const char of input) {
    let carry = BASE58_ALPHABET.indexOf(char);
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const char of input) {
    if (char !== "1") break;
    bytes.push(0);
  }
  return bytes.reverse();
}

/**
 * Check that `address` is shaped like an SS58 address for a 32-byte account id.
 *
 * A first decoded byte below 64 is a 1-byte network prefix, 64-127 starts a
 * 2-byte prefix, and 128 or above is reserved and rejected.
 */
export function validateSs58Format(address: string): Ss58ValidationResult {
  if (typeof address !== "string") {
    return { valid: false, reason: "address must be a string" };
  }
  if (address.length === 0) {
    return { valid: false, reason: "address is empty" };
  }
  if (!isValidBase58(address)) {
    return { valid: false, reason: "address contains non-base58 characters" };
  }
  if (address.length > MAX_ADDRESS_LENGTH) {
    return {
      valid: false,
      reason: `address length ${address.length} exceeds the maximum of ${MAX_ADDRESS_LENGTH}`,
    };
  }

  const bytes = decodeBase58(address);
  const firstByte = bytes[0];
  if (firstByte >= 128) {
    return { valid: false, reason: `network prefix byte ${firstByte} is reserved` };
  }

  const prefixBytes = firstByte < 64 ? 1 : 2;
  const expectedBytes = prefixBytes + ACCOUNT_ID_BYTES + CHECKSUM_BYTES;
  if (bytes.length !== expectedBytes) {
    return {
      valid: false,
      reason:
        `decoded length ${bytes.length} bytes does not match the expected ` +
        `${expectedBytes} bytes for a ${prefixBytes}-byte prefix`,
    };
  }
  return { valid: true };
}
