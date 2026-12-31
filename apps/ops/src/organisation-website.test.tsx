import { OPS_WEBSITE_ERRORS } from "@community-hub/contracts/website";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { noBillingRecord } from "./billing-test-support.js";
import {
  WEBSITE_ASSIGNED_MESSAGE,
  WEBSITE_CHOOSE_MISSING_MESSAGE,
  WEBSITE_ERROR_MESSAGES,
  WEBSITE_FOUND_MESSAGE,
  WEBSITE_LOAD_ERROR_MESSAGE,
  WEBSITE_LOST_MESSAGE,
  WEBSITE_NONE_AVAILABLE_MESSAGE,
  WEBSITE_NONE_MESSAGE,
  WEBSITE_NOT_SET_UP_MESSAGE,
  WEBSITE_REMOVED_MESSAGE,
} from "./messages.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

const ORG_ID = "00000000-0000-4000-8000-0000000000a1";
const MARY = "00000000-0000-4000-8000-0000000000b1";
const JOHN = "00000000-0000-4000-8000-0000000000b2";

const LIST = "/v1/ops/websites/list";
const AVAILABLE = "/v1/ops/websites/available";
const ASSIGN = "/v1/ops/websites/assign";
const UNASSIGN = "/v1/ops/websites/unassign";

const community = (id: string, slug: string, name: string) => ({
  id,
  slug,
  name,
  typeKey: "church",
  typeLabel: "Parish / church",
  verticalPack: "faith-church",
  suspendedAt: null,
  suspendedReason: null,
});
const website = {
  siteId: "site-1",
  state: "ready",
  address: "https://st-mary.example.test",
  publishedAt: "2026-12-31T01:00:00.000Z",
};
const site = {
  siteId: "site-1",
  name: "Parish site",
  createdAt: "2026-12-30T01:00:00.000Z",
  published: true,
};
const ok = (body: unknown) => ({ status: 200, body });
const none = ok({ setUp: true, websites: [] });
const has = (over: object = {}) =>
  ok({ setUp: true, websites: [{ communityId: MARY, website: { ...website, ...over } }] });
const offered = ok({
  website: null,
  sites: [site, { ...site, siteId: "site-2", published: false }],
});

function routes(extra: StubRoutes, role = "platform_admin"): StubRoutes {
  return {
    "GET /v1/ops/me": ok({ roles: [role] }),
    "POST /v1/ops/organisations/get": ok({
      id: ORG_ID,
      slug: "diocese-one",
      name: "Diocese One",
      kind: "explicit",
      region: "au",
      communities: [community(MARY, "st-mary", "St Mary"), community(JOHN, "st-john", "St John")],
      billingCollection: null,
    }),
    "POST /v1/ops/community-types/list": ok([]),
    "POST /v1/ops/audit/events": ok({ events: [], nextCursor: null }),
    "POST /v1/ops/billing/organisations/get": noBillingRecord,
    [`POST ${LIST}`]: none,
    ...extra,
  };
}

async function open(extra: StubRoutes, role?: string) {
  const deps = stubDeps(routes(extra, role));
  const view = renderAt(`#/organisations/${ORG_ID}`, deps);
  const heading = await screen.findByRole("heading", { level: 3, name: "St Mary" });
  const card = within(heading.closest("li") as HTMLElement);
  await waitFor(() => expect(card.queryByText("Loading…")).toBeNull());
  const calls = (path: string) => deps.calls.filter((call) => call.path === path);
  return { ...view, card, calls };
}

type Page = Awaited<ReturnType<typeof open>>;

/** Opens the list, picks the first website and presses Assign website, up to the confirmation. */
async function choose({ card }: Page) {
  fireEvent.click(await card.findByRole("button", { name: "Assign a website to St Mary" }));
  const picker = await card.findByRole("combobox", { name: "Available websites" });
  fireEvent.change(picker, { target: { value: "site-1" } });
  fireEvent.click(card.getByRole("button", { name: "Assign website" }));
  return within(await screen.findByRole("dialog"));
}

