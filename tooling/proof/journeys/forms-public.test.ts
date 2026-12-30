import type { Page } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/inbox.js", () => ({
  readMessage: async (_inbox: unknown, ask: { kind: string }) =>
    ask.kind === "invitation" ? "#invite=abc-DEF_123" : "123456",
}));
vi.mock("../src/capture.js", () => ({
  captureTotpStart: async (
    _page: unknown,
    store: { setSecret(email: string, key: string, value: string): void },
    email: string,
    act: () => Promise<void>,
  ) => {
    store.setSecret(email, "totpSecret", "FAKESECRET");
    await act();
  },
  captureBackupCodes: async (
    _page: unknown,
    _store: unknown,
    _email: string,
    act: () => Promise<void>,
  ) => act(),
}));

import { stagingTarget, type SendRequest, type SendResponse } from "../src/target.js";
import { formsPublic } from "./forms-public.js";
import { fakeContext } from "./lib/fake-context.js";
import { acceptAnswer, fakePage, type FakeOptions } from "./lib/fake-page.js";
import { formData, readerAddress } from "./lib/forms-data.js";

const ZONE = "staging.example.test";
const API = stagingTarget.apiOrigin(ZONE);
const PARISH = `https://parish-website.${ZONE}`;
const UNSAVED = `https://unsaved-website.${ZONE}`;
const BUCKET = "https://bucket.example.invalid/";
const FILE_URL = "https://bucket.example.invalid/signed";
const COMMUNITY = "00000000-0000-4000-8000-000000000001";
const EVENT_ID = "00000000-0000-4000-8000-000000000002";

const form = formData("abcdefgh");
const UPLOADS = `${API}/v1/public/forms/uploads`;
const SUBMISSIONS = `${API}/v1/public/forms/submissions`;
const RSVPS = `${API}/v1/public/events/rsvps`;

const CONFIRM_HEADING = 'role(heading,"Confirm it\'s you",exact)';
const CHILD_NAME_TEXT = `text(${JSON.stringify(form.childName)})`;
const CHILD_DETAIL_TEXT = `text(${JSON.stringify(form.childDetail)})`;
const CHILD_BUTTONS = "role(button,/^(View|Download) /)";
const DELETE_FORM = 'click role(menuitem,"Delete",exact)';

type Reply = { status: number; body?: unknown } | "blocked";

interface Setup {
  /** Replaces the product's answer to one request, named `<origin> <url> [no-token]`. */
  replies?: Record<string, Reply>;
  admin?: FakeOptions;
  reader?: FakeOptions;
  fileBytes?: Uint8Array;
  /** What the View answers the staff user's token; "throws" fails the send. */
  staffView?: SendResponse | "throws";
}

const TOKEN = "fake-reader-access-token";

