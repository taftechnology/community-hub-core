// The donors of a year and the record of a statement sent (spec
// 2027-01-02-statements-for-all-donors, plan task 2). Synthetic data only.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import { plantManualGift } from "../public/testing.js";
import type { GiftContacts } from "./add-gift.js";
import { createDonationsRepository } from "./donations.js";
import type { DonorSealer } from "./ledger.js";
import {
  createStatementsRepository,
  lockStatementsIn,
  type QueuedClaim,
  type StatementAction,
  type StatementMailResult,
  type StatementSelector,
} from "./statements.js";
import { STATEMENT_RUN_MAX_MS } from "./statement-runs.js";
import {
  STATEMENT_DONOR_PAGE,
  STATEMENT_SENDING_TIMEOUT_MS,
  type DonorState,
  type YearDonor,
} from "./year-donors.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string };
};

const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const appUrl = `postgres://app:${encodeURIComponent(runtime.passwords.app)}@127.0.0.1:5432/hub_product_only`;

type Direct = ReturnType<typeof createPlaintextDirectSql>;
type AppSql = ReturnType<typeof createPlaintextAppSql>;
type Scope = { orgId: string; communityId: string };

let direct: Direct;
let appSql: AppSql;

beforeAll(async () => {
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  appSql = createPlaintextAppSql(appUrl);
});

