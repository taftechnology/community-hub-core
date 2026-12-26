import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/inbox.js", () => ({ readMessage: async () => "123456" }));

import { describeError } from "../src/out.js";
import { stagingTarget, type SendRequest } from "../src/target.js";
import { appMember, type SecondParish } from "./app-member.js";
import { certificateFile, contentFor, memberDetails } from "./lib/app-member.js";
import { fakeContext } from "./lib/fake-context.js";
import { fakePage, type FakeOptions } from "./lib/fake-page.js";

const ZONE = "staging.example.test";
const TOKEN = "fake-member-session-token";
const LINK = "https://bucket.example.invalid/certificate?signature=fake-signature";
const LOOPBACK_LINK = "http://127.0.0.1:4/certificate?signature=fake-signature";
const EVENT_ID = "00000000-0000-4000-8000-000000000002";
const REFERENCE = "REQ-ABC234";
const HERE = "proof-0a1b2c3d";
const ELSEWHERE = "proof-second";

const ids = fakeContext({ zone: ZONE });
const member = memberDetails(ids);
const content = contentFor(ids.tryId);
const file = certificateFile(ids.tryId);
const CONTACT_ROW = `role(button,"View ${member.name}",exact)`;

type Reply = { status: number; body?: unknown };

interface Setup {
  /** Replaces one answer, named `<parish> <METHOD> <path>`, then ` no-token` or ` deleted`. */
  replies?: Record<string, Reply>;
  /** `null` leaves the second parish out. */
  secondParish?: string | null;
  admin?: FakeOptions;
  local?: boolean;
  link?: string;
  served?: string;
}

const ok = (data?: unknown, extra: object = {}): Reply => ({
  status: 200,
  body: { success: true, ...(data === undefined ? {} : { data }), ...extra },
});

function setup(options: Setup = {}) {
  const calls: string[] = [];
  const requests: SendRequest[] = [];
  const codes: string[] = [];
  const admin = fakePage(options.admin);
  let answered = false;
  let deleted = false;

  const product = (parish: string, method: string, path: string, body: unknown): Reply => {
    const signedIn = requests.at(-1)?.headers.authorization === `Bearer ${TOKEN}`;
    const unauthenticated: Reply = { status: 401, body: { message: "Unauthenticated." } };
    switch (`${method} ${path}`) {
      case "GET /api/mobile-app/settings":
        return ok({ welcome_title: "Welcome" });
      case "GET /api/mobile-app/notices":
        return ok([{ title: content.noticeTitle }]);
      case "GET /api/mobile-app/bulletins":
        return ok([{ title: content.bulletinTitle, pdf_url: "https://files.invalid/b.pdf" }]);
      case "GET /api/mobile-app/events":
        return ok([{ id: EVENT_ID, title: content.event.title, require_rsvp: true }]);
      case "GET /api/mobile-app/mass-timings":
        return ok(`<p>${content.massTimes}</p>`);
      case "POST /api/mobile-app/register":
        return { status: 200, body: { status: "success" } };
      case "POST /api/mobile/auth/send-otp":
        return ok();
      case "POST /api/mobile/auth/verify-otp":
        return ok(undefined, { token: TOKEN });
      case `POST /api/mobile-app/events/${EVENT_ID}/rsvp`:
        return ok();
      case `GET /api/mobile-app/events/${EVENT_ID}/my-status`:
        return ok(undefined, { has_rsvp: true, rsvp_status: "Attending" });
      case "GET /api/mobile-app/rsvps":
        return signedIn && !deleted && parish === HERE
          ? ok([{ event_id: EVENT_ID, status: "Attending" }])
          : unauthenticated;
      case "POST /api/mobile-app/family-members/add":
        return ok();
      case "GET /api/mobile-app/family-members":
        return ok({ members: [{ name: member.spouse }] });
      case "GET /api/mobile-app/my-children":
        return {
          status: 404,
          body: { success: false, message: "This parish is not available in the app." },
        };
      case "POST /api/mobile-app/certificate-request":
        return ok({ reference_no: REFERENCE });
      case "GET /api/mobile-app/certificate-history":
        answered = admin.log.includes('click role(button,"Upload & Mark Completed",exact)');
        return ok([
          {
            reference_no: REFERENCE,
            status: answered ? "COMPLETED" : "PENDING",
            download_url: answered ? (options.link ?? LINK) : null,
          },
        ]);
      case "GET /api/mobile-app/notifications":
        return ok([]);
      case `POST /api/mobile-app/events/${EVENT_ID}/guest-rsvp`:
        return (body as { turnstile_token?: string }).turnstile_token === undefined
          ? {
              status: 422,
              body: {
                message: "Please check your answers.",
                errors: { turnstile_token: ["Please check your answers."] },
              },
            }
          : ok();
      case "DELETE /api/mobile/account":
        deleted = true;
        return ok();
      default:
        return { status: 404 };
    }
  };

  const served = options.served ?? file.bytes.toString();
  const ctx = fakeContext({
    zone: ZONE,
    target: {
      ...stagingTarget,
      name: options.local === true ? "local" : "staging",
      send: async (request) => {
        requests.push(request);
        if (request.url === (options.link ?? LINK)) {
          calls.push("open link");
          return { status: 200, text: served };
        }
        const url = new URL(request.url);
        const parish = url.hostname.slice(0, -ZONE.length - 1);
        const sent: unknown = request.body === undefined ? {} : JSON.parse(request.body);
        const noToken =
          url.pathname.endsWith("/guest-rsvp") &&
          (sent as { turnstile_token?: string }).turnstile_token === undefined;
        const key =
          `${parish} ${request.method} ${url.pathname}` +
          (noToken ? " no-token" : "") +
          (deleted ? " deleted" : "");
        calls.push(key);
        const reply = options.replies?.[key] ?? product(parish, request.method, url.pathname, sent);
        return {
          status: reply.status,
          text: reply.body === undefined ? "" : JSON.stringify(reply.body),
        };
      },
    },
    startEmailCode: (address) => {
      codes.push(address ?? "own");
    },
  });
  ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");
  if (options.secondParish !== null) {
    Object.assign(ctx, { secondParish: options.secondParish ?? ELSEWHERE } satisfies SecondParish);
  }
  return { admin, ctx, calls, requests, codes };
}

