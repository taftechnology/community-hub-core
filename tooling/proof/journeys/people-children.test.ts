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
import { fakeContext } from "./lib/fake-context.js";
import { acceptAnswer, fakePage, type FakeOptions } from "./lib/fake-page.js";
import { readerAddress } from "./lib/forms-data.js";
import { childrenData } from "./lib/children.js";
import { minorBirthDate, minorNames } from "./lib/synthetic.js";
import { peopleChildren } from "./people-children.js";
import { MINOR_VIEW_PATH } from "./people-family.js";

const ZONE = "staging.example.test";
const API = stagingTarget.apiOrigin(ZONE);
const TOKEN = "fake-reader-token";
const CHILD_ID = "00000000-0000-4000-8000-000000000003";

const child = minorNames("abcdefgh");
const data = childrenData("abcdefgh");

const GIVEN = `text(${JSON.stringify(child.given)})`;
const BIRTH = `text(${JSON.stringify(minorBirthDate())})`;
const OFFERED = "role(button,/^View .+ for Child /)";
const VIEW_NAME = 'role(button,"View name for Child 1",exact)';

type View = { status: number; body?: unknown };

interface Setup {
  admin?: FakeOptions;
  reader?: FakeOptions;
  /** The product's answer to the admin's first View of the name. */
  nameView?: View;
  /** The product's answer to the staff user's own View. */
  staffView?: SendResponse | "throws";
}

function answer(path: string, view: View, headers: Record<string, string> = {}) {
  return {
    url: () => `${API}${path}`,
    status: () => view.status,
    json: async () => view.body,
    request: () => ({ method: () => "POST", allHeaders: async () => headers }),
  };
}

function respondWith(page: object, responses: () => ReturnType<typeof answer>[]): void {
  Object.assign(page, {
    waitForResponse: async (matches: (response: unknown) => boolean) => {
      const accepted = acceptAnswer();
      if (matches(accepted)) {
        return accepted;
      }
      const found = responses().find((response) => matches(response));
      if (found === undefined) {
        throw new Error("no such response");
      }
      return found;
    },
  });
}

function setup(options: Setup = {}) {
  const views: SendRequest[] = [];
  const visits: string[] = [];
  const codes: string[] = [];
  const reader = fakePage({
    ...options.reader,
    counts: { [GIVEN]: 0, [BIRTH]: 0, [OFFERED]: 0, ...options.reader?.counts },
    onClick: {
      'role(button,"Accept invitation",exact)': () => {
        reader.setUrl("https://admin.example.test/settings/users");
      },
    },
  });
  // The child's details are on the admin's page only from the View of the name to its Hide.
  let shown = false;
  const counts: Record<string, number> = { [BIRTH]: 0, ...options.admin?.counts };
  if (options.admin?.counts?.[GIVEN] === undefined) {
    Object.defineProperty(counts, GIVEN, { get: () => (shown ? 1 : 0), enumerable: true });
  }
  let confirms = 0;
  const admin = fakePage({
    ...options.admin,
    counts,
    onClick: {
      'role(button,"Confirm",exact)': () => {
        confirms += 1;
        if (admin.log.includes(`click ${VIEW_NAME}`)) {
          shown = true;
        }
      },
      'role(button,"Hide name for Child 1",exact)': () => {
        shown = false;
      },
    },
  });
  const goto = admin.page.goto.bind(admin.page);
  Object.assign(admin.page, {
    goto: async (url: string) => {
      visits.push(url);
      return goto(url);
    },
    context: () => ({
      browser: () => ({
        newContext: async () => ({
          newPage: async () => reader.page,
          close: async () => undefined,
        }),
      }),
    }),
  });
  const refused = options.nameView ?? { status: 403, body: { code: "fresh_required" } };
  respondWith(admin.page, () => [
    answer("/v1/households/read", {
      status: 200,
      body: { minors: { childCount: 1, children: [{ personId: CHILD_ID, label: "Child 1" }] } },
    }),
    answer(MINOR_VIEW_PATH, refused),
  ]);
  respondWith(reader.page, () => [
    answer("/v1/households/read", { status: 200 }, { authorization: `Bearer ${TOKEN}` }),
  ]);

  const ctx = fakeContext({
    zone: ZONE,
    target: {
      ...stagingTarget,
      send: async (request) => {
        views.push(request);
        const reply = options.staffView ?? { status: 403, text: "" };
        if (reply === "throws") {
          throw new Error(`could not send ${TOKEN}`);
        }
        return reply;
      },
    },
    startEmailCode: (address) => {
      codes.push(address ?? "own");
    },
  });
  // The journey user has accepted already, so it signs in; the second user is invited.
  ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");
  return { admin, reader, ctx, views, visits, codes, confirms: () => confirms };
}

