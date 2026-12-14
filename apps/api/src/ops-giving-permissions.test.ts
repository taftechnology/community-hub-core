import { describe, expect, it } from "vitest";

import { DEFAULT_OPS_PERMISSIONS } from "./ops-routes.js";

function holders(permission: string): string[] {
  return [...DEFAULT_OPS_PERMISSIONS.entries()]
    .filter(([, list]) => list.includes(permission))
    .map(([role]) => role)
    .sort();
}

describe("the ops permissions for the default receipt wording (Giving spec, Ops console)", () => {
  it("gives view to platform_admin and platform_support", () => {
    expect(holders("ops.giving.receipt_default.view")).toEqual([
      "platform_admin",
      "platform_support",
    ]);
  });

  it("gives edit to platform_admin alone, and nothing to platform_security", () => {
    expect(holders("ops.giving.receipt_default.edit")).toEqual(["platform_admin"]);
    expect(DEFAULT_OPS_PERMISSIONS.get("platform_security") ?? []).not.toContain(
      "ops.giving.receipt_default.view",
    );
  });
});

describe("the ops permission for the Stripe-emails step", () => {
  it("is held by platform_admin alone", () => {
    expect(holders("ops.giving.stripe_emails_off")).toEqual(["platform_admin"]);
  });
});