afterAll(async () => {
  await appSql.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

// 12:00 on Monday 2 August 2027 in Sydney: 2026-27 is the year that has ended.
const NOW = new Date("2027-08-02T02:00:00Z");
const YEAR = 2027;
const STAFF = newId();

const sealed = (value: string) => Buffer.from(`sealed:${value}`);
const unsealed = (bytes: Uint8Array) => Buffer.from(bytes).toString().slice("sealed:".length);
const indexOf = (email: string) => createHash("sha256").update(email).digest();

const sealer: DonorSealer = {
  seal: async (_tx, input) => sealed(input.value),
  open: async (_tx, input) => unsealed(input.bytes),
  index: async (_tx, input) => indexOf(input.value),
};

const contacts: GiftContacts = {
  read: async (tx, personId) => {
    const [row] = await tx<{ given_name: string; family_name: string }[]>`
      select given_name, family_name from app.persons where id = ${personId}::uuid
    `;
    return row === undefined ? null : { name: `${row.given_name} ${row.family_name}`, email: null };
  },
};

let clock = NOW;
let mailed: { to: string; subject: string; text: string }[] = [];
let answer: () => Promise<StatementMailResult> = async () => "sent";
beforeEach(() => {
  clock = NOW;
  mailed = [];
  answer = async () => "sent";
});

const repository = (sql: AppSql | Direct = appSql) =>
  createStatementsRepository({
    sql: sql as AppSql,
    now: () => clock,
    sealer,
    contacts,
    // As readMailableAddress has it; the two are held together in the service's own test.
    mailable: async (tx, personId) => {
      const [row] = await tx<{ email: Uint8Array | null }[]>`
        select email from app.persons
        where id = ${personId}::uuid and is_minor = false and status = 'active'
          and deleted_at is null
      `;
      return row === undefined || row.email === null ? null : unsealed(row.email);
    },
    mail: {
      send: async (message) => {
        mailed.push(message);
        return answer();
      },
    },
  });

async function world() {
  const orgId = newId();
  const communityId = newId();
  const tag = newId().replaceAll("-", "").slice(-12);
  const campaignId = newId();
  await direct`insert into platform.organisations (id, slug, region, kind)
    values (${orgId}, ${`ys-o-${tag}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region)
    values (${communityId}, ${orgId}, ${`ys-c-${tag}`}, 'au')`;
  await direct`insert into app.giving_settings (org_id, community_id, legal_name, abn, is_dgr)
    values (${orgId}, ${communityId}, 'Synthetic Parish', '51824753556', true)`;
  await direct`
    insert into app.giving_campaigns
      (org_id, community_id, id, title, description, slug, status, author_user_id,
       created_at, updated_at)
    values (${orgId}, ${communityId}, ${campaignId}, 'Roof fund', 'Mend the roof',
      ${`roof-${campaignId}`}, 'active', ${STAFF}, now(), now())`;
  return { scope: { orgId, communityId } satisfies Scope, campaignId };
}

type World = Awaited<ReturnType<typeof world>>;

async function contact(
  w: World,
  over: { email?: string | null; family?: string; status?: "active" | "inactive" } = {},
): Promise<string> {
  const id = newId();
  const email = over.email ?? null;
  await direct`
    insert into app.persons
      (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name, status,
       email, email_bidx)
    values (${id}, ${w.scope.orgId}, ${w.scope.communityId}, 1, false, 'declared_adult',
      'Synthetic', ${over.family ?? "Adult"}, ${over.status ?? "active"},
      ${email === null ? null : sealed(email)}, ${email === null ? null : indexOf(email)})`;
  return id;
}

let receipt = 0;
async function gift(
  w: World,
  over: {
    on?: string;
    at?: string;
    cents?: number;
    name?: string | null;
    email?: string | null;
    personId?: string;
    deleted?: boolean;
  } = {},
) {
  const email = over.email === undefined ? "shared@example.test" : over.email;
  const name = over.name === undefined ? "Synthetic Donor" : over.name;
  receipt += 1;
  return plantManualGift(direct, w.scope, {
    campaignId: w.campaignId,
    at: over.at ?? `${over.on ?? "2026-12-01"}T01:00:00.000Z`,
    cents: over.cents ?? 5000,
    ...(name === null ? {} : { donorName: sealed(name) }),
    ...(email === null ? {} : { donorEmail: sealed(email), emailBidx: indexOf(email) }),
    ...(over.personId === undefined ? {} : { personId: over.personId }),
    ...(over.deleted === true ? { deleted: true } : {}),
    receipt: { number: `Y-${receipt}`, status: "held" },
  });
}

/** Makes a planted gift a card gift, and gives it a status or a refund. */
async function card(
  planted: { paymentId: string; donationId: string },
  over: { status?: string; refunded?: number } = {},
) {
  await direct`
    update app.payments set provider = 'givingjar', provider_account_id = 'acct_synthetic',
      payment_intent_id = ${`pi_${newId()}`}, refunded_cents = ${over.refunded ?? 0},
      status = ${over.status ?? "paid"},
      review_reason = ${over.status === "review" ? "amount_mismatch" : null}
    where id = ${planted.paymentId}`;
  await direct`update app.donations set method = 'card' where id = ${planted.donationId}`;
}

const link = (donationId: string, personId: string | null) =>
  direct`update app.donations set person_id = ${personId} where id = ${donationId}`;
const hide = (personId: string) =>
  direct`update app.persons set deleted_at = now(), deleted_by = ${STAFF} where id = ${personId}`;
const restore = (personId: string) =>
  direct`update app.persons set deleted_at = null, deleted_by = null where id = ${personId}`;

async function erase(w: World, personId: string): Promise<void> {
  await direct.begin(async (tx) => {
    await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
    await tx`update app.persons set deleted_at = now() - interval '800 hours',
      deleted_by = ${STAFF} where id = ${personId}`;
    await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
  });
  await withAppTransaction(appSql, w.scope, (tx) => tx`select app.purge_deleted_persons(50)`);
}

/** A statement as a run or an earlier send would have left it. */
async function planted(
  w: World,
  over: {
    personId?: string;
    donationId?: string;
    status: "waiting" | "sending" | "sent" | "failed" | "unsure";
    at?: Date;
    total?: number;
    gifts?: string[];
  },
) {
  const id = newId();
  let runId: string | null = null;
  if (over.status === "waiting") {
    runId = newId();
    await direct`insert into app.giving_statement_runs
      (org_id, community_id, id, financial_year, started_by, started_at)
      values (${w.scope.orgId}, ${w.scope.communityId}, ${runId}, ${YEAR}, ${STAFF}, ${clock.toISOString()})`;
  }
  await direct`
    insert into app.giving_statements
      (org_id, community_id, id, run_id, financial_year, person_id, donation_id, status, status_at,
       total_cents)
    values (${w.scope.orgId}, ${w.scope.communityId}, ${id}, ${runId}, ${YEAR},
      ${over.personId ?? null}, ${over.donationId ?? null}, ${over.status}, ${(over.at ?? clock).toISOString()},
      ${over.total ?? null})`;
  for (const donationId of over.gifts ?? []) {
    await direct`insert into app.giving_statement_gifts
      (org_id, community_id, statement_id, donation_id)
      values (${w.scope.orgId}, ${w.scope.communityId}, ${id}, ${donationId})`;
  }
  return id;
}

const may = { mayReadContacts: true };
const send = (
  w: World,
  selector: StatementSelector,
  sentFor: string[] = [],
  sql: AppSql | Direct = appSql,
) =>
  repository(sql).sendStatement(w.scope, selector, YEAR, {
    ...may,
    actorUserId: STAFF,
    onSent: async (_tx, ids) => {
      sentFor.push(ids.personId ?? ids.donationId!);
    },
  });

async function donors(w: World, state?: DonorState): Promise<YearDonor[]> {
  const all: YearDonor[] = [];
  let after: string | null = null;
  do {
    const page: Awaited<ReturnType<ReturnType<typeof repository>["listYearDonors"]>> =
      await repository().listYearDonors(w.scope, YEAR, {
        ...(state === undefined ? {} : { state }),
        ...(after === null ? {} : { after }),
      });
    all.push(...page.donors);
    after = page.next;
  } while (after !== null);
  return all;
}

const count = (w: World) => repository().countYearDonors(w.scope, YEAR);
const stateOf = async (w: World, key: string) =>
  (await donors(w)).find((d) => d.key === key)?.state;

const statementRows = (w: World) =>
  direct<
    {
      id: string;
      person_id: string | null;
      donation_id: string | null;
      status: string;
      again: boolean;
      total_cents: number | null;
      run_id: string | null;
      gifts: string[];
    }[]
  >`
    select s.id::text as id, s.person_id::text as person_id, s.donation_id::text as donation_id,
      s.status, s.again, s.total_cents, s.run_id::text as run_id,
      array(select g.donation_id::text from app.giving_statement_gifts g
            where g.statement_id = s.id order by 1) as gifts
    from app.giving_statements s
    where s.community_id = ${w.scope.communityId} order by s.status_at, s.id`;

const activity = (personId: string) =>
  direct<{ kind: string }[]>`select kind from app.person_activity where person_id = ${personId}`;

describe("the donors of a year", () => {
  it("gives every donor the total and the gift count of their single statement", async () => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    const plain = await contact(w, { family: "NoEmail" });
    const idle = await contact(w, {
      family: "Idle",
      email: "idle@example.test",
      status: "inactive",
    });
    const back = await contact(w, { family: "Refunded", email: "back@example.test" });
    const gone = await contact(w, { family: "Deleted", email: "gone@example.test" });
    const erased = await contact(w, { family: "Erased" });

    // One contact with every status and both edges of the year.
    await gift(w, { personId: me, at: "2026-06-30T13:59:59.000Z", cents: 101 });
    await gift(w, { personId: me, at: "2026-06-30T14:00:00.000Z", cents: 100 });
    await gift(w, { personId: me, at: "2027-06-30T13:59:59.000Z", cents: 200 });
    await gift(w, { personId: me, at: "2027-06-30T14:00:00.000Z", cents: 102 });
    await card(await gift(w, { personId: me, cents: 5000 }), { refunded: 2000 });
    await card(await gift(w, { personId: me, cents: 700 }), { refunded: 700, status: "paid" });
    for (const status of ["disputed", "review", "pending", "failed"]) {
      await card(await gift(w, { personId: me, cents: 9999 }), { status });
    }
    await gift(w, { personId: me, deleted: true, cents: 8888 });
    // Their own address, on a gift nobody linked.
    await gift(w, { email: "me@example.test", cents: 400 });

    await gift(w, { personId: plain, cents: 300 });
    await gift(w, { personId: idle, cents: 310 });
    await card(await gift(w, { personId: back, cents: 500 }), { refunded: 500 });
    await gift(w, { personId: gone, cents: 320 });
    await gift(w, { personId: erased, email: "shared@example.test", cents: 330 });

    // An address with two names, one with none, and gifts that belong to nobody.
    await gift(w, { name: "Synthetic One", cents: 110, on: "2026-11-01" });
    await gift(w, { name: "Synthetic Two", cents: 120, on: "2026-11-02" });
    await gift(w, { name: null, email: "quiet@example.test", cents: 130 });
    await gift(w, { email: null, cents: 160 });
    await gift(w, { email: null, name: null, cents: 170 });
    await hide(gone);
    await erase(w, erased);

    const listed = await donors(w);
    expect(listed.map((d) => [d.name, d.gifts, d.totalCents, d.state]).sort()).toEqual(
      [
        ["Synthetic Adult", 4, 3300, "to_email"],
        ["Synthetic NoEmail", 1, 300, "to_print"],
        ["Synthetic Idle", 1, 310, "to_print"],
        ["Synthetic Two", 2, 230, "to_email"],
        [null, 1, 130, "to_email"],
        ["Synthetic Donor", 1, 400, "to_email"],
      ].sort(),
    );
    for (const donor of listed) {
      const single = await repository().readStatement(w.scope, donor.donor, YEAR, may);
      expect([donor.gifts, donor.totalCents], String(donor.name)).toEqual([
        single.lines.length,
        single.totalCents,
      ]);
      expect(donor.name).toBe(single.donorName);
    }
    expect(JSON.stringify(listed)).not.toContain("@");
    expect(await count(w)).toEqual({
      states: {
        to_email: 4,
        to_print: 2,
        waiting: 0,
        sent: 0,
        changed: 0,
        not_sent: 0,
        unsure: 0,
      },
      // The name only, the nothing, and the erased donor's.
      nobodyGifts: 3,
      deletedContacts: 1,
      mixedAddresses: 1,
      changedToEmail: 0,
    });

    await restore(gone);
    expect((await donors(w)).map((d) => d.key)).toContain(gone);
    expect((await count(w)).deletedContacts).toBe(0);
  });

  it("lists in Donations exactly the gifts it counts as nobody's", async () => {
    const w = await world();
    const other = await world();
    const me = await contact(w, { email: "me@example.test" });
    const gone = await contact(w, { family: "Deleted" });
    const erased = await contact(w, { family: "Erased" });
    const nobody: string[] = [];
    const bare = { email: null, name: null } as const;

    // Counted: a name only, nothing at all, and an erased donor's.
    for (let i = 0; i < 26; i += 1) {
      nobody.push((await gift(w, { email: null })).donationId);
    }
    nobody.push((await gift(w, bare)).donationId);
    nobody.push((await gift(w, { personId: erased, email: "was@example.test" })).donationId);
    // Both edges of the year in Sydney.
    nobody.push((await gift(w, { ...bare, at: "2026-06-30T14:00:00.000Z" })).donationId);
    nobody.push((await gift(w, { ...bare, at: "2027-06-30T13:59:59.999Z" })).donationId);
    // Refunded in part and in full are still paid gifts.
    for (const refunded of [100, 5000]) {
      const paid = await gift(w, bare);
      await card(paid, { refunded });
      nobody.push(paid.donationId);
    }

    // Not counted: other years, deleted, not paid, a contact's, an address's, another parish's.
    await gift(w, { ...bare, at: "2026-06-30T13:59:59.999Z" });
    await gift(w, { ...bare, at: "2027-06-30T14:00:00.000Z" });
    await gift(w, { ...bare, deleted: true });
    for (const status of ["pending", "failed", "disputed", "dispute_lost", "review", "expired"]) {
      await card(await gift(w, bare), { status });
    }
    await gift(w, { ...bare, personId: me });
    await gift(w, { ...bare, personId: gone });
    await hide(gone);
    await gift(w, { email: "address@example.test" });
    await gift(other, bare);
    await erase(w, erased);

    const repo = createDonationsRepository({
      sql: appSql as never,
      now: () => NOW,
      sealer,
      provider: {} as never,
    });
    const listed: string[] = [];
    for (let page = 1; page <= 2; page += 1) {
      const result = await repo.list(w.scope, { nobodyInYear: YEAR, page });
      expect(result.total).toBe(nobody.length);
      listed.push(...result.donations.map((d) => d.id));
    }
    expect(listed.sort()).toEqual([...nobody].sort());
    expect((await count(w)).nobodyGifts).toBe(listed.length);

    // Another filter narrows within them.
    expect(
      (await repo.list(w.scope, { nobodyInYear: YEAR, status: "partly_refunded" })).total,
    ).toBe(1);
    expect((await repo.list(w.scope, { nobodyInYear: YEAR, frequency: "recurring" })).total).toBe(
      0,
    );

    // A gift leaves once it is linked.
    await link(nobody[0]!, me);
    const after = await repo.list(w.scope, { nobodyInYear: YEAR });
    expect(after.total).toBe(nobody.length - 1);
    expect((await count(w)).nobodyGifts).toBe(nobody.length - 1);
    await expect(repo.list(w.scope, { nobodyInYear: 2027.5 })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("puts 30 June and 1 July in Sydney in their own years", async () => {
    const w = await world();
    await gift(w, { at: "2026-06-30T13:59:59.999Z", cents: 100 });
    await gift(w, { at: "2026-06-30T14:00:00.000Z", cents: 200 });
    const of = (year: number) => repository().listYearDonors(w.scope, year);
    expect((await of(2026)).donors.map((d) => d.totalCents)).toEqual([100]);
    expect((await of(2027)).donors.map((d) => d.totalCents)).toEqual([200]);
  });

  it("keeps equal names apart, and no two adults hold one address", async () => {
    const w = await world();
    const first = await contact(w, { email: "first@example.test" });
    const second = await contact(w, { email: "second@example.test" });
    await gift(w, { personId: first, cents: 100 });
    await gift(w, { personId: second, cents: 200 });
    expect((await donors(w)).map((d) => [d.key, d.totalCents]).sort()).toEqual(
      [
        [first, 100],
        [second, 200],
      ].sort(),
    );
    await expect(contact(w, { email: "first@example.test" })).rejects.toMatchObject({
      constraint_name: "persons_adult_email_bidx",
    });
  });

  it("pages 50 at a time, latest gift first, also when gifts are of one moment", async () => {
    const w = await world();
    const late = await gift(w, { email: "late@example.test", on: "2027-03-01" });
    const early = await gift(w, { email: "early@example.test", on: "2026-08-01" });
    const same = [];
    for (let i = 0; i < STATEMENT_DONOR_PAGE + 3; i += 1) {
      same.push(
        (await gift(w, { email: `same-${i}@example.test`, at: "2027-01-05T01:00:00.123Z" }))
          .donationId,
      );
    }
    const first = await repository().listYearDonors(w.scope, YEAR);
    expect(first.donors).toHaveLength(STATEMENT_DONOR_PAGE);
    const second = await repository().listYearDonors(w.scope, YEAR, { after: first.next! });
    expect(second.next).toBeNull();
    const keys = [...first.donors, ...second.donors].map((d) => d.key);
    expect(keys).toEqual([late.donationId, ...[...same].sort().reverse(), early.donationId]);
    await expect(
      repository().listYearDonors(w.scope, YEAR, { after: "1_not-a-cursor" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("says each state, and what several statements to one donor come to", async () => {
    const w = await world();
    const day = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);
    const person = async (family: string, email: string | null = `${family}@example.test`) => {
      const id = await contact(w, { family, email });
      const given = await gift(w, { personId: id, cents: 100 });
      return { id, gift: given.donationId };
    };
    const waiting = await person("waiting");
    await planted(w, { personId: waiting.id, status: "waiting" });
    const sending = await person("sending");
    await planted(w, { personId: sending.id, status: "sending" });
    const stuck = await person("stuck");
    await planted(w, {
      personId: stuck.id,
      status: "sending",
      at: new Date(NOW.getTime() - STATEMENT_SENDING_TIMEOUT_MS - 1),
    });
    const sent = await person("sent");
    await planted(w, { personId: sent.id, status: "sent", total: 100, gifts: [sent.gift] });
    await planted(w, { personId: sent.id, status: "failed", at: day(-1) });
    const grown = await person("grown");
    await planted(w, { personId: grown.id, status: "sent", total: 50, at: day(2) });
    // The last one sent is the one compared.
    const resent = await person("resent");
    await planted(w, { personId: resent.id, status: "sent", total: 50, at: day(2) });
    await planted(w, { personId: resent.id, status: "sent", total: 100, at: day(1) });
    const doubt = await person("doubt");
    await planted(w, { personId: doubt.id, status: "sent", total: 100, at: day(2) });
    await planted(w, { personId: doubt.id, status: "unsure", at: day(1) });
    const settled = await person("settled");
    await planted(w, { personId: settled.id, status: "unsure", at: day(2) });
    await planted(w, { personId: settled.id, status: "sent", total: 100, at: day(1) });
    const refused = await person("refused");
    await planted(w, { personId: refused.id, status: "failed" });
    const paper = await person("paper", null);
    await planted(w, { personId: paper.id, status: "failed" });
    const both = await person("both");
    await planted(w, { personId: both.id, status: "unsure", at: day(2) });
    await planted(w, { personId: both.id, status: "failed", at: day(1) });
    const fresh = await person("fresh");

    const states = Object.fromEntries((await donors(w)).map((d) => [d.key, d.state]));
    expect(states).toEqual({
      [waiting.id]: "waiting",
      [sending.id]: "waiting",
      [stuck.id]: "unsure",
      [sent.id]: "sent",
      [grown.id]: "changed",
      [resent.id]: "sent",
      [doubt.id]: "unsure",
      [settled.id]: "sent",
      [refused.id]: "not_sent",
      [paper.id]: "to_print",
      [both.id]: "unsure",
      [fresh.id]: "to_email",
    });
    const listed = await donors(w, "sent");
    expect(listed.map((d) => d.key).sort()).toEqual([sent.id, resent.id, settled.id].sort());
    expect(listed.find((d) => d.key === resent.id)?.sentOn).toBe("2027-08-01");
    expect((await count(w)).states).toEqual({
      to_email: 1,
      to_print: 1,
      waiting: 2,
      sent: 3,
      changed: 1,
      not_sent: 1,
      unsure: 3,
    });
  });

  it("shows changed when a gift is linked after its address got a statement", async () => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    const a = await gift(w, { on: "2026-08-01", cents: 100 });
    const b = await gift(w, { on: "2026-09-01", cents: 200 });
    expect(await send(w, { donationId: b.donationId })).toBe("sent");
    expect(await stateOf(w, b.donationId)).toBe("sent");

    // The gift the address's statement is recorded by is the one that is linked.
    await link(b.donationId, me);
    expect(await stateOf(w, me)).toBe("changed");
    expect(await stateOf(w, a.donationId)).toBe("changed");
    await link(b.donationId, null);
    expect(await stateOf(w, b.donationId)).toBe("sent");
    await direct`update app.donations set deleted_at = now(), deleted_by = ${STAFF}
      where id = ${b.donationId}`;
    expect(await stateOf(w, a.donationId)).toBe("changed");

    // Staff send the contact one anyway: theirs now holds the gift, so it is sent.
    await direct`update app.donations set deleted_at = null, deleted_by = null
      where id = ${b.donationId}`;
    await link(b.donationId, me);
    clock = new Date(NOW.getTime() + 1000);
    expect(await send(w, { personId: me })).toBe("sent");
    expect(await stateOf(w, me)).toBe("sent");
    expect((await statementRows(w)).map((r) => r.again)).toEqual([false, true]);
  });

  it("lists nothing of another community on a connection past row security", async () => {
    const mine = await world();
    const theirs = await world();
    const a = await gift(mine, { cents: 100 });
    const b = await gift(theirs, { cents: 900 });
    await planted(theirs, {
      donationId: b.donationId,
      status: "sent",
      total: 900,
      gifts: [b.donationId],
    });
    const seen = await repository(direct).listYearDonors(mine.scope, YEAR);
    expect(seen.donors.map((d) => [d.key, d.totalCents, d.state])).toEqual([
      [a.donationId, 100, "to_email"],
    ]);
    expect((await repository(direct).countYearDonors(mine.scope, YEAR)).states.sent).toBe(0);
  });
});

describe("the record of a statement sent", () => {
  it("keeps the total and the gifts, and writes the activity with it", async () => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    const a = await gift(w, { personId: me, cents: 100 });
    const b = await gift(w, { personId: me, cents: 200 });
    await gift(w, { personId: me, at: "2026-01-01T01:00:00.000Z", cents: 400 });
    const told: string[] = [];
    expect(await send(w, { personId: me }, told)).toBe("sent");
    expect(mailed[0]?.to).toBe("me@example.test");
    expect(mailed[0]?.text).toContain("These gifts are tax deductible in Australia.");
    expect(await statementRows(w)).toEqual([
      {
        id: expect.any(String),
        person_id: me,
        donation_id: null,
        status: "sent",
        again: false,
        total_cents: 300,
        run_id: null,
        gifts: [a.donationId, b.donationId].sort(),
      },
    ]);
    expect(told).toEqual([me]);
    expect(await activity(me)).toEqual([{ kind: "giving_statement_sent" }]);

    clock = new Date(NOW.getTime() + 1000);
    expect(await send(w, { personId: me })).toBe("sent");
    expect((await statementRows(w)).map((r) => r.again)).toEqual([false, true]);
  });

  it("records an address by the gift asked for", async () => {
    const w = await world();
    const a = await gift(w, { cents: 100 });
    const b = await gift(w, { cents: 200 });
    expect(await send(w, { donationId: a.donationId })).toBe("sent");
    expect(await statementRows(w)).toMatchObject([
      {
        person_id: null,
        donation_id: a.donationId,
        status: "sent",
        total_cents: 300,
        gifts: [a.donationId, b.donationId].sort(),
      },
    ]);
  });

  it.each([
    ["refused", "failed"],
    ["throttled", "failed"],
    ["unsure", "unsure"],
  ] as const)("answers %s from the mail service as %s", async (result, outcome) => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    const a = await gift(w, { personId: me, cents: 100 });
    answer = async () => result;
    const told: string[] = [];
    expect(await send(w, { personId: me }, told)).toBe(outcome);
    expect(await statementRows(w)).toMatchObject([
      outcome === "failed"
        ? { status: "failed", total_cents: null, gifts: [] }
        : { status: "unsure", total_cents: 100, gifts: [a.donationId] },
    ]);
    expect(told).toEqual([]);
    expect(await activity(me)).toEqual([]);
    expect(await stateOf(w, me)).toBe(outcome === "failed" ? "not_sent" : "unsure");
  });

  it("answers unsure when the mail adapter throws, and says nothing of the donor", async () => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    await gift(w, { personId: me });
    answer = async () => {
      throw new Error("me@example.test could not be reached");
    };
    expect(await send(w, { personId: me })).toBe("unsure");
    const [row] = await statementRows(w);
    expect(row?.status).toBe("unsure");
  });

  it("holds no transaction and no lock while the mail is sent", async () => {
    const w = await world();
    const a = await gift(w);
    const seen: { idle: number; locked: boolean; status: string[] }[] = [];
    answer = async () => {
      const [idle] = await direct<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and usename = 'app' and state like 'idle in transaction%'`;
      const locked = await direct.begin(async (tx) => {
        const [row] = await tx<{ free: boolean }[]>`
          select pg_try_advisory_xact_lock(
            hashtextextended('giving.statements:' || ${w.scope.communityId}, 0)) as free`;
        return !row!.free;
      });
      seen.push({
        idle: idle!.n,
        locked,
        status: (await statementRows(w)).map((r) => r.status),
      });
      return "sent";
    };
    expect(await send(w, { donationId: a.donationId })).toBe("sent");
    expect(seen).toEqual([{ idle: 0, locked: false, status: ["sending"] }]);
  });

  it("lets one of two senders claim a donor", async () => {
    const w = await world();
    const a = await gift(w);
    const b = await gift(w);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    answer = async () => {
      await released;
      return "sent";
    };
    const both = [a, b].map((g) =>
      send(w, { donationId: g.donationId }).catch((error: { code?: string }) => error.code),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    release();
    expect((await Promise.all(both)).sort()).toEqual(["sent", "statement_queued"]);
    expect(mailed).toHaveLength(1);
    expect(await statementRows(w)).toHaveLength(1);
  });

  it("claims under the community's statement lock", async () => {
    const w = await world();
    const a = await gift(w);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holding = withAppTransaction(appSql, w.scope, async (tx) => {
      await lockStatementsIn(tx);
      locked();
      await released;
      await tx`
        insert into app.giving_statements
          (org_id, community_id, id, financial_year, donation_id, status, status_at)
        values (${w.scope.orgId}, ${w.scope.communityId}, ${newId()}, ${YEAR}, ${a.donationId},
          'sending', ${NOW})`;
    });
    await isLocked;
    const sending = send(w, { donationId: a.donationId }).catch(
      (error: { code?: string }) => error.code,
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(mailed).toEqual([]);
    release();
    await holding;
    expect(await sending).toBe("statement_queued");
  });

  it("refuses a donor who waits in a run, by contact and by address", async () => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    const mine = await gift(w, { personId: me });
    const a = await gift(w);
    const b = await gift(w);
    await planted(w, { personId: me, status: "waiting" });
    await planted(w, { donationId: a.donationId, status: "sending" });
    for (const selector of [
      { personId: me },
      { donationId: mine.donationId },
      { donationId: b.donationId },
    ]) {
      await expect(send(w, selector)).rejects.toMatchObject({ code: "statement_queued" });
    }
    expect(mailed).toEqual([]);
  });

  it("leaves a claim that nothing settled as maybe sent, and lets staff send again", async () => {
    const w = await world();
    const a = await gift(w);
    answer = () => new Promise<never>(() => undefined);
    void send(w, { donationId: a.donationId });
    for (let i = 0; i < 100 && mailed.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect((await statementRows(w)).map((r) => r.status)).toEqual(["sending"]);
    answer = async () => "sent";
    await expect(send(w, { donationId: a.donationId })).rejects.toMatchObject({
      code: "statement_queued",
    });
    clock = new Date(NOW.getTime() + STATEMENT_SENDING_TIMEOUT_MS + 1);
    expect(await stateOf(w, a.donationId)).toBe("unsure");
    expect(await send(w, { donationId: a.donationId })).toBe("sent");
    expect((await statementRows(w)).map((r) => [r.status, r.again])).toEqual([
      ["unsure", false],
      ["sent", true],
    ]);
  });

  it("stays claimed when the settlement fails after the mail service said yes", async () => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    await gift(w, { personId: me });
    await expect(
      repository().sendStatement(w.scope, { personId: me }, YEAR, {
        ...may,
        actorUserId: STAFF,
        onSent: async () => {
          throw new Error("synthetic: no audit");
        },
      }),
    ).rejects.toThrow("synthetic: no audit");
    expect(mailed).toHaveLength(1);
    // The total and the gifts are kept, so that staff can mark it as sent.
    const [row] = await statementRows(w);
    expect(row).toMatchObject({ status: "sending", total_cents: 5000 });
    expect(row?.gifts).toHaveLength(1);
    expect(await activity(me)).toEqual([]);
    await expect(send(w, { personId: me })).rejects.toMatchObject({ code: "statement_queued" });
  });

  it("settles without a fuss when the contact is erased while the mail goes", async () => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    await gift(w, { personId: me });
    answer = async () => {
      await erase(w, me);
      return "sent";
    };
    const told: string[] = [];
    expect(await send(w, { personId: me }, told)).toBe("sent");
    expect(told).toEqual([me]);
    expect(await statementRows(w)).toEqual([]);
    expect(await activity(me)).toEqual([]);
  });

  it("emails nobody who may not be emailed", async () => {
    const w = await world();
    const idle = await contact(w, { email: "idle@example.test", status: "inactive" });
    await gift(w, { personId: idle });
    await expect(send(w, { personId: idle })).rejects.toMatchObject({ code: "no_email" });
    expect((await repository().readStatement(w.scope, { personId: idle }, YEAR, may)).email).toBe(
      null,
    );
    expect(mailed).toEqual([]);
    expect(await statementRows(w)).toEqual([]);
  });
});

