import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { linkContactIn, type FormContactRequest, type MappedValues } from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";
import { PeopleError, createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createFormContactPort } from "./forms-contact-port.js";
import {
  CLOCK,
  ORIGIN,
  arn,
  createHarness,
  type Answer,
  type AppSql,
  type Harness,
  type PlatformSql,
  type Scope,
  type World,
} from "./test-support/forms-public-harness.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);
const PORT = 18643;

type Runtime = { productOnlyUrl: string; passwords: { app: string; platform: string } };
const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const roleUrl = (role: "app" | "platform") =>
  `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;

const hexOf = (text: string) => Buffer.from(text, "utf8").toString("hex");

describe("form contact work after the answer", { timeout: 120_000 }, () => {
  let app: AppSql;
  let platform: PlatformSql;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let h: Harness;
  const kms: KmsPort = createLocalKmsPort();
  let beforeCreate: ((submissionId: string) => Promise<void>) | undefined;

  const checkout = (async (role: string, run: (sql: never) => Promise<unknown>) =>
    run((role === "platform" ? platform : app) as never)) as never;
  const realPort = () =>
    createFormContactPort({
      checkout,
      kms: () => kms,
      keyArn: arn(),
      now: () => CLOCK,
      beforeCreate: (id) => beforeCreate?.(id) ?? Promise.resolve(),
    });

  beforeAll(async () => {
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    app = createPlaintextAppSql(roleUrl("app")) as unknown as AppSql;
    platform = createPlaintextPlatformSql(roleUrl("platform")) as unknown as PlatformSql;
    h = createHarness({ app, platform, kms, port: PORT });
    await h.start();
  });

  afterAll(async () => {
    await h?.stop();
    await app?.end({ timeout: 1 });
    await platform?.end({ timeout: 1 });
    await direct?.end({ timeout: 1 });
  });

  function reset(port = realPort()) {
    h.resetCounters();
    h.state.turnstile = "passed";
    h.state.limiterKey = new Uint8Array(32).fill(9);
    h.state.turnstileSecret = "synthetic-secret-value";
    h.state.offsetMs = 0;
    h.state.mail = () => Promise.resolve();
    h.state.contact = (request) => port.saveContact(request);
    beforeCreate = undefined;
    h.logs.length = 0;
  }

  const personsIn = (scope: Scope) => h.count(scope, "persons");
  const inScope = <T>(scope: Scope, run: Parameters<typeof withAppTransaction<T>>[2]) =>
    withRequest({ requestId: newId() }, () => withAppTransaction(app as never, scope, run));

  async function addAdult(
    scope: Scope,
    input: { email?: string; phone?: string; given?: string; family?: string },
  ): Promise<string> {
    return inScope(scope, async (tx) => {
      const made = await createPerson(tx, kms, arn(), {
        now: CLOCK,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: input.given ?? "Existing",
        familyName: input.family ?? "Contact",
        email: input.email ?? null,
        phone: input.phone ?? null,
        actorUserId: null,
      });
      return made.personId;
    });
  }

  const personText = (scope: Scope, id: string) =>
    inScope(scope, async (tx) => {
      const rows = await tx<{ text: string }[]>`
        select to_jsonb(p)::text as text from app.persons p where p.id = ${id}::uuid
      `;
      return rows[0]?.text ?? "";
    });

  const hide = (scope: Scope, id: string) =>
    inScope(scope, async (tx) => {
      await tx`
        update app.persons set deleted_at = now(), deleted_by = ${newId()}::uuid
        where id = ${id}::uuid
      `;
    });

  const email = () => `sentinel.${newId().slice(-8)}@example.org`;

  /** The form submission lines of a community's contacts, read past row level security. */
  const linesOf = (scope: Scope) => direct<
    { person_id: string; actor_user_id: string | null; detail: unknown }[]
  >`
    select person_id::text as person_id, actor_user_id::text as actor_user_id, detail
    from app.person_activity
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and kind = 'form_submission'
    order by occurred_at, id
  `;

  async function submit(w: World, answers: Record<string, unknown> = {}, over = {}) {
    const answer = await h.post(h.body(w, over, answers));
    expect(answer.status).toBe(201);
    await h.settle();
    const reference = (JSON.parse(answer.text) as { reference: string }).reference;
    const row = (await h.submissionRows(w.scope)).find((r) => r.reference === reference);
    expect(row).toBeDefined();
    return { answer, row: row as NonNullable<typeof row> };
  }

  async function indexesFor(scope: Scope, input: { email: string | null; phone: string | null }) {
    return inScope(scope, async (tx) => (await h.sealer.openOrCreate(tx)).contactIndexes(input));
  }

  async function craft(
    scope: Scope,
    submissionId: string,
    mapped: MappedValues,
    typed: { email: string | null; phone: string | null },
  ): Promise<FormContactRequest> {
    const indexes = await indexesFor(scope, typed);
    return { orgId: scope.orgId, communityId: scope.communityId, submissionId, mapped, ...indexes };
  }

  const shape = (answer: Answer) => ({
    status: answer.status,
    body: answer.text.replace(/\d{8}-[A-Z0-9]{6}/, "REFERENCE"),
    headers: [...answer.headers.entries()]
      .filter(([name]) => !["date", "x-request-id", "content-length"].includes(name))
      .sort(),
  });

  it("links an existing adult by email and phone, creates none and leaves it byte-identical; the submission's own indexes never equal a person's (pins 65 and 96)", async () => {
    reset();
    const w = await h.newWorld("link");
    const typed = email();
    const existing = await addAdult(w.scope, { email: typed, phone: "0491 570 101" });
    const before = await personText(w.scope, existing);
    const persons = await personsIn(w.scope);
    const { row } = await submit(w, {
      [w.keys.email]: typed.toUpperCase().replace("@EXAMPLE.ORG", "@example.org"),
      [w.keys.phone]: "0491 570 101",
    });
    expect(row.person_id).toBe(existing);
    expect(await personsIn(w.scope)).toBe(persons);
    expect(await personText(w.scope, existing)).toBe(before);
    const ownIndexes = await inScope(w.scope, async (tx) => {
      const rows = await tx<{ same: boolean }[]>`
        select exists (
          select 1 from app.persons p
          join app.form_submissions s on s.submitter_email_bidx = p.email_bidx
        ) as same
      `;
      return rows[0]?.same;
    });
    expect(ownIndexes).toBe(false);
  });

  it("creates one adult contact for a new address, linked, made by the system with source form (pin 96, new address)", async () => {
    reset();
    const w = await h.newWorld("create");
    const persons = await personsIn(w.scope);
    const { row } = await submit(w);
    expect(row.person_id).not.toBeNull();
    expect(await personsIn(w.scope)).toBe(persons + 1);
    const made = await inScope(w.scope, async (tx) => {
      const rows = await tx<{ source: string; is_minor: boolean; created_by: string | null }[]>`
        select source, is_minor, null::text as created_by from app.persons
        where id = ${row.person_id}::uuid
      `;
      return rows[0];
    });
    expect(made).toMatchObject({ source: "form", is_minor: false });
  });

  it("strips a bracketed phone, links an existing contact with the same number and creates one when none exists (pin 111)", async () => {
    reset();
    const w = await h.newWorld("bracket");
    const existing = await addAdult(w.scope, { phone: "0491 570 111" });
    const base = await personsIn(w.scope);
    const linked = await submit(w, { [w.keys.email]: undefined, [w.keys.phone]: "(0491) 570-111" });
    expect(linked.row.person_id).toBe(existing);
    expect(await personsIn(w.scope)).toBe(base);

    const first = await submit(w, { [w.keys.email]: undefined, [w.keys.phone]: "(0491) 570-112" });
    expect(first.row.person_id).not.toBeNull();
    expect(await personsIn(w.scope)).toBe(base + 1);
    const second = await submit(w, { [w.keys.email]: undefined, [w.keys.phone]: "0491 570 112" });
    expect(second.row.person_id).toBe(first.row.person_id);
    expect(await personsIn(w.scope)).toBe(base + 1);
  });

  it("gives null for a value the normaliser refuses and creates nothing from a refused phone alone (pin 109, port half)", async () => {
    reset();
    const w = await h.newWorld("refused");
    h.state.contact = () => Promise.resolve();
    const port = realPort();
    const base = await personsIn(w.scope);
    const noPhone = await submit(w, { [w.keys.email]: undefined });
    // A refused phone: its index is null, so the contact keeps the email only.
    const withEmail = email();
    const request = await craft(
      w.scope,
      noPhone.row.id,
      { givenName: "Sentinel", familyName: "Alpha", email: withEmail, phone: "12345" },
      { email: withEmail, phone: "12345" },
    );
    expect(request.phoneBidx).toBeNull();
    await port.saveContact(request);
    const linked = (await h.submissionRows(w.scope)).find((r) => r.id === noPhone.row.id);
    expect(linked?.person_id).not.toBeNull();
    expect(await personsIn(w.scope)).toBe(base + 1);
    const phoneIndexed = await inScope(w.scope, async (tx) => {
      const rows = await tx<{ none: boolean }[]>`
        select phone_bidx is null as none from app.persons where id = ${linked?.person_id as string}::uuid
      `;
      return rows[0]?.none;
    });
    expect(phoneIndexed).toBe(true);
    // A refused phone and no email gives nothing to save.
    const other = await submit(w, { [w.keys.email]: undefined });
    const none = await craft(
      w.scope,
      other.row.id,
      { givenName: "Sentinel", familyName: "Alpha", phone: "12345" },
      { email: null, phone: "12345" },
    );
    await port.saveContact(none);
    expect(await personsIn(w.scope)).toBe(base + 1);
  });

  it("splits a full name at the first space and needs a given and a family name (contact rule)", async () => {
    reset();
    const w = await h.newWorld("names");
    h.state.contact = () => Promise.resolve();
    const port = realPort();
    const base = await personsIn(w.scope);
    const a = await submit(w, { [w.keys.email]: undefined });
    const typed = email();
    await port.saveContact(
      await craft(
        w.scope,
        a.row.id,
        { fullName: "Sentinel Alpha Beta", email: typed },
        {
          email: typed,
          phone: null,
        },
      ),
    );
    expect(await personsIn(w.scope)).toBe(base + 1);
    const b = await submit(w, { [w.keys.email]: undefined });
    const other = email();
    await port.saveContact(
      await craft(
        w.scope,
        b.row.id,
        { fullName: "Sentinel", email: other },
        {
          email: other,
          phone: null,
        },
      ),
    );
    await port.saveContact(
      await craft(
        w.scope,
        b.row.id,
        { givenName: "Sentinel", familyName: "Alpha" },
        {
          email: null,
          phone: null,
        },
      ),
    );
    expect(await personsIn(w.scope)).toBe(base + 1);
  });

  it("creates and links no contact for a child's submission (pin 55)", async () => {
    reset();
    const w = await h.newWorld("child");
    const base = await personsIn(w.scope);
    const { row } = await submit(w, {}, { under_18: true });
    expect(row.is_minor).toBe(true);
    expect(row.person_id).toBeNull();
    expect(h.calls.contact).toHaveLength(0);
    expect(await personsIn(w.scope)).toBe(base);
    expect(await linesOf(w.scope)).toEqual([]);
  });

  it("seals a child's answers and an adult's: no plaintext in any column or byte (pins 56 and 62)", async () => {
    reset();
    const w = await h.newWorld("seal");
    const sentinels = ["Sentinel", "Alpha", "Sentinel note line", "Sentinel private line"];
    const answers = {
      [w.keys.note]: "Sentinel note line",
      [w.keys.secret]: "Sentinel private line",
    };
    const adult = await submit(w, answers);
    const child = await submit(w, answers, { under_18: true });
    for (const { row } of [adult, child]) {
      const raw = [row.answers, row.child_answers]
        .filter((bytes): bytes is Uint8Array => bytes !== null)
        .map((bytes) => Buffer.from(bytes).toString("latin1"));
      expect(raw.length).toBeGreaterThan(0);
      for (const sentinel of sentinels) {
        expect(row.text.includes(sentinel), sentinel).toBe(false);
        expect(row.text.includes(hexOf(sentinel)), `hex ${sentinel}`).toBe(false);
        for (const text of raw) {
          expect(text.includes(sentinel), `bytes ${sentinel}`).toBe(false);
        }
      }
    }
    expect(adult.row.answers).not.toBeNull();
    expect(child.row.answers).toBeNull();
    expect(child.row.child_answers).not.toBeNull();
  });

  it("neither links nor creates for a deleted contact, and answers as for a new address (pin 64, port half)", async () => {
    reset();
    const w = await h.newWorld("hidden");
    const typed = email();
    const gone = await addAdult(w.scope, { email: typed, phone: "0491 570 121" });
    await hide(w.scope, gone);
    const base = await personsIn(w.scope);
    h.state.offsetMs += 3_600_000;
    const fresh = await h.post(h.body(w, {}, { [w.keys.email]: email() }), { origin: ORIGIN });
    await h.settle();
    const byEmail = await h.post(h.body(w, {}, { [w.keys.email]: typed }), { origin: ORIGIN });
    await h.settle();
    const byPhone = await h.post(
      h.body(w, {}, { [w.keys.email]: undefined, [w.keys.phone]: "0491 570 121" }),
      { origin: ORIGIN },
    );
    await h.settle();
    expect(shape(byEmail)).toEqual(shape(fresh));
    expect(shape(byPhone)).toEqual(shape(fresh));
    const rows = await h.submissionRows(w.scope);
    expect(rows.slice(1).map((r) => r.person_id)).toEqual([null, null]);
    // Only the fresh address made a contact.
    expect(await personsIn(w.scope)).toBe(base + 1);
  });

  it("never matches or links a minor, even with the same index bytes (pin 66)", async () => {
    reset();
    const w = await h.newWorld("minor");
    const typed = email();
    const indexes = await indexesFor(w.scope, { email: typed, phone: null });
    const minorId = await inScope(w.scope, async (tx) => {
      const household = await createHousehold(tx, kms, arn(), {
        now: CLOCK,
        label: null,
        actorUserId: null,
      });
      const minor = await createPerson(tx, kms, arn(), {
        now: CLOCK,
        declaredAdult: false,
        householdId: household.householdId,
        dateOfBirth: "2012-12-14",
        givenName: "Sentinel",
        familyName: "Gamma",
        email: typed,
        phone: null,
        actorUserId: null,
      });
      await tx`
        update app.persons set email_bidx = ${indexes.emailBidx as Uint8Array}
        where id = ${minor.personId}::uuid
      `;
      return minor.personId;
    });
    const base = await personsIn(w.scope);
    const { row } = await submit(w, { [w.keys.email]: typed });
    expect(row.person_id).not.toBeNull();
    expect(row.person_id).not.toBe(minorId);
    expect(await personsIn(w.scope)).toBe(base + 1);
  });

  it("applies the no-link rules: an unmatched email with a matching phone, or two different contacts, neither links nor creates", async () => {
    reset();
    const w = await h.newWorld("rules");
    const known = email();
    await addAdult(w.scope, { phone: "0491 570 131" });
    const byEmail = email();
    await addAdult(w.scope, { email: byEmail });
    await addAdult(w.scope, { phone: "0491 570 132" });
    const base = await personsIn(w.scope);
    const unmatched = await submit(w, { [w.keys.email]: known, [w.keys.phone]: "0491 570 131" });
    expect(unmatched.row.person_id).toBeNull();
    const split = await submit(w, { [w.keys.email]: byEmail, [w.keys.phone]: "0491 570 132" });
    expect(split.row.person_id).toBeNull();
    expect(await personsIn(w.scope)).toBe(base);
  });

  it("keeps the committed submission and the answer when the contact work fails, and logs the class only (pin 68)", async () => {
    const failing = createFormContactPort({
      checkout,
      kms: () => {
        throw new Error("kms is down for Sentinel Alpha");
      },
      keyArn: arn(),
      now: () => CLOCK,
    });
    reset(failing);
    const w = await h.newWorld("failing");
    const base = await personsIn(w.scope);
    const typed = email();
    const { row } = await submit(w, { [w.keys.email]: typed });
    expect(row.person_id).toBeNull();
    expect(await personsIn(w.scope)).toBe(base);
    const failed = h.logs.filter((l) => l.message === "forms_contact_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.fields).toEqual({ errorClass: "Error" });
    expect(JSON.stringify(h.logs)).not.toContain("Sentinel");
    expect(JSON.stringify(h.logs)).not.toContain(typed);
  });

  it("creates no contact when the form's contact switch is off (pin 69)", async () => {
    reset();
    const w = await h.newWorld("switch", { saveContacts: false });
    const base = await personsIn(w.scope);
    const { row } = await submit(w);
    expect(row.person_id).toBeNull();
    expect(h.calls.contact).toHaveLength(0);
    expect(await personsIn(w.scope)).toBe(base);
  });

  it("creates no contact for a community without people.directory (pin 70)", async () => {
    reset();
    const w = await h.newWorld("nodir", { directory: false });
    const base = await personsIn(w.scope);
    const { row } = await submit(w);
    expect(h.calls.contact).toHaveLength(1);
    expect(row.person_id).toBeNull();
    expect(await personsIn(w.scope)).toBe(base);
  });

  it("makes one contact for two submissions with the same new address; the loser looks again once and links it (pin 95)", async () => {
    reset();
    const w = await h.newWorld("race");
    const base = await personsIn(w.scope);
    const typed = email();
    const gates = new Map<string, () => void>();
    const arrived: string[] = [];
    let bothArrived: () => void = () => undefined;
    const both = new Promise<void>((resolve) => {
      bothArrived = resolve;
    });
    beforeCreate = (id) =>
      new Promise<void>((resolve) => {
        arrived.push(id);
        gates.set(id, resolve);
        if (arrived.length === 2) {
          bothArrived();
        }
      });
    const port = realPort();
    const jobs = new Map<string, Promise<void>>();
    h.state.contact = (request) => {
      const job = port.saveContact(request);
      jobs.set(request.submissionId, job);
      return job;
    };
    const first = await h.post(h.body(w, {}, { [w.keys.email]: typed }));
    const second = await h.post(h.body(w, {}, { [w.keys.email]: typed }));
    expect([first.status, second.status]).toEqual([201, 201]);
    await both;
    const [winner, loser] = arrived as [string, string];
    gates.get(winner)?.();
    await jobs.get(winner);
    gates.get(loser)?.();
    await jobs.get(loser);
    await h.settle();
    const rows = await h.submissionRows(w.scope);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.person_id).not.toBeNull();
    expect(rows[1]?.person_id).toBe(rows[0]?.person_id);
    expect(await personsIn(w.scope)).toBe(base + 1);
  });

  it("links a person of the same community only (pin 102)", async () => {
    reset();
    const a = await h.newWorld("link-a");
    const b = await h.newWorld("link-b");
    h.state.contact = () => Promise.resolve();
    const { row } = await submit(a);
    const foreign = await addAdult(b.scope, { email: email() });
    const own = await addAdult(a.scope, { email: email() });
    expect(await inScope(a.scope, (tx) => linkContactIn(tx, row.id, foreign))).toBe(false);
    expect((await h.submissionRows(a.scope))[0]?.person_id).toBeNull();
    expect(await inScope(a.scope, (tx) => linkContactIn(tx, row.id, own))).toBe(true);
    expect((await h.submissionRows(a.scope))[0]?.person_id).toBe(own);
  });

  it("links no person of another community of the same organisation: the statement's own predicate refuses, with row level security out of the way", async () => {
    reset();
    const a = await h.newWorld("link-same-org");
    h.state.contact = () => Promise.resolve();
    const { row } = await submit(a);
    const otherCommunityId = newId();
    await direct`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${otherCommunityId}::uuid, ${a.scope.orgId}::uuid, ${`frm-so-${otherCommunityId.slice(-12)}`}, 'au')
    `;
    const otherScope: Scope = { orgId: a.scope.orgId, communityId: otherCommunityId };
    const sibling = await addAdult(otherScope, { email: email() });

    // The owner connection is not subject to the tenant policies, so the sibling's person row is
    // visible inside the submission's own scope: only the statement's `community_id` predicate can
    // refuse the link.
    const outcome = await direct.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${a.scope.orgId}, true)`;
      await tx`select set_config('app.community_id', ${a.scope.communityId}, true)`;
      const visible = await tx<{ n: string }[]>`
        select count(*)::text as n from app.persons where id = ${sibling}::uuid
      `;
      const linked = await linkContactIn(tx as never, row.id, sibling);
      return { visible: visible[0]?.n, linked };
    });
    expect(outcome.visible).toBe("1");
    expect(outcome.linked).toBe(false);
    expect((await h.submissionRows(a.scope))[0]?.person_id).toBeNull();
  });

  // ---- Contact step fixes (spec A, pins 1 to 7) -------------------------------------------------

  it("FU-1 a typed email the people rules refuse never links, even when the phone matches a contact (pin 1)", async () => {
    reset();
    const w = await h.newWorld("fu1");
    h.state.contact = () => Promise.resolve();
    const port = realPort();
    await addAdult(w.scope, { phone: "0491 570 151" });
    const base = await personsIn(w.scope);
    const noEmail = await submit(w, { [w.keys.email]: undefined });
    const refused = "o'brien@example.org";
    const request = await craft(
      w.scope,
      noEmail.row.id,
      { givenName: "Sentinel", familyName: "Alpha", email: refused, phone: "0491 570 151" },
      { email: refused, phone: "0491 570 151" },
    );
    expect(request.emailBidx).toBeNull();
    expect(request.phoneBidx).not.toBeNull();
    await port.saveContact(request);
    const after = (await h.submissionRows(w.scope)).find((r) => r.id === noEmail.row.id);
    expect(after?.person_id).toBeNull();
    expect(await personsIn(w.scope)).toBe(base);
  });

  it("FU-2 a typed email the people rules refuse, with a valid phone and no match, creates no contact (pin 2)", async () => {
    reset();
    const w = await h.newWorld("fu2");
    h.state.contact = () => Promise.resolve();
    const port = realPort();
    const noEmail = await submit(w, { [w.keys.email]: undefined });
    const base = await personsIn(w.scope);
    const refused = "o'brien@example.org";
    const request = await craft(
      w.scope,
      noEmail.row.id,
      { givenName: "Sentinel", familyName: "Beta", email: refused, phone: "0491 570 152" },
      { email: refused, phone: "0491 570 152" },
    );
    expect(request.emailBidx).toBeNull();
    expect(request.phoneBidx).not.toBeNull();
    await port.saveContact(request);
    expect(await personsIn(w.scope)).toBe(base);
    const after = (await h.submissionRows(w.scope)).find((r) => r.id === noEmail.row.id);
    expect(after?.person_id).toBeNull();
  });

  it("FU-3 no email typed still links an existing contact by phone and creates one by phone (pin 3)", async () => {
    reset();
    const w = await h.newWorld("fu3");
    const existing = await addAdult(w.scope, { phone: "0491 570 153" });
    const base = await personsIn(w.scope);
    const linked = await submit(w, { [w.keys.email]: undefined, [w.keys.phone]: "0491 570 153" });
    expect(linked.row.person_id).toBe(existing);
    expect(await personsIn(w.scope)).toBe(base);
    const created = await submit(w, { [w.keys.email]: undefined, [w.keys.phone]: "0491 570 154" });
    expect(created.row.person_id).not.toBeNull();
    expect(created.row.person_id).not.toBe(existing);
    expect(await personsIn(w.scope)).toBe(base + 1);
  });

  it("FU-4 a contact made and hidden between the lookup and the create gives no link, no throw and no forms_contact_failed line (pin 4)", async () => {
    reset();
    const w = await h.newWorld("fu4");
    const typed = email();
    const base = await personsIn(w.scope);
    beforeCreate = async () => {
      const rival = await addAdult(w.scope, { email: typed });
      await hide(w.scope, rival);
    };
    const { row } = await submit(w, { [w.keys.email]: typed });
    expect(row.person_id).toBeNull();
    expect(await personsIn(w.scope)).toBe(base + 1);
    expect(h.logs.filter((l) => l.message === "forms_contact_failed")).toHaveLength(0);
  });

  it("FU-5 a name the people rules refuse gives no link and no throw (pin 5)", async () => {
    reset();
    const w = await h.newWorld("fu5");
    h.state.contact = () => Promise.resolve();
    const port = realPort();
    const a = await submit(w, { [w.keys.email]: undefined });
    const base = await personsIn(w.scope);
    const typed = email();
    const request = await craft(
      w.scope,
      a.row.id,
      { givenName: "Sentinel".repeat(12), familyName: "Alpha", email: typed },
      { email: typed, phone: null },
    );
    await expect(port.saveContact(request)).resolves.toBeUndefined();
    expect(await personsIn(w.scope)).toBe(base);
    const after = (await h.submissionRows(w.scope)).find((r) => r.id === a.row.id);
    expect(after?.person_id).toBeNull();
  });

  it("FU-7 another people error, not one of the two mapped codes, still reaches forms_contact_failed by class only, and mail still goes (pin 7 boundary)", async () => {
    const failing = createFormContactPort({
      checkout,
      kms: () => {
        throw new PeopleError("conflict");
      },
      keyArn: arn(),
      now: () => CLOCK,
    });
    reset(failing);
    const w = await h.newWorld("fu7");
    const base = await personsIn(w.scope);
    const typed = email();
    const { row } = await submit(w, { [w.keys.email]: typed });
    expect(row.person_id).toBeNull();
    expect(await personsIn(w.scope)).toBe(base);
    const failed = h.logs.filter((l) => l.message === "forms_contact_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.fields).toEqual({ errorClass: "PeopleError" });
    expect(JSON.stringify(h.logs)).not.toContain(typed);
    expect(h.calls.mail).toHaveLength(1);
  });

  // ---- The activity line (spec 2026-12-27-contact-family-and-forms) -----------------------------

  it("writes one form_submission line, by the system, with the submission's id only, for a new and for a matched contact", async () => {
    reset();
    const w = await h.newWorld("line");
    const fresh = await submit(w);
    const typed = email();
    const existing = await addAdult(w.scope, { email: typed });
    const matched = await submit(w, { [w.keys.email]: typed });
    expect(matched.row.person_id).toBe(existing);
    expect(await linesOf(w.scope)).toEqual([
      {
        person_id: fresh.row.person_id,
        actor_user_id: null,
        detail: { submissionId: fresh.row.id },
      },
      { person_id: existing, actor_user_id: null, detail: { submissionId: matched.row.id } },
    ]);
  });

  it('times the line after the contact is made, so that "Contact created" comes first', async () => {
    let ticks = 0;
    reset(
      createFormContactPort({
        checkout,
        kms: () => kms,
        keyArn: arn(),
        now: () => new Date(CLOCK.getTime() + 1000 * ticks++),
      }),
    );
    const w = await h.newWorld("order");
    const { row } = await submit(w);
    const kinds = await direct<{ kind: string }[]>`
      select kind from app.person_activity
      where person_id = ${row.person_id}::uuid order by occurred_at, id
    `;
    expect(kinds.map((line) => line.kind)).toEqual(["created", "form_submission"]);
    const times = await direct<{ apart: boolean }[]>`
      select max(occurred_at) > min(occurred_at) as apart from app.person_activity
      where person_id = ${row.person_id}::uuid
    `;
    expect(times[0]?.apart).toBe(true);
  });

  it("writes no line for a submission that is not linked: a deleted match, or two matching contacts", async () => {
    reset();
    const w = await h.newWorld("noline");
    const gone = email();
    await hide(w.scope, await addAdult(w.scope, { email: gone }));
    const byEmail = email();
    await addAdult(w.scope, { email: byEmail });
    await addAdult(w.scope, { phone: "0491 570 161" });
    const hidden = await submit(w, { [w.keys.email]: gone });
    const two = await submit(w, { [w.keys.email]: byEmail, [w.keys.phone]: "0491 570 161" });
    expect([hidden.row.person_id, two.row.person_id]).toEqual([null, null]);
    expect(await linesOf(w.scope)).toEqual([]);
  });

  it("writes no second line for a submission that is already linked", async () => {
    reset();
    const w = await h.newWorld("again");
    h.state.contact = () => Promise.resolve();
    const port = realPort();
    const { row } = await submit(w, { [w.keys.email]: undefined });
    const typed = email();
    const request = await craft(
      w.scope,
      row.id,
      { givenName: "Sentinel", familyName: "Alpha", email: typed },
      { email: typed, phone: null },
    );
    await port.saveContact(request);
    await port.saveContact(request);
    expect(await linesOf(w.scope)).toHaveLength(1);
  });

  it("rolls the link back when the line can't be written", async () => {
    reset();
    const w = await h.newWorld("rollback");
    const typed = email();
    await addAdult(w.scope, { email: typed });
    await direct.unsafe(
      "alter table app.person_activity add constraint test_no_form_line check (kind <> 'form_submission') not valid",
    );
    try {
      const { row } = await submit(w, { [w.keys.email]: typed });
      expect(row.person_id).toBeNull();
      expect(await linesOf(w.scope)).toEqual([]);
      expect(h.logs.filter((l) => l.message === "forms_contact_failed")).toHaveLength(1);
    } finally {
      await direct.unsafe("alter table app.person_activity drop constraint test_no_form_line");
    }
  });
});
