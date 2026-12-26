import type { Page } from "@playwright/test";

import type { Journey, JourneyContext } from "../src/journey.js";
import {
  addAdult,
  addChild,
  backToList,
  childrenData,
  childRefusedToSecondUser,
  contactShowsGroupsAndActivity,
  createGroup,
  createHousehold,
  lifeEvent,
  moveAdult,
  viewChild,
} from "./lib/children.js";
import { formData, readerAddress } from "./lib/forms-data.js";
import { inviteReader } from "./lib/forms.js";
import { startAsInvitee } from "./lib/invitee.js";
import { openNavScreen } from "./lib/nav.js";
import { waitForPlan } from "./lib/plan.js";
import { guardianNames } from "./lib/synthetic.js";
import { MINOR_VIEW_PATH } from "./people-family.js";

const STEP_MS = 30_000;
const TIME_LIMIT_MS = 14 * 60 * 1000;

/** The journey gives up this long before the runner would, so the page is blank for its picture. */
const GIVE_UP_EARLY_MS = 30_000;

/** The journey's context as its second staff user. */
function asReader(ctx: JourneyContext): JourneyContext {
  const email = readerAddress(ctx.email);
  return { ...ctx, email, startEmailCode: () => ctx.startEmailCode(email) };
}

/**
 * A failure picture is taken of whatever the page holds, and there is no whole-page mask. So on any
 * failure, a time-out too, the page is blank before the failure leaves the journey.
 */
async function blankOnFailure(page: Page, work: () => Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error("the journey was about to reach its time limit"));
    }, TIME_LIMIT_MS - GIVE_UP_EARLY_MS);
  });
  try {
    await Promise.race([work(), limit]);
  } catch (error) {
    await page.goto("about:blank").catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function steps(page: Page, ctx: JourneyContext): Promise<void> {
  const data = childrenData(ctx.tryId);
  const reader = readerAddress(ctx.email);
  await startAsInvitee(page, ctx);
  await waitForPlan(page, ctx, { label: "Family Records" });
  // Once, and before the second user signs in: a resumed run has both already.
  if (ctx.store.getSecret(reader, "inviteLink") === undefined) {
    await inviteReader(page, ctx, reader, { ...formData(ctx.tryId), reader: data.reader });
  }
  await openNavScreen(page, undefined, "Family Records");
  await page
    .getByRole("heading", { name: "Family Records", exact: true })
    .waitFor({ timeout: STEP_MS });

  await createHousehold(page, data.moveTo);
  await backToList(page);
  await createHousehold(page, data.household);
  await addAdult(page, guardianNames(ctx.tryId));
  const mover = await addAdult(page, data.mover);
  const childId = await addChild(page, ctx.tryId);
  await ctx.checkScreens(page);

  await viewChild(page, ctx);
  await childRefusedToSecondUser(page, asReader(ctx), { household: data.household, childId });
  await lifeEvent(page, ctx, data.event);
  await moveAdult(page, ctx, mover, data.moveTo);
  await createGroup(page, data.group);
  await contactShowsGroupsAndActivity(
    page,
    ctx,
    { full: mover, family: data.mover.family },
    data.group,
  );
}

/**
 * Journey 10: a child in Family Records (ADR 0017). The child's name and date of birth are not on the
 * page until a View with a fresh second factor, and a staff user who isn't a Community Admin is
 * refused by the server. A family life event is added, deleted and restored, an adult is moved to
 * another family, and Contact Details shows that adult's groups and activity. Two email codes: the
 * journey's user and the second staff user.
 */
export const peopleChildren: Journey = {
  name: "people-children",
  order: 10,
  needs: "billing-checkout",
  identity: "children",
  role: "community_admin",
  emailCodeBudget: 2,
  resumeStarts: ({ email }) => [
    { address: email, starts: 1 },
    { address: readerAddress(email), starts: 1 },
  ],
  // The View of the name is asked with no fresh second factor on purpose, and answers 403.
  allow: {
    console: [{ path: MINOR_VIEW_PATH, status: 403 }],
    requests: [{ path: MINOR_VIEW_PATH, status: 403, method: "POST" }],
  },
  timeLimitMs: TIME_LIMIT_MS,
  async run(page, ctx) {
    await blankOnFailure(page, () => steps(page, ctx));
  },
};
