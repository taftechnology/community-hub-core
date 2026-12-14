import { describe, expect, it } from "vitest";

import { isValidAbn, normaliseAbn } from "./abn.js";
import { GivingError } from "./error.js";
import {
  mapAccountStatus,
  publicDisplayName,
  validateSettings,
  type SettingsInput,
} from "./settings.js";

// 51 824 753 556 is the example the Australian Business Register publishes.
const ABN = "51824753556";

const base: SettingsInput = {
  legalName: "St Example Parish",
  abn: ABN,
  isDgr: false,
  receiptPrefix: "R",
  useDefaultWording: true,
  wording: null,
};

function refused(run: () => unknown): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(GivingError);
    expect((error as GivingError).code).toBe("invalid_input");
    return;
  }
  throw new Error("expected invalid_input");
}

describe("ABN checksum", () => {
  it("accepts a valid ABN", () => {
    expect(isValidAbn(ABN)).toBe(true);
    expect(isValidAbn("10000000000")).toBe(true);
  });

  it("refuses a wrong check digit, a wrong length, letters, spaces and a non-string", () => {
    expect(isValidAbn("51824753557")).toBe(false);
    expect(isValidAbn("5182475355")).toBe(false);
    expect(isValidAbn("518247535566")).toBe(false);
    expect(isValidAbn("5182475355A")).toBe(false);
    expect(isValidAbn("51 824 753 556")).toBe(false);
    expect(isValidAbn(51824753556)).toBe(false);
    expect(isValidAbn("00000000000")).toBe(false);
  });

  it("takes spaces out of the form's text, and blank means none", () => {
    expect(normaliseAbn("51 824 753 556")).toBe(ABN);
    expect(normaliseAbn("   ")).toBeNull();
  });
});

describe("DGR and receipt details", () => {
  it("refuses DGR without an ABN", () => {
    refused(() => validateSettings({ ...base, abn: null, isDgr: true }));
    expect(validateSettings({ ...base, abn: ABN, isDgr: true }).isDgr).toBe(true);
    expect(validateSettings({ ...base, abn: null, isDgr: false }).abn).toBeNull();
  });

  it("refuses an ABN that fails the checksum", () => {
    refused(() => validateSettings({ ...base, abn: "51824753557" }));
  });

  it("checks the prefix, the legal name and the wording", () => {
    refused(() => validateSettings({ ...base, receiptPrefix: "" }));
    refused(() => validateSettings({ ...base, receiptPrefix: "TOOLONGPREFIX" }));
    refused(() => validateSettings({ ...base, receiptPrefix: "R-1" }));
    refused(() => validateSettings({ ...base, legalName: "   " }));
    refused(() => validateSettings({ ...base, legalName: "n".repeat(121) }));
    refused(() => validateSettings({ ...base, useDefaultWording: false, wording: null }));
    refused(() => validateSettings({ ...base, useDefaultWording: false, wording: "  " }));
    refused(() =>
      validateSettings({ ...base, useDefaultWording: false, wording: "w".repeat(2001) }),
    );
    expect(
      validateSettings({ ...base, useDefaultWording: false, wording: "w".repeat(2000) }).wording,
    ).toHaveLength(2000);
  });
});

describe("account status mapping", () => {
  const read = (charges: string, payouts: string, requirementsDue = 0) => ({
    charges: charges as "active",
    payouts: payouts as "active",
    requirementsDue,
  });

  it("is Ready when charges and payouts are both active", () => {
    expect(mapAccountStatus(read("active", "active"), "in_progress")).toBe("ready");
    expect(mapAccountStatus(read("active", "active"), "restricted")).toBe("ready");
  });

  it("is In progress when neither is active, or only one is, before it was ever Ready", () => {
    expect(mapAccountStatus(read("pending", "pending", 3), "in_progress")).toBe("in_progress");
    expect(mapAccountStatus(read("active", "pending"), "in_progress")).toBe("in_progress");
    expect(mapAccountStatus(read("inactive", "inactive", 2), "in_progress")).toBe("in_progress");
  });

  it("is Restricted after Ready, and stays Restricted until both are active again", () => {
    expect(mapAccountStatus(read("active", "inactive"), "ready")).toBe("restricted");
    expect(mapAccountStatus(read("pending", "pending", 1), "ready")).toBe("restricted");
    expect(mapAccountStatus(read("pending", "pending", 1), "restricted")).toBe("restricted");
  });
});

describe("the provider's display name", () => {
  it("is public text: no at sign, web address or run of seven digits", () => {
    expect(publicDisplayName("St Mary's Parish")).toBe("St Mary's Parish");
    expect(publicDisplayName("Write a@b.org now")).toBe("Write a b.org now");
    expect(publicDisplayName("See https://example.org/x today")).toBe("See today");
    expect(publicDisplayName("Phone 0412345678 hall")).toBe("Phone hall");
    expect(publicDisplayName("@@@")).toBe("Community");
    expect([...publicDisplayName("n".repeat(300))].length).toBe(120);
  });
});