const start = (w: World, includeChanged = false, year = YEAR) =>
  repository().startRun(w.scope, year, { actorUserId: STAFF, includeChanged });
const stop = (w: World) => repository().stopRun(w.scope, { actorUserId: STAFF });
const endRun = (w: World) => repository().endRun(w.scope);

const runs = (w: World) =>
  direct<{ id: string; end_reason: string | null; stopped_by: string | null }[]>`
    select id::text as id, end_reason, stopped_by::text as stopped_by
    from app.giving_statement_runs where community_id = ${w.scope.communityId}
    order by started_at, id`;

const waiting = async (w: World) =>
  (await statementRows(w)).filter((row) => row.status === "waiting");

/** Claims and sends one row, as the timer does. */
async function step(w: World): Promise<QueuedClaim["kind"]> {
  const repo = repository();
  const next = await repo.claimQueued(w.scope);
  if (next.kind === "claimed") {
    const result = await repo.deliverStatement(next.claim);
    if (result === "throttled") {
      await repo.returnQueued(w.scope, next.claim);
    } else {
      await repo.settleStatement(w.scope, next.claim, result, { actorUserId: next.startedBy });
    }
  }
  return next.kind;
}

async function drain(w: World): Promise<QueuedClaim["kind"][]> {
  const seen: QueuedClaim["kind"][] = [];
  for (;;) {
    clock = new Date(clock.getTime() + 1);
    const kind = await step(w);
    if (kind === "none" || kind === "wait" || kind === "later") {
      return seen;
    }
    seen.push(kind);
  }
}

