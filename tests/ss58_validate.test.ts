import { describe, expect, it } from "vitest";
import { isValidBase58, validateSs58Format } from "../src/ss58_validate.js";

/** Well-known public development account "Alice" under various network prefixes. */
const ALICE_SUBSTRATE = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const ALICE_POLKADOT = "15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5";
const ALICE_KUSAMA = "HNZata7iMYWmk5RvZRTiAsSDhV8366zq2YGb3tLH5Upf74F";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Minimal base58 encoder used to build addresses with a chosen byte layout. */
function encodeBase58(bytes: number[]): string {
  const digits: number[] = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let leadingZeros = "";
  for (const byte of bytes) {
    if (byte !== 0) break;
    leadingZeros += "1";
  }
  return leadingZeros + digits.reverse().map((d) => BASE58_ALPHABET[d]).join("");
}

/** Build an address from prefix bytes, a filled account id, and a dummy checksum. */
function address(prefix: number[], accountIdBytes = 32): string {
  return encodeBase58([...prefix, ...new Array<number>(accountIdBytes).fill(0xab), 0x12, 0x34]);
}

describe("isValidBase58", () => {
  it("accepts strings made only of base58 characters", () => {
    expect(isValidBase58(BASE58_ALPHABET)).toBe(true);
    expect(isValidBase58("1")).toBe(true);
    expect(isValidBase58(ALICE_SUBSTRATE)).toBe(true);
  });

  it("rejects the empty string", () => {
    expect(isValidBase58("")).toBe(false);
  });

  it.each(["0", "O", "I", "l"])("rejects the excluded character %s", (char) => {
    expect(isValidBase58(char)).toBe(false);
    expect(isValidBase58(`abc${char}def`)).toBe(false);
  });

  it.each([" abc", "abc ", "ab c", "abc\n", "ab-c", "ab+c", "ab/c", "abc=", "äbc", "abc🙂"])(
    "rejects non-alphabet characters in %j",
    (input) => {
      expect(isValidBase58(input)).toBe(false);
    },
  );

  it("rejects non-string input", () => {
    expect(isValidBase58(undefined as unknown as string)).toBe(false);
    expect(isValidBase58(123 as unknown as string)).toBe(false);
  });
});

describe("validateSs58Format happy paths", () => {
  it.each([ALICE_SUBSTRATE, ALICE_POLKADOT, ALICE_KUSAMA])("accepts %s", (input) => {
    expect(validateSs58Format(input)).toEqual({ valid: true });
  });

  it("accepts every 1-byte network prefix", () => {
    for (let prefix = 0; prefix < 64; prefix++) {
      expect(validateSs58Format(address([prefix]))).toEqual({ valid: true });
    }
  });

  it("accepts 2-byte network prefixes", () => {
    for (const prefix of [[0x40, 0x00], [0x50, 0x00], [0x7f, 0xff]]) {
      expect(validateSs58Format(address(prefix))).toEqual({ valid: true });
    }
  });

  it("accepts the longest possible valid address", () => {
    const longest = encodeBase58(new Array<number>(36).fill(0xff).fill(0x7f, 0, 1));
    expect(longest).toHaveLength(49);
    expect(validateSs58Format(longest)).toEqual({ valid: true });
  });
});

describe("validateSs58Format rejections", () => {
  it("rejects non-string input", () => {
    expect(validateSs58Format(null as unknown as string)).toEqual({
      valid: false,
      reason: "address must be a string",
    });
  });

  it("rejects the empty string", () => {
    expect(validateSs58Format("")).toEqual({ valid: false, reason: "address is empty" });
  });

  it.each([`0${ALICE_SUBSTRATE.slice(1)}`, ` ${ALICE_SUBSTRATE}`, `${ALICE_SUBSTRATE}\n`])(
    "rejects non-base58 characters in %j",
    (input) => {
      expect(validateSs58Format(input)).toEqual({
        valid: false,
        reason: "address contains non-base58 characters",
      });
    },
  );

  it("rejects strings longer than 49 characters before decoding", () => {
    expect(validateSs58Format("z".repeat(50))).toEqual({
      valid: false,
      reason: "address length 50 exceeds the maximum of 49",
    });
  });

  it("rejects reserved prefix bytes of 128 and above", () => {
    expect(validateSs58Format(address([0x80]))).toEqual({
      valid: false,
      reason: "network prefix byte 128 is reserved",
    });
    expect(validateSs58Format(address([0xff])).reason).toBe(
      "network prefix byte 255 is reserved",
    );
  });

  it("rejects truncated and extended addresses", () => {
    expect(validateSs58Format(ALICE_SUBSTRATE.slice(0, -1)).valid).toBe(false);
    expect(validateSs58Format(`${ALICE_SUBSTRATE}1`).valid).toBe(false);
  });

  it("rejects account ids that are not 32 bytes", () => {
    expect(validateSs58Format(address([42], 31))).toEqual({
      valid: false,
      reason: "decoded length 34 bytes does not match the expected 35 bytes for a 1-byte prefix",
    });
    expect(validateSs58Format(address([42], 33))).toEqual({
      valid: false,
      reason: "decoded length 36 bytes does not match the expected 35 bytes for a 1-byte prefix",
    });
    expect(validateSs58Format(address([0x50, 0x00], 31))).toEqual({
      valid: false,
      reason: "decoded length 35 bytes does not match the expected 36 bytes for a 2-byte prefix",
    });
  });

  it("rejects short base58 strings", () => {
    expect(validateSs58Format("1").valid).toBe(false);
    expect(validateSs58Format("5Grw").valid).toBe(false);
  });
});

describe("validateSs58Format determinism", () => {
  it("returns identical results for repeated calls", () => {
    const inputs = [ALICE_SUBSTRATE, "", "0OIl", "z".repeat(50), address([42], 31)];
    const run = () => inputs.map((input) => validateSs58Format(input));

    expect(run()).toEqual(run());
  });
});
