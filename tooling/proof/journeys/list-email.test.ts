import { describe, expect, it, vi } from "vitest";

vi.mock("./lib/invitee.js", () => ({ startAsInvitee: async () => undefined }));
vi.mock("./lib/plan.js", () => ({ waitForPlan: async () => undefined }));
vi.mock("./lib/forms.js", () => ({
  readCommunityId: async () => "00000000-0000-4000-8000-000000000001",
}));

import type { JourneyContext } from "../src/journey.js";
import { fakeContext } from "./lib/fake-context.js";
import { fakePage, type FakeOptions } from "./lib/fake-page.js";
import { listData } from "./lib/list-data.js";
import { listEmail } from "./list-email.js";

const API = "https://api.example.test";
const TOKEN = "t".repeat(43);
const unsubscribe = `${API}/v1/public/unsubscribe?t=${TOKEN}`;
const confirm = `${API}/v1/public/newsletter/confirm?t=${TOKEN}`;

interface Flips {
  /** The product sends to the unsubscribed address. */
  emailsUnsubscribed?: boolean;
  /** The product sends to the newsletter address before it is confirmed. */
  emailsUnconfirmed?: boolean;
  /** The product sends to the address that unsubscribed with the broadcast's link. */
  emailsSecondUnsubscribed?: boolean;
  /** The link points somewhere that is not the API. */
  link?: string;
}

/** The product, as far as its mail goes: what each confirming click sends to whom. */
function setUp(flips: Flips = {}, options: FakeOptions = {}) {
  const ctx0 = fakeContext();
  const data = listData(ctx0.tryId, ctx0.email);
  const emails = new Map<string, { subject: string; unsubscribeUrl: string }>();
  const confirmations = new Map<string, string>();
  const sent: string[] = [];
  const deliver = (to: string, subject: string) =>
    void emails.set(to, { subject, unsubscribeUrl: flips.link ?? unsubscribe });

  let broadcasts = 0;
  const recipient = fakePage(options);
  const admin = fakePage({
    ...options,
    second: recipient.page,
    onClick: {
      'role(button,"Email 2 people",exact)': () => {
        deliver(data.leaver.email, `Parish: ${data.notice}`);
        deliver(data.stayer.email, `Parish: ${data.notice}`);
      },
      'role(button,"Send",exact)': () => {
        broadcasts += 1;
        if (broadcasts === 1) {
          deliver(data.stayer.email, data.broadcast);
          if (flips.emailsUnsubscribed) deliver(data.leaver.email, data.broadcast);
          if (flips.emailsUnconfirmed) deliver(data.joiner.email, data.broadcast);
        } else {
          deliver(data.joiner.email, data.followUp);
          if (flips.emailsSecondUnsubscribed) deliver(data.stayer.email, data.followUp);
        }
      },
    },
  });

  let clock = 0;
  const ctx: JourneyContext = fakeContext({
    target: {
      name: "local",
      apiOrigin: () => API,
      contextOptions: () => ({ colorScheme: "light", viewport: { width: 1280, height: 800 } }),
      send: async (request: { url: string; body?: string }) => {
        sent.push(request.url);
        const body = JSON.parse(request.body ?? "{}") as { email: string };
        confirmations.set(body.email, confirm);
        return { status: 200, text: '{"ok":true}' };
      },
    } as unknown as JourneyContext["target"],
    // The sink keeps list email too, which the inbox's own type does not name.
    inbox: {
      sink: {
        records: () => [],
        newestListEmail: (to: string) => emails.get(to),
        newestNewsletterLink: (to: string) => confirmations.get(to),
      },
      now: () => clock,
      sleep: async (ms: number) => void (clock += ms),
    } as unknown as JourneyContext["inbox"],
  });
  return { ctx, data, admin, recipient, sent };
}

