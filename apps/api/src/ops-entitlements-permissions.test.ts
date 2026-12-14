import { describe, expect, it } from "vitest";

import { DEFAULT_OPS_PERMISSIONS } from "./ops-routes.js";

function holders(permission: string): string[] {
  return [...DEFAULT_OPS_PERMISSIONS.entries()]
    .filter(([, list]) => list.includes(permission))
    .map(([role]) => role)
    .sort();
}

describe("the ops permissions for modules per community", () => {
  it("gives view to platform_admin and platform_support", () => {
    expect(holders("ops.entitlements.view")).toEqual(["platform_admin", "platform_support"]);
  });

  it("gives manage to platform_admin alone", () => {
    expect(holders("ops.entitlements.manage")).toEqual(["platform_admin"]);
    expect(DEFAULT_OPS_PERMISSIONS.get("platform_support") ?? []).not.toContain(
      "ops.entitlements.manage",
    );
  });

  it("gives platform_security neither", () => {
    const security = DEFAULT_OPS_PERMISSIONS.get("platform_security") ?? [];
    expect(security).not.toContain("ops.entitlements.view");
    expect(security).not.toContain("ops.entitlements.manage");
  });
});
