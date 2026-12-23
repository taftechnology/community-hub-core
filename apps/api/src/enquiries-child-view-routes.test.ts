import type { AppTransaction } from "@community-hub/db";
import { describe, expect, it, vi } from "vitest";

import { childViewAccess } from "./enquiries-child-view-routes.js";

// The decision is pure over its two checks, so the transaction is never touched: a stub stands in.
const tx = {} as AppTransaction;

describe("childViewAccess (Task 19: the child View and attachment decision)", () => {
  it("FU-51-permission-unit a Community Admin without enquiries.view is refused, and the check asks for enquiries.view by name", async () => {
    const isCommunityAdmin = vi.fn(async () => true);
    const holdsPermission = vi.fn(async () => false);
    const access = childViewAccess({ isCommunityAdmin, holdsPermission });

    expect(await access.allowed(tx, "user-1")).toBe(false);
    expect(holdsPermission).toHaveBeenCalledWith(tx, "user-1", "enquiries.view");
  });

  it("FU-51-permission-unit a Community Admin who holds enquiries.view is allowed", async () => {
    const access = childViewAccess({
      isCommunityAdmin: async () => true,
      holdsPermission: async () => true,
    });

    expect(await access.allowed(tx, "user-1")).toBe(true);
  });

  it("FU-51-permission-unit someone who is not a Community Admin is refused, whatever permission they hold", async () => {
    const holdsPermission = vi.fn(async () => true);
    const access = childViewAccess({
      isCommunityAdmin: async () => false,
      holdsPermission,
    });

    expect(await access.allowed(tx, "user-1")).toBe(false);
    expect(holdsPermission).not.toHaveBeenCalled();
  });
});
