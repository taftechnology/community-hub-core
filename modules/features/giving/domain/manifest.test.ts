import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";
import { describe, expect, it } from "vitest";

import manifest from "../module.manifest.js";
import "../public/index.js";

describe("giving manifest", () => {
  it("declares the giving.campaigns website collection", () => {
    expect(manifest.website).toEqual({ collections: ["giving.campaigns"] });
  });

  it("registers the campaign audit actions and the denial", () => {
    for (const name of [
      "giving.permission.denied",
      "giving.campaign.saved",
      "giving.campaign.deleted",
    ]) {
      expect(isAuditAction(name)).toBe(true);
      expect(isAuditPurpose(name)).toBe(true);
    }
  });
});