describe("a community's website in the ops console", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("shows what each community has, read once for the page", async () => {
    const { card, calls } = await open({ [`POST ${LIST}`]: has() });
    const link = await card.findByRole("link", { name: website.address });
    expect(link.getAttribute("href")).toBe(website.address);
    expect(card.getByText("Public")).not.toBeNull();
    expect(screen.getAllByText(WEBSITE_NONE_MESSAGE)).toHaveLength(1);
    expect(calls(LIST)).toHaveLength(1);
    expect(calls(LIST)[0]!.body).toEqual({ organisationId: ORG_ID });
    expect(calls(AVAILABLE)).toHaveLength(0);
  });

  it.each([
    ["Not published yet", { publishedAt: null }],
    ["Suspended", { state: "suspended" }],
  ])("shows %s without a link", async (badge, over) => {
    const { card } = await open({ [`POST ${LIST}`]: has(over) });
    expect(await card.findByText(badge)).not.toBeNull();
    expect(card.getByText(website.address)).not.toBeNull();
    expect(card.queryByRole("link", { name: website.address })).toBeNull();
  });

  it("offers no change to an operator who may only look", async () => {
    const first = await open({ [`POST ${LIST}`]: has() }, "platform_support");
    await first.card.findByText("Public");
    expect(screen.queryByRole("button", { name: /website/i })).toBeNull();
  });

  it("says when websites aren't set up, and offers another try when they can't be read", async () => {
    const off = await open({ [`POST ${LIST}`]: ok({ setUp: false, websites: [] }) });
    expect(await off.card.findByText(WEBSITE_NOT_SET_UP_MESSAGE)).not.toBeNull();
    expect(screen.queryByRole("button", { name: /website/i })).toBeNull();
    off.unmount();

    const { card } = await open({ [`POST ${LIST}`]: [{ status: 503 }, has()] });
    expect(await card.findByText(WEBSITE_LOAD_ERROR_MESSAGE)).not.toBeNull();
    fireEvent.click(card.getByRole("button", { name: "Try again" }));
    expect(await card.findByText("Public")).not.toBeNull();
  });

  it("assigns only after the confirmation, and shows the website", async () => {
    const page = await open({ [`POST ${AVAILABLE}`]: offered, [`POST ${ASSIGN}`]: ok(website) });
    let dialog = await choose(page);
    expect(dialog.getByRole("heading", { name: "Assign Parish site to St Mary?" })).not.toBeNull();
    expect(dialog.getByText(/public there straight away/)).not.toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(page.calls(ASSIGN)).toHaveLength(0);

    fireEvent.click(page.card.getByRole("button", { name: "Assign website" }));
    dialog = within(await screen.findByRole("dialog"));
    const confirm = dialog.getByRole("button", { name: "Assign website" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(await screen.findByText(WEBSITE_ASSIGNED_MESSAGE)).not.toBeNull();
    expect(await page.card.findByRole("link", { name: website.address })).not.toBeNull();
    expect(page.calls(ASSIGN).map((call) => call.body)).toEqual([
      { organisationId: ORG_ID, communityId: MARY, siteId: "site-1" },
    ]);
    // The other community's card is as it was.
    expect(screen.getAllByText(WEBSITE_NONE_MESSAGE)).toHaveLength(1);
  });

  it("asks for a choice, tells two websites apart, and says when none is free", async () => {
    const { card, unmount, calls } = await open({ [`POST ${AVAILABLE}`]: offered });
    fireEvent.click(await card.findByRole("button", { name: "Assign a website to St Mary" }));
    const picker = await card.findByRole("combobox", { name: "Available websites" });
    expect(
      within(picker)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual([
      "Choose a website",
      "Parish site (made 30 Dec 2026, published)",
      "Parish site (made 30 Dec 2026, not published yet)",
    ]);
    fireEvent.click(card.getByRole("button", { name: "Assign website" }));
    expect(await card.findByText(WEBSITE_CHOOSE_MISSING_MESSAGE)).not.toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(card.getByRole("button", { name: "Cancel" }));
    expect(card.queryByRole("combobox", { name: "Available websites" })).toBeNull();
    expect(calls(ASSIGN)).toHaveLength(0);
    unmount();

    const empty = await open({ [`POST ${AVAILABLE}`]: ok({ website: null, sites: [] }) });
    fireEvent.click(await empty.card.findByRole("button", { name: "Assign a website to St Mary" }));
    expect(await empty.card.findByText(WEBSITE_NONE_AVAILABLE_MESSAGE)).not.toBeNull();
  });

  it("shows a website that turns out to be there already", async () => {
    const { card } = await open({ [`POST ${AVAILABLE}`]: ok({ website, sites: [site] }) });
    fireEvent.click(await card.findByRole("button", { name: "Assign a website to St Mary" }));
    expect(await screen.findByText(WEBSITE_FOUND_MESSAGE)).not.toBeNull();
    expect(await card.findByText("Public")).not.toBeNull();
  });

  it("says why nothing was assigned, and reads the websites again", async () => {
    const page = await open({
      [`POST ${AVAILABLE}`]: offered,
      [`POST ${ASSIGN}`]: { status: 409, body: { error: "address_taken" } },
    });
    const dialog = await choose(page);
    fireEvent.click(dialog.getByRole("button", { name: "Assign website" }));
    expect(await screen.findByText(WEBSITE_ERROR_MESSAGES.address_taken!)).not.toBeNull();
    await waitFor(() => expect(page.calls(LIST)).toHaveLength(2));
  });

  it("removes only after the confirmation", async () => {
    const page = await open({ [`POST ${LIST}`]: has(), [`POST ${UNASSIGN}`]: { status: 204 } });
    const button = await page.card.findByRole("button", { name: "Remove website from St Mary" });
    fireEvent.click(button);
    let dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/stops working at its address straight away/)).not.toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(page.calls(UNASSIGN)).toHaveLength(0);

    fireEvent.click(button);
    dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Remove website" }));
    expect(await screen.findByText(WEBSITE_REMOVED_MESSAGE)).not.toBeNull();
    expect(page.calls(UNASSIGN).map((call) => call.body)).toEqual([
      { organisationId: ORG_ID, communityId: MARY, siteId: "site-1" },
    ]);
    expect(screen.getAllByText(WEBSITE_NONE_MESSAGE)).toHaveLength(2);
  });

  it("keeps the website when it wasn't removed, or the answer got lost", async () => {
    const page = await open({
      [`POST ${LIST}`]: has(),
      [`POST ${UNASSIGN}`]: [{ status: 409, body: { error: "messages" } }, { status: 502 }],
    });
    for (const text of [WEBSITE_ERROR_MESSAGES.messages!, WEBSITE_LOST_MESSAGE]) {
      fireEvent.click(
        await page.card.findByRole("button", { name: "Remove website from St Mary" }),
      );
      const dialog = within(await screen.findByRole("dialog"));
      fireEvent.click(dialog.getByRole("button", { name: "Remove website" }));
      expect(await screen.findByText(text)).not.toBeNull();
      expect(page.card.getByText("Public")).not.toBeNull();
    }
  });

  it("has words for every answer the server gives", () => {
    const own = OPS_WEBSITE_ERRORS.filter((code) => code !== "not_found");
    expect(Object.keys(WEBSITE_ERROR_MESSAGES).sort()).toEqual([...own].sort());
  });

  it("has no accessibility problem, closed, open or asking", async () => {
    const page = await open({ [`POST ${AVAILABLE}`]: offered });
    const check = async () => {
      const result = await axe.run(document.body, {
        rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
      });
      expect(result.violations.map((violation) => violation.id)).toEqual([]);
    };
    await check();
    await choose(page);
    await check();
  });
});
