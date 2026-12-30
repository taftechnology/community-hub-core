import { randomUUID } from "node:crypto";

import type { Page } from "@playwright/test";

import type { Journey, JourneyContext } from "../src/journey.js";
import { createWatch } from "../src/screens.js";
import { newTargetContext } from "../src/target.js";
import { publishEvent } from "./lib/events.js";
import { formData, readerAddress, type FormData_ } from "./lib/forms-data.js";
import {
  buildForm,
  childRefusedToStaff,
  CHILD_VIEW_PATH,
  deleteEnquiry,
  deleteForm,
  inviteReader,
  openChildAsAdmin,
  openEnquiryAndFile,
  printEnquiry,
  readCommunityId,
  readSchema,
  rsvpFromWebsite,
  saveWebsiteAddress,
  seeRsvp,
  submitForChild,
  submitFromWebsite,
} from "./lib/forms.js";
import { startAsInvitee } from "./lib/invitee.js";
import { openNavScreen } from "./lib/nav.js";
import { card, shown } from "./lib/pictures.js";
import { waitForPlan } from "./lib/plan.js";
import { eventDetails, pictureFile } from "./lib/synthetic.js";
import { openWebsite, websiteOrigin } from "./lib/website.js";

/** `apps/admin/src/event-pictures.tsx`. */
const PICTURES_BOX = "I confirm that no child can be seen in these pictures.";

/** A banner uploaded in the event's own form, which shows its preview before the event is saved. */
async function addBanner(page: Page, ctx: JourneyContext): Promise<void> {
  await page.getByLabel("Banner file", { exact: true }).setInputFiles(pictureFile(ctx.tryId, 5));
  await shown(card(page, "Banner"), "the chosen banner");
  await ctx.checkScreens(page);
}

/** The journey's context as its second staff user. */
function asReader(ctx: JourneyContext): JourneyContext {
  const email = readerAddress(ctx.email);
  return { ...ctx, email, startEmailCode: () => ctx.startEmailCode(email) };
}

/** A second staff user, in a browser context of its own, with its requests and errors counted. */
async function asSecondUser(
  admin: Page,
  ctx: JourneyContext,
  reference: string,
  form: FormData_,
  fieldKey: string,
): Promise<void> {
  const browser = admin.context().browser();
  if (browser === null) {
    throw new Error("no browser to open the second user's context in");
  }
  const context = await newTargetContext(ctx.target, browser, "light");
  try {
    const page = await context.newPage();
    const watch = createWatch({ console: [], requests: [] });
    watch.attach(page);
    await startAsInvitee(page, asReader(ctx));
    await childRefusedToStaff(page, ctx, reference, form, fieldKey);
    const { console, requests } = watch.counts();
    ctx.checks.readerConsole = console;
    ctx.checks.readerRequests = requests;
  } finally {
    await context.close();
  }
}

// View asks for the child's answer and the API answers 403 fresh_required until the second factor
// is fresh. That is the product asking for the confirmation, not a failure.
const REFUSED = [{ path: CHILD_VIEW_PATH, status: 403, method: "POST" }];

/**
 * Journey 15: a parish website's form. The website address is saved and a form with a rule and a
 * file is published. An event takes a banner, with its preview. A visitor submits the form with a
 * real upload, and is refused from another website and without a bot-check token. The enquiry
 * prints as its sheet alone. A child's submission opens only for the Community Admin after a fresh
 * second factor. A public RSVP reaches the event. Two email codes: the journey's user and a second
 * staff user who is not a Community Admin.
 */
export const formsPublic: Journey = {
  name: "forms-public",
  order: 15,
  needs: "billing-checkout",
  identity: "forms",
  role: "community_admin",
  emailCodeBudget: 2,
  resumeStarts: ({ email }) => [
    { address: email, starts: 1 },
    { address: readerAddress(email), starts: 1 },
  ],
  allow: {
    console: REFUSED.map(({ path, status }) => ({ path, status })),
    requests: REFUSED,
  },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    const form = formData(ctx.tryId);
    const event = eventDetails(`forms ${ctx.tryId}`);
    const reader = readerAddress(ctx.email);
    await startAsInvitee(page, ctx);
    await waitForPlan(page, ctx, { group: "Engagement", label: "Events" });
    const community = await readCommunityId(page, ctx);
    // Once, and before the second user signs in: a resumed run has both already.
    if (ctx.store.getSecret(reader, "inviteLink") === undefined) {
      await inviteReader(page, ctx, reader, form);
    }
    await saveWebsiteAddress(page, websiteOrigin(ctx));

    let formMade = false;
    let uploaded = false;
    let submitted = false;
    let cleared = false;
    try {
      formMade = true;
      const slug = await buildForm(page, ctx, form);
      await openNavScreen(page, "Engagement", "Events");
      await publishEvent(page, event, {
        requireRsvp: true,
        media: () => addBanner(page, ctx),
        settings: () => page.getByLabel(PICTURES_BOX, { exact: true }).check(),
      });

      const visitor = await page.context().newPage();
      const parish = await openWebsite(visitor, ctx);
      const unsaved = await openWebsite(
        await page.context().newPage(),
        ctx,
        websiteOrigin(ctx, "unsaved-website"),
      );
      const sent = {
        community,
        slug,
        fields: await readSchema(ctx, community, slug),
        newToken: randomUUID,
      };
      const reference = await submitFromWebsite(ctx, { parish, unsaved }, sent, form, () => {
        uploaded = true;
      });
      submitted = true;
      const childReference = await submitForChild(ctx, parish, sent, form);
      await rsvpFromWebsite(ctx, parish, community, event, form);

      await openEnquiryAndFile(page, ctx, reference, form);
      await printEnquiry(page);
      try {
        // A non-admin's enquiry answer lists no fields, so the key is the published form's.
        await asSecondUser(page, ctx, childReference, form, sent.fields.key(form.nameLabel));
        await openChildAsAdmin(page, ctx, childReference, form);
      } catch (error) {
        // Whatever is left on the page may be the child's: the failure picture shows none of it.
        await page.goto("about:blank").catch(() => undefined);
        throw error;
      }
      await deleteEnquiry(page, childReference);
      // Deleting the enquiry is what deletes the uploaded file.
      await deleteEnquiry(page, reference);
      cleared = true;
      await seeRsvp(page, ctx, event, form);
    } finally {
      if (formMade && !cleared) {
        if (uploaded && !submitted) {
          ctx.out.log(
            "forms-public: a file was uploaded and never submitted; staff cannot remove it, the product sweeps it after 24 hours",
          );
        }
        try {
          await deleteForm(page, ctx, form);
        } catch {
          // The first failure is the one to report.
          ctx.out.log("forms-public: the form and its uploaded file could not be deleted");
        }
      }
    }
  },
};
