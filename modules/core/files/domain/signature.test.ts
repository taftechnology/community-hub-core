import { describe, expect, it } from "vitest";

import { checkSignature } from "./signature.js";

function bytesWithMagicAt(offset: number, length = 2048): Uint8Array {
  const out = new Uint8Array(length).fill(0x20);
  out.set(new TextEncoder().encode("%PDF-"), offset);
  return out;
}

describe("checkSignature", () => {
  it("accepts %PDF- at byte 0 and at byte 900", () => {
    expect(checkSignature(bytesWithMagicAt(0), "application/pdf")).toBe(true);
    expect(checkSignature(bytesWithMagicAt(900), "application/pdf")).toBe(true);
  });

  it("refuses a PNG, an empty file and %PDF- at byte 1,030", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    expect(checkSignature(png, "application/pdf")).toBe(false);
    expect(checkSignature(new Uint8Array(0), "application/pdf")).toBe(false);
    expect(checkSignature(bytesWithMagicAt(1030), "application/pdf")).toBe(false);
  });

  it("refuses a content type it has no signature for", () => {
    expect(checkSignature(bytesWithMagicAt(0), "image/png")).toBe(false);
  });
});
