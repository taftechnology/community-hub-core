import { act, cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BillingStatusProvider, useBillingStatus } from "./billing-status";
import { CommunityProvider } from "./community";
import { communitiesLoaded, installCommunitiesList } from "./test-support/communities-list";

const TOKEN = "token-1";

describe("BillingStatusProvider", () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    sessionStorage.setItem("community-hub.community", "parish");
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sets no state when a status answer arrives after the provider unmounted", async () => {
    let resolveStatus!: (res: Response) => void;
    const statusPromise = new Promise<Response>((resolve) => {
      resolveStatus = resolve;
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("/v1/billing/status")) {
        return statusPromise;
      }
      return new Response(null, { status: 404 });
    });
    installCommunitiesList(["parish"]);

    let refresh!: () => Promise<void>;
    function Grab() {
      const value = useBillingStatus();
      useEffect(() => {
        refresh = value.refresh;
      });
      return null;
    }

    const view = render(
      <CommunityProvider>
        <BillingStatusProvider>
          <Grab />
        </BillingStatusProvider>
      </CommunityProvider>,
    );
    await communitiesLoaded();

    // A second status request, held open.
    const pending = refresh();
    view.unmount();

    // The answer comes after the page is gone. Without a window, React cannot take a state update.
    vi.stubGlobal("window", undefined);
    resolveStatus(new Response(null, { status: 500 }));
    await act(async () => {
      await statusPromise;
    });

    await expect(pending).resolves.toBeUndefined();
  });
});