type Fake = ReturnType<typeof setup>;

const run = (fake: Fake) => appMember.run(fake.admin.page, fake.ctx);

async function failure(fake: Fake): Promise<Error> {
  const error = await run(fake).then(
    () => undefined,
    (thrown: Error) => thrown,
  );
  if (error === undefined) {
    throw new Error("the journey passed");
  }
  const text = `${error.message} ${error.stack ?? ""} ${String(error.cause)}`;
  for (const secret of [TOKEN, "fake-signature", member.email, member.name]) {
    expect(text).not.toContain(secret);
  }
  return error;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("app-member", () => {
  it("is a Community Admin journey that needs the plan, with two email codes", () => {
    expect(appMember).toMatchObject({
      name: "app-member",
      needs: "billing-checkout",
      identity: "appmember",
      role: "community_admin",
      emailCodeBudget: 2,
      allow: { console: [], requests: [] },
    });
    const email = "proof-appmember@inbox.example.test";
    expect(appMember.resumeStarts?.({ email, ownerEmail: "", store: {} as never })).toEqual([
      { address: email, starts: 1 },
    ]);
  });

  it("does the member's steps on the parish's own address, in order", async () => {
    const fake = setup();
    await run(fake);
    const api = `${HERE} `;
    const rsvps = `${api}GET /api/mobile-app/rsvps`;
    expect(fake.calls).toEqual([
      `${api}GET /api/mobile-app/settings`,
      `${api}GET /api/mobile-app/notices`,
      `${api}GET /api/mobile-app/bulletins`,
      `${api}GET /api/mobile-app/events`,
      `${api}GET /api/mobile-app/mass-timings`,
      `${api}POST /api/mobile-app/register`,
      `${api}POST /api/mobile/auth/send-otp`,
      `${api}POST /api/mobile/auth/verify-otp`,
      `${api}POST /api/mobile-app/events/${EVENT_ID}/rsvp`,
      rsvps,
      `${api}GET /api/mobile-app/events/${EVENT_ID}/my-status`,
      `${api}POST /api/mobile-app/family-members/add`,
      `${api}GET /api/mobile-app/family-members`,
      `${api}GET /api/mobile-app/my-children`,
      `${api}POST /api/mobile-app/certificate-request`,
      `${api}GET /api/mobile-app/certificate-history`,
      "open link",
      `${api}GET /api/mobile-app/notifications`,
      `${ELSEWHERE} GET /api/mobile-app/settings`,
      `${ELSEWHERE} GET /api/mobile-app/rsvps`,
      `${api}POST /api/mobile-app/events/${EVENT_ID}/guest-rsvp no-token`,
      `${api}POST /api/mobile-app/events/${EVENT_ID}/guest-rsvp`,
      rsvps,
      `${api}DELETE /api/mobile/account`,
      `${rsvps} deleted`,
    ]);
    expect(fake.codes).toEqual(["own", member.email]);
    const opened = fake.requests.find((request) => request.url === LINK);
    expect(opened?.headers).toEqual({});
  });

  it("makes its own content and answers the certificate on the admin's screens", async () => {
    const fake = setup();
    await run(fake);
    const at = (entry: string) => {
      const index = fake.admin.log.findIndex((line) => line.endsWith(entry));
      expect(index, entry).toBeGreaterThanOrEqual(0);
      return index;
    };
    const order = [
      'click role(button,"Publish event",exact)',
      'fill role(textbox,"Schedule Content",exact) > and(css([contenteditable="true"]))',
      'click role(button,"Create notice",exact)',
      'setInputFiles label("PDF file",exact)',
      `click role(button,"Delete ${content.bulletinTitle}",exact)`,
      `waitFor ${CONTACT_ROW}`,
      `click role(button,"Actions for ${REFERENCE}",exact)`,
      'setInputFiles label("Certificate PDF",exact)',
      'click role(button,"Upload & Mark Completed",exact)',
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("searches again, at no email, until the new contact is listed", async () => {
    let asked = 0;
    const fake = setup({
      admin: { rejectWaitFor: (target) => target === CONTACT_ROW && (asked += 1) < 3 },
    });
    await run(fake);
    expect(asked).toBe(3);
    expect(fake.codes).toEqual(["own", member.email]);
  });

  it("gives up after six searches without asking for the member's code", async () => {
    let asked = 0;
    const fake = setup({
      admin: { rejectWaitFor: (target) => target === CONTACT_ROW && (asked += 1) > 0 },
    });
    const error = await failure(fake);
    expect(error.message).toContain("never appeared");
    expect(asked).toBe(6);
    expect(fake.codes).toEqual(["own"]);
  });

  it("reports the second parish as needs set-up, never as passed, after the rest has run", async () => {
    const fake = setup({ secondParish: null });
    const error = await failure(fake);
    expect(describeError(error, "app-member")).toBe(
      "NeedsSetUp at app-member: needs set-up: second parish",
    );
    expect(fake.calls.at(-1)).toBe(`${HERE} GET /api/mobile-app/rsvps deleted`);
    expect(fake.calls.join()).not.toContain(ELSEWHERE);
  });

  const rsvps = "GET /api/mobile-app/rsvps";
  const childless = `${HERE} GET /api/mobile-app/my-children`;
  const guest = `${HERE} POST /api/mobile-app/events/${EVENT_ID}/guest-rsvp`;
  const otherWords: Reply = { status: 401, body: { message: "Unauthorized" } };

  it.each<[string, Record<string, Reply>, string]>([
    [
      "the second parish accepts the session",
      { [`${ELSEWHERE} ${rsvps}`]: ok([]) },
      "second parish was not refused as expected (answered 200)",
    ],
    [
      "the second parish refuses it some other way",
      { [`${ELSEWHERE} ${rsvps}`]: otherWords },
      "second parish was not refused as expected (answered 401)",
    ],
    [
      "the second parish's own home does not answer",
      { [`${ELSEWHERE} GET /api/mobile-app/settings`]: { status: 404 } },
      "the second parish's home answered 404",
    ],
    [
      "a deleted account's session is accepted",
      { [`${HERE} ${rsvps} deleted`]: ok([]) },
      "deleted account's session was not refused as expected (answered 200)",
    ],
    [
      "My children answers",
      { [childless]: ok([]) },
      "My children was not refused as expected (answered 200)",
    ],
    [
      "My children is missing rather than not available",
      { [childless]: { status: 404 } },
      "My children was not refused as expected (answered 404)",
    ],
    [
      "a guest RSVP with no bot-check token is accepted",
      { [`${guest} no-token`]: ok() },
      "bot-check token was not refused as expected (answered 200)",
    ],
    ["the guest route is dead", { [guest]: { status: 503 } }, "the guest RSVP answered 503"],
    [
      "the family route refuses the session too",
      { [`${HERE} GET /api/mobile-app/family-members`]: otherWords },
      "the family answered 401",
    ],
    [
      "the inbox is not empty",
      { [`${HERE} GET /api/mobile-app/notifications`]: ok([{ id: "1" }]) },
      "the inbox is not empty",
    ],
  ])("fails when %s", async (_name, replies, message) => {
    const error = await failure(setup({ replies }));
    expect(error.message).toContain(message);
  });

  it("fails when the link gives other bytes than staff uploaded", async () => {
    const error = await failure(setup({ served: `${file.bytes.toString()} ` }));
    expect(error.message).toContain("bytes staff uploaded");
  });

  it("refuses a plain http link on staging without opening it", async () => {
    const fake = setup({ link: LOOPBACK_LINK });
    const error = await failure(fake);
    expect(error.message).toContain("not https");
    expect(fake.calls).not.toContain("open link");
  });

  it("reads a rehearsal's loopback link itself, and does not repeat it when that fails", async () => {
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      fetched.push(url);
      return new Response(new Uint8Array(file.bytes));
    });
    await run(setup({ local: true, link: LOOPBACK_LINK }));
    expect(fetched).toEqual([LOOPBACK_LINK]);

    vi.stubGlobal("fetch", async (url: string) => {
      throw new Error(`could not reach ${url}`);
    });
    const error = await failure(setup({ local: true, link: LOOPBACK_LINK }));
    expect(error.message).toContain("could not be opened");
  });
});
