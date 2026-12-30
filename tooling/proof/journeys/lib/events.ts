import type { Page } from "@playwright/test";

import type { eventDetails } from "./synthetic.js";

const STEP_MS = 30_000;

/**
 * From the Events screen: the six steps of "Create event", to "Event published.". A public RSVP
 * needs `requireRsvp`.
 */
export async function publishEvent(
  page: Page,
  event: ReturnType<typeof eventDetails>,
  options: {
    requireRsvp?: boolean;
    /** Runs on the Media step, to add pictures. */
    media?: () => Promise<void>;
    /** Runs on Publish Settings, before "Publish event" is pressed. */
    settings?: () => Promise<void>;
  } = {},
): Promise<void> {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const fill = (label: string, value: string) =>
    page.getByLabel(label, { exact: true }).fill(value);
  const nextStep = async (heading: string) => {
    await button("Next").click();
    await page.getByRole("heading", { name: heading, exact: true }).waitFor({ timeout: STEP_MS });
  };
  await button("Create event").first().click();
  await fill("Event title", event.title);
  await fill("Description", event.description);
  await fill("Categories", event.category);
  await page.getByLabel("Categories", { exact: true }).press("Enter");
  await nextStep("Date & Time");
  await fill("Start date", event.date);
  await fill("Start time", event.startTime);
  await fill("End date", event.date);
  await fill("End time", event.endTime);
  await nextStep("Location & Links");
  await fill("Address", event.address);
  await fill("City", event.city);
  await fill("State", event.state);
  await fill("Postcode", event.postcode);
  await nextStep("Capacity & RSVP");
  if (options.requireRsvp === true) {
    await page.getByLabel("Require RSVP", { exact: true }).check();
  }
  await nextStep("Media");
  await options.media?.();
  await nextStep("Publish Settings");
  await options.settings?.();
  await button("Publish event").click();
  await page
    .getByRole("status")
    .filter({ hasText: "Event published." })
    .waitFor({ timeout: STEP_MS });
}
