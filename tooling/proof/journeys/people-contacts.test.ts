import { describe, expect, it, vi } from "vitest";

const LINK = "https://api.example.test/v1/public/newsletter/confirm?t=fake";

const used: string[] = [];
vi.mock("../src/inbox.js", () => ({ readMessage: async () => "123456" }));
vi.mock("../src/capture.js", () => ({
  captureTotpStart: async (
    _page: unknown,
    _store: unknown,
    _email: string,
    act: () => Promise<void>,
  ) => act(),
}));
vi.mock("../src/list-inbox.js", () => ({
  listMail: () => ({ confirmationLink: async () => LINK }),
}));
vi.mock("./lib/list-recipient.js", () => ({
  CONFIRM: {},
  useEmailedLink: async (_page: unknown, _ctx: unknown, link: string) => void used.push(link),
}));

import { stagingTarget, type SendRequest, type SendResponse } from "../src/target.js";
import { historyData } from "./lib/contact-history.js";
import { fakeContext } from "./lib/fake-context.js";
import { INVITATION_CODE, fakePage, type FakeOptions } from "./lib/fake-page.js";
import { peopleContacts } from "./people-contacts.js";

const COMMUNITY = "00000000-0000-4000-8000-000000000001";
const data = historyData("abcdefgh", "proof-contacts@inbox.staging.example.test");
const ACTIVITY = 'role(region,"Activity Logs",exact) > first';
const SENT = `${ACTIVITY} > text("Submitted form: Proof contact form abcdefgh",exact)`;
const SIGNED_UP = `${ACTIVITY} > text("Signed up for the newsletter",exact)`;
const NEWSLETTER = "text(/^Newsletter: confirmed /)";
const NEWSLETTER_WAIT = "text(/^Newsletter: confirmed /,exact) > first";
const DELETE_FORM = 'click role(menuitem,"Delete",exact)';

interface Setup {
  options?: FakeOptions;
  /** What each public POST answers, by the end of its path. */
  statuses?: Record<string, number>;
}

function setup({ options, statuses }: Setup = {}) {
  used.length = 0;
  const fake = fakePage({
    ...options,
    counts: { [SENT]: 0, [NEWSLETTER]: 0, ...options?.counts },
  });
  const sent: SendRequest[] = [];
  const lines: string[] = [];
  const ctx = fakeContext({
    journey: peopleContacts,
    target: {
      ...stagingTarget,
      send: async (request): Promise<SendResponse> => {
        sent.push(request);
        if (request.method === "GET") {
          const fields = [data.nameLabel, data.emailLabel].map((label, index) => ({
            key: `field-${String(index)}`,
            label,
          }));
          return { status: 200, text: JSON.stringify({ version: 1, fields }) };
        }
        const [path, fine] = request.url.endsWith("/submissions")
          ? ["submissions", 201]
          : ["sign-ups", 200];
        return { status: statuses?.[path] ?? Number(fine), text: "" };
      },
    },
    out: {
      log: (line: string) => void lines.push(line),
    } as unknown as ReturnType<typeof fakeContext>["out"],
  });
  ctx.store.setSecret(ctx.email, "inviteCode", INVITATION_CODE);
  ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");
  const answers: Record<string, unknown> = {
    "/v1/access/communities/list": {
      communities: [{ id: COMMUNITY, slug: ctx.communitySlug }],
    },
    "/v1/forms/list": { forms: [{ title: data.form.title, slug: "contact-form" }] },
  };
  // The journey's own waits read a path; the rest read the body of the admin's list.
  const waiting = fake.page.waitForResponse.bind(fake.page);
  Object.assign(fake.page, {
    waitForResponse: async (matches: (response: unknown) => boolean) => {
      for (const path of [
        ...Object.keys(answers),
        "/v1/newsletter/contact-status",
        "/v1/people/activity",
      ]) {
        const url = `https://api.example.test${path}`;
        const response = { url: () => url, status: () => 200, json: async () => answers[path] };
        if (matches(response)) {
          return response;
        }
      }
      return waiting(matches as never);
    },
  });
  return { ...fake, ctx, sent, lines };
}

const run = (fake: ReturnType<typeof setup>) => peopleContacts.run(fake.page, fake.ctx);

describe("people-contacts, what a contact's screen gathers", () => {
  it("sees each line only after its cause, then deletes the form", async () => {
    const fake = setup();
    await run(fake);
    const entries = [
      'select label("Contact mapping",exact)',
      'fill label("Email",exact)',
      'waitFor text("Not in a family",exact) > first',
      'click role(button,"Add to household Proofhistory ProofAbcdefgh",exact)',
      `waitFor text("Member in ${data.household}",exact) > first`,
      `waitFor ${SENT} > first`,
      `waitFor ${NEWSLETTER_WAIT}`,
      `waitFor ${SIGNED_UP} > first`,
      DELETE_FORM,
    ];
    let from = 0;
    for (const entry of entries) {
      const at = fake.log.indexOf(entry, from);
      expect(at, entry).toBeGreaterThanOrEqual(0);
      from = at + 1;
    }
    expect(used).toEqual([LINK]);
    expect(fake.lines).toEqual([]);
    const { email } = historyData(fake.ctx.tryId, fake.ctx.email);
    const posts = fake.sent.filter((request) => request.method === "POST");
    expect(posts.map((request) => JSON.parse(request.body ?? "") as unknown)).toMatchObject([
      {
        community: COMMUNITY,
        form: "contact-form",
        under_18: false,
        answers: { "field-0": "Proofhistory ProofAbcdefgh", "field-1": email },
      },
      { community: COMMUNITY, email, under_18: false },
    ]);
  });

  it.each<[string, Setup, string]>([
    [
      "a contact in no family doesn't say so",
      {
        options: {
          rejectWaitFor: (target) => target === 'text("Not in a family",exact) > first',
        },
      },
      "timed out",
    ],
    [
      "a form shows before one was sent",
      { options: { counts: { [SENT]: 1 } } },
      "before one was sent",
    ],
    [
      "a newsletter sign-up shows before it is confirmed",
      { options: { counts: { [NEWSLETTER]: 1 } } },
      "never confirmed",
    ],
    [
      "the family line is missing",
      {
        options: {
          rejectWaitFor: (target) => target.startsWith(`text("Member in ${data.household}"`),
        },
      },
      "timed out",
    ],
    [
      "the form's line is missing",
      { options: { rejectWaitFor: (target) => target === `${SENT} > first` } },
      "timed out",
    ],
    [
      "the newsletter line is missing",
      { options: { rejectWaitFor: (target) => target === NEWSLETTER_WAIT } },
      "timed out",
    ],
    [
      "the sign-up's activity is missing",
      { options: { rejectWaitFor: (target) => target === `${SIGNED_UP} > first` } },
      "timed out",
    ],
    [
      "the form is not taken",
      { statuses: { submissions: 404 } },
      "the contact's form answered 404",
    ],
    [
      "the sign-up is not taken",
      { statuses: { "sign-ups": 429 } },
      "the newsletter sign-up answered 429",
    ],
  ])("fails when %s, and deletes the form", async (_name, given, message) => {
    const fake = setup(given);
    await expect(run(fake)).rejects.toThrow(message);
    expect(fake.log).toContain(DELETE_FORM);
  });
});
