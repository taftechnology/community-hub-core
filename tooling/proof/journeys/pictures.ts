import type { Page, Request, Response } from "@playwright/test";

import type { Journey, JourneyContext } from "../src/journey.js";
import { publishEvent } from "./lib/events.js";
import { startAsInvitee } from "./lib/invitee.js";
import { openNavScreen } from "./lib/nav.js";
import { createHousehold } from "./people-family.js";
import {
  card,
  publicCopyDecodes,
  refusedWithoutConfirmation,
  shown,
  shownFromStore,
  waitUntilCopyRefused,
} from "./lib/pictures.js";
import { waitForPlan } from "./lib/plan.js";
import { eventDetails, pictureFile } from "./lib/synthetic.js";

const STEP_MS = 30_000;

export const EVENT_CREATE_PATH = "/v1/engagement/events/create";
export const LIFE_EVENT_CREATE_PATH = "/v1/people/life-events/create";
const PHOTOS_PATH = "/v1/people/life-events/photos";

/** `apps/admin/src/event-pictures.tsx`. */
const PICTURES_BOX = "I confirm that no child can be seen in these pictures.";
const PICTURES_REFUSED = "Confirm that no child can be seen in the pictures, or remove them.";
/** `apps/admin/src/life-event-photos.tsx`. */
const PHOTOS_BOX = "I confirm that no child can be seen in these photos.";
const PHOTOS_REFUSED = "Confirm that no child can be seen in the photos, or remove them.";

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function see(page: Page, value: string): Promise<void> {
  await page.getByText(value, { exact: true }).first().waitFor({ timeout: STEP_MS });
}

async function status(page: Page, message: string): Promise<void> {
  await page.getByRole("status").filter({ hasText: message }).waitFor({ timeout: STEP_MS });
}

async function heading(page: Page, name: string): Promise<void> {
  await page.getByRole("heading", { name, exact: true }).waitFor({ timeout: STEP_MS });
}

async function confirmIn(page: Page, name: string): Promise<void> {
  await page
    .getByRole("alertdialog")
    .or(page.getByRole("dialog"))
    .getByRole("button", { name, exact: true })
    .click();
}

/** A banner and two pictures, chosen in the form. The browser redraws and uploads each. */
async function addPictures(page: Page, ctx: JourneyContext): Promise<void> {
  await page.getByLabel("Banner file", { exact: true }).setInputFiles(pictureFile(ctx.tryId, 1));
  await shown(card(page, "Banner"), "the chosen banner");
  await page
    .getByLabel("Gallery files", { exact: true })
    .setInputFiles([pictureFile(ctx.tryId, 2), pictureFile(ctx.tryId, 3)]);
  await shown(card(page, "Picture 1"), "the first chosen picture");
  await shown(card(page, "Picture 2"), "the second chosen picture");
  await ctx.checkScreens(page);
}

/**
 * The save with the box empty, then with it ticked but left out of the request. Neither may keep
 * anything: the screen sends nothing for the first, and the service refuses the second.
 */
async function refusedWithoutBox(
  page: Page,
  ctx: JourneyContext,
  how: { save: string; path: string; box: string; refused: string },
): Promise<void> {
  let sent = 0;
  const count = (request: Request) => {
    if (request.url().endsWith(how.path) && request.method() === "POST") {
      sent += 1;
    }
  };
  page.on("request", count);
  try {
    await button(page, how.save).click();
    await see(page, how.refused);
  } finally {
    page.off("request", count);
  }
  if (sent !== 0) {
    throw new Error(`"${how.save}" without the "no children" box was sent to the service`);
  }
  await ctx.checkScreens(page);
  await page.getByLabel(how.box, { exact: true }).check();
  await refusedWithoutConfirmation(page, how.path, () => button(page, how.save).click());
  // The form has taken the refusal in once it says why again. It unticks the box as it does.
  await see(page, how.refused);
  await page.getByLabel(how.box, { exact: true }).check();
}

/** The banner's public address, as the parish app reads it: no session. */
async function publicBannerUrl(ctx: JourneyContext, title: string): Promise<string> {
  const answer = await ctx.target.send({
    url: `https://${ctx.communitySlug}.${ctx.zone}/api/mobile-app/events`,
    method: "GET",
    headers: { accept: "application/json" },
  });
  if (answer.status !== 200) {
    throw new Error(`the app's event list answered ${String(answer.status)}`);
  }
  const list = JSON.parse(answer.text) as { data?: { title?: unknown; image?: unknown }[] };
  const url = list.data?.find((item) => item.title === title)?.image;
  if (typeof url !== "string") {
    throw new Error("the published event is not in the app's list with a picture");
  }
  return url;
}

async function deleteEvent(page: Page, title: string): Promise<void> {
  await button(page, `Actions for ${title}`).click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await confirmIn(page, "Delete");
  await see(page, "Event deleted.");
}