describe("a run: starting it", () => {
  it("queues the donors to email, and the changed ones with an address when asked", async () => {
    const w = await world();
    const person = async (family: string, email: string | null = `${family}@example.test`) => {
      const id = await contact(w, { family, email });
      await gift(w, { personId: id, cents: 100 });
      return id;
    };
    const fresh = await person("fresh");
    await person("paper", null);
    const done = await person("done");
    await planted(w, { personId: done, status: "sent", total: 100 });
    const grown = await person("grown");
    await planted(w, { personId: grown, status: "sent", total: 50 });
    const grownPaper = await person("grownpaper", null);
    await planted(w, { personId: grownPaper, status: "sent", total: 50 });
    const refused = await person("refused");
    await planted(w, { personId: refused, status: "failed" });
    const doubt = await person("doubt");
    await planted(w, { personId: doubt, status: "unsure" });
    const address = await gift(w, { email: "donor@example.test" });

    const queued = async () =>
      (await waiting(w)).map((r) => [r.person_id ?? r.donation_id, r.again]).sort();
    expect((await start(w)).queued).toBe(2);
    expect(await queued()).toEqual(
      [
        [fresh, false],
        [address.donationId, false],
      ].sort(),
    );
    await stop(w);

    expect((await start(w, true)).queued).toBe(3);
    expect(await queued()).toEqual(
      [
        [fresh, false],
        [grown, true],
        [address.donationId, false],
      ].sort(),
    );
    expect((await waiting(w)).every((r) => r.total_cents === null && r.gifts.length === 0)).toBe(
      true,
    );
    expect(mailed).toEqual([]);
  });

  it("refuses a year that has not ended, to the last moment of 30 June", async () => {
    const w = await world();
    await gift(w, { on: "2027-03-01" });
    clock = new Date("2027-06-30T13:59:59.999Z");
    await expect(start(w)).rejects.toMatchObject({ code: "year_not_ended" });
    await expect(start(w, false, 2028)).rejects.toMatchObject({ code: "year_not_ended" });
    expect(await runs(w)).toEqual([]);
    clock = new Date("2027-06-30T14:00:00.000Z");
    expect((await start(w)).queued).toBe(1);
  });

  it("refuses without a legal name, with nobody to email, and while a run is going", async () => {
    const w = await world();
    await expect(start(w)).rejects.toMatchObject({ code: "nobody_to_email" });
    expect(await runs(w)).toEqual([]);
    await gift(w);
    await direct`update app.giving_settings set legal_name = null
      where community_id = ${w.scope.communityId}`;
    await expect(start(w)).rejects.toMatchObject({ code: "legal_name_required" });
    await direct`update app.giving_settings set legal_name = 'Synthetic Parish'
      where community_id = ${w.scope.communityId}`;
    await start(w);
    await expect(start(w)).rejects.toMatchObject({ code: "run_going" });
    expect(await runs(w)).toHaveLength(1);
    expect(await waiting(w)).toHaveLength(1);
  });

  it("starts one run when the button is pressed twice at once", async () => {
    const w = await world();
    await gift(w);
    const both = await Promise.all(
      [1, 2].map(() => start(w).catch((error: { code?: string }) => error.code)),
    );
    expect(both.filter((answer) => answer === "run_going")).toHaveLength(1);
    expect(await runs(w)).toHaveLength(1);
    expect(await waiting(w)).toHaveLength(1);
  });

  it("starts under the lock the single send takes", async () => {
    const w = await world();
    const a = await gift(w);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holding = withAppTransaction(appSql, w.scope, async (tx) => {
      await lockStatementsIn(tx);
      locked();
      await released;
      await tx`
        insert into app.giving_statements
          (org_id, community_id, id, financial_year, donation_id, status, status_at)
        values (${w.scope.orgId}, ${w.scope.communityId}, ${newId()}, ${YEAR}, ${a.donationId},
          'sending', ${NOW})`;
    });
    await isLocked;
    const starting = start(w).catch((error: { code?: string }) => error.code);
    await new Promise((resolve) => setTimeout(resolve, 500));
    release();
    await holding;
    expect(await starting).toBe("nobody_to_email");
  });

  it("leaves out a donor whose gift is already on another's sent statement", async () => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    const a = await gift(w, { cents: 100 });
    await send(w, { donationId: a.donationId });
    await link(a.donationId, me);
    await expect(start(w)).rejects.toMatchObject({ code: "nobody_to_email" });
    expect((await start(w, true)).queued).toBe(1);
    expect(await waiting(w)).toMatchObject([{ person_id: me, again: true }]);
  });

  it("stops and claims nothing of another community on a connection past row security", async () => {
    const mine = await world();
    const theirs = await world();
    await gift(mine);
    await gift(theirs);
    await start(theirs);
    const repo = repository(direct);
    expect(await repo.stopRun(mine.scope, { actorUserId: STAFF })).toBe(false);
    expect((await repo.claimQueued(mine.scope)).kind).toBe("none");
    expect(await repo.endRun(mine.scope)).toBe("none");
    expect(await waiting(theirs)).toHaveLength(1);
  });
});