function setup(options: Setup = {}) {
  const sent: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const lines: string[] = [];
  let origin = "";
  const views: SendRequest[] = [];

  const product = (url: string, body: Record<string, unknown> | undefined): Reply => {
    const noToken = body !== undefined && body.turnstile_token === undefined;
    const changed = options.replies?.[`${origin} ${url}${noToken ? " no-token" : ""}`];
    if (changed !== undefined) {
      return changed;
    }
    if (url === BUCKET) {
      return { status: 204 };
    }
    if (origin !== PARISH) {
      return { status: 404 };
    }
    if (url === UPLOADS) {
      return { status: 200, body: { upload: "u-1", post: { url: BUCKET, fields: { key: "k" } } } };
    }
    if (url === SUBMISSIONS) {
      if (noToken) {
        return { status: 400 };
      }
      return { status: 201, body: { reference: body?.under_18 === true ? "CHILD1" : "ADULT1" } };
    }
    return { status: 200, body: { ok: true } };
  };

  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === FILE_URL) {
      return new Response(Buffer.from(options.fileBytes ?? form.file.bytes), { status: 200 });
    }
    const body =
      typeof init.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    const noToken = body !== undefined && body.turnstile_token === undefined;
    sent.push(`${origin} ${url}${noToken ? " no-token" : ""}`);
    if (body !== undefined) {
      bodies.push(body);
    }
    const reply = product(url, body);
    if (reply === "blocked") {
      throw new TypeError("Failed to fetch");
    }
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
    });
  });

  function website(): Page {
    let url = "about:blank";
    return {
      route: async () => undefined,
      goto: async (to: string) => {
        url = to;
      },
      url: () => url,
      evaluate: async (run: (arg: unknown) => unknown, arg: unknown) => {
        origin = new URL(url).origin;
        return run(arg);
      },
    } as unknown as Page;
  }

  const readerCounts = { [CHILD_NAME_TEXT]: 0, [CHILD_DETAIL_TEXT]: 0, [CHILD_BUTTONS]: 0 };
  const reader = fakePage({
    ...options.reader,
    counts: { ...readerCounts, ...options.reader?.counts },
    onClick: {
      'role(button,"Accept invitation",exact)': () => {
        reader.setUrl("https://admin.example.test/settings/users");
      },
    },
  });
  const admin = fakePage({
    pageEvaluation: () => 1,
    ...options.admin,
    visible: {
      'role(button,"Back to enquiries",exact)': false,
      ...options.admin?.visible,
    },
    counts: { [CHILD_NAME_TEXT]: 0, [CHILD_DETAIL_TEXT]: 0, ...options.admin?.counts },
  });

  const ctx = fakeContext({
    target: {
      ...stagingTarget,
      send: async (request): Promise<SendResponse> => {
        if (request.url === `${API}/v1/enquiries/child-field/view`) {
          views.push(request);
          if (options.staffView === "throws") {
            throw new Error(`could not send Bearer ${TOKEN}`);
          }
          return options.staffView ?? { status: 403, text: "" };
        }
        if (request.url.startsWith(`${API}/v1/public/forms/schema`)) {
          const labels = [form.nameLabel, form.choiceLabel, form.detailLabel, form.fileLabel];
          const fields = labels.map((label, index) => ({ key: `field-${String(index)}`, label }));
          return { status: 200, text: JSON.stringify({ version: 1, fields }) };
        }
        const data = [{ id: EVENT_ID, title: "Proof event forms abcdefgh" }];
        return { status: 200, text: JSON.stringify({ data }) };
      },
    },
    out: {
      log: (line: string) => void lines.push(line),
    } as unknown as ReturnType<typeof fakeContext>["out"],
  });
  ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");

  const answers: Record<string, unknown> = {
    "/v1/access/communities/list": {
      communities: [{ id: COMMUNITY, slug: ctx.communitySlug }],
    },
    "/v1/forms/list": { forms: [{ title: form.title, slug: "proof-form" }] },
    "/v1/enquiries/attachment/open": { url: FILE_URL },
  };
  Object.assign(admin.page, {
    waitForResponse: async (matches: (response: unknown) => boolean) => {
      for (const [path, body] of Object.entries(answers)) {
        const response = { url: () => `${API}${path}`, status: () => 200, json: async () => body };
        if (matches(response)) {
          return response;
        }
      }
      throw new Error("no such response");
    },
    context: () => ({
      newPage: async () => website(),
      browser: () => ({
        newContext: async () => ({
          newPage: async () => reader.page,
          close: async () => undefined,
        }),
      }),
    }),
  });

  Object.assign(reader.page, {
    waitForResponse: async (matches: (response: unknown) => boolean) => {
      const accepted = acceptAnswer();
      if (matches(accepted)) {
        return accepted;
      }
      const response = {
        url: () => `${API}/v1/enquiries/get`,
        status: () => 200,
        json: async () => ({ id: "child-submission", view: { kind: "child", fields: [] } }),
        request: () => ({ allHeaders: async () => ({ authorization: `Bearer ${TOKEN}` }) }),
      };
      if (!matches(response)) {
        throw new Error("no such response");
      }
      return response;
    },
  });

  return { admin, reader, ctx, sent, bodies, lines, views };
}

