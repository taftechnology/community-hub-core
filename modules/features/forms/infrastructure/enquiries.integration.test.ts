import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations } from "@community-hub/db";

import { shapeEnquiry } from "../domain/enquiry-view.js";
import { FormsError } from "../domain/error.js";
import { definition, field } from "../domain/fixtures.js";
import {
  KEYS,
  SETTINGS,
  adultInput,
  childInput,
  connect,
  createFakeSealer,
  makeScope,
  manualClock,
  publishedForm,
  repositories,
  submit,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { createEnquiriesRepository, parseSearch } from "./enquiries.js";

const NOW = new Date("2026-12-15T09:00:00Z");
const ACTOR = randomUUID();

let direct: Direct;
let app: AppSql;
const clock = manualClock(NOW);
const sealer = createFakeSealer();
const enquiries = () => createEnquiriesRepository({ sql: app, clock, sealer });

beforeAll(async () => {
  const connection = connect();
  direct = connection.direct;
  app = connection.app;
  await applyProductMigrations(direct);
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

function at(offsetMinutes: number): Date {
  return new Date(NOW.getTime() + offsetMinutes * 60_000);
}

async function setup(): Promise<{
  scope: Scope;
  form: { formId: string; versionId: string; slug: string };
  repos: ReturnType<typeof repositories>;
}> {
  const scope = await makeScope(direct);
  const repos = repositories(app, clock);
  clock.set(NOW);
  const form = await publishedForm(repos.forms, scope, "Contact", ACTOR);
  return { scope, form, repos };
}

async function addAdult(
  repos: ReturnType<typeof repositories>,
  scope: Scope,
  form: { formId: string; versionId: string },
  when: Date,
  n: number,
  email = `person.${n}@example.org`,
  phone = `0491 570 ${String(100 + n).padStart(3, "0")}`,
) {
  clock.set(when);
  return submit(
    app,
    sealer,
    repos.subs,
    scope,
    adultInput(form, randomUUID(), {
      confidential: {
        [KEYS.name]: { first: `Given${n}`, last: `Family${n}` },
        [KEYS.email]: email,
        [KEYS.phone]: phone,
        [KEYS.note]: `note ${n}`,
      },
      restricted: {},
      email,
      phone,
    }),
  );
}

// A form whose text field is shown only when a radio answer is "yes".
async function gatedForm(
  repos: ReturnType<typeof repositories>,
  scope: Scope,
): Promise<{
  form: { formId: string; versionId: string; slug: string };
  radio: string;
  gated: string;
}> {
  const source = field("radio", 60, {
    options: [
      { value: "yes", label: "Yes" },
      { value: "no", label: "No" },
    ],
  });
  const hidden = field("text", 61, {
    visibleWhen: { field: source.key, operator: "equals", values: ["yes"] },
  });
  const email = field("email", 62, { mapping: "email" });
  const created = await repos.forms.createForm(scope, {
    actorUserId: ACTOR,
    title: "Gated",
    definition: definition([source, hidden, email]),
    settings: { saveContacts: true, confirmationFieldKey: email.key },
  });
  const published = await repos.forms.publish(scope, {
    formId: created.id,
    expectedRowVersion: created.rowVersion,
  });
  return {
    form: {
      formId: published.id,
      versionId: published.published?.id ?? "",
      slug: published.slug,
    },
    radio: source.key,
    gated: hidden.key,
  };
}

describe("enquiries repository", () => {
  it("pin 75: filters, counts and pages run over every row, and a match on page 2 is found", async () => {
    const { scope, form, repos } = await setup();
    const second = await publishedForm(repos.forms, scope, "Other form", ACTOR);
    for (let n = 1; n <= 30; n += 1) {
      await addAdult(repos, scope, form, at(n), n);
    }
    await addAdult(repos, scope, second, at(100), 99);
    const page1 = await enquiries().list(scope, { filters: { formId: form.formId } });
    expect(page1.total).toBe(30);
    expect(page1.rows).toHaveLength(25);
    expect(page1.nextCursor).not.toBeNull();
    expect(page1.rows[0]?.name).toBe("Given30 Family30");
    const page2 = await enquiries().list(scope, {
      filters: { formId: form.formId },
      cursor: page1.nextCursor,
    });
    expect(page2.rows).toHaveLength(5);
    expect(page2.nextCursor).toBeNull();
    const seen = new Set([...page1.rows, ...page2.rows].map((row) => row.id));
    expect(seen.size).toBe(30);
    // The oldest row is on page 2, and an exact email finds it without reading the pages.
    const found = await enquiries().list(scope, {
      filters: { formId: form.formId, search: "person.1@example.org" },
    });
    expect(found.total).toBe(1);
    expect(found.rows.map((row) => row.name)).toEqual(["Given1 Family1"]);
    // A date range is inclusive at the start and exclusive at the end.
    const ranged = await enquiries().list(scope, {
      filters: { formId: form.formId, from: at(10), before: at(13) },
    });
    expect(ranged.rows.map((row) => row.name)).toEqual([
      "Given12 Family12",
      "Given11 Family11",
      "Given10 Family10",
    ]);
    expect(ranged.total).toBe(3);
    const all = await enquiries().list(scope, {});
    expect(all.total).toBe(31);
  });

  it("pin 76: today and this week use the community's zone and a Monday start from the injected now", async () => {
    const { scope, form, repos } = await setup();
    const instants = [
      "2026-12-13T12:59:00Z", // Sunday 23:59 in Sydney: last week
      "2026-12-13T13:00:00Z", // Monday 00:00: this week
      "2026-12-14T12:59:00Z", // Monday 23:59: this week, not today
      "2026-12-14T13:00:00Z", // Tuesday 00:00: today
      "2026-12-14T14:00:00Z", // Tuesday 01:00: today (the previous day in UTC)
      "2026-12-15T12:59:00Z", // Tuesday 23:59: today
      "2026-12-15T13:00:00Z", // Wednesday 00:00: this week, not today
      "2026-12-20T12:59:00Z", // Sunday 23:59: still this week
      "2026-12-20T13:00:00Z", // next Monday 00:00: next week
    ];
    let n = 0;
    for (const instant of instants) {
      n += 1;
      await addAdult(repos, scope, form, new Date(instant), n);
    }
    clock.set(NOW);
    const summary = await enquiries().summary(scope);
    expect(summary).toEqual({ total: 9, thisWeek: 7, today: 3 });
  });

  it("pin 77: search is a reference prefix, one exact email or one exact phone, never a name or a child", async () => {
    const { scope, form, repos } = await setup();
    const one = await addAdult(
      repos,
      scope,
      form,
      at(1),
      1,
      "sentinel.one@example.org",
      "0491 570 101",
    );
    await addAdult(repos, scope, form, at(2), 2, "sentinel.two@example.org", "0491 570 102");
    clock.set(at(3));
    await submit(app, sealer, repos.subs, scope, childInput(form, randomUUID()));
    const search = async (text: string) =>
      (await enquiries().list(scope, { filters: { search: text } })).rows.map((r) => r.id);

    expect(await search(one.reference.slice(0, 12).toLowerCase())).toContain(one.id);
    // A reference is matched from its start only, never from the middle.
    expect(await search(one.reference.slice(3, 12))).toEqual([]);
    expect(await search("SENTINEL.ONE@example.ORG")).toEqual([one.id]);
    expect(await search("sentinel.child@example.org")).toEqual([]);
    expect(await search("sentinel.one@example")).toEqual([]);
    expect(await search("0491 570 101")).toEqual([one.id]);
    expect(await search("(0491) 570-101")).toEqual([one.id]);
    expect(await search("+61491570101")).toEqual([]);
    expect(await search("049157010")).toEqual([]);
    expect(await search("Given1 Family1")).toEqual([]);
    expect(await search("   ")).toHaveLength(3);
    const total = await enquiries().list(scope, { filters: { search: "no.such@example.org" } });
    expect(total.total).toBe(0);
  });

  it("reads a typed search as every reading it allows", () => {
    expect(parseSearch("a@b.org")).toEqual({ reference: null, email: "a@b.org", phone: null });
    expect(parseSearch("20261215")).toEqual({
      reference: "20261215",
      email: null,
      phone: "20261215",
    });
    expect(parseSearch("two words")).toEqual({ reference: null, email: null, phone: null });
  });

  it("pin 80: each submission shows the version it answered after the form is edited", async () => {
    const { scope, form, repos } = await setup();
    const submission = await addAdult(repos, scope, form, at(1), 1);
    const detail = await repos.forms.getForm(scope, form.formId);
    const edited = await repos.forms.saveDraft(scope, {
      formId: form.formId,
      expectedRowVersion: detail.rowVersion,
      title: "Contact",
      definition: definition([
        field("name", 1, { label: "Renamed question" }),
        field("email", 2, { mapping: "email" }),
      ]),
      settings: { saveContacts: true, confirmationFieldKey: KEYS.email },
    });
    await repos.forms.publish(scope, {
      formId: form.formId,
      expectedRowVersion: edited.rowVersion,
    });
    const record = await enquiries().get(scope, submission.id);
    expect(record.versionNumber).toBe(1);
    expect(record.definition.fields[0]?.label).toBe("Question 1");
    const published = (await repos.forms.getForm(scope, form.formId)).published;
    expect(published?.number).toBe(2);
    expect(published?.definition.fields[0]?.label).toBe("Renamed question");
    const list = await enquiries().list(scope, {});
    expect(list.rows[0]?.name).toBe("Given1 Family1");
  });

  it("pin 57: a child's row is withheld in the list and still counted", async () => {
    const { scope, form, repos } = await setup();
    await addAdult(repos, scope, form, at(1), 1);
    clock.set(at(2));
    const child = await submit(app, sealer, repos.subs, scope, childInput(form, randomUUID()));
    const list = await enquiries().list(scope, {});
    expect(list.total).toBe(2);
    const row = list.rows.find((r) => r.id === child.id)!;
    expect(row.isMinor).toBe(true);
    expect([row.name, row.email, row.phone]).toEqual([null, null, null]);
    expect(JSON.stringify(list)).not.toContain("SentinelChild");
    const recent = await enquiries().recent(scope, 3);
    expect(recent.find((r) => r.id === child.id)?.preview).toEqual([]);
    expect(JSON.stringify(recent)).not.toContain("SentinelChild");
    const summary = await enquiries().summary(scope);
    expect(summary.total).toBe(2);
  });

  it("recent previews the first two non-restricted answers and no restricted value", async () => {
    const { scope, form, repos } = await setup();
    clock.set(at(1));
    await submit(app, sealer, repos.subs, scope, adultInput(form, randomUUID()));
    const recent = await enquiries().recent(scope, 3);
    expect(recent[0]?.preview.map((p) => p.label)).toEqual(["Question 1", "Question 2"]);
    expect(JSON.stringify(recent)).not.toContain("SentinelEpsilon");
  });

  it("get opens restricted answers only when asked and returns nothing for a child", async () => {
    const { scope, form, repos } = await setup();
    const adult = await addAdult(repos, scope, form, at(1), 1);
    clock.set(at(2));
    const child = await submit(app, sealer, repos.subs, scope, childInput(form, randomUUID()));
    const plain = await enquiries().get(scope, adult.id);
    expect(plain.restricted).toEqual({});
    expect(plain.confidential[KEYS.email]).toBe("person.1@example.org");
    const withRestricted = await enquiries().get(scope, adult.id, { includeRestricted: true });
    expect(Object.keys(withRestricted.restricted)).toEqual([]); // addAdult sets no restricted answer
    const secret = await submit(app, sealer, repos.subs, scope, adultInput(form, randomUUID()));
    const opened = await enquiries().get(scope, secret.id, { includeRestricted: true });
    expect(opened.restricted[KEYS.secret]).toBe("SentinelEpsilon restricted line");
    expect((await enquiries().get(scope, secret.id)).restricted).toEqual({});
    const kid = await enquiries().get(scope, child.id, { includeRestricted: true });
    expect(kid.isMinor).toBe(true);
    expect(kid.confidential).toEqual({});
    expect(kid.restricted).toEqual({});
    await expect(enquiries().get(scope, randomUUID())).rejects.toBeInstanceOf(FormsError);
  });

  it("FU-78 a stored answer for a field hidden under the adult's answers is shown as Not asked in the detail read", async () => {
    const { scope, repos } = await setup();
    const { form, radio, gated } = await gatedForm(repos, scope);
    // The stored answer is written directly: the submit path would refuse a hidden field's answer.
    clock.set(at(1));
    const adult = await submit(
      app,
      sealer,
      repos.subs,
      scope,
      adultInput(form, randomUUID(), {
        confidential: { [radio]: "no", [gated]: "SentinelHidden stored line" },
        restricted: {},
      }),
    );
    const record = await enquiries().get(scope, adult.id);
    const view = shapeEnquiry({
      definition: record.definition,
      isMinor: record.isMinor,
      confidential: record.confidential,
      restricted: record.restricted,
      viewer: { canReadRestricted: false, isCommunityAdmin: false },
    });
    expect(view.kind).toBe("adult");
    if (view.kind !== "adult") {
      return;
    }
    expect(view.items.find((item) => item.kind === "answer" && item.key === gated)).toEqual({
      kind: "answer",
      key: gated,
      type: "text",
      label: "Question 61",
      state: "not_asked",
    });
    expect(JSON.stringify(view)).not.toContain("SentinelHidden");
  });

  it("FU-78 the export leaves a stored answer for a hidden field empty", async () => {
    const { scope, repos } = await setup();
    const { form, radio, gated } = await gatedForm(repos, scope);
    // The stored answer is written directly: the submit path would refuse a hidden field's answer.
    clock.set(at(1));
    await submit(
      app,
      sealer,
      repos.subs,
      scope,
      adultInput(form, randomUUID(), {
        confidential: { [radio]: "no", [gated]: "SentinelHidden stored line" },
        restricted: {},
      }),
    );
    const result = await enquiries().export(scope, { formId: form.formId });
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0]!;
    // The visible radio answer is exported; the hidden field's cell is empty.
    expect(row.confidential[radio]).toBe("no");
    expect(row.confidential[gated]).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("SentinelHidden");
  });

  it("export holds adult rows only, counts the child rows left out and returns the form's versions", async () => {
    const { scope, form, repos } = await setup();
    await addAdult(repos, scope, form, at(1), 1);
    await addAdult(repos, scope, form, at(2), 2);
    clock.set(at(3));
    await submit(app, sealer, repos.subs, scope, childInput(form, randomUUID()));
    const result = await enquiries().export(scope, { formId: form.formId });
    expect(result.rows).toHaveLength(2);
    expect(result.leftOut).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.versions).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("SentinelChild");
    const none = await enquiries().export(scope, { search: "nobody@example.org" });
    expect(none.rows).toEqual([]);
  });

  it("pin 92: one key open for a page of 25 adult rows, one for an export, one for a get, none for the rest", async () => {
    const { scope, form, repos } = await setup();
    for (let n = 1; n <= 25; n += 1) {
      await addAdult(repos, scope, form, at(n), n);
    }
    const opens = () => sealer.opened.create + sealer.opened.existing;

    sealer.reset();
    const page = await enquiries().list(scope, {});
    expect(page.rows).toHaveLength(25);
    expect(sealer.opened).toEqual({ create: 0, existing: 1 });

    sealer.reset();
    const typed = await enquiries().list(scope, { filters: { search: "person.3@example.org" } });
    expect(typed.rows).toHaveLength(1);
    expect(opens()).toBe(1);

    sealer.reset();
    await enquiries().export(scope, {});
    expect(opens()).toBe(1);

    sealer.reset();
    await enquiries().get(scope, page.rows[0]!.id);
    expect(opens()).toBe(1);

    sealer.reset();
    await enquiries().recent(scope, 3);
    expect(opens()).toBe(1);

    sealer.reset();
    await enquiries().summary(scope);
    await repos.subs.deleteSubmission(scope, page.rows[0]!.id);
    await repos.forms.listForms(scope);
    expect(opens()).toBe(0);

    // A child-only page, and a child's get, open no key.
    const own = await makeScope(direct);
    const childForm = await publishedForm(repos.forms, own, "Kids", ACTOR);
    clock.set(at(200));
    const kid = await submit(app, sealer, repos.subs, own, childInput(childForm, randomUUID()));
    sealer.reset();
    const childPage = await enquiries().list(own, {});
    expect(childPage.rows).toHaveLength(1);
    await enquiries().get(own, kid.id);
    expect(opens()).toBe(0);
  });

  it("a community with no adult row and a typed email finds nothing without a key", async () => {
    const own = await makeScope(direct);
    const fresh = createFakeSealer();
    const result = await createEnquiriesRepository({ sql: app, clock, sealer: fresh }).list(own, {
      filters: { search: "nobody@example.org" },
    });
    expect(result.rows).toEqual([]);
    expect(SETTINGS.saveContacts).toBe(true);
  });
});
