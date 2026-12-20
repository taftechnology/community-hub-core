import { describe, expect, it } from "vitest";

import { DOCUMENT_TYPES, newReference, parseCertificateBody } from "./request.js";

const GOOD = {
  documentType: "Baptismal Certificate",
  person: "  Synthetic Person  ",
  purpose: "School enrolment",
  delivery: "EMAIL",
};

describe("parseCertificateBody", () => {
  it("accepts a good body, trims, and ignores keys it does not name", () => {
    const parsed = parseCertificateBody({ ...GOOD, email: "x@example.test", extra: 1 });
    expect(parsed).toEqual({
      ok: true,
      value: {
        documentType: "Baptismal Certificate",
        person: "Synthetic Person",
        purpose: "School enrolment",
        delivery: "EMAIL",
      },
    });
  });

  it("accepts each of the six document types and both delivery methods", () => {
    expect(DOCUMENT_TYPES).toHaveLength(6);
    for (const documentType of DOCUMENT_TYPES) {
      expect(parseCertificateBody({ ...GOOD, documentType }).ok).toBe(true);
    }
    expect(parseCertificateBody({ ...GOOD, delivery: "PICKUP" }).ok).toBe(true);
  });

  it("accepts a missing, null or empty purpose as null", () => {
    for (const purpose of [undefined, null, "", "   "]) {
      const parsed = parseCertificateBody({ ...GOOD, purpose });
      expect(parsed.ok && parsed.value.purpose).toBeNull();
    }
  });

  it("answers Laravel's messages for a missing field, each under its input name", () => {
    expect(parseCertificateBody({})).toEqual({
      ok: false,
      errors: {
        documentType: ["The document type field is required."],
        person: ["The person field is required."],
        delivery: ["The delivery field is required."],
      },
    });
    expect(parseCertificateBody("nonsense")).toMatchObject({ ok: false });
    expect(parseCertificateBody({ ...GOOD, person: "   " })).toMatchObject({
      errors: { person: ["The person field is required."] },
    });
  });

  it("refuses a value outside the lists", () => {
    expect(parseCertificateBody({ ...GOOD, documentType: "Birth Certificate" })).toMatchObject({
      errors: { documentType: ["The selected document type is invalid."] },
    });
    expect(parseCertificateBody({ ...GOOD, delivery: "POST" })).toMatchObject({
      errors: { delivery: ["The selected delivery is invalid."] },
    });
  });

  it("refuses a non-string, an over-long value and a control character", () => {
    expect(parseCertificateBody({ ...GOOD, person: 12 })).toMatchObject({
      errors: { person: ["The person field must be a string."] },
    });
    expect(parseCertificateBody({ ...GOOD, person: "a".repeat(256) })).toMatchObject({
      errors: { person: ["The person field must not be greater than 255 characters."] },
    });
    expect(parseCertificateBody({ ...GOOD, person: "a".repeat(255) }).ok).toBe(true);
    expect(parseCertificateBody({ ...GOOD, purpose: "a".repeat(2001) })).toMatchObject({
      errors: { purpose: ["The purpose field must not be greater than 2000 characters."] },
    });
    expect(parseCertificateBody({ ...GOOD, purpose: "a".repeat(2000) }).ok).toBe(true);
    expect(parseCertificateBody({ ...GOOD, person: "A\u0007B" })).toMatchObject({
      errors: { person: ["The person field format is invalid."] },
    });
    expect(parseCertificateBody({ ...GOOD, person: "A\nB" })).toMatchObject({ ok: false });
    expect(parseCertificateBody({ ...GOOD, purpose: "line one\nline two" }).ok).toBe(true);
    expect(parseCertificateBody({ ...GOOD, purpose: "A\u0000B" })).toMatchObject({
      errors: { purpose: ["The purpose field format is invalid."] },
    });
  });

  it("counts characters, not UTF-16 units", () => {
    expect(parseCertificateBody({ ...GOOD, person: "😀".repeat(255) }).ok).toBe(true);
    expect(parseCertificateBody({ ...GOOD, person: "😀".repeat(256) }).ok).toBe(false);
  });
});

describe("newReference", () => {
  it("is REQ- and six characters of A-Z0-9, and skips a biased byte", () => {
    const reference = newReference(() => Uint8Array.from([0, 25, 26, 35, 36, 251, 252, 255]));
    expect(reference).toBe("REQ-AZ09A9");
    expect(newReference((n) => Uint8Array.from({ length: n }, (_, i) => i * 31))).toMatch(
      /^REQ-[A-Z0-9]{6}$/,
    );
  });
});
