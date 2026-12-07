import type { Page } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";
import { openAdminRoot } from "../../src/screens.js";
import { setCommunity } from "./community.js";
import { openSettingsScreen } from "./sign-in.js";

// A fresh organisation has no plan, so its nav shows no People or Mass Times items. Only the Stripe
// billing webhook assigns a plan (modules/core/billing/infrastructure/apply.ts), a moment after a
// test-mode checkout. These helpers wait for that, a bounded time, and fail with a named reason.

export const PLAN_WAIT_MS = 3 * 60 * 1000;
const PROBE_MS = 10_000;
const EXPAND_MS = 3_000;

export class PlanNotAssigned extends Error {
  constructor() {
    super("plan not assigned after checkout");
    this.name = "PlanNotAssigned";
  }
}

export class SubscriptionNotActive extends Error {
  constructor() {
    super("subscription not active after checkout");
    this.name = "SubscriptionNotActive";
  }
}

export interface WaitOptions {
  timeoutMs?: number;
  /** For a test. */
  now?: () => number;
}

/** Tries `look` now and after each reload of the admin root, until it holds or time is up. */
async function reloadUntil(
  page: Page,
  ctx: JourneyContext,
  options: WaitOptions,
  look: () => Promise<boolean>,
  afterReload: () => Promise<void>,
  failure: () => Error,
): Promise<void> {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.timeoutMs ?? PLAN_WAIT_MS);
  for (;;) {
    if (await look()) {
      return;
    }
    if (now() >= deadline) {
      throw failure();
    }
    // The token and the community slug are in session storage, so a reload keeps both.
    await openAdminRoot(page, ctx.adminUrl);
    await setCommunity(page, ctx);
    await afterReload();
  }
}

/**
 * Waits until the nav shows `label`, opening `group` first when the item sits under one. The group
 * can show before the plan does (Engagement holds Bulletins, which needs no plan), so the item
 * itself is what is waited for. The admin reads its entitlements when it loads, so each round
 * starts from a reload of the admin root.
 */
export async function waitForPlan(
  page: Page,
  ctx: JourneyContext,
  target: { group?: string; label: string },
  options: WaitOptions = {},
): Promise<void> {
  const nav = page.locator("nav");
  const item = nav.getByText(target.label, { exact: true });
  const top = nav.getByText(target.group ?? target.label, { exact: true }).first();
  await reloadUntil(
    page,
    ctx,
    options,
    async () => {
      try {
        await top.waitFor({ timeout: PROBE_MS });
      } catch {
        return false;
      }
      if (target.group === undefined || (await item.count()) > 0) {
        return true;
      }
      await top.click();
      try {
        await item.first().waitFor({ timeout: EXPAND_MS });
        return true;
      } catch {
        return false;
      }
    },
    async () => undefined,
    () => new PlanNotAssigned(),
  );
}

/** After a checkout: waits for General Settings to show the subscription as Active. */
export async function waitForActiveSubscription(
  page: Page,
  ctx: JourneyContext,
  options: WaitOptions = {},
): Promise<void> {
  const open = async (): Promise<void> => {
    await openSettingsScreen(page, "General Settings");
  };
  await open();
  await reloadUntil(
    page,
    ctx,
    options,
    async () => {
      try {
        await page.getByText("Active", { exact: true }).first().waitFor({ timeout: PROBE_MS });
        return true;
      } catch {
        return false;
      }
    },
    open,
    () => new SubscriptionNotActive(),
  );
}