describe("a run: claiming and sending", () => {
  it("sends a whole parish what each donor's single statement says, to its address", async () => {
    const w = await world();
    const first = await contact(w, { email: "first@example.test" });
    const second = await contact(w, { email: "second@example.test" });
    const paper = await contact(w, { family: "NoEmail" });
    const idle = await contact(w, {
      family: "Idle",
      email: "idle@example.test",
      status: "inactive",
    });
    const gone = await contact(w, { family: "Deleted", email: "gone@example.test" });
    const erased = await contact(w, { family: "Erased" });
    const linked = await contact(w, { family: "Linked", email: "shared@example.test" });
    await gift(w, { personId: first, cents: 101 });
    await gift(w, { personId: first, cents: 102 });
    await gift(w, { personId: second, cents: 200 });
    await gift(w, { personId: paper, cents: 300 });
    await gift(w, { personId: idle, cents: 310 });
    await gift(w, { personId: gone, cents: 320 });
    await gift(w, { personId: erased, email: "shared@example.test", cents: 330 });
    await gift(w, { personId: linked, email: "shared@example.test", cents: 340 });
    await gift(w, { name: "Synthetic One", cents: 110, on: "2026-11-01" });
    await gift(w, { name: "Synthetic Two", cents: 120, on: "2026-11-02" });
    await gift(w, { name: null, email: "quiet@example.test", cents: 130 });
    await gift(w, { email: "me@example.test", cents: 400 });
    await gift(w, { email: null, cents: 160 });
    await card(await gift(w, { email: "me@example.test", cents: 900 }), { refunded: 900 });
    await hide(gone);
    await erase(w, erased);

    const listed = (await donors(w)).filter((d) => d.state === "to_email");
    const expected = [];
    for (const donor of listed) {
      const single = await repository().readStatement(w.scope, donor.donor, YEAR, may);
      expect(donor.totalCents).toBe(single.totalCents);
      expected.push({ to: single.email, subject: single.subject, text: single.text });
    }
    expect(expected.map((m) => m.to).sort()).toEqual([
      "first@example.test",
      "me@example.test",
      "quiet@example.test",
      "second@example.test",
      "shared@example.test",
      "shared@example.test",
    ]);

    expect((await start(w)).queued).toBe(6);
    expect(await drain(w)).toEqual(Array(6).fill("claimed"));
    const byText = (a: { to: string; text: string }, b: { to: string; text: string }) =>
      `${a.to}${a.text}`.localeCompare(`${b.to}${b.text}`);
    expect([...mailed].sort(byText)).toEqual([...expected].sort(byText as never));
    expect(await endRun(w)).toBe("finished");
    const rows = await statementRows(w);
    expect(rows.map((r) => [r.status, r.run_id !== null])).toEqual(Array(6).fill(["sent", true]));
    expect(rows.map((r) => r.total_cents).sort((a, b) => a! - b!)).toEqual(
      listed.map((d) => d.totalCents).sort((a, b) => a - b),
    );
    expect((await count(w)).states).toMatchObject({ sent: 6, to_email: 0, waiting: 0 });
  });

  it("makes each statement from the gifts as they are when it is sent", async () => {
    const w = await world();
    const person = async (family: string) => {
      const id = await contact(w, { family, email: `${family}@example.test` });
      const given = await gift(w, { personId: id, cents: 500 });
      return { id, gift: given };
    };
    const added = await person("added");
    const relinked = await person("relinked");
    const keeper = await person("keeper");
    const refunded = await person("refunded");
    const deleted = await person("deleted");
    const erased = await person("erased");
    const hidden = await person("hidden");
    const idle = await person("idle");
    await card(refunded.gift);
    expect((await start(w)).queued).toBe(8);

    await gift(w, { personId: added.id, cents: 125 });
    await link(relinked.gift.donationId, keeper.id);
    await card(refunded.gift, { refunded: 500 });
    await direct`update app.donations set deleted_at = now(), deleted_by = ${STAFF}
      where id = ${deleted.gift.donationId}`;
    await erase(w, erased.id);
    await hide(hidden.id);
    await direct`update app.persons set status = 'inactive' where id = ${idle.id}`;

    await drain(w);
    expect(mailed.map((m) => m.to).sort()).toEqual(["added@example.test", "keeper@example.test"]);
    const sent = (await statementRows(w)).map((r) => [r.person_id, r.status, r.total_cents]);
    expect(sent.sort()).toEqual(
      [
        [added.id, "sent", 625],
        [keeper.id, "sent", 1000],
      ].sort(),
    );
    expect(await endRun(w)).toBe("finished");
  });

  it.each(["linked", "deleted", "erased"] as const)(
    "states an address's other gifts when the gift it was queued by is %s",
    async (fate) => {
      const w = await world();
      const other = await contact(w, { family: "Other" });
      const rest = await gift(w, { on: "2026-08-01", cents: 100 });
      const queuedBy = await gift(w, { on: "2026-09-01", cents: 200 });
      expect((await start(w)).queued).toBe(1);
      expect(await waiting(w)).toMatchObject([{ donation_id: queuedBy.donationId }]);

      if (fate === "deleted") {
        await direct`update app.donations set deleted_at = now(), deleted_by = ${STAFF}
          where id = ${queuedBy.donationId}`;
      } else {
        await link(queuedBy.donationId, other);
        if (fate === "erased") {
          await erase(w, other);
        }
      }
      await drain(w);
      expect(mailed.map((m) => m.to)).toEqual(["shared@example.test"]);
      expect(mailed[0]?.text).toContain("$1.00");
      expect(mailed[0]?.text).not.toContain("$2.00");
      expect(await statementRows(w)).toMatchObject([
        { status: "sent", total_cents: 100, gifts: [rest.donationId] },
      ]);
    },
  );

  it("takes an address with no gift left out of the run", async () => {
    const w = await world();
    const a = await gift(w);
    await start(w);
    await direct`update app.donations set deleted_at = now(), deleted_by = ${STAFF}
      where id = ${a.donationId}`;
    expect(await drain(w)).toEqual(["left"]);
    expect(mailed).toEqual([]);
    expect(await statementRows(w)).toEqual([]);
  });

  it.each([false, true])(
    "handles a gift sent to an address and then linked to a contact who waits (changed: %s)",
    async (includeChanged) => {
      const w = await world();
      const me = await contact(w, { email: "me@example.test" });
      await gift(w, { personId: me, cents: 100 });
      const typed = await gift(w, { cents: 200 });
      await start(w, includeChanged);
      // The address's row goes first, then its gift is linked to the contact.
      await direct`update app.giving_statements set status_at = ${NOW.toISOString()}::timestamptz - interval '1 hour'
        where donation_id = ${typed.donationId}`;
      expect(await step(w)).toBe("claimed");
      await link(typed.donationId, me);
      expect(await drain(w)).toEqual(["left"]);
      expect(mailed.map((m) => m.to)).toEqual(["shared@example.test"]);
    },
  );

  it("sends a changed one again, although a gift is on another's, as staff asked", async () => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    const a = await gift(w, { cents: 100 });
    await send(w, { donationId: a.donationId });
    await link(a.donationId, me);
    await start(w, true);
    expect(await drain(w)).toEqual(["claimed"]);
    expect(mailed.map((m) => m.to)).toEqual(["shared@example.test", "me@example.test"]);
  });

  it("waits while a gift is on a send that is going", async () => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    const typed = await gift(w, { cents: 200 });
    await gift(w, { personId: me, cents: 100 });
    const other = await gift(w, { email: "other@example.test" });
    await start(w);
    await direct`delete from app.giving_statements
      where community_id = ${w.scope.communityId} and person_id is null`;
    const going = await planted(w, {
      donationId: typed.donationId,
      status: "sending",
      gifts: [typed.donationId],
    });
    await planted(w, { donationId: other.donationId, status: "failed" });
    await link(typed.donationId, me);
    expect((await repository().claimQueued(w.scope)).kind).toBe("later");
    expect(await waiting(w)).toMatchObject([{ person_id: me }]);
    await direct`update app.giving_statements set status = 'failed' where id = ${going}`;
    await direct`delete from app.giving_statement_gifts where statement_id = ${going}`;
    expect(await drain(w)).toEqual(["claimed"]);
    expect(mailed.map((m) => m.to)).toEqual(["me@example.test"]);
  });

  it("refuses the single send while the donor waits, and a run skips one sent singly", async () => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    await gift(w, { personId: me });
    const a = await gift(w);
    await start(w);
    await expect(send(w, { personId: me })).rejects.toMatchObject({ code: "statement_queued" });
    await expect(send(w, { donationId: a.donationId })).rejects.toMatchObject({
      code: "statement_queued",
    });
    await stop(w);
    expect(await send(w, { personId: me })).toBe("sent");
    expect((await start(w)).queued).toBe(1);
    expect(await waiting(w)).toMatchObject([{ donation_id: a.donationId }]);
  });

  it("does not queue a donor whose single send is going", async () => {
    const w = await world();
    const a = await gift(w);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    answer = async () => {
      await released;
      return "sent";
    };
    const sending = send(w, { donationId: a.donationId });
    for (let i = 0; i < 100 && mailed.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await expect(start(w)).rejects.toMatchObject({ code: "nobody_to_email" });
    release();
    expect(await sending).toBe("sent");
  });

  it("finishes and records the one being sent when the run is stopped", async () => {
    const w = await world();
    await gift(w, { email: "one@example.test" });
    await gift(w, { email: "two@example.test" });
    await start(w);
    let stopped: boolean | undefined;
    answer = async () => {
      stopped = await stop(w);
      return "sent";
    };
    expect(await step(w)).toBe("claimed");
    expect(stopped).toBe(true);
    expect((await statementRows(w)).map((r) => r.status)).toEqual(["sent"]);
    expect(await runs(w)).toMatchObject([{ end_reason: "stopped", stopped_by: STAFF }]);
    expect(await step(w)).toBe("none");
    expect(await stop(w)).toBe(false);
    expect(mailed).toHaveLength(1);
  });

  it("puts a throttled one back to wait, without its total and gifts", async () => {
    const w = await world();
    await gift(w);
    await start(w);
    answer = async () => "throttled";
    expect(await step(w)).toBe("claimed");
    expect(await statementRows(w)).toMatchObject([
      { status: "waiting", total_cents: null, gifts: [] },
    ]);
    answer = async () => "sent";
    await drain(w);
    expect(await statementRows(w)).toMatchObject([{ status: "sent", total_cents: 5000 }]);
  });

  it("drops a throttled one whose run was stopped meanwhile", async () => {
    const w = await world();
    await gift(w);
    await start(w);
    answer = async () => {
      await stop(w);
      return "throttled";
    };
    await step(w);
    expect(await statementRows(w)).toEqual([]);
  });

  it("puts one that can't be made behind the others", async () => {
    const w = await world();
    const bad = await gift(w, { email: "bad@example.test", on: "2026-08-01" });
    await gift(w, { email: "good@example.test" });
    await start(w);
    await direct`update app.giving_statements set status_at = ${NOW.toISOString()}::timestamptz - interval '1 hour'
      where donation_id = ${bad.donationId}`;
    const broken = createStatementsRepository({
      sql: appSql,
      now: () => clock,
      sealer: {
        ...sealer,
        open: async (tx, input) => {
          if (unsealed(input.bytes) === "bad@example.test") {
            throw new Error("synthetic: no key");
          }
          return sealer.open(tx, input);
        },
      },
      contacts,
      mailable: async () => null,
      mail: { send: async () => "sent" },
    });
    clock = new Date(NOW.getTime() + 1000);
    await expect(broken.claimQueued(w.scope)).rejects.toThrow("synthetic: no key");
    expect((await broken.claimQueued(w.scope)).kind).toBe("claimed");
    expect((await waiting(w)).map((r) => r.donation_id)).toEqual([bad.donationId]);
  });

  it("waits without a legal name", async () => {
    const w = await world();
    await gift(w);
    await start(w);
    await direct`update app.giving_settings set legal_name = null
      where community_id = ${w.scope.communityId}`;
    expect((await repository().claimQueued(w.scope)).kind).toBe("wait");
    expect(await waiting(w)).toHaveLength(1);
    expect(mailed).toEqual([]);
  });

  it("ends as too old after 14 days, removing what waits", async () => {
    const w = await world();
    await gift(w, { email: "one@example.test" });
    await gift(w, { email: "two@example.test" });
    await start(w);
    clock = new Date(NOW.getTime() + STATEMENT_RUN_MAX_MS - 1);
    expect(await endRun(w)).toBe("open");
    clock = new Date(NOW.getTime() + STATEMENT_RUN_MAX_MS);
    expect((await repository().claimQueued(w.scope)).kind).toBe("none");
    expect(await endRun(w)).toBe("too_old");
    expect(await statementRows(w)).toEqual([]);
    expect(await runs(w)).toMatchObject([{ end_reason: "too_old", stopped_by: null }]);
    expect((await count(w)).states.to_email).toBe(2);
    expect(await endRun(w)).toBe("none");
  });

  it("leaves one being sent for 15 minutes as maybe sent, and then finishes", async () => {
    const w = await world();
    await gift(w);
    await start(w);
    expect((await repository().claimQueued(w.scope)).kind).toBe("claimed");
    clock = new Date(NOW.getTime() + STATEMENT_SENDING_TIMEOUT_MS - 1);
    expect(await endRun(w)).toBe("open");
    clock = new Date(NOW.getTime() + STATEMENT_SENDING_TIMEOUT_MS);
    expect(await endRun(w)).toBe("finished");
    expect((await statementRows(w)).map((r) => r.status)).toEqual(["unsure"]);
    expect(mailed).toEqual([]);
  });
});

