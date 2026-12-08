import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { router } from "./shell";
import { communitiesLoaded, installCommunitiesList } from "./test-support/communities-list";
import { TestShell } from "./test-support/test-shell";

function capabilities(suspended: boolean): Response {
  return Response.json({
    permissions: {},
    entitlements: {},
    roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
    userId: null,
    suspended,
  });
}

function stubFetch(suspended: boolean): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input).includes("/v1/access/capabilities")) {
      return capabilities(suspended);
    }
    return new Response(null, { status: 404 });
  });
}

describe("the suspended banner in the shell", () => {
  beforeEach(async () => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", "token-1");
    sessionStorage.setItem("community-hub.community", "parish");
    await router.navigate("/");
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("shows when the capabilities answer says the community is suspended", async () => {
    stubFetch(true);
    installCommunitiesList(["parish"]);
    render(<TestShell />);
    await communitiesLoaded();
    expect(await screen.findByText(/this community is suspended/i)).toBeTruthy();
  });

  it("is absent when the community is not suspended", async () => {
    stubFetch(false);
    installCommunitiesList(["parish"]);
    render(<TestShell />);
    await communitiesLoaded();
    await screen.findByRole("navigation", { name: "Admin" });
    expect(screen.queryByText(/this community is suspended/i)).toBeNull();
  });
});
