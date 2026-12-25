import type { Page } from "@playwright/test";

// The API gateway caps writes for the whole stage, and the admin reads with POST requests. Staff
// writes have bursts of 100 at 50 a second. App, member, public and sign-in writes have bursts of
// 20 at 10 a second. A journey moves between screens far faster than a person, so before a step
// that loads a screen it lets the last one finish and the cap fill again. Without this the gateway
// can answer 429. The local stand-in has the same caps.

/** Fills the lower cap's burst of 20 at 10 a second. It is more than the staff's needs. */
const REFILL_MS = 2_000;

export async function breathe(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(REFILL_MS);
}