describe("what staff decide about one donor", () => {
  const decide = (
    w: World,
    selector: StatementSelector,
    action: StatementAction,
    told: string[] = [],
  ) =>
    repository().resolveStatement(w.scope, selector, YEAR, action, {
      ...may,
      actorUserId: STAFF,
      onSent: async () => void told.push("sent"),
      onMarked: async () => void told.push("marked"),
    });

  async function donorWith(result: StatementMailResult) {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    const a = await gift(w, { personId: me, cents: 100 });
    answer = async () => result;
    await send(w, { personId: me });
    answer = async () => "sent";
    clock = new Date(NOW.getTime() + 1000);
    return { w, me, a };
  }

  it("tries a refused one again, once", async () => {
    const { w, me } = await donorWith("refused");
    await expect(decide(w, { personId: me }, "send_again")).rejects.toMatchObject({
      code: "statement_changed",
    });
    await expect(decide(w, { personId: me }, "mark_sent")).rejects.toMatchObject({
      code: "statement_changed",
    });
    const told: string[] = [];
    expect(await decide(w, { personId: me }, "try_again", told)).toBe("sent");
    expect(told).toEqual(["sent"]);
    expect(await stateOf(w, me)).toBe("sent");
    await expect(decide(w, { personId: me }, "try_again")).rejects.toMatchObject({
      code: "statement_changed",
    });
    expect(mailed).toHaveLength(2);
  });

  it("does not try again a gift that is by now on another's statement", async () => {
    const { w, me, a } = await donorWith("refused");
    const other = await gift(w, { cents: 105 });
    await planted(w, {
      donationId: other.donationId,
      status: "sent",
      total: 205,
      gifts: [a.donationId],
    });
    await expect(decide(w, { personId: me }, "try_again")).rejects.toMatchObject({
      code: "statement_changed",
    });
    expect(mailed).toHaveLength(1);
    expect((await statementRows(w)).filter((r) => r.person_id === me)).toMatchObject([
      { status: "failed" },
    ]);
  });

  it("sends an uncertain one again", async () => {
    const { w, me } = await donorWith("unsure");
    await expect(decide(w, { personId: me }, "try_again")).rejects.toMatchObject({
      code: "statement_changed",
    });
    expect(await decide(w, { personId: me }, "send_again")).toBe("sent");
    expect((await statementRows(w)).map((r) => [r.status, r.again])).toEqual([
      ["unsure", false],
      ["sent", true],
    ]);
    expect(await stateOf(w, me)).toBe("sent");
  });

  it("marks an uncertain one as sent, with what was kept from the claim", async () => {
    const { w, me, a } = await donorWith("unsure");
    const told: string[] = [];
    expect(await decide(w, { personId: me }, "mark_sent", told)).toBe("sent");
    expect(told).toEqual(["marked"]);
    expect(await statementRows(w)).toMatchObject([
      { status: "sent", total_cents: 100, gifts: [a.donationId] },
    ]);
    expect(await activity(me)).toEqual([{ kind: "giving_statement_sent" }]);
    expect(await stateOf(w, me)).toBe("sent");
    expect(mailed).toHaveLength(1);
    await expect(decide(w, { personId: me }, "mark_sent")).rejects.toMatchObject({
      code: "statement_changed",
    });
  });

  it("marks an address's by any of its gifts, and a claim nothing settled", async () => {
    const w = await world();
    const a = await gift(w, { cents: 100 });
    const b = await gift(w, { cents: 200 });
    await planted(w, { donationId: a.donationId, status: "sending", total: 300 });
    await expect(decide(w, { donationId: b.donationId }, "mark_sent")).rejects.toMatchObject({
      code: "statement_queued",
    });
    clock = new Date(NOW.getTime() + STATEMENT_SENDING_TIMEOUT_MS);
    expect(await decide(w, { donationId: b.donationId }, "mark_sent")).toBe("sent");
    expect((await statementRows(w)).map((r) => r.status)).toEqual(["sent"]);
  });

  it("needs contacts for a contact's, and says when the row has gone", async () => {
    const { w, me } = await donorWith("unsure");
    await expect(
      repository().resolveStatement(w.scope, { personId: me }, YEAR, "mark_sent", {
        mayReadContacts: false,
        actorUserId: STAFF,
      }),
    ).rejects.toMatchObject({ code: "contact_view_required" });
    await direct`delete from app.giving_statements where community_id = ${w.scope.communityId}`;
    for (const action of ["try_again", "send_again", "mark_sent"] as const) {
      await expect(decide(w, { personId: me }, action)).rejects.toMatchObject({
        code: "statement_changed",
      });
    }
    await expect(decide(w, { donationId: newId() }, "mark_sent")).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

// Sent, or it may have been: either way the gift is not stated to somebody else unasked.
describe("a gift on an uncertain statement", () => {
  const LATE = new Date(NOW.getTime() - STATEMENT_SENDING_TIMEOUT_MS);
  const decide = (w: World, selector: StatementSelector, action: StatementAction) =>
    repository().resolveStatement(w.scope, selector, YEAR, action, {
      ...may,
      actorUserId: STAFF,
    });

  /** A contact with a gift of their own, and an address whose gift can be linked to them. */
  async function pair(w: World) {
    const me = await contact(w, { email: "me@example.test" });
    const own = await gift(w, { personId: me, cents: 100 });
    const typed = await gift(w, { cents: 200, on: "2026-09-01" });
    const kept = await gift(w, { cents: 400, on: "2026-10-01" });
    return { me, own, typed, kept };
  }

  /** The address's statement, holding the gift that is then the contact's. */
  async function onTheirs(w: World, status: "unsure" | "sending" | "failed", at = NOW) {
    const made = await pair(w);
    await planted(w, {
      donationId: made.kept.donationId,
      status,
      at,
      total: 600,
      gifts: [made.typed.donationId, made.kept.donationId],
    });
    return made;
  }

  const uncertain = [
    ["uncertain", "unsure", NOW],
    ["never settled", "sending", LATE],
  ] as const;

  it.each(uncertain)("shows changed and is not queued when it is %s", async (_n, status, at) => {
    const w = await world();
    const { me, typed, kept } = await onTheirs(w, status, at);
    await link(typed.donationId, me);
    expect(await stateOf(w, me)).toBe("changed");
    // The address's own keeps its state.
    expect(await stateOf(w, kept.donationId)).toBe("unsure");
    expect(await count(w)).toMatchObject({ states: { changed: 1 }, changedToEmail: 1 });
    await expect(start(w)).rejects.toMatchObject({ code: "nobody_to_email" });
    expect((await start(w, true)).queued).toBe(1);
    expect(await waiting(w)).toMatchObject([{ person_id: me, again: true }]);
  });

  it.each(uncertain)("leaves a run before sending when it is %s", async (_n, status, at) => {
    const w = await world();
    const { me, typed, kept } = await pair(w);
    await start(w);
    await direct`delete from app.giving_statements
      where community_id = ${w.scope.communityId} and person_id is null`;
    await planted(w, {
      donationId: kept.donationId,
      status,
      at,
      total: 600,
      gifts: [typed.donationId, kept.donationId],
    });
    await link(typed.donationId, me);
    expect((await repository().claimQueued(w.scope)).kind).toBe("left");
    expect(await waiting(w)).toEqual([]);
    expect(mailed).toEqual([]);
  });

  it("shows changed for a donor who was sent one and has such a gift now", async () => {
    const w = await world();
    const { me, own, typed } = await onTheirs(w, "unsure");
    await planted(w, { personId: me, status: "sent", total: 300, gifts: [own.donationId] });
    await link(typed.donationId, me);
    expect(await stateOf(w, me)).toBe("changed");
  });

  it("does not count a statement that was refused", async () => {
    const w = await world();
    const { me, typed } = await onTheirs(w, "failed");
    await link(typed.donationId, me);
    expect(await stateOf(w, me)).toBe("to_email");
    expect(await send(w, { personId: me })).toBe("sent");
    expect((await statementRows(w)).find((r) => r.person_id === me)?.again).toBe(false);
  });

  it.each(uncertain)("is sent when staff ask, marked again, when %s", async (_n, status, at) => {
    const w = await world();
    const { me, typed } = await onTheirs(w, status, at);
    await link(typed.donationId, me);
    expect(await send(w, { personId: me })).toBe("sent");
    expect((await statementRows(w)).find((r) => r.person_id === me)?.again).toBe(true);
  });

  it.each(uncertain)("is not tried again by itself when %s", async (_n, status, at) => {
    const w = await world();
    const { me, typed } = await onTheirs(w, status, at);
    await planted(w, { personId: me, status: "failed" });
    await link(typed.donationId, me);
    await expect(decide(w, { personId: me }, "try_again")).rejects.toMatchObject({
      code: "statement_changed",
    });
    expect(mailed).toEqual([]);
  });

  it.each(["mark_sent", "send_again"] as const)(
    "stays off the contact's after staff %s the address's",
    async (action) => {
      const w = await world();
      const { me, typed, kept } = await pair(w);
      await start(w);
      await direct`update app.giving_statements set status_at = ${LATE.toISOString()}
        where community_id = ${w.scope.communityId} and person_id is null`;
      answer = async () => "unsure";
      expect(await step(w)).toBe("claimed");
      answer = async () => "sent";
      await link(typed.donationId, me);
      expect(await drain(w)).toEqual(["left"]);
      expect(await endRun(w)).toBe("finished");

      clock = new Date(clock.getTime() + 1000);
      expect(await decide(w, { donationId: kept.donationId }, action)).toBe("sent");
      // Marked, its total still has the gift that left; sent again, it is made without it.
      expect(await stateOf(w, kept.donationId)).toBe(action === "mark_sent" ? "changed" : "sent");
      expect(await stateOf(w, me)).toBe("changed");
      await expect(start(w)).rejects.toMatchObject({ code: "nobody_to_email" });
      expect(mailed.map((m) => m.to)).not.toContain("me@example.test");
    },
  );
});

describe("the screen's readers", () => {
  const screen = (
    w: World,
    over: Parameters<ReturnType<typeof repository>["readStatementScreen"]>[1] = {},
  ) => repository().readStatementScreen(w.scope, over);

  it("offers only ended years with a counted gift, newest first", async () => {
    const w = await world();
    expect(await screen(w)).toMatchObject({
      financialYear: null,
      years: [],
      donors: [],
      next: null,
      run: null,
      legalNameMissing: false,
      counts: { nobodyGifts: 0, deletedContacts: 0, mixedAddresses: 0 },
    });
    await gift(w, { on: "2024-08-01" });
    await gift(w, { on: "2026-12-01" });
    await gift(w, { on: "2027-07-01" });
    // A year with only a deleted or an unpaid gift has none that counts.
    await gift(w, { on: "2022-08-01", deleted: true });
    await card(await gift(w, { on: "2021-08-01" }), { status: "failed" });
    // 30 June in Sydney: the year isn't over.
    clock = new Date("2027-06-30T13:59:59.999Z");
    expect(await screen(w)).toMatchObject({ financialYear: 2025, years: [2025] });
    clock = new Date("2027-06-30T14:00:00.000Z");
    expect(await screen(w)).toMatchObject({ financialYear: 2027, years: [2027, 2025] });
    const earlier = await screen(w, { financialYear: 2025 });
    expect(earlier).toMatchObject({ financialYear: 2025, years: [2027, 2025] });
    expect(earlier.donors).toHaveLength(1);
    await expect(screen(w, { financialYear: 2028 })).rejects.toMatchObject({
      code: "year_not_ended",
    });
    const other = await world();
    expect((await screen(other)).years).toEqual([]);
  });

  it("gives the year's counts and page together, and tells the audit hook who was shown", async () => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    await gift(w, { personId: me });
    await direct`update app.giving_settings set legal_name = null
      where community_id = ${w.scope.communityId}`;
    const shown: string[][] = [];
    const read = await screen(w, {
      state: "to_email",
      onRead: async (_tx, page) => void shown.push(page.donors.map((d) => d.key)),
    });
    expect(read).toMatchObject({ financialYear: YEAR, legalNameMissing: true });
    expect(read.counts.states.to_email).toBe(1);
    expect(shown).toEqual([[me]]);
  });

  it("gives the run that is going, else the last one, counted from its rows", async () => {
    const w = await world();
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(await gift(w, { email: `run${i}@example.test` }));
    }
    await start(w);
    const rows = await waiting(w);
    const set = (index: number, status: string, at = clock) =>
      direct`update app.giving_statements set status = ${status}, status_at = ${at.toISOString()},
          total_cents = 100 where id = ${rows[index]!.id}`;
    await set(0, "sent");
    await set(1, "failed");
    await set(2, "unsure");
    // One nothing settled counts as uncertain; one just claimed as still waiting.
    await set(3, "sending", new Date(clock.getTime() - STATEMENT_SENDING_TIMEOUT_MS));
    await set(4, "sending");
    expect((await screen(w)).run).toEqual({
      financialYear: YEAR,
      startedAt: NOW,
      endedAt: null,
      endReason: null,
      waiting: 1,
      sent: 1,
      failed: 1,
      unsure: 2,
    });
    clock = new Date(NOW.getTime() + 1000);
    await stop(w);
    expect((await screen(w)).run).toMatchObject({ endedAt: clock, endReason: "stopped" });
    const other = await world();
    expect((await screen(other)).run).toBeNull();
  });
});

describe("the screen's readers, for a run's progress", () => {
  it("gives the counts and the run without the donors, and opens no name", async () => {
    const w = await world();
    await gift(w, { email: "one@example.test" });
    await start(w);
    const opened: string[] = [];
    const told: number[] = [];
    const repo = createStatementsRepository({
      sql: appSql,
      now: () => clock,
      sealer: {
        ...sealer,
        open: async (tx, input) => {
          opened.push(input.rowId);
          return sealer.open(tx, input);
        },
      },
      contacts,
      mailable: async () => null,
      mail: { send: async () => "sent" },
    });
    const full = await repo.readStatementScreen(w.scope);
    expect(opened).toHaveLength(1);
    const read = await repo.readStatementScreen(w.scope, {
      progressOnly: true,
      onRead: async (_tx, page) => void told.push(page.donors.length),
    });
    expect(opened).toHaveLength(1);
    expect(told).toEqual([]);
    expect(read).toEqual({ ...full, donors: [], next: null });
    expect(read.run).toMatchObject({ waiting: 1 });
  });

  it("counts apart the changed ones that have an address", async () => {
    const w = await world();
    const withAddress = await contact(w, { email: "has@example.test" });
    const without = await contact(w, { email: null });
    for (const personId of [withAddress, without]) {
      await gift(w, { personId, cents: 500 });
      await planted(w, { personId, status: "sent", total: 100 });
    }
    const { counts } = await repository().readStatementScreen(w.scope);
    expect(counts.states.changed).toBe(2);
    expect(counts.changedToEmail).toBe(1);
  });
});

describe("printing a year's statements", () => {
  const print = (w: World, over: { after?: string; year?: number } = {}) => {
    const told: string[][] = [];
    return repository()
      .printStatements(w.scope, over.year ?? YEAR, {
        ...(over.after === undefined ? {} : { after: over.after }),
        onPrinted: async (_tx, keys) => void told.push([...keys]),
      })
      .then((page) => ({ ...page, told }));
  };

  it("makes the donors without an address as the single statement does, and changes nothing", async () => {
    const w = await world();
    const ids: string[] = [];
    for (let i = 0; i < STATEMENT_DONOR_PAGE + 2; i += 1) {
      const id = await contact(w, { family: `Nomail${i}` });
      await gift(w, { personId: id, cents: 100 + i });
      ids.push(id);
    }
    await gift(w, { personId: await contact(w, { email: "has@example.test" }) });
    const first = await print(w);
    const second = await print(w, { after: first.next! });
    expect(first.statements).toHaveLength(STATEMENT_DONOR_PAGE);
    expect(second.next).toBeNull();
    const all = [...first.statements, ...second.statements];
    expect(all.map((s) => s.key).sort()).toEqual([...ids].sort());
    expect(first.told).toEqual([first.statements.map((s) => s.key)]);
    for (const made of all) {
      const single = await repository().readStatement(w.scope, { personId: made.key }, YEAR, may);
      expect({ subject: made.subject, text: made.text }).toEqual({
        subject: single.subject,
        text: single.text,
      });
    }
    expect(await statementRows(w)).toEqual([]);
    expect(mailed).toEqual([]);
  });

  it("leaves out one that can't be built any more", async () => {
    const w = await world();
    const gone = await contact(w);
    const kept = await contact(w);
    await gift(w, { personId: gone });
    await gift(w, { personId: kept });
    const page = await createStatementsRepository({
      sql: appSql,
      now: () => clock,
      sealer,
      mail: { send: async () => "sent" },
      mailable: async () => null,
      // Deleted between the list and the build.
      contacts: {
        read: (tx, id) => (id === gone ? Promise.resolve(null) : contacts.read(tx, id)),
      },
    }).printStatements(w.scope, YEAR);
    expect(page.statements.map((s) => s.key)).toEqual([kept]);
  });

  it("is refused for a year that hasn't ended and without a legal name", async () => {
    const w = await world();
    await gift(w, { personId: await contact(w) });
    await expect(print(w, { year: 2028 })).rejects.toMatchObject({ code: "year_not_ended" });
    await direct`update app.giving_settings set legal_name = null
      where community_id = ${w.scope.communityId}`;
    await expect(print(w)).rejects.toMatchObject({ code: "legal_name_required" });
  });

  it("settles nothing for a year that hasn't ended", async () => {
    const w = await world();
    const me = await contact(w, { email: "me@example.test" });
    await gift(w, { personId: me });
    await expect(
      repository().resolveStatement(w.scope, { personId: me }, 2028, "mark_sent", {
        ...may,
        actorUserId: STAFF,
      }),
    ).rejects.toMatchObject({ code: "year_not_ended" });
  });
});
