import { act, cleanup, render, screen } from "@testing-library/react";

import type { BillingState } from "./api";
import { BillingStatusContext } from "./billing-status";
import { CommunityProvider } from "./community";
import { defaultAccess, PeopleAccessContext } from "./people-access";
import { clearCommunitySuspended, markCommunitySuspended } from "./suspended-communities";
import { communitiesLoaded, installCommunitiesList } from "./test-support/communities-list";
import { refusalText, useWritesOff } from "./writes-off";

const SLUG = "parish-test";

function status(state: BillingState) {
  return { state, trial_end: null, grace_until: null, canView: true, canManage: true };
}

let writes: ReturnType<typeof useWritesOff>;

function Screen({ removable = false }: { removable?: boolean }) {
  writes = useWritesOff();
  return (
    <>
      <h1 tabIndex={-1}>Title</h1>
      {removable && writes.writesOff ? null : <button type="button">Save</button>}
    </>
  );
}

async function show(
  options: { state?: BillingState; suspended?: boolean; removable?: boolean } = {},
): Promise<{ refresh: ReturnType<typeof vi.fn> }> {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  installCommunitiesList([SLUG]);
  const refresh = vi.fn(async () => {});
  render(
    <PeopleAccessContext.Provider
      value={{ access: { ...defaultAccess, suspended: options.suspended === true } }}
    >
      <CommunityProvider>
        <BillingStatusContext.Provider
          value={{
            status: options.state === undefined ? null : status(options.state),
            readiness: options.state === undefined ? "loading" : "ready",
            refresh,
            returnMessage: null,
          }}
        >
          <Screen removable={options.removable === true} />
        </BillingStatusContext.Provider>
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
  await communitiesLoaded();
  return { refresh };
}

afterEach(() => {
  cleanup();
  clearCommunitySuspended(SLUG);
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useWritesOff", () => {
  it.each(["ok", "retrying", "grace", "invoiced"] as const)(
    "leaves writing on when billing is %s",
    async (state) => {
      await show({ state });
      expect(writes.writesOff).toBe(false);
    },
  );

  it.each(["read_only", "none"] as const)("turns writing off when billing is %s", async (state) => {
    await show({ state });
    expect(writes.writesOff).toBe(true);
    expect(writes.readOnly).toBe(true);
  });

  it("leaves writing on while billing is loading", async () => {
    await show({});
    expect(writes.writesOff).toBe(false);
  });

  it("turns writing off for a suspended community, told by access or by a refused write", async () => {
    await show({ state: "ok", suspended: true });
    expect(writes.writesOff).toBe(true);
    cleanup();
    await show({ state: "ok" });
    act(() => {
      markCommunitySuspended(SLUG);
    });
    expect(writes.writesOff).toBe(true);
    expect(writes.readOnly).toBe(false);
  });

  it("says the two sentences word for word, and reads billing again for a 402 only", async () => {
    expect(refusalText(423)).toBe("This community is suspended, so nothing was changed.");
    expect(refusalText(402)).toBe("Your subscription is read-only, so nothing was changed.");
    expect(refusalText(409)).toBeNull();
    const { refresh } = await show({ state: "ok" });

    expect(writes.refused({ kind: "failed", status: 423 })).toBe(refusalText(423));
    expect(writes.refused({ kind: "failed", status: 500 })).toBeNull();
    expect(writes.refused({ kind: "unavailable" })).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
    expect(writes.refused({ kind: "failed", status: 402 })).toBe(refusalText(402));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("moves focus to the page title when the focused button is taken away", async () => {
    await show({ state: "ok", removable: true });
    screen.getByRole("button", { name: "Save" }).focus();
    act(() => {
      markCommunitySuspended(SLUG);
    });
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Title" }));
  });

  it("leaves focus alone when the focused element stays", async () => {
    await show({ state: "ok" });
    screen.getByRole("button", { name: "Save" }).focus();
    act(() => {
      markCommunitySuspended(SLUG);
    });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Save" }));
  });
});
