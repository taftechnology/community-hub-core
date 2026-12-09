import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommunityProvider } from "./community";
import { PeopleAccessProvider } from "./people-access";
import { communitiesLoaded, installCommunitiesList } from "./test-support/communities-list";

describe("PeopleAccessProvider", () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", "token-1");
    sessionStorage.setItem("community-hub.community", "parish");
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sets no state when an access answer arrives after the provider unmounted", async () => {
    let resolveAccess!: (res: Response) => void;
    const accessPromise = new Promise<Response>((resolve) => {
      resolveAccess = resolve;
    });
    let asked = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("/v1/access/capabilities")) {
        asked += 1;
        return accessPromise;
      }
      return new Response(null, { status: 404 });
    });
    installCommunitiesList(["parish"]);

    const view = render(
      <CommunityProvider>
        <PeopleAccessProvider>{null}</PeopleAccessProvider>
      </CommunityProvider>,
    );
    await communitiesLoaded();
    expect(asked).toBeGreaterThan(0);

    view.unmount();

    // The answer comes after the page is gone. Without a window, React cannot take a state update.
    vi.stubGlobal("window", undefined);
    resolveAccess(
      new Response(JSON.stringify({ permissions: { "people.view": true } }), { status: 200 }),
    );
    await act(async () => {
      await accessPromise;
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  });
});
