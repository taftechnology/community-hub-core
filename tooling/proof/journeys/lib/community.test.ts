import type { Page } from "@playwright/test";
import { describe, expect, it } from "vitest";

import { setCommunity } from "./community.js";
import { fakeContext, FAKE_SLUG } from "./fake-context.js";
import { fakePage } from "./fake-page.js";

const READY_LINK = 'role(navigation,"Admin",exact) > role(link) > first';
const LOADING = 'role(status) > filter("Loading your communities…")';
const SWITCHER = 'css([data-slot="switcher"])';
const STATE_SCREEN = 'role(heading,"Your communities",exact)';

describe("setCommunity", () => {
  it("waits until the admin has chosen the community, and types nothing", async () => {
    const { page, log } = fakePage({ counts: { [SWITCHER]: 0, [STATE_SCREEN]: 0 } });
    await setCommunity(page, fakeContext());
    expect(log).toEqual([`waitFor ${READY_LINK}`, `waitFor ${LOADING}`]);
  });

  it("stops with a clear error when a community switcher shows, without printing the slug", async () => {
    const { page, log } = fakePage({ counts: { [SWITCHER]: 1, [STATE_SCREEN]: 0 } });
    const failure = await setCommunity(page, fakeContext()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/more than one community/);
    expect((failure as Error).message).not.toContain(FAKE_SLUG);
    expect(log.every((entry) => entry.startsWith("waitFor"))).toBe(true);
  });

  it("stops with a clear error when the empty or error screen shows", async () => {
    const { page } = fakePage({ counts: { [SWITCHER]: 0, [STATE_SCREEN]: 1 } });
    const failure = await setCommunity(page, fakeContext()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((failure as Error).message).toMatch(/no community|could not be loaded/);
    expect((failure as Error).message).not.toContain(FAKE_SLUG);
  });

  it("names the empty or error screen when the wait times out on it", async () => {
    const { page } = fakePage({
      counts: { [SWITCHER]: 0, [STATE_SCREEN]: 1 },
      rejectWaitFor: (target) => target === READY_LINK,
    });
    const failure = await setCommunity(page, fakeContext()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((failure as Error).message).toMatch(/no community|could not be loaded/);
  });

  it("says the admin never chose a community when the wait times out on nothing else", async () => {
    const { page } = fakePage({
      counts: { [SWITCHER]: 0, [STATE_SCREEN]: 0 },
      rejectWaitFor: (target) => target === READY_LINK,
    });
    const failure = await setCommunity(page, fakeContext()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((failure as Error).message).toMatch(/did not choose a community in time/);
    expect((failure as Error).message).not.toContain(FAKE_SLUG);
  });
});

interface Admin {
  list: { id: string; slug: string; label: string }[];
  stored: string | null;
  path: string;
  /** What a click on the nth menu item chooses. Default: the nth listed community. */
  picks?: (index: number) => number;
  menuItems?: number;
}

/** A stand-in for an admin with a switcher: the menu lists communities in the list's order. */
function twoParishes(admin: Admin) {
  const log: string[] = [];
  let url = `https://admin.zone.test${admin.path}`;
  const label = () =>
    (admin.list.find((item) => item.id === admin.stored) ?? admin.list[0])?.label ?? "";
  const locator = (count: number): Record<string, unknown> => {
    const self: Record<string, unknown> = {
      count: async () => count,
      first: () => self,
      filter: () => self,
      getByRole: () => self,
      waitFor: async () => undefined,
      click: async () => void log.push("open menu"),
      innerText: async () => label(),
      nth: (index: number) => ({
        click: async () => {
          log.push(`choose ${String(index)}`);
          admin.stored = admin.list[admin.picks?.(index) ?? index]?.id ?? null;
          url = "https://admin.zone.test/";
        },
      }),
    };
    return self;
  };
  const page = {
    url: () => url,
    reload: async () => void log.push("reload"),
    goto: async (to: string) => {
      log.push(`goto ${new URL(to).pathname}`);
      url = to;
    },
    waitForLoadState: async () => undefined,
    waitForTimeout: async () => undefined,
    waitForResponse: async () => ({
      status: () => 200,
      json: async () => ({ communities: admin.list }),
    }),
    evaluate: async () => admin.stored,
    getByRole: (role: string) =>
      locator(
        role === "heading" ? 0 : role === "menuitem" ? (admin.menuItems ?? admin.list.length) : 1,
      ),
    locator: () => locator(1),
  } as unknown as Page;
  return { page, log, url: () => url };
}

describe("setCommunity for the run's owner with a second parish", () => {
  const own = { id: "id-own", slug: FAKE_SLUG, label: "Same Name" };
  const other = { id: "id-two", slug: `${FAKE_SLUG}-two`, label: "Same Name" };
  const ctx = () => {
    const context = fakeContext();
    return { ...context, email: context.ownerEmail };
  };
  const failure = (page: Page) =>
    setCommunity(page, ctx()).then(
      () => "carried on",
      (error: unknown) => (error as Error).message,
    );

  it("chooses its own by its place in the list, whatever the names, and goes back", async () => {
    const admin: Admin = { list: [other, own], stored: null, path: "/settings/users" };
    const fake = twoParishes(admin);
    await setCommunity(fake.page, ctx());
    expect(fake.log).toEqual(["reload", "open menu", "choose 1", "goto /settings/users"]);
    expect(admin.stored).toBe("id-own");
  });

  it.each([
    ["it is the first listed", [own, other], null],
    ["it was chosen before", [other, own], "id-own"],
  ])("clicks nothing when %s", async (_name, list, stored) => {
    const fake = twoParishes({ list, stored, path: "/" });
    await setCommunity(fake.page, ctx());
    expect(fake.log).toEqual(["reload"]);
  });

  it.each([
    ["the choice lands on the other parish", { picks: () => 0 }],
    ["the menu holds another number of items", { menuItems: 3 }],
    ["its own is not listed", { list: [other, { ...other, id: "id-three", slug: "x" }] }],
    ["its own is listed twice", { list: [other, own, own] }],
  ])("stops when %s, naming no parish", async (_name, change) => {
    const fake = twoParishes({ list: [other, own], stored: null, path: "/", ...change });
    const message = await failure(fake.page);
    expect(message).toMatch(/which community/);
    expect(message).not.toContain(FAKE_SLUG);
    expect(message).not.toContain("Same Name");
  });

  it("is still a fault for any other identity to see a switcher", async () => {
    const fake = twoParishes({ list: [own, other], stored: null, path: "/" });
    await expect(setCommunity(fake.page, fakeContext())).rejects.toThrow(/more than one community/);
    expect(fake.log).toEqual([]);
  });
});
