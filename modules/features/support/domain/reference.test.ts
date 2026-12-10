import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { generateReference, REFERENCE_ALPHABET, REFERENCE_PATTERN } from "./reference.js";

const OPS_PATTERN = /^[A-Za-z0-9-]{3,32}$/;

describe("support reference", () => {
  it("pin 32: matches the reference format and the ops ticket pattern", () => {
    for (let i = 0; i < 200; i += 1) {
      const reference = generateReference();
      expect(reference, reference).toMatch(REFERENCE_PATTERN);
      expect(reference, reference).toMatch(OPS_PATTERN);
      expect(reference).toHaveLength(17);
    }
    expect(REFERENCE_ALPHABET).toBe("0123456789ABCDEFGHJKMNPQRSTVWXYZ");
    expect("SR-0123-4567-89AB").toMatch(REFERENCE_PATTERN);
    for (const bad of [
      "SR-ABCD-EFGH-JKMi",
      "SR-ABCD-EFGH-JKML",
      "SR-ABCD-EFGH-JKMO",
      "SR-ABCD-EFGH-JKMU",
    ]) {
      expect(bad).not.toMatch(REFERENCE_PATTERN);
    }
  });

  it("pin 33: the reference is the encoding of the random bytes, not a count", () => {
    const bytesOf = (values: number[]) => () => Uint8Array.from(values);
    // Each byte picks the character at its low five bits.
    expect(generateReference(bytesOf([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]))).toBe(
      "SR-0123-4567-89AB",
    );
    expect(generateReference(bytesOf([31, 30, 29, 28, 27, 26, 25, 24, 23, 22, 21, 20]))).toBe(
      "SR-ZYXW-VTSR-QPNM",
    );
    // Only the low five bits count.
    expect(generateReference(bytesOf([255, 224, 33, 66, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(
      "SR-Z012-0000-0000",
    );
    // The same bytes always give the same reference; a count would give a new one each time.
    const fixed = bytesOf([9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9]);
    expect(generateReference(fixed)).toBe("SR-9999-9999-9999");
    expect(generateReference(fixed)).toBe("SR-9999-9999-9999");
  });

  it("asks the source for twelve bytes and refuses a short answer", () => {
    const asked: number[] = [];
    generateReference((length) => {
      asked.push(length);
      return new Uint8Array(length);
    });
    expect(asked).toEqual([12]);
    expect(() => generateReference(() => new Uint8Array(5))).toThrow();
  });

  it("makes 500 distinct references from the real source", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i += 1) {
      seen.add(generateReference((length) => new Uint8Array(randomBytes(length))));
    }
    expect(seen.size).toBe(500);
    const platform = new Set<string>();
    for (let i = 0; i < 500; i += 1) {
      platform.add(generateReference());
    }
    expect(platform.size).toBe(500);
  });
});
