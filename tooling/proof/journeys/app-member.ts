import type { Journey, JourneyContext } from "../src/journey.js";
import {
  accepted,
  answerCertificate,
  certificateFile,
  contentFor,
  deleteBulletin,
  listed,
  makeContent,
  memberDetails,
  NeedsSetUp,
  NO_BOT_CHECK,
  NOT_AVAILABLE,
  openSignedLink,
  parishHomeAnswers,
  refused,
  UNAUTHENTICATED,
  waitForContact,
  type Content,
} from "./lib/app-member.js";
import { TURNSTILE_TEST_TOKEN } from "./lib/forms-data.js";
import { startAsInvitee } from "./lib/invitee.js";
import { memberClient, type MemberClient } from "./lib/member.js";
import { waitForPlan } from "./lib/plan.js";

/**
 * What the runner tells this journey about the second parish: the slug of another community of the
 * run's organisation. The owner adds it on staging; a rehearsal's stack adds it. Absent when there
 * is none, and then the journey reports `needs set-up` once everything else has run.
 */
export type SecondParish = { secondParish?: string };

/** The reads the app makes before anyone signs in. Returns the event's id. */
async function readParish(client: MemberClient, content: Content): Promise<string> {
  const read = (path: string) => client.call("GET", path, undefined, { anonymous: true });
  accepted("the home", await read("/api/mobile-app/settings"));
  const notices = listed("the notices", await read("/api/mobile-app/notices"));
  if (!notices.some((notice) => notice.title === content.noticeTitle)) {
    throw new Error("app-member: the notice is not in the app's list");
  }
  const bulletins = listed("the bulletins", await read("/api/mobile-app/bulletins"));
  const bulletin = bulletins.find((item) => item.title === content.bulletinTitle);
  if (typeof bulletin?.pdf_url !== "string") {
    throw new Error("app-member: the bulletin is not in the app's list with a PDF");
  }
  const events = listed("the events", await read("/api/mobile-app/events"));
  const event = events.find((item) => item.title === content.event.title);
  if (typeof event?.id !== "string" || event.require_rsvp !== true) {
    throw new Error("app-member: the event is not in the app's list, taking RSVPs");
  }
  const times = accepted("the Mass times", await read("/api/mobile-app/mass-timings")).data;
  if (typeof times !== "string" || !times.includes(content.massTimes)) {
    throw new Error("app-member: the app's Mass times are not the ones just saved");
  }
  return event.id;
}

async function rsvp(client: MemberClient, eventId: string): Promise<void> {
  accepted(
    "the RSVP",
    await client.call("POST", `/api/mobile-app/events/${eventId}/rsvp`, { status: "Attending" }),
  );
  const mine = listed("My RSVPs", await client.call("GET", "/api/mobile-app/rsvps"));
  if (!mine.some((item) => item.event_id === eventId && item.status === "Attending")) {
    throw new Error("app-member: My RSVPs does not hold the RSVP");
  }
  const own = accepted(
    "my-status",
    await client.call("GET", `/api/mobile-app/events/${eventId}/my-status`),
  );
  if (own.has_rsvp !== true || own.rsvp_status !== "Attending") {
    throw new Error("app-member: my-status does not say Attending");
  }
}

/** An adult, so that the household holds no child and the certificate is an adult's own. */
async function family(client: MemberClient, spouse: string): Promise<void> {
  accepted(
    "adding a family member",
    await client.call("POST", "/api/mobile-app/family-members/add", {
      name: spouse,
      relationship: "Spouse",
    }),
  );
  const data = accepted("the family", await client.call("GET", "/api/mobile-app/family-members"))
    .data as { members?: { name?: unknown }[] } | undefined;
  if (!data?.members?.some((member) => member.name === spouse)) {
    throw new Error("app-member: the family does not hold the person just added");
  }
}

/** The member's own request, as the history lists it. */
async function requested(
  client: MemberClient,
  reference: string,
): Promise<Record<string, unknown>> {
  const history = listed(
    "the certificate history",
    await client.call("GET", "/api/mobile-app/certificate-history"),
  );
  const found = history.find((item) => item.reference_no === reference);
  if (found === undefined) {
    throw new Error("app-member: the certificate request is not in the history");
  }
  return found;
}

