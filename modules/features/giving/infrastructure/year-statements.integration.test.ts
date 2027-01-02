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
import type { DonorSealer } from "./ledger.js";
import {
  createStatementsRepository,
  lockStatementsIn,
  type StatementMailResult,
  type StatementSelector,
} from "./statements.js";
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
    });

    await restore(gone);
    expect((await donors(w)).map((d) => d.key)).toContain(gone);
    expect((await count(w)).deletedContacts).toBe(0);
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