async function eventPictures(page: Page, ctx: JourneyContext): Promise<void> {
  const event = eventDetails(`pictures ${ctx.tryId}`);
  await openNavScreen(page, "Engagement", "Events");
  await heading(page, "Events");

  // From the first upload on, files and the event may exist, so a failure deletes the event.
  let deleted = false;
  try {
    await publishEvent(page, event, {
      media: () => addPictures(page, ctx),
      settings: () =>
        refusedWithoutBox(page, ctx, {
          save: "Publish event",
          path: EVENT_CREATE_PATH,
          box: PICTURES_BOX,
          refused: PICTURES_REFUSED,
        }),
    });

    const url = await publicBannerUrl(ctx, event.title);
    await publicCopyDecodes(page, ctx, url);
    if (ctx.target.name === "local") {
      ctx.out.log(
        "pictures: no local files address; the public copy was read from the stand-in bucket",
      );
    }

    await button(page, event.title).click();
    await heading(page, event.title);
    await shownFromStore(
      page.getByRole("img", { name: "Event banner", exact: true }),
      "the stored banner",
    );
    const gallery = page.getByRole("list", { name: "Gallery", exact: true });
    for (const number of [1, 2]) {
      await shownFromStore(
        gallery.getByRole("img", { name: `Gallery picture ${String(number)}`, exact: true }),
        `stored gallery picture ${String(number)}`,
      );
    }
    await ctx.checkScreens(page);

    await button(page, "Move to drafts").click();
    await status(page, "Event moved to drafts.");
    await waitUntilCopyRefused(ctx, url);
    await button(page, "Delete").click();
    await confirmIn(page, "Delete");
    await see(page, "Event deleted.");
    deleted = true;
  } finally {
    if (!deleted) {
      try {
        // Leave the screen and come back, so the list shows and not a half-filled form.
        await openNavScreen(page, undefined, "Dashboard");
        await openNavScreen(page, "Engagement", "Events");
        await deleteEvent(page, event.title);
      } catch {
        // The first failure is the one to report.
        ctx.out.log(
          "pictures: no event was deleted; an upload that was never saved is swept by the product",
        );
      }
    }
  }
}

/** A read of an event's photos with no session must be refused. */
async function refusedWithoutSignIn(ctx: JourneyContext, eventId: string): Promise<void> {
  const answer = await ctx.target.send({
    url: `${ctx.target.apiOrigin(ctx.zone)}${PHOTOS_PATH}`,
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ communitySlug: ctx.communitySlug, eventId }),
  });
  if (answer.status !== 401) {
    throw new Error(`a life event's photos without a sign-in answered ${String(answer.status)}`);
  }
  if (answer.text !== "") {
    throw new Error("the refusal of a life event's photos carried a body");
  }
}

async function lifeEventPhoto(page: Page, ctx: JourneyContext): Promise<void> {
  const title = `Proof life event ${ctx.tryId}`;
  const remove = `Delete ${title} for Family`;
  await waitForPlan(page, ctx, { label: "Family Records" });
  await openNavScreen(page, undefined, "Family Records");
  await heading(page, "Family Records");
  await createHousehold(page, `Proof pictures family ${ctx.tryId}`);
  await page.getByRole("tab", { name: "Life Events", exact: true }).click();

  let added = false;
  let deleted = false;
  try {
    await button(page, "Add life event").click();
    await page.getByLabel("Title", { exact: true }).fill(title);
    await page.getByLabel("Photo files", { exact: true }).setInputFiles(pictureFile(ctx.tryId, 4));
    await shown(card(page, "Photo 1"), "the chosen photo");
    await ctx.checkScreens(page);

    // A save that should be refused may be kept by a faulty product, so from here on there may be one.
    added = true;
    await refusedWithoutBox(page, ctx, {
      save: "Save life event",
      path: LIFE_EVENT_CREATE_PATH,
      box: PHOTOS_BOX,
      refused: PHOTOS_REFUSED,
    });
    const created = page.waitForResponse(
      (response: Response) =>
        response.url().endsWith(LIFE_EVENT_CREATE_PATH) && response.status() === 201,
      { timeout: STEP_MS },
    );
    created.catch(() => undefined);
    await button(page, "Save life event").click();
    const { eventId } = (await (await created).json()) as { eventId?: unknown };
    if (typeof eventId !== "string") {
      throw new Error("the saved life event was answered without its id");
    }
    await shownFromStore(
      page.getByRole("img", { name: `Photo 1 of 1, ${title}`, exact: true }),
      "the stored photo",
    );
    await ctx.checkScreens(page);
    await refusedWithoutSignIn(ctx, eventId);

    await button(page, remove).click();
    await confirmIn(page, "Delete life event");
    await see(page, "Life event deleted");
    deleted = true;
  } finally {
    if (added && !deleted) {
      try {
        await button(page, remove).click({ timeout: STEP_MS });
        await confirmIn(page, "Delete life event");
        await see(page, "Life event deleted");
      } catch {
        // The first failure is the one to report.
        ctx.out.log("pictures: no life event was deleted; one may be left with its photo");
      }
    }
  }
}

// The two saves sent without the confirmation are refused with 422. That is what is asked for.
const REFUSED = [EVENT_CREATE_PATH, LIFE_EVENT_CREATE_PATH].map((path) => ({
  path,
  status: 422,
  method: "POST",
}));

/**
 * Journey 16: pictures. An event takes a banner and two pictures through real uploads; the admin
 * shows them from the private bucket and the banner's public copy opens from the files address,
 * until the event is moved to drafts. A family's life event takes a photo. Refused: each save
 * without the "no children" box, the public copy after unpublishing, and the photo's address with
 * no sign-in. The pictures are drawn by the harness and show no person.
 */
export const pictures: Journey = {
  name: "pictures",
  order: 16,
  needs: "billing-checkout",
  identity: "pictures",
  role: "community_admin",
  emailCodeBudget: 1,
  allow: {
    console: REFUSED.map(({ path, status }) => ({ path, status })),
    requests: REFUSED,
  },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    await startAsInvitee(page, ctx);
    await waitForPlan(page, ctx, { group: "Engagement", label: "Events" });
    await eventPictures(page, ctx);
    await lifeEventPhoto(page, ctx);
  },
};