/**
 * Journey `app-member`: a parishioner on the parish's own address, through the routes the app
 * uses, with the journey's staff user making the parish's content and answering the certificate
 * request. Seen refused: the member's session on a second parish, a deleted account's session, My
 * children (the passkey settings are off), and a guest RSVP with no bot-check token. Two email
 * codes: the staff user's sign-in and the member's.
 */
export const appMember: Journey = {
  name: "app-member",
  order: 14,
  needs: "billing-checkout",
  identity: "appmember",
  role: "community_admin",
  emailCodeBudget: 2,
  // The member's address is new in every try, so only the staff user's needs room on a resume.
  resumeStarts: ({ email }) => [{ address: email, starts: 1 }],
  allow: { console: [], requests: [] },
  timeLimitMs: 14 * 60 * 1000,
  async run(page, ctx) {
    const { secondParish } = ctx as JourneyContext & SecondParish;
    const member = memberDetails(ctx);
    const content = contentFor(ctx.tryId);
    const client = memberClient(ctx, { parish: ctx.communitySlug, email: member.email });

    await startAsInvitee(page, ctx);
    await waitForPlan(page, ctx, { group: "Engagement", label: "Events" });
    await makeContent(page, ctx, content);
    let eventId: string;
    try {
      eventId = await readParish(client, content);
    } finally {
      await deleteBulletin(page, content.bulletinTitle);
    }

    accepted("registering", await client.register(member.name));
    await waitForContact(page, member);
    await client.signIn();
    await rsvp(client, eventId);
    await family(client, member.spouse);
    // Paired with the family call above: the same session, accepted on a route of the same kind.
    refused(
      "My children",
      await client.call("GET", "/api/mobile-app/my-children"),
      404,
      NOT_AVAILABLE,
    );

    const file = certificateFile(ctx.tryId);
    const made = accepted(
      "the certificate request",
      await client.call("POST", "/api/mobile-app/certificate-request", {
        documentType: "Baptismal Certificate",
        person: member.name,
        purpose: "Proof purpose",
        delivery: "EMAIL",
      }),
    ).data as { reference_no?: unknown } | undefined;
    const reference = made?.reference_no;
    if (typeof reference !== "string") {
      throw new Error("app-member: the certificate request has no reference");
    }
    await answerCertificate(page, ctx, reference, file);
    const answered = await requested(client, reference);
    if (answered.status !== "COMPLETED" || typeof answered.download_url !== "string") {
      throw new Error("app-member: the answered request is not Completed with a link");
    }
    const opened = await openSignedLink(ctx, answered.download_url);
    if (opened.status !== 200 || !opened.bytes.equals(file.bytes)) {
      throw new Error("app-member: the link did not give the bytes staff uploaded");
    }

    if (listed("the inbox", await client.call("GET", "/api/mobile-app/notifications")).length > 0) {
      throw new Error("app-member: the inbox is not empty");
    }

    if (secondParish !== undefined) {
      const elsewhere = memberClient(ctx, { parish: secondParish, email: member.email });
      await parishHomeAnswers(elsewhere, "the second parish's home");
      refused(
        "the session on the second parish",
        await elsewhere.call("GET", "/api/mobile-app/rsvps"),
        401,
        UNAUTHENTICATED,
      );
    }

    const guest = (token?: string) =>
      client.call(
        "POST",
        `/api/mobile-app/events/${eventId}/guest-rsvp`,
        {
          name: member.guest,
          email: member.guestEmail,
          status: "Attending",
          under_18: false,
          ...(token === undefined ? {} : { turnstile_token: token }),
        },
        { anonymous: true },
      );
    refused("a guest RSVP with no bot-check token", await guest(), 422, NO_BOT_CHECK);
    accepted("the guest RSVP", await guest(TURNSTILE_TEST_TOKEN));

    listed("My RSVPs before deleting", await client.call("GET", "/api/mobile-app/rsvps"));
    accepted("deleting the account", await client.call("DELETE", "/api/mobile/account"));
    refused(
      "a deleted account's session",
      await client.call("GET", "/api/mobile-app/rsvps"),
      401,
      UNAUTHENTICATED,
    );

    if (secondParish === undefined) {
      throw new NeedsSetUp("second parish");
    }
  },
};
