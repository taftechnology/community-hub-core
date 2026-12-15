import { describe, expect, it } from "vitest";

import { REFERENCE_ALPHABET, REFERENCE_PATTERN, newReference } from "./reference.js";

function bytes(values: number[]): (length: number) => Uint8Array {
  return (length) => Uint8Array.from(values.slice(0, length));
}

describe("newReference", () => {
  it("is the community's day and six characters from the alphabet", () => {
    const now = new Date("2026-12-15T09:00:00Z");
    const ref = newReference(now, bytes([0, 1, 2, 3, 30, 31]));
    expect(ref).toBe("20261215-ABCD89");
    expect(ref).toMatch(REFERENCE_PATTERN);
  });

  it("uses the Sydney day, so an instant before UTC midnight is already tomorrow", () => {
    const ref = newReference(new Date("2026-12-14T23:30:00Z"), bytes([0, 0, 0, 0, 0, 0]));
    expect(ref.startsWith("20261215-")).toBe(true);
    const before = newReference(new Date("2026-12-14T12:59:59Z"), bytes([0, 0, 0, 0, 0, 0]));
    expect(before.startsWith("20261214-")).toBe(true);
  });

  it("has an alphabet of 32 characters with none that look alike", () => {
    expect(REFERENCE_ALPHABET).toHaveLength(32);
    for (const ch of "IO01") {
      expect(REFERENCE_ALPHABET).not.toContain(ch);
    }
  });

  it("maps every byte value without bias by using the low five bits", () => {
    const ref = newReference(new Date("2026-12-15T09:00:00Z"), bytes([32, 33, 255, 64, 96, 128]));
    expect(ref).toBe("20261215-AB9AAA");
  });
});