describe("list-email", () => {
  it("sends five emails and passes when the product keeps to who asked for them", async () => {
    const { ctx, admin, recipient, sent } = setUp();
    await listEmail.run(admin.page, ctx);

    expect(sent).toEqual([`${API}/v1/public/newsletter/sign-ups`]);
    expect(recipient.log.filter((entry) => entry.startsWith("click "))).toEqual([
      'click role(button,"Unsubscribe",exact)',
      'click role(button,"Unsubscribe",exact)',
      'click role(button,"Confirm",exact)',
    ]);
    expect(admin.log.filter((entry) => entry === 'click role(button,"Send",exact)')).toHaveLength(
      2,
    );
  });

  it("expects no exact numbers after an earlier try, whose contacts are still there", async () => {
    const { ctx, admin } = setUp();
    ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");
    await listEmail.run(admin.page, ctx);
    expect(admin.log.some((entry) => entry.includes("1 person will get this"))).toBe(false);
  });

  it("waits for the history to report each send as sent", async () => {
    const { ctx, admin } = setUp();
    await listEmail.run(admin.page, ctx);
    const reported = admin.log.filter((entry) => entry.startsWith("waitFor role(row) > filter"));
    expect(reported).toHaveLength(2);
  });

  it("stops when a send is never reported as finished, before it judges who got nothing", async () => {
    const { ctx, admin, recipient } = setUp(
      { emailsUnsubscribed: true },
      { rejectWaitFor: (target) => target.startsWith("role(row)") },
    );
    await expect(listEmail.run(admin.page, ctx)).rejects.toThrow("timed out");
    expect(recipient.log.filter((entry) => entry.startsWith("click "))).toHaveLength(1);
  });

  it("fails when an unsubscribed address is emailed again", async () => {
    const { ctx, admin } = setUp({ emailsUnsubscribed: true });
    await expect(listEmail.run(admin.page, ctx)).rejects.toThrow(
      "list email reached an unsubscribed address",
    );
  });

  it("fails when an unconfirmed newsletter address is emailed", async () => {
    const { ctx, admin } = setUp({ emailsUnconfirmed: true });
    await expect(listEmail.run(admin.page, ctx)).rejects.toThrow(
      "list email reached an unconfirmed newsletter address",
    );
  });

  it("fails when the broadcast's own unsubscribe link did not stop the next one", async () => {
    const { ctx, admin } = setUp({ emailsSecondUnsubscribed: true });
    await expect(listEmail.run(admin.page, ctx)).rejects.toThrow(
      "list email reached an unsubscribed address",
    );
  });

  it("fails when the notification switch can be used without push keys", async () => {
    const { ctx, admin } = setUp(
      {},
      { rejectWaitFor: (target) => target.includes(":disabled:not(:checked)") },
    );
    await expect(listEmail.run(admin.page, ctx)).rejects.toThrow("timed out");
    expect(admin.log).not.toContain('click role(button,"Email 2 people",exact)');
  });

  it("opens no link that is not the API's, and never quotes one", async () => {
    const link = `https://elsewhere.example.test/v1/public/unsubscribe?t=${TOKEN}`;
    const { ctx, admin, recipient } = setUp({ link });
    const failure = await listEmail.run(admin.page, ctx).then(
      () => "",
      (error: Error) => error.message,
    );
    expect(failure).toBe("the link in the email is not this API's page");
    expect(recipient.log).not.toContain("goto");
  });

  it("says which page failed without the link in it", async () => {
    const { ctx, admin } = setUp(
      {},
      { rejectWaitFor: (target) => target.includes("You're unsubscribed") },
    );
    await expect(listEmail.run(admin.page, ctx)).rejects.toThrow(
      /^the page "Unsubscribe from emails" did not work from its emailed link$/,
    );
  });

  it("keeps each announcement switch to its own section, and names the dialog's buttons", async () => {
    const { ctx, data, admin } = setUp();
    await listEmail.run(admin.page, ctx);
    const email = 'role(group,"Email this to your community",exact)';
    const push = 'role(group,"Notify people in the app",exact)';
    const groups = `${email} > role(group,"Groups",exact)`;
    for (const entry of [
      'click role(button,"Add members",exact)',
      'click role(dialog) > role(button,"Add New Contact",exact)',
      'click role(dialog) > role(button,"Add selected",exact)',
      `waitFor ${push} > role(switch) > and(css(:disabled:not(:checked)))`,
      `check ${email} > role(switch)`,
      `check ${email} > role(radio,"Specific groups",exact)`,
      `check ${groups} > role(checkbox,"${data.group}",exact)`,
      'click role(button,"Email 2 people",exact)',
    ]) {
      expect(admin.log).toContain(entry);
    }
  });

  it("sends only to the run's proof inbox domain, to addresses new for each try", () => {
    const data = listData("abcdefgh1x2", "proof-list-abcdefgh@inbox.staging.example.test");
    const readers = [data.leaver, data.stayer, data.joiner];
    expect(new Set(readers.map((reader) => reader.email)).size).toBe(3);
    for (const reader of readers) {
      expect(reader.email).toMatch(/abcdefgh1x2@inbox\.staging\.example\.test$/);
    }
    expect(data.notice.length).toBeLessThanOrEqual(30);
  });
});