const run = (fake: ReturnType<typeof setup>) => formsPublic.run(fake.admin.page, fake.ctx);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("forms-public", () => {
  it("is a Community Admin journey that needs the plan, with a code for each of its two users", () => {
    expect(formsPublic).toMatchObject({
      name: "forms-public",
      order: 15,
      needs: "billing-checkout",
      role: "community_admin",
      emailCodeBudget: 2,
    });
    const email = "proof-forms@inbox.example.test";
    expect(formsPublic.resumeStarts?.({ email, ownerEmail: "", store: {} as never })).toEqual([
      { address: email, starts: 1 },
      { address: readerAddress(email), starts: 1 },
    ]);
  });

  it("allows only the child View's 403", () => {
    const path = "/v1/enquiries/child-field/view";
    expect(formsPublic.allow).toEqual({
      console: [{ path, status: 403 }],
      requests: [{ path, status: 403, method: "POST" }],
    });
  });

  it("uploads and submits from the saved website, then sees each refusal at the same addresses", async () => {
    const fake = setup();
    await run(fake);
    expect(fake.sent).toEqual([
      `${PARISH} ${UPLOADS}`,
      `${PARISH} ${BUCKET}`,
      `${PARISH} ${SUBMISSIONS}`,
      `${UNSAVED} ${SUBMISSIONS}`,
      `${UNSAVED} ${UPLOADS}`,
      `${PARISH} ${SUBMISSIONS} no-token`,
      `${PARISH} ${SUBMISSIONS}`,
      `${PARISH} ${RSVPS}`,
    ]);
    // The refused requests are the accepted ones again.
    const [upload, submission, again, sameUpload] = fake.bodies;
    expect(again).toEqual(submission);
    expect(sameUpload).toEqual(upload);
    expect(fake.lines).toEqual([]);
    expect(fake.admin.log).not.toContain(DELETE_FORM);
    expect(
      fake.admin.log.filter((entry) => entry === 'waitFor text("Enquiry deleted.",exact) > first'),
    ).toHaveLength(2);
    expect(fake.admin.log).toContain('click role(button,"View Proof detail",exact)');
  });

  it.each<[string, string, Reply]>([
    [
      `${UNSAVED} ${SUBMISSIONS}`,
      "the same submission from an unsaved website",
      { status: 201, body: { reference: "X" } },
    ],
    [
      `${UNSAVED} ${UPLOADS}`,
      "the same upload request from an unsaved website",
      { status: 200, body: {} },
    ],
    [
      `${PARISH} ${SUBMISSIONS} no-token`,
      "a submission with no bot-check token",
      { status: 201, body: { reference: "X" } },
    ],
    [`${UNSAVED} ${SUBMISSIONS}`, "handed the page no answer", "blocked"],
    [`${UNSAVED} ${UPLOADS}`, "the refusal carried a body", { status: 404, body: {} }],
  ])("fails when %s answers otherwise: %s", async (request, message, reply) => {
    const fake = setup({ replies: { [request]: reply } });
    await expect(run(fake)).rejects.toThrow(message);
    expect(fake.admin.log).toContain(DELETE_FORM);
  });

  it("fails when a child's second answer is shown without a fresh second factor", async () => {
    const fake = setup({ admin: { visible: { [`${CONFIRM_HEADING}`]: false } } });
    await expect(run(fake)).rejects.toThrow("without a fresh second factor");
  });

  it("fails when a staff user who isn't a Community Admin is offered a child's details", async () => {
    const fake = setup({ reader: { counts: { [CHILD_BUTTONS]: 1 } } });
    await expect(run(fake)).rejects.toThrow("without the Community Admin role");
  });

  it("sends the View as that staff user, and takes the empty 403 as the refusal", async () => {
    const fake = setup();
    await run(fake);
    expect(fake.views).toHaveLength(1);
    const [view] = fake.views;
    expect(view?.method).toBe("POST");
    expect(view?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(view?.body ?? "")).toEqual({
      communitySlug: fake.ctx.communitySlug,
      submissionId: "child-submission",
      fieldKey: "field-0",
    });
    expect(fake.lines.join("\n")).not.toContain(TOKEN);
  });

  it.each<[string, SendResponse | "throws", string]>([
    ["200", { status: 200, text: '{"value":"x"}' }, "answered 200"],
    ["a missing second factor", { status: 403, text: '{"code":"fresh_required"}' }, "not the role"],
    ["404", { status: 404, text: "" }, "answered 404"],
    ["a failed send", "throws", "could not be sent"],
  ])("fails when the staff user's own View gets %s", async (_name, staffView, message) => {
    const fake = setup({ staffView });
    const error = await run(fake).then(
      () => undefined,
      (thrown: Error) => thrown,
    );
    expect(error?.message).toContain(message);
    expect(`${error?.stack ?? ""} ${String(error?.cause)}`).not.toContain(TOKEN);
    expect(fake.lines.join("\n")).not.toContain(TOKEN);
  });

  it("fails when the child's name is on the page before it is opened", async () => {
    const fake = setup({ admin: { counts: { [CHILD_NAME_TEXT]: 1 } } });
    await expect(run(fake)).rejects.toThrow("before they were opened");
  });

  it("never repeats the child's name, and leaves a blank page for the failure picture", async () => {
    const fake = setup({
      admin: {
        rejectWaitFor: (target) =>
          target === `text(${JSON.stringify(form.childName)},exact) > first`,
      },
    });
    const error = await run(fake).then(
      () => undefined,
      (thrown: Error) => thrown,
    );
    expect(error?.message).toBe("the child's answer was not shown");
    expect(fake.lines.join("\n")).not.toContain(form.childName);
    expect(fake.admin.log).toContain(DELETE_FORM);
  });

  it("goes to a blank page before anything else when the child part fails", async () => {
    const fake = setup({ reader: { counts: { [CHILD_BUTTONS]: 1 } } });
    const visits: string[] = [];
    const goto = fake.admin.page.goto.bind(fake.admin.page);
    Object.assign(fake.admin.page, {
      goto: async (url: string) => {
        visits.push(url);
        return goto(url);
      },
    });
    await expect(run(fake)).rejects.toThrow();
    const blank = visits.indexOf("about:blank");
    expect(blank).toBeGreaterThanOrEqual(0);
    expect(visits.slice(blank + 1)).toEqual(["https://admin.example.test/"]);
  });

  it("deletes the form when the enquiry's file is not the one sent", async () => {
    const fake = setup({ fileBytes: new TextEncoder().encode("%PDF other") });
    await expect(run(fake)).rejects.toThrow("not the file the visitor sent");
    expect(fake.admin.log).toContain(DELETE_FORM);
  });

  it("says that a file uploaded and never submitted cannot be removed by staff", async () => {
    const fake = setup({ replies: { [`${PARISH} ${SUBMISSIONS}`]: { status: 500 } } });
    await expect(run(fake)).rejects.toThrow("the submission: expected 201");
    expect(fake.lines.join("\n")).toContain("staff cannot remove it");
  });

  it("previews a banner on the event, then prints the enquiry as its sheet alone", async () => {
    const fake = setup();
    await run(fake);
    const log = fake.admin.log;
    const entries = [
      'setInputFiles label("Banner file",exact)',
      'evaluate role(group,"Banner",exact) > role(img)',
      'check label("I confirm that no child can be seen in these pictures.",exact)',
      'click role(button,"Publish event",exact)',
      'click role(button,"Print",exact)',
      "emulateMedia print",
      "waitFor text(/^Printed /)",
      "emulateMedia null",
    ];
    let from = 0;
    for (const entry of entries) {
      const at = log.indexOf(entry, from);
      expect(at, entry).toBeGreaterThanOrEqual(0);
      from = at + 1;
    }
  });

  it.each<[string, FakeOptions, string]>([
    [
      "the banner's preview can't be decoded",
      { evaluations: { 'role(group,"Banner",exact) > role(img)': { width: 0, src: "" } } },
      "the chosen banner is on the page",
    ],
    [
      "printing would print the whole screen",
      { visible: { 'role(button,"Back to enquiries",exact)': true } },
      "would print the whole screen",
    ],
    ["Print opens no print window", { pageEvaluation: () => 0 }, "did not open the print window"],
    [
      "the sheet has no Printed line",
      { rejectWaitFor: (target) => target === "text(/^Printed /)" },
      "timed out",
    ],
  ])("fails when %s", async (_name, admin, message) => {
    await expect(run(setup({ admin }))).rejects.toThrow(message);
  });
});
