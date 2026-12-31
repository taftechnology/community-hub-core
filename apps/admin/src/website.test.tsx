import { act, fireEvent, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearCommunitySuspended } from "./suspended-communities";
import {
  CHECK,
  cleanup,
  CREATE,
  deferred,
  GET,
  installApi,
  json,
  made,
  REMOVE,
  renderWebsite,
  SLUG,
  website,
  websiteAccess,
  type Handler,
} from "./test-support/website-harness";

const FREE = { available: true, reason: null, suggestions: [] };
const TAKEN = { available: false, reason: "taken", suggestions: ["st-anne-1", "st-anne-2"] };

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const button = (name: string) => screen.getByRole("button", { name });
const press = async (name: string) => {
  button(name).focus();
  fireEvent.click(button(name));
  await wait(0);
};
const field = () => screen.getByLabelText<HTMLInputElement>("Website address");
const type = async (value: string) => {
  fireEvent.change(field(), { target: { value } });
  await wait(500);
};
const axeClean = async () => {
  vi.useRealTimers();
  const result = await axe.run(document.body, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  expect(result.violations).toEqual([]);
};

function api(handlers: Record<string, Handler> = {}) {
  return installApi({
    [GET]: () => json(200, website()),
    [CHECK]: () => json(200, FREE),
    ...handlers,
  });
}

async function open(
  handlers: Record<string, Handler> = {},
  ...as: Parameters<typeof renderWebsite>
) {
  const service = api(handlers);
  renderWebsite(...as);
  await wait(0);
  await wait(0);
  return service;
}

beforeEach(() => {
  vi.useFakeTimers();
  clearCommunitySuspended(SLUG);
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("who sees what", () => {
  it("shows neither the website nor a request without a permission or a plan", async () => {
    const service = await open({}, websiteAccess({ manage: false, edit: false }));
    expect(screen.getByText("You do not have access to this page.")).toBeTruthy();
    expect(service.count(GET)).toBe(0);
    cleanup();
    const unplanned = await open({}, websiteAccess({ entitled: false }));
    expect(screen.getByText(/not included in your plan/)).toBeTruthy();
    expect(unplanned.count(GET)).toBe(0);
  });

  it("tells a content editor that an admin has to create it", async () => {
    await open({}, websiteAccess({ manage: false }));
    expect(screen.getByText(/An owner or admin has to create it/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create website" })).toBeNull();
  });

  it("offers a content editor no removal", async () => {
    await open({ [GET]: () => json(200, made()) }, websiteAccess({ manage: false }));
    expect(screen.getByText("Not published yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove website" })).toBeNull();
  });

  it("says so where websites aren't set up", async () => {
    await open({ [GET]: () => json(200, website({ state: "not_set_up", suggestedLabel: "" })) });
    expect(screen.getByText("Websites aren't set up yet.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create website" })).toBeNull();
  });

  it("offers no button while the community is suspended or read-only", async () => {
    await open({}, websiteAccess({ suspended: true }));
    expect(field().disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Create website" })).toBeNull();
    cleanup();
    await open({ [GET]: () => json(200, made()) }, websiteAccess(), "read_only");
    expect(screen.queryByRole("button", { name: "Remove website" })).toBeNull();
  });
});

describe("creating a website", () => {
  it("fills in the address, checks it, creates, and follows the build to the end", async () => {
    let now = website();
    const service = await open({
      [GET]: () => json(200, now),
      [CREATE]: () => {
        now = made({ state: "building" });
        return json(200, now);
      },
    });
    expect(field().value).toBe("st-anne");
    await wait(500);
    expect(screen.getByText("That address is free.")).toBeTruthy();

    await press("Create website");
    expect(service.bodies(CREATE)).toEqual([{ communitySlug: SLUG, label: "st-anne" }]);
    expect(screen.getByText("Being built")).toBeTruthy();
    expect(screen.getByText("https://st-anne.example.test")).toBeTruthy();
    expect(document.activeElement?.tagName).toBe("H1");
    const bar = () => screen.getByRole("progressbar", { name: "Website progress" });
    expect(bar().getAttribute("value")).toBeNull();

    now = made({ state: "building", percent: 40, stage: "Building the pages" });
    await wait(4_000);
    expect(bar().getAttribute("value")).toBe("40");
    expect(screen.getByText(/Building the pages, 40%/)).toBeTruthy();

    now = made();
    await wait(4_000);
    expect(screen.getByText("Not published yet")).toBeTruthy();
    const asked = service.count(GET);
    await wait(60_000);
    expect(service.count(GET)).toBe(asked);
    expect(service.count(CREATE)).toBe(1);
  });

  it("sends one request for two presses", async () => {
    const answer = deferred<Response>();
    const service = await open({ [CREATE]: () => answer.promise });
    await press("Create website");
    fireEvent.click(button("Create website"));
    await wait(0);
    expect(service.count(CREATE)).toBe(1);
    answer.resolve(json(200, made({ state: "building" })));
    await wait(0);
    expect(screen.getByText("Being built")).toBeTruthy();
  });

  it("offers free addresses when the address is taken, and checks only after typing stops", async () => {
    const service = await open({
      [CHECK]: (body) => json(200, body.label === "st-anne" ? TAKEN : FREE),
    });
    await wait(500);
    expect(screen.getByText("That address is taken.")).toBeTruthy();
    expect(button("Create website").getAttribute("aria-disabled")).toBe("true");

    const group = screen.getByRole("group", { name: "Free addresses" });
    fireEvent.click(within(group).getByRole("button", { name: "st-anne-2" }));
    await wait(500);
    expect(field().value).toBe("st-anne-2");
    expect(document.activeElement).toBe(field());
    expect(screen.getByText("That address is free.")).toBeTruthy();

    const asked = service.count(CHECK);
    for (const part of ["st", "st-", "st-b", "st-bede"]) {
      fireEvent.change(field(), { target: { value: part } });
      await wait(100);
    }
    await wait(500);
    expect(service.count(CHECK)).toBe(asked + 1);
    expect(service.bodies(CHECK).at(-1)).toEqual({ communitySlug: SLUG, label: "st-bede" });
  });

  it("drops the answer about an address that is no longer typed", async () => {
    const slow = deferred<Response>();
    await open({
      [CHECK]: (body) => (body.label === "st-anne" ? slow.promise : json(200, FREE)),
    });
    await wait(500);
    await type("st-bede");
    expect(screen.getByText("That address is free.")).toBeTruthy();
    slow.resolve(json(200, TAKEN));
    await wait(0);
    expect(screen.queryByText("That address is taken.")).toBeNull();
  });

  it("explains an address with the wrong characters", async () => {
    await open({
      [CHECK]: () => json(200, { available: false, reason: "invalid", suggestions: [] }),
    });
    await type("St Anne!");
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(/Use 3 to 63 small letters/)).toBeTruthy();
  });

  it.each([
    [409, "address_taken", "That address is taken."],
    [409, "already_exists", "already has a website"],
    [409, "limit_reached", "No more websites can be created right now. Contact support."],
    [502, "refused", "Contact support."],
    [503, "unreachable", "The website service can't be reached. Try again soon."],
    [503, "not_set_up", "Websites aren't set up yet."],
    [500, null, "The website could not be created. Try again."],
  ] as const)("keeps what was typed and says why after %s %s", async (status, code, words) => {
    await open({
      [CREATE]: () => json(status, code === null ? {} : { code, suggestions: [] }),
    });
    await type("st-bede");
    await press("Create website");
    expect(screen.getByRole("alert").textContent).toContain(words);
    expect(field().value).toBe("st-bede");
  });

  it("offers Try again after a failed build, with the same address", async () => {
    const service = await open({
      [GET]: () => json(200, made({ state: "failed", problem: "build_failed" })),
      [CREATE]: () => json(200, made({ state: "building" })),
    });
    expect(screen.getByText("The website couldn't be built.")).toBeTruthy();
    await press("Try again");
    expect(service.bodies(CREATE)).toEqual([{ communitySlug: SLUG, label: "st-anne" }]);
    expect(screen.getByText("Being built")).toBeTruthy();
  });
});

describe("a website that exists", () => {
  it("links a public one, and offers no removal", async () => {
    await open({ [GET]: () => json(200, made({ publishedAt: "2026-12-31T03:00:00.000Z" })) });
    const link = screen.getByRole("link", { name: "https://st-anne.example.test" });
    expect(link.getAttribute("href")).toBe("https://st-anne.example.test");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(screen.getByText(/^Last published 31 December 2026/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove website" })).toBeNull();
  });

  it("never links an address that isn't https", async () => {
    await open({
      [GET]: () =>
        json(200, made({ publishedAt: "2026-12-31T03:00:00.000Z", address: "javascript:void 0" })),
    });
    expect(screen.queryByRole("link", { name: /javascript/ })).toBeNull();
  });

  it("removes an unpublished one only after a yes", async () => {
    const service = await open({
      [GET]: () => json(200, made()),
      [REMOVE]: () => json(200, website()),
    });
    await press("Remove website");
    const dialog = screen.getByRole("dialog", { name: "Remove this website?" });
    expect(service.count(REMOVE)).toBe(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove website" }));
    await wait(0);
    expect(service.bodies(REMOVE)).toEqual([{ communitySlug: SLUG }]);
    expect(screen.getByText("Website removed.")).toBeTruthy();
    expect(button("Create website")).toBeTruthy();
  });

  it("says in the dialog why a removal was refused", async () => {
    await open({
      [GET]: () => json(200, made()),
      [REMOVE]: () => json(409, { code: "published", suggestions: [] }),
    });
    await press("Remove website");
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove website" }));
    await wait(0);
    expect(within(dialog).getByRole("alert").textContent).toContain("has been published");
  });

  it("keeps the last known state while the service can't be reached", async () => {
    let answer = json(200, made({ state: "building", percent: 40, stage: "Building the pages" }));
    await open({ [GET]: () => answer.clone() });
    answer = json(500, {});
    await wait(4_000);
    expect(screen.getByText("The website service can't be reached. Try again soon.")).toBeTruthy();
    expect(screen.getByText(/40%/)).toBeTruthy();
    answer = json(200, made());
    await wait(4_000);
    expect(screen.queryByText(/can't be reached/)).toBeNull();
    expect(screen.getByText("Not published yet")).toBeTruthy();
  });

  it("shows one that is suspended or being removed", async () => {
    await open({ [GET]: () => json(200, made({ state: "suspended" })) });
    expect(screen.getByText("This website is suspended. Contact support.")).toBeTruthy();
    cleanup();
    await open({ [GET]: () => json(200, made({ state: "removing" })) });
    expect(screen.getByText("Being removed")).toBeTruthy();
  });

  it("says when it could not be loaded", async () => {
    await open({ [GET]: () => json(500, {}) });
    expect(screen.getByRole("alert").textContent).toBe("The website could not be loaded.");
  });
});

describe("accessibility", () => {
  it.each([
    ["the form with a taken address", website(), TAKEN],
    ["a build", made({ state: "building", percent: 40, stage: "Building the pages" }), FREE],
    ["a built website", made(), FREE],
    ["a public website", made({ publishedAt: "2026-12-31T03:00:00.000Z" }), FREE],
  ])("has no violation in %s", async (_name, body, check) => {
    await open({ [GET]: () => json(200, body), [CHECK]: () => json(200, check) });
    await wait(500);
    await axeClean();
  });
});
