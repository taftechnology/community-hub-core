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

  it("accepts PNG, JPEG and WebP bytes for their own type", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
    const webp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50,
    ]);
    expect(checkSignature(png, "image/png")).toBe(true);
    expect(checkSignature(jpeg, "image/jpeg")).toBe(true);
    expect(checkSignature(webp, "image/webp")).toBe(true);
  });

  it("refuses an image type whose bytes are another type, a PDF renamed, SVG text and a short file", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    for (const type of ["image/png", "image/jpeg", "image/webp"]) {
      expect(checkSignature(bytesWithMagicAt(0), type), type).toBe(false);
      expect(checkSignature(svg, type), type).toBe(false);
      expect(checkSignature(new Uint8Array(0), type), type).toBe(false);
    }
    expect(checkSignature(png, "image/jpeg")).toBe(false);
    expect(checkSignature(png.slice(0, 5), "image/png")).toBe(false);
    expect(checkSignature(png, "image/svg+xml")).toBe(false);
  });

  it("requires an image signature at byte 0, not later", () => {
    const late = new Uint8Array(64);
    late.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 10);
    expect(checkSignature(late, "image/png")).toBe(false);
  });
});
