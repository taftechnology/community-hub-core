import { describe, expect, it } from "vitest";

import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";

import "../public/index.js";
import { MEMBERSHIP_AUDIT } from "./audit.js";

describe("audit registrations", () => {
  it("registers every action and purpose", () => {
    for (const name of Object.values(MEMBERSHIP_AUDIT)) {
      expect(isAuditAction(name), name).toBe(true);
      expect(isAuditPurpose(name), name).toBe(true);
    }
  });
});
