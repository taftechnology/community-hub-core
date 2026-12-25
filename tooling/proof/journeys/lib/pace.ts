import type { Page } from "@playwright/test";

// The API gateway caps writes for the whole stage (10 a second, bursts of 20), and the admin reads
// with POST requests. A journey moves between screens far faster than a person, so before a step
// that loads a screen it lets the last one finish and the cap fill again. Without this the gateway
// answers 429. The local stand-in has the same caps.

/** A burst of 20 at 10 a second. */
const REFILL_MS = 2_000;

export async function breathe(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(REFILL_MS);
}
