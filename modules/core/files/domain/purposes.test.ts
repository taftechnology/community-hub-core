import { describe, expect, it } from "vitest";

import { PURPOSES, isPurpose, purposeRule } from "./purposes.js";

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

  it("refuses an unknown purpose, including inherited names", () => {
    for (const bad of ["avatar", "", "constructor", "__proto__", "toString"]) {
      expect(isPurpose(bad), bad).toBe(false);
      expect(purposeRule(bad), bad).toBeNull();
    }
    expect(isPurpose("bulletin_pdf")).toBe(true);
  });
});
