import { cleanup, render, screen } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";

import { CommunityProvider } from "./community";
import { defaultAccess, PeopleAccessContext } from "./people-access";
import { installCommunitiesList } from "./test-support/communities-list";
import { installApi, json, OTHER_SLUG, SLUG } from "./test-support/events-harness";
import { WebsitePage } from "./website";
import type { Website } from "./website-api";

const GET = "/v1/website/get";
const ADDRESS = "https://st-anne.example.test";
const PUBLISHED = "2026-12-31T03:00:00.000Z";

const website = (over: Partial<Website> = {}): Website => ({
  state: "ready",
  address: ADDRESS,
  publishedAt: null,
  ...over,
});
const NONE = website({ state: "none", address: null });

function open(
  answer: () => Response,
  { manage = true, edit = true, entitled = true }: Record<string, boolean> = {},
) {
  const service = installApi({ [GET]: answer });
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  installCommunitiesList([SLUG, OTHER_SLUG]);
  const access = {
    ...defaultAccess,
    permissions: { ...defaultAccess.permissions, "website.manage": manage, "website.edit": edit },
    entitlements: { ...defaultAccess.entitlements, "website.jellycube": entitled },
  };
  render(
    <PeopleAccessContext.Provider value={{ access, loaded: true }}>
      <CommunityProvider>
        <WebsitePage />
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
  return service;
}

afterEach(cleanup);

describe("Website & CMS", () => {
  it("asks for nothing without a permission or a plan", async () => {
    const service = open(() => json(200, NONE), { manage: false, edit: false });
    expect(await screen.findByText("You do not have access to this page.")).toBeTruthy();
    expect(service.count(GET)).toBe(0);
    cleanup();
    const unplanned = open(() => json(200, NONE), { entitled: false });
    expect(await screen.findByText(/not included in your plan/)).toBeTruthy();
    expect(unplanned.count(GET)).toBe(0);
  });

  it("says that a website is coming soon, and offers nothing to press or fill in", async () => {
    const service = open(() => json(200, NONE));
    expect(
      await screen.findByText("Your website is coming soon. It will show here when it's ready."),
    ).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(service.bodies(GET)).toEqual([{ communitySlug: SLUG }]);
  });

  it("shows a built website to a content editor, without a link or a button", async () => {
    open(() => json(200, website()), { manage: false });
    expect(await screen.findByText("Not published yet")).toBeTruthy();
    expect(screen.getByText(ADDRESS)).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("links a public one", async () => {
    open(() => json(200, website({ publishedAt: PUBLISHED })));
    const link = await screen.findByRole("link", { name: ADDRESS });
    expect(link.getAttribute("href")).toBe(ADDRESS);
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(screen.getByText(/^Last published 31 December 2026/)).toBeTruthy();
  });

  it("never links an address that isn't https", async () => {
    open(() => json(200, website({ publishedAt: PUBLISHED, address: "javascript:void 0" })));
    expect(await screen.findByText("Public")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it.each([
    ["suspended", "This website is suspended. Contact support."],
    ["not_set_up", "Websites aren't set up yet."],
  ] as const)("explains %s", async (state, words) => {
    open(() => json(200, website({ state, publishedAt: PUBLISHED })));
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it.each([
    [500, "The website could not be loaded."],
    [403, "You do not have permission to do that."],
  ])("says why after a %i", async (status, words) => {
    open(() => json(status, {}));
    expect((await screen.findByRole("alert")).textContent).toBe(words);
  });

  it.each([
    ["no website", NONE, /coming soon/],
    ["a built website", website(), "Not published yet"],
    ["a public website", website({ publishedAt: PUBLISHED }), "Public"],
  ])("has no accessibility violation with %s", async (_name, body, words) => {
    open(() => json(200, body));
    await screen.findByText(words);
    const result = await axe.run(document.body, {
      rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
    });
    expect(result.violations).toEqual([]);
  });
});
