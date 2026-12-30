import { afterEach, describe, expect, it, vi } from "vitest";

const mail = vi.hoisted(() => ({
  record: undefined as Error | undefined,
  volunteer: "1 volunteer check needs attention.\n\nSign in to Community Hub to see it." as
    string | Error,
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
vi.mock("../src/reminder-inbox.js", () => ({
  reminderMail: () => ({
    recordReminder: async (recipient: string, title: string) => {
      mail.asked.push(["record", recipient, title]);
      if (mail.record !== undefined) throw mail.record;
    },
    volunteerReminder: async (recipient: string) => {
      mail.asked.push(["volunteer", recipient]);
      if (mail.volunteer instanceof Error) throw mail.volunteer;
      return mail.volunteer;
    },
  }),
}));

import { stagingTarget, type SendRequest, type SendResponse } from "../src/target.js";
import { fakeContext } from "./lib/fake-context.js";
import { fakePage, type FakeOptions } from "./lib/fake-page.js";
import { readerAddress } from "./lib/forms-data.js";
import { minorNames } from "./lib/synthetic.js";
import { office, officeZone } from "./office.js";

const RECORD = "Proof record abcdefgh";
const RECORD_DOCS = "/v1/records/documents/add";
const VOLUNTEER_DOCS = "/v1/volunteers/documents/add";
const CREATE = "/v1/volunteers/create";
const STATUS = "/v1/volunteers/status";

const ZONE_SELECT = 'select css(form) > filter(has) > label("Time zone",exact)';
const SAVE_RECORD_DOC = 'click role(button,"Add documents",exact)';
const DELETE = 'click role(alertdialog) > or > role(button,"Delete",exact)';
const DELETED_RECORD = 'waitFor text("Record deleted.",exact) > first';
const DELETED_VOLUNTEER = 'waitFor text("Volunteer deleted.",exact) > first';
const DELETE_CONTACT = 'click role(button,"Delete Proofvolunteer ProofAbcdefgh",exact)';
const CONTACT_DELETED = 'click role(button,"Delete contact",exact)';
const APPROVE = 'click role(button,"Approve",exact)';
const NAV_RECORDS = 'css(nav) > text("Records",exact)';
const NAV_VOLUNTEERS = 'css(nav) > text("Volunteers",exact)';

interface Setup {
  docs?: number;
  volunteerDocs?: number;
  child?: { status: number; code?: string };
  approval?: { status: number; code?: string };
  listed?: SendResponse;
  options?: FakeOptions;
  reader?: FakeOptions;
}

function setup(given: Setup = {}) {
  const reader = fakePage({
    counts: { [NAV_RECORDS]: 0, [NAV_VOLUNTEERS]: 0 },
    answers: { "/v1/access/users/list": { headers: { authorization: "Bearer FAKE" } } },
    ...given.reader,
  });
  const child = given.child ?? { status: 409, code: "under_age" };
  const approval = given.approval ?? { status: 409, code: "needs_check" };
  const fake = fakePage({
    second: reader.page,
    ...given.options,
    answers: {
      [RECORD_DOCS]: { status: given.docs ?? 400 },
      [VOLUNTEER_DOCS]: { status: given.volunteerDocs ?? 400 },
      [CREATE]: { status: child.status, body: { code: child.code } },
      [STATUS]: { status: approval.status, body: { code: approval.code } },
    },
  });
  const sent: SendRequest[] = [];
  const lines: string[] = [];
  const ctx = fakeContext({
    journey: office,
    target: {
      ...stagingTarget,
      send: async (request): Promise<SendResponse> => {
        sent.push(request);
        return given.listed ?? { status: 403, text: "" };
      },
    },
    out: {
      log: (line: string) => void lines.push(line),
    } as unknown as ReturnType<typeof fakeContext>["out"],
  });
  for (const email of [ctx.email, readerAddress(ctx.email)]) {
    ctx.store.setSecret(email, "totpSecret", "FAKESECRET");
  }
  return { ...fake, reader, ctx, sent, lines };
}

/** Each entry is found after the one before it. */
function inOrder(log: readonly string[], entries: readonly string[]): void {
  let from = 0;
  for (const entry of entries) {
    const at = log.indexOf(entry, from);
    expect(at, `${entry} after position ${String(from)}`).toBeGreaterThanOrEqual(0);
    from = at + 1;
  }
}

afterEach(() => {
  mail.record = undefined;
  mail.volunteer = "1 volunteer check needs attention.\n\nSign in to Community Hub to see it.";
  mail.asked = [];
});

describe("the community's time zone for the office journey", () => {
  it("is past 8:00 and nowhere near midnight at every hour of the day", () => {
    for (let hour = 0; hour < 24; hour += 1) {
      for (const day of ["2026-01-15", "2026-07-15"]) {
        const now = new Date(`${day}T${String(hour).padStart(2, "0")}:30:00Z`);
        const { zone, today, soon } = officeZone(now);
        const local = Number(
          new Intl.DateTimeFormat("en-GB", {
            timeZone: zone,
            hour: "2-digit",
            hourCycle: "h23",
          }).format(now),
        );
        expect(local, `${day} ${String(hour)}:30 in ${zone}`).toBeGreaterThanOrEqual(8);
        expect(local).toBeLessThanOrEqual(17);
        expect(today).toBe(new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(now));
        expect((Date.parse(soon) - Date.parse(today)) / 86_400_000).toBe(20);
      }
    }
  });
});

describe("office", () => {
  it("is a Community Admin journey with a second person", () => {
    expect(office).toMatchObject({
      name: "office",
      needs: "billing-checkout",
      identity: "office",
      role: "community_admin",
      emailCodeBudget: 2,
    });
    const { ctx } = setup();
    expect(
      office.resumeStarts?.({ email: ctx.email, ownerEmail: ctx.ownerEmail, store: ctx.store }),
    ).toEqual([
      { address: ctx.email, starts: 1 },
      { address: readerAddress(ctx.email), starts: 1 },
    ]);
  });

  it("proves a record and a volunteer, their reminders and the refusals, and leaves nothing", async () => {
    const { page, log, reader, ctx, sent, lines } = setup();
    await office.run(page, ctx);

    inOrder(log, [
      ZONE_SELECT,
      'click role(button,"Add record",exact)',
      SAVE_RECORD_DOC,
      'waitFor text("Tick the box to confirm before adding documents.",exact) > first',
      `route **${RECORD_DOCS}`,
      SAVE_RECORD_DOC,
      `unroute **${RECORD_DOCS}`,
      SAVE_RECORD_DOC,
      'waitFor role(status) > filter("1 document added.")',
      DELETE,
      DELETED_RECORD,
      'click role(button,"Add volunteer",exact)',
      'waitFor text("Volunteers must be 18 or over. A person under 18 can\'t be added here.",exact) > first',
      'waitFor text("No volunteers yet",exact) > first',
      `route **${STATUS}`,
      'click role(button,"Reject",exact)',
      `unroute **${STATUS}`,
      'click role(button,"Add check",exact)',
      `route **${VOLUNTEER_DOCS}`,
      `unroute **${VOLUNTEER_DOCS}`,
      APPROVE,
      DELETE,
      DELETED_VOLUNTEER,
      DELETE_CONTACT,
      CONTACT_DELETED,
      ZONE_SELECT,
    ]);
    expect(log.filter((entry) => entry === DELETE)).toHaveLength(2);
    expect(mail.asked).toEqual([
      ["record", ctx.email, RECORD],
      ["volunteer", ctx.email],
    ]);
    expect(reader.log).toContain(
      'waitFor text("You do not have access to this page.",exact) > first',
    );
    expect(sent.map((request) => new URL(request.url).pathname)).toEqual([
      "/v1/records/list",
      "/v1/volunteers/list",
    ]);
    expect(sent.map((request) => request.headers.authorization)).toEqual([
      "Bearer FAKE",
      "Bearer FAKE",
    ]);
    expect(lines).toEqual([]);
  });

  it.each([RECORD_DOCS, VOLUNTEER_DOCS])(
    "fails when %s takes documents without the tick",
    async (path) => {
      const { page, ctx, log } = setup(
        path === RECORD_DOCS ? { docs: 200 } : { volunteerDocs: 200 },
      );
      await expect(office.run(page, ctx)).rejects.toThrow("without the tick answered 200");
      expect(log).toContain(path === RECORD_DOCS ? DELETED_RECORD : DELETED_VOLUNTEER);
    },
  );

  it("fails when documents without the tick are sent by the screen", async () => {
    const { page, ctx } = setup({
      options: { requestsOnClick: { 'role(button,"Add documents",exact)': [RECORD_DOCS] } },
    });
    await expect(office.run(page, ctx)).rejects.toThrow("was sent to the service");
  });

  it.each([
    [{ status: 201 }, "a child as a volunteer answered 201"],
    [{ status: 409, code: "exists" }, "a child as a volunteer answered 409 exists"],
  ])("fails when a child is answered %j", async (child, message) => {
    const { page, ctx, log } = setup({ child });
    await expect(office.run(page, ctx)).rejects.toThrow(message);
    expect(log).toContain("goto");
  });

  it("never prints or keeps on screen the child's name when the child step fails", async () => {
    const { page, ctx, log, lines } = setup({ child: { status: 201 } });
    await expect(office.run(page, ctx)).rejects.toThrow();
    expect(lines.join("\n")).not.toContain(minorNames(ctx.runId).given);
    const save = log.lastIndexOf('click role(dialog) > role(button,"Save",exact)');
    expect(log.indexOf("goto", save)).toBeGreaterThan(save);
  });

  it.each([
    [{ status: 200 }, "approval without a current check answered 200"],
    [{ status: 409, code: "conflict" }, "approval without a current check answered 409 conflict"],
  ])("fails when approval without a check is answered %j", async (approval, message) => {
    const { page, ctx, log } = setup({ approval });
    await expect(office.run(page, ctx)).rejects.toThrow(message);
    expect(log).toContain(DELETED_VOLUNTEER);
  });

  it.each(["/records", "/volunteers"])(
    "fails when staff are not refused the %s screen",
    async (path) => {
      let visits = 0;
      const { page, ctx } = setup({
        reader: {
          counts: { [NAV_RECORDS]: 0, [NAV_VOLUNTEERS]: 0 },
          answers: { "/v1/access/users/list": { headers: { authorization: "Bearer FAKE" } } },
          rejectWaitFor: (target) =>
            target === 'text("You do not have access to this page.",exact) > first' &&
            (visits += 1) === (path === "/records" ? 1 : 2),
        },
      });
      await expect(office.run(page, ctx)).rejects.toThrow("timed out");
    },
  );

  it.each([NAV_RECORDS, NAV_VOLUNTEERS])("fails when staff's nav shows %s", async (target) => {
    const { page, ctx } = setup({
      reader: {
        counts: { [NAV_RECORDS]: 0, [NAV_VOLUNTEERS]: 0, [target]: 1 },
        answers: { "/v1/access/users/list": { headers: { authorization: "Bearer FAKE" } } },
      },
    });
    await expect(office.run(page, ctx)).rejects.toThrow("staff's nav offers");
  });

  it.each<[SendResponse, string]>([
    [{ status: 200, text: "{}" }, "answered 200"],
    [{ status: 403, text: '{"code":"x"}' }, "carried a body"],
  ])("fails when the service answers staff's list with %j", async (listed, message) => {
    const { page, ctx } = setup({ listed });
    await expect(office.run(page, ctx)).rejects.toThrow(message);
  });

  it("fails when the record's reminder never arrives, and deletes the record", async () => {
    mail.record = new Error("no record reminder arrived");
    const { page, ctx, log } = setup();
    await expect(office.run(page, ctx)).rejects.toThrow("no record reminder");
    expect(log).toContain(DELETED_RECORD);
    inOrder(log, [DELETED_RECORD, ZONE_SELECT]);
  });

  it("fails when the volunteer reminder never arrives, and deletes the volunteer", async () => {
    mail.volunteer = new Error("no volunteer reminder arrived");
    const { page, ctx, log } = setup();
    await expect(office.run(page, ctx)).rejects.toThrow("no volunteer reminder");
    inOrder(log, [DELETED_VOLUNTEER, DELETE_CONTACT, CONTACT_DELETED]);
  });

  it.each(["Proofvolunteer", "proofabcdefgh", "Proof usher abcdefgh", "PROOF-ABCDEFGH"])(
    "fails when the volunteer reminder holds %s",
    async (word) => {
      mail.volunteer = `1 volunteer check needs attention. ${word}`;
      const { page, ctx } = setup();
      await expect(office.run(page, ctx)).rejects.toThrow("names the volunteer");
    },
  );

  it("fails when the volunteer reminder is not about checks", async () => {
    mail.volunteer = "Hello.";
    const { page, ctx } = setup();
    await expect(office.run(page, ctx)).rejects.toThrow("does not say");
  });

  it("says so when it could not clean up", async () => {
    mail.record = new Error("no record reminder arrived");
    const { page, ctx, lines } = setup({
      options: { rejectWaitFor: (target) => target === 'text("Record deleted.",exact) > first' },
    });
    await expect(office.run(page, ctx)).rejects.toThrow("no record reminder");
    expect(lines).toEqual(["office: the record may be left, and may be reminded about again"]);
  });
});
