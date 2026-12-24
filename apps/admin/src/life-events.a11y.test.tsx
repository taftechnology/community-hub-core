import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommunityProvider } from "./community";
import { LifeEventsPanel } from "./life-events";
import { installCommunitiesList } from "./test-support/communities-list";

const SLUG = "test-community";
const HOUSEHOLD = "00000000-0000-4000-8000-000000000051";

const EVENT = {
  eventId: "00000000-0000-4000-8000-000000000061",
  version: 1,
  title: "Silver jubilee",
  type: "anniversary",
  date: "2020-02-02",
  place: null,
  notes: null,
  subject: "family",
};

async function violations(): Promise<string[]> {
  // The dialog is rendered in a portal, so the whole document is checked. A component on its own
  // has no page landmarks or level-one heading.
  const results = await axe.run(document.body, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  return results.violations.map((violation) => violation.id);
}

describe("Life events accessibility", () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", "synthetic.access.token");
    sessionStorage.setItem("community-hub.community", SLUG);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_info, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      const item = body.deleted === true ? { ...EVENT, deletedAt: "2026-05-01T00:00:00Z" } : EVENT;
      return new Response(JSON.stringify({ items: [item], truncated: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    installCommunitiesList([SLUG]);
    render(
      <CommunityProvider>
        <LifeEventsPanel householdId={HOUSEHOLD} adults={[]} canManage canDelete />
      </CommunityProvider>,
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("the family tab's list and add form have no violations", async () => {
    await screen.findByText("Silver jubilee");
    expect(await violations()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Add life event" }));
    expect(await violations()).toEqual([]);
  });

  it("the delete dialog has no violations", async () => {
    fireEvent.click(await screen.findByRole("button", { name: /^Delete/ }));
    await screen.findByRole("dialog");
    expect(await violations()).toEqual([]);
  });

  it("the Deleted filter has no violations", async () => {
    await screen.findByText("Silver jubilee");
    fireEvent.change(screen.getByLabelText(/^Show life events/), { target: { value: "deleted" } });
    await screen.findByRole("button", { name: /^Restore/ });
    expect(await violations()).toEqual([]);
  });
});
