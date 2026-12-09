import { act, cleanup, render, screen } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CommunityContext } from "./community";
import { defaultAccess, PeopleAccessContext, type PeopleAccess } from "./people-access";
import { SuspendedBanner } from "./suspended-banner";
import { markCommunitySuspended, resetSuspendedCommunities } from "./suspended-communities";

type CommunityValue = React.ComponentProps<typeof CommunityContext.Provider>["value"];

function renderBanner(options: { slug: string | undefined; suspended: boolean }) {
  const access: PeopleAccess = { ...defaultAccess, suspended: options.suspended };
  const community = { slug: options.slug } as unknown as CommunityValue;
  return render(
    <CommunityContext.Provider value={community}>
      <PeopleAccessContext.Provider value={{ access }}>
        <SuspendedBanner />
      </PeopleAccessContext.Provider>
    </CommunityContext.Provider>,
  );
}

describe("SuspendedBanner", () => {
  beforeEach(() => {
    resetSuspendedCommunities();
  });
  afterEach(() => {
    cleanup();
    resetSuspendedCommunities();
  });

  it("shows nothing when the community is not suspended", () => {
    renderBanner({ slug: "parish", suspended: false });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText(/suspended/i)).toBeNull();
  });

  it("says the community is suspended when the capabilities answer says so", () => {
    renderBanner({ slug: "parish", suspended: true });
    expect(screen.getByRole("status").textContent).toMatch(/this community is suspended/i);
  });

  it("says it after a write was refused with 423 for this community", () => {
    renderBanner({ slug: "parish", suspended: false });
    act(() => {
      markCommunitySuspended("parish");
    });
    expect(screen.getByRole("status").textContent).toMatch(/this community is suspended/i);
  });

  it("ignores a refusal that was for another community", () => {
    renderBanner({ slug: "parish", suspended: false });
    act(() => {
      markCommunitySuspended("other-parish");
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("uses the spec's exact wording", () => {
    renderBanner({ slug: "parish", suspended: true });
    expect(screen.getByRole("status").textContent).toContain(
      "This community is suspended. You can view everything, but changes are turned off. Contact Community Hub support.",
    );
  });

  it("shows no reason text and no contact details", () => {
    renderBanner({ slug: "parish", suspended: true });
    const text = screen.getByRole("status").textContent ?? "";
    expect(text).not.toMatch(/non[_ -]?payment|abuse|client[_ -]?request/i);
    expect(text).not.toMatch(/@/);
  });

  it("has no axe violations", async () => {
    const { container } = renderBanner({ slug: "parish", suspended: true });
    const results = await axe.run(container);
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});