const run = (fake: ReturnType<typeof setup>) => peopleChildren.run(fake.admin.page, fake.ctx);

async function failure(fake: ReturnType<typeof setup>): Promise<Error> {
  const error = await run(fake).then(
    () => undefined,
    (thrown: Error) => thrown,
  );
  if (error === undefined) {
    throw new Error("the journey passed");
  }
  return error;
}

/** Nothing of the child or the token is in the failure, and the page was blanked last. */
function expectClean(fake: ReturnType<typeof setup>, error: Error): void {
  const text = `${error.message} ${error.stack ?? ""} ${String(error.cause)}`;
  for (const secret of [child.given, minorBirthDate(), TOKEN]) {
    expect(text).not.toContain(secret);
  }
  expect(fake.visits.at(-1)).toBe("about:blank");
}

afterEach(() => {
  vi.useRealTimers();
});

describe("people-children", () => {
  it("is a Community Admin journey that needs the plan, with a code for each of its two users", () => {
    expect(peopleChildren).toMatchObject({
      name: "people-children",
      order: 16,
      needs: "billing-checkout",
      identity: "children",
      role: "community_admin",
      emailCodeBudget: 2,
    });
    const email = "proof-children@inbox.example.test";
    expect(peopleChildren.resumeStarts?.({ email, ownerEmail: "", store: {} as never })).toEqual([
      { address: email, starts: 1 },
      { address: readerAddress(email), starts: 1 },
    ]);
    expect(peopleChildren.allow).toEqual({
      console: [{ path: MINOR_VIEW_PATH, status: 403 }],
      requests: [{ path: MINOR_VIEW_PATH, status: 403, method: "POST" }],
    });
  });

  it("adds the child, views after a fresh second factor, and does the family steps", async () => {
    const fake = setup();
    await run(fake);
    const log = fake.admin.log;
    const at = (entry: string) => {
      const index = log.findIndex((line) => line.endsWith(entry) || line === entry);
      expect(index, entry).toBeGreaterThanOrEqual(0);
      return index;
    };
    const order = [
      'role(button,"Send invitation",exact)',
      'click role(button,"Save minor",exact)',
      'click role(button,"View date of birth for Child 1",exact)',
      `click ${VIEW_NAME}`,
      'click role(button,"Hide name for Child 1",exact)',
      'click role(button,"Save life event",exact)',
      'click role(button,"Restore Proof family event abcdefgh for Family",exact)',
      'click role(button,"Save move",exact)',
      'click role(button,"View Proof moved household abcdefgh",exact)',
      'click role(button,"View Proofmover ProofAbcdefgh",exact)',
      'click role(option,"Proof children group abcdefgh",exact)',
    ].map((entry) => at(entry));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(fake.confirms()).toBeGreaterThanOrEqual(2);
    expect(fake.codes).toHaveLength(2);
    expect(fake.visits).not.toContain("about:blank");
  });

  it("sends the View as the second staff user, and takes the empty 403 as the refusal", async () => {
    const fake = setup();
    await run(fake);
    expect(fake.views).toHaveLength(1);
    const [view] = fake.views;
    expect(view?.url).toBe(`${API}${MINOR_VIEW_PATH}`);
    expect(view?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(view?.body ?? "")).toEqual({
      communitySlug: fake.ctx.communitySlug,
      personId: CHILD_ID,
      field: "name",
    });
    expect(data.reader.permissions).toContain("people.restricted.read");
  });

  it.each<[string, View, string]>([
    ["is answered with the value", { status: 200, body: { value: "x" } }, "answered 200"],
    ["is refused for the role instead", { status: 403 }, "not refused as fresh_required"],
    [
      "is refused as a recovery session",
      { status: 403, body: { code: "recovery_session" } },
      "not refused as fresh_required",
    ],
  ])("fails when the View with no fresh second factor %s", async (_name, nameView, message) => {
    const fake = setup({ nameView });
    const error = await failure(fake);
    expect(error.message).toContain(message);
    expectClean(fake, error);
  });

  it.each<[string, SendResponse | "throws", string]>([
    ["the value", { status: 200, text: '{"value":"x"}' }, "answered 200"],
    ["a missing second factor", { status: 403, text: '{"code":"fresh_required"}' }, "not the role"],
    ["404", { status: 404, text: "" }, "answered 404"],
    ["a failed send", "throws", "could not be sent"],
  ])("fails when the second staff user's View gets %s", async (_name, staffView, message) => {
    const fake = setup({ staffView });
    const error = await failure(fake);
    expect(error.message).toContain(message);
    expectClean(fake, error);
  });

  it.each<[string, Setup, string]>([
    ["the name is on the page before View", { admin: { counts: { [GIVEN]: 1 } } }, "before View"],
    [
      "the date of birth is on the page before View",
      { admin: { counts: { [BIRTH]: 1 } } },
      "before View",
    ],
    [
      "the second staff user is offered a View",
      { reader: { counts: { [OFFERED]: 1 } } },
      "without the Community Admin role",
    ],
    ["the second staff user sees the name", { reader: { counts: { [GIVEN]: 1 } } }, "before View"],
  ])("fails when %s", async (_name, options, message) => {
    const fake = setup(options);
    const error = await failure(fake);
    expect(error.message).toContain(message);
    expectClean(fake, error);
  });

  it.each<[string, string]>([
    ["the life events", 'click role(button,"Save life event",exact)'],
    ["the deleted life events", 'role(button,"Delete life event",exact)'],
    ["the family the adult left", 'click role(button,"Save move",exact)'],
    [
      "the family the adult joined",
      'click role(button,"View Proof moved household abcdefgh",exact)',
    ],
    ["the family list", 'role(button,"Back to list",exact)'],
    ["the contact search", 'click role(button,"Search",exact)'],
    ["Contact Details", 'role(button,"Add",exact)'],
  ])("fails when the child is on %s", async (_name, from) => {
    const fake = setup();
    let shown = false;
    const getByText = fake.admin.page.getByText.bind(fake.admin.page);
    Object.assign(fake.admin.page, {
      getByText: (text: string, options?: { exact: boolean }) => {
        const found = getByText(text, options);
        const lastClick = fake.admin.log.filter((line) => line.startsWith("click ")).at(-1);
        // Only that screen holds the name, so only the check made on it can catch it.
        const leaked = text === child.given && lastClick?.endsWith(from) === true;
        shown ||= leaked;
        return leaked ? { ...found, count: async () => 1 } : found;
      },
    });
    const error = await failure(fake);
    expect(shown).toBe(true);
    expect(error.message).toContain("before View");
    expectClean(fake, error);
  });

  it("does not repeat what was typed when adding the child fails", async () => {
    const fake = setup();
    const getByLabel = fake.admin.page.getByLabel.bind(fake.admin.page);
    Object.assign(fake.admin.page, {
      getByLabel: (name: string, options: { exact: boolean }) =>
        name === "Date of birth"
          ? { fill: async (value: string) => Promise.reject(new Error(`fill("${value}")`)) }
          : getByLabel(name, options),
    });
    const error = await failure(fake);
    expect(error.message).toBe("the child could not be added");
    expectClean(fake, error);
  });

  it("blanks the page before the runner's time limit can take its picture", async () => {
    vi.useFakeTimers();
    const fake = setup();
    Object.assign(fake.admin.page, { waitForResponse: () => new Promise(() => undefined) });
    const failed = failure(fake);
    await vi.advanceTimersByTimeAsync(peopleChildren.timeLimitMs - 30_000);
    const error = await failed;
    expect(error.message).toContain("time limit");
    expectClean(fake, error);
  });
});
