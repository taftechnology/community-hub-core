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

  it("refuses an unknown purpose, including inherited names", () => {
    for (const bad of ["avatar", "", "constructor", "__proto__", "toString"]) {
      expect(isPurpose(bad), bad).toBe(false);
      expect(purposeRule(bad), bad).toBeNull();
    }
    expect(isPurpose("bulletin_pdf")).toBe(true);
  });
});
