import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { AdminNav } from "../nav";
import { PeopleAccessContext, type PeopleAccess } from "../people-access";
import { givingAccess } from "../test-support/giving-harness";

afterEach(cleanup);

function renderNav(access: PeopleAccess) {
  return render(
    <MemoryRouter>
      <PeopleAccessContext.Provider value={{ access }}>
        <AdminNav />
      </PeopleAccessContext.Provider>
    </MemoryRouter>,
  );
}

describe("Giving navigation", () => {
  it("lists Campaigns, Donations and Finance for giving.view, and Settings for giving.settings", () => {
    renderNav(givingAccess({ view: true, settings: true }));
    expect(screen.getByText("Giving")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Campaigns" }).getAttribute("href")).toBe(
      "/giving/campaigns",
    );
    expect(screen.getByRole("link", { name: "Donations" }).getAttribute("href")).toBe(
      "/giving/donations",
    );
    expect(screen.getByRole("link", { name: "Finance" }).getAttribute("href")).toBe(
      "/giving/finance",
    );
    const links = screen.getAllByRole("link", { name: "Settings" });
    expect(links.some((link) => link.getAttribute("href") === "/giving/settings")).toBe(true);
  });

  it("hides what the person cannot use", () => {
    renderNav(givingAccess({ settings: true }));
    expect(screen.queryByRole("link", { name: "Campaigns" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Finance" })).toBeNull();
    cleanup();
    renderNav(givingAccess({ view: true }));
    expect(screen.queryByRole("link", { name: "Campaigns" })).not.toBeNull();
    expect(
      screen
        .queryAllByRole("link", { name: "Settings" })
        .some((l) => l.getAttribute("href") === "/giving/settings"),
    ).toBe(false);
  });

  it("shows nothing for a person with no Giving permission", () => {
    renderNav(givingAccess({}));
    expect(screen.queryByText("Giving")).toBeNull();
  });

  it("still lists Giving without the plan entitlement, so the page can show the upgrade prompt", () => {
    renderNav(givingAccess({ view: true, entitled: false }));
    expect(screen.getByRole("link", { name: "Campaigns" })).toBeTruthy();
  });
});
