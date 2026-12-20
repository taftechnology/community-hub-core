import { describe, expect, it } from "vitest";

import { PURPOSES, allowsPublicCopy, isPurpose, purposeRule } from "./purposes.js";

describe("purposes", () => {
  it("pins the bulletin PDF rule", () => {
    expect(PURPOSES.bulletin_pdf).toEqual({
      contentTypes: ["application/pdf"],
      maxBytes: 52_428_800,
      permission: "bulletins.manage",
    });
  });

  it("pins the community logo rule: three image types, 2 MB, settings.manage", () => {
    expect(PURPOSES.community_logo).toEqual({
      contentTypes: ["image/png", "image/jpeg", "image/webp"],
      maxBytes: 2_097_152,
      permission: "settings.manage",
    });
    expect(isPurpose("community_logo")).toBe(true);
  });

  it("pins the mobile home picture rule: the logo's three image types, 2 MB, settings.manage", () => {
    expect(PURPOSES.mobile_home_picture).toEqual({
      contentTypes: ["image/png", "image/jpeg", "image/webp"],
      maxBytes: 2_097_152,
      permission: "settings.manage",
    });
    expect(isPurpose("mobile_home_picture")).toBe(true);
  });

  it("pins the certificate PDF rule: PDF only, 10 MB, certifications.manage, no public copy, a fixed name", () => {
    expect(PURPOSES.certificate_pdf).toEqual({
      contentTypes: ["application/pdf"],
      maxBytes: 10_485_760,
      permission: "certifications.manage",
      publicCopy: false,
      downloadName: "certificate.pdf",
    });
    expect(isPurpose("certificate_pdf")).toBe(true);
  });

  it("allows a public copy for every purpose except a certificate", () => {
    expect(allowsPublicCopy("bulletin_pdf")).toBe(true);
    expect(allowsPublicCopy("community_logo")).toBe(true);
    expect(allowsPublicCopy("mobile_home_picture")).toBe(true);
    expect(allowsPublicCopy("certificate_pdf")).toBe(false);
    expect(allowsPublicCopy("avatar")).toBe(false);
  });

  it("refuses an unknown purpose, including inherited names", () => {
    for (const bad of ["avatar", "", "constructor", "__proto__", "toString"]) {
      expect(isPurpose(bad), bad).toBe(false);
      expect(purposeRule(bad), bad).toBeNull();
    }
    expect(isPurpose("bulletin_pdf")).toBe(true);
  });
});
