import { afterEach, describe, expect, it, vi } from "vitest";

const mail = vi.hoisted(() => ({
  words: undefined as string | Error | undefined,
  asked: [] as string[][],
}));

vi.mock("../src/inbox.js", () => ({ readMessage: async () => "123456" }));
vi.mock("../src/capture.js", () => ({
  captureTotpStart: async (
    _page: unknown,
    _store: unknown,
    _email: string,
    act: () => Promise<void>,
  ) => act(),
}));
vi.mock("../src/membership-inbox.js", () => ({
  membershipMail: () => ({
    words: async (recipient: string, subject: string) => {
      mail.asked.push([recipient, subject]);
      if (mail.words instanceof Error) throw mail.words;
      return mail.words ?? "Proof words abcdefgh. Your number is MEM000001.";
    },
  }),
}));

import { fakeContext } from "./lib/fake-context.js";
import { fakePage, type FakeAnswer, type FakeOptions } from "./lib/fake-page.js";
import { membership } from "./membership.js";

const CREATE = "/v1/memberships/create";
const MEMBER = "Proofadult ProofAbcdefgh";
const ADDRESS = "proof-journey-abcdefgh-member@inbox.staging.example.test";
const REFUSED_TWICE = { status: 409, body: { code: "already_member" } };

const ROUTE = `route **${CREATE}`;
const SAVE = 'click role(dialog) > role(button,"Save",exact)';
const ROW = `waitFor role(button,"${MEMBER}, MEM000001",exact)`;
const LOG_ROW = `waitFor role(row) > filter("${MEMBER}") > filter("Welcome") > filter("Sent") > first`;
const RENEWED = 'waitFor role(status) > filter("Membership renewed.")';
const MEMBERSHIP_GONE = 'waitFor role(status) > filter("Membership deleted.")';
const PLAN_GONE = 'waitFor role(status) > filter("Plan deleted.")';
const CHILD_GONE = 'click role(alertdialog) > or > role(button,"Delete child",exact)';
const CONTACT_GONE = `click role(button,"Delete ${MEMBER}",exact)`;

interface Setup {
  /** The answers to the three creates: the child's, the member's, the second. */
  creates?: readonly FakeAnswer[];
  options?: FakeOptions;
}

function setup(given: Setup = {}) {
  const fake = fakePage({
    ...given.options,
    answers: {
      [CREATE]: given.creates ?? [
        { status: 409, body: { code: "contact_gone" } },
        { status: 200, body: { id: "membership-id" } },
        REFUSED_TWICE,
      ],
      "/v1/households/read": { body: { minors: { children: [{ personId: "child-id" }] } } },
    },
  });
  const lines: string[] = [];
  const ctx = fakeContext({
    journey: membership,
    out: {
      log: (line: string) => void lines.push(line),
    } as unknown as ReturnType<typeof fakeContext>["out"],
  });
  ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");
  return { ...fake, ctx, lines };
}

function inOrder(log: readonly string[], entries: readonly string[]): void {
  let from = 0;
  for (const entry of entries) {
    const at = log.indexOf(entry, from);
    expect(at, `${entry} after position ${String(from)}`).toBeGreaterThanOrEqual(0);
    from = at + 1;
  }
}

/** The run failed, the page was blanked and what was made was deleted all the same. */
async function failsAndCleans(given: Setup, message: string) {
  const { page, log, ctx } = setup(given);
  await expect(membership.run(page, ctx)).rejects.toThrow(message);
  inOrder(log, [PLAN_GONE, CHILD_GONE, CONTACT_GONE]);
  expect(log.lastIndexOf("goto")).toBeGreaterThan(log.lastIndexOf(CONTACT_GONE));
}

afterEach(() => {
  mail.words = undefined;
  mail.asked = [];
});

describe("membership", () => {
  it("is a later journey of the shared Community Admin, with one email code", () => {
    expect(membership).toMatchObject({
      name: "membership",
      needs: "billing-checkout",
      identity: "office",
      role: "community_admin",
      emailCodeBudget: 1,
      allow: {
        console: [{ path: CREATE, status: 409 }],
        requests: [{ path: CREATE, status: 409, method: "POST" }],
      },
    });
  });

  it("adds a member, sees both refusals, the email, its log and a renewal, and leaves nothing", async () => {
    const { page, log, ctx } = setup();
    await membership.run(page, ctx);

    inOrder(log, [
      'click role(button,"Save the welcome email",exact)',
      ROUTE,
      SAVE,
      `unroute **${CREATE}`,
      SAVE,
      'waitFor role(status) > filter("Member added.")',
      ROW,
      LOG_ROW,
      SAVE,
      RENEWED,
      MEMBERSHIP_GONE,
      PLAN_GONE,
      CHILD_GONE,
      CONTACT_GONE,
    ]);
    // The product refuses to delete a child's only guardian while the child can be restored.
    expect(log).not.toContain('click role(button,"Delete Proofguardian ProofAbcdefgh",exact)');
    expect(mail.asked).toEqual([[ADDRESS, "Proof welcome abcdefgh"]]);
  });

  it("fails if the service takes a child as a member", async () => {
    await failsAndCleans({ creates: [{ status: 200 }] }, "a child as a member answered 200");
  });

  it("fails if the child is refused for something else", async () => {
    await failsAndCleans(
      { creates: [{ status: 409, body: { code: "already_member" } }] },
      "a child as a member was refused with another code",
    );
  });

  it("fails if the service takes the same plan twice", async () => {
    await failsAndCleans(
      {
        creates: [
          { status: 409, body: { code: "contact_gone" } },
          { status: 200 },
          { status: 200 },
        ],
      },
      "the same plan twice answered 200",
    );
  });

  it("fails if no welcome email comes", async () => {
    mail.words = new Error("no membership email arrived");
    await failsAndCleans({}, "no membership email arrived");
  });

  it("fails if the email does not carry the community's own words", async () => {
    mail.words = "Welcome. Your number is MEM000001.";
    await failsAndCleans({}, "the welcome email does not carry the community's words");
  });

  it("fails if the email carries no membership number", async () => {
    mail.words = "Proof words abcdefgh. Your number is .";
    await failsAndCleans({}, "the welcome email carries no membership number");
  });

  it("fails if the list has no member with the email's number", async () => {
    await failsAndCleans(
      { options: { rejectWaitFor: (target) => `waitFor ${target}` === ROW } },
      "timed out",
    );
  });

  it("fails if the email log does not show it sent", async () => {
    await failsAndCleans(
      { options: { rejectWaitFor: (target) => `waitFor ${target}` === LOG_ROW } },
      "the email log does not show the welcome email as sent",
    );
  });
});
