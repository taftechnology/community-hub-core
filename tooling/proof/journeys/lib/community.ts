import type { Page } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";
import { openAdmin } from "../../src/screens.js";
import { breathe } from "./pace.js";

const STEP_TIMEOUT_MS = 30_000;

const LIST_PATH = "/v1/access/communities/list";
// Where the admin keeps the id of the community last chosen (apps/admin/src/community.tsx).
const CHOSEN = 'sessionStorage.getItem("community-hub.community")';
const UNCLEAR =
  "The admin shows a community switcher and it is not clear which community is this run's: stopping.";

/**
 * Waits until the admin has a community to work in (apps/admin/src/community.tsx). The admin lists
 * the signed-in user's communities and chooses one itself: the asked-for one, else the kept or
 * stored one, else the first listed.
 *
 * Ready means the sidebar's navigation has links (it is empty while the list loads, comes back
 * empty, or fails), the "Loading your communities…" status is gone, and the "Your communities"
 * screen of the empty and error states is not showing.
 *
 * A community switcher means the identity belongs to more than one community. Only the run's owner
 * may: it also holds the second parish. For the owner the run's own community is chosen and
 * checked. For anyone else a switcher is an access fault.
 *
 * Journeys call this after each sign-in that needs community data, and after an accepted invitation.
 */
export async function setCommunity(page: Page, ctx: JourneyContext): Promise<void> {
  await waitUntilReady(page);
  if ((await page.locator('[data-slot="switcher"]').count()) === 0) {
    return;
  }
  if (ctx.email !== ctx.ownerEmail) {
    throw new Error(
      "The admin shows a community switcher: this identity belongs to more than one community, and only the run's owner may.",
    );
  }
  await chooseOwnCommunity(page, ctx);
}

/**
 * Opens the Dashboard from a fresh load and returns the parish's name as the admin shows it, read
 * from the admin's own list of communities. The name is never printed.
 */
export async function openDashboardOfParish(page: Page, ctx: JourneyContext): Promise<string> {
  // A screen still reading is not left: that would abort its requests.
  await breathe(page);
  const answered = page.waitForResponse((response) => response.url().endsWith(LIST_PATH), {
    timeout: STEP_TIMEOUT_MS,
  });
  answered.catch(() => undefined);
  await openAdmin(page, ctx.adminUrl);
  const response = await answered;
  const list =
    response.status() === 200
      ? ((await response.json()) as { communities?: Listed[] }).communities
      : undefined;
  await setCommunity(page, ctx);
  const own = list?.find((item) => item.slug === ctx.communitySlug);
  if (own === undefined) {
    throw new Error(UNCLEAR);
  }
  // As the admin does: a parish with no name yet goes by its short name.
  return own.label === "" ? own.slug : own.label;
}

/** What the Dashboard says under its title. */
export function greeting(parish: string): string {
  return `Welcome back. Here's what's happening at ${parish}.`;
}

async function waitUntilReady(page: Page): Promise<void> {
  const readyLink = page
    .getByRole("navigation", { name: "Admin", exact: true })
    .getByRole("link")
    .first();
  const loading = page.getByRole("status").filter({ hasText: "Loading your communities…" });
  const stateScreen = page.getByRole("heading", { name: "Your communities", exact: true });
  try {
    await readyLink.waitFor({ timeout: STEP_TIMEOUT_MS });
    await loading.waitFor({ state: "hidden", timeout: STEP_TIMEOUT_MS });
  } catch {
    if ((await stateScreen.count()) > 0) {
      throw new Error(emptyOrError());
    }
    throw new Error(
      "The admin did not choose a community in time: its communities never finished loading.",
    );
  }
  if ((await stateScreen.count()) > 0) {
    throw new Error(emptyOrError());
  }
}

interface Listed {
  id: string;
  slug: string;
  label: string;
}

/**
 * The menu shows names only, and two parishes may share one, so the choice is made by the run's
 * slug: the admin's own list says where it sits, and the menu keeps the list's order. What the
 * admin then works in is read back from where it keeps the choice. No slug or name is printed.
 */
async function chooseOwnCommunity(page: Page, ctx: JourneyContext): Promise<void> {
  const here = page.url();
  // A reload while the screen is still loading would abort its requests.
  await breathe(page);
  const answered = page.waitForResponse((response) => response.url().endsWith(LIST_PATH), {
    timeout: STEP_TIMEOUT_MS,
  });
  answered.catch(() => undefined);
  await page.reload();
  const response = await answered;
  const list =
    response.status() === 200
      ? ((await response.json()) as { communities?: Listed[] }).communities
      : undefined;
  await waitUntilReady(page);
  const index = list?.findIndex((item) => item.slug === ctx.communitySlug) ?? -1;
  const own = list?.[index];
  if (
    list === undefined ||
    own === undefined ||
    list.filter((item) => item.slug === ctx.communitySlug).length !== 1
  ) {
    throw new Error(UNCLEAR);
  }
  // As the admin decides it: the kept choice if listed, else the first listed.
  const current = async () => {
    const stored = await page.evaluate<string | null>(CHOSEN);
    return (list.find((item) => item.id === stored) ?? list[0])?.id;
  };
  const trigger = page.locator('[data-slot="switcher"]').first().getByRole("button");
  if ((await current()) !== own.id) {
    await trigger.click();
    const items = page.getByRole("menuitem");
    await items.first().waitFor({ timeout: STEP_TIMEOUT_MS });
    if ((await items.count()) !== list.length) {
      throw new Error(UNCLEAR);
    }
    await items.nth(index).click();
    if ((await current()) !== own.id) {
      throw new Error(UNCLEAR);
    }
    // Choosing a community moves to the Dashboard.
    if (new URL(here).pathname !== "/") {
      await page.goto(here);
      await waitUntilReady(page);
    }
  }
  const shown = (await trigger.innerText()).trim();
  if ((await current()) !== own.id || shown !== own.label.trim()) {
    throw new Error(UNCLEAR);
  }
}

function emptyOrError(): string {
  return "The admin shows its Your communities screen: this identity has no community yet, or its communities could not be loaded.";
}
