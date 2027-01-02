// Linking gifts to contacts and the yearly statement (spec 2026-12-31-gifts-by-hand, plan task 4).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import { plantManualGift } from "../public/testing.js";
import type { GiftContacts } from "./add-gift.js";
import { readDonorHistoryIn } from "./donor-history.js";
import { createLedgerRepository, type DonorSealer } from "./ledger.js";
import { createGiftLinksRepository } from "./link-gift.js";
import { createStatementsRepository } from "./statements.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const appUrl = `postgres://app:${encodeURIComponent(runtime.passwords.app)}@127.0.0.1:5432/hub_product_only`;

type Direct = ReturnType<typeof createPlaintextDirectSql>;
type AppSql = ReturnType<typeof createPlaintextAppSql>;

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

type Scope = { orgId: string; communityId: string };

// 13:00 on Monday 14 December 2026 in Sydney.
const NOW = new Date("2026-12-14T02:00:00Z");
const STAFF = newId();

// Not real ciphertext: a "sealed" value is its text behind a mark, and the index a plain hash.
const sealer: DonorSealer = {
  seal: async (_tx, input) => Buffer.from(`sealed:${input.value}`),
  open: async (_tx, input) => Buffer.from(input.bytes).toString().slice("sealed:".length),
  index: async (_tx, input) => createHash("sha256").update(input.value).digest(),
};

const emails = new Map<string, string | null>();
const contacts: GiftContacts = {
  read: async (tx, personId) => {
    const [row] = await tx<{ given_name: string; family_name: string }[]>`
      select given_name, family_name from app.persons where id = ${personId}::uuid
    `;
    return row === undefined
      ? null
      : { name: `${row.given_name} ${row.family_name}`, email: emails.get(personId) ?? null };
  },
};

let mailed: { to: string; subject: string; text: string }[] = [];
let mailRefuses = false;
beforeEach(() => {
  mailed = [];
  mailRefuses = false;
});

const links = (sql: AppSql | Direct = appSql) =>
  createGiftLinksRepository({ sql: sql as AppSql, sealer, contacts });

const statements = (sql: AppSql | Direct = appSql) =>
  createStatementsRepository({
    sql: sql as AppSql,
    now: () => NOW,
    sealer,
    contacts,
    mailable: async (_tx, personId) => emails.get(personId) ?? null,
    mail: {
      send: async (message) => {
        if (mailRefuses) {
          return "refused";
        }
        mailed.push(message);
        return "sent";
      },
    },
  });

async function makeCommunity(orgId: string = newId()): Promise<Scope> {
  const communityId = newId();
  const tag = newId().replaceAll("-", "").slice(-12);
  await direct`
    insert into platform.organisations (id, slug, region, kind)
    values (${orgId}, ${`ag-o-${tag}`}, 'au', 'implicit') on conflict (id) do nothing
  `;
  await direct`
    insert into platform.communities (id, organisation_id, slug, region)
    values (${communityId}, ${orgId}, ${`ag-c-${tag}`}, 'au')
  `;
  return { orgId, communityId };
}

async function plantCampaign(scope: Scope, over: { endDate?: string } = {}): Promise<string> {
  const id = newId();
  await direct`
    insert into app.giving_campaigns
      (org_id, community_id, id, title, description, slug, status, end_date, author_user_id,
       created_at, updated_at)
    values
      (${scope.orgId}, ${scope.communityId}, ${id}, 'Roof fund', 'Mend the roof', ${`roof-${id}`},
       'active', ${over.endDate ?? null}, ${STAFF}, now(), now())
  `;
  return id;
}

async function contact(
  scope: Scope,
  over: { email?: string | null; hidden?: boolean; child?: boolean; family?: string } = {},
): Promise<string> {
  const id = newId();
  if (over.child === true) {
    const household = newId();
    await direct`
      insert into app.households (id, org_id, community_id, version)
      values (${household}, ${scope.orgId}, ${scope.communityId}, 1)
    `;
    await direct`
      insert into app.persons
        (id, org_id, community_id, version, is_minor, age_basis, given_name_restricted,
         family_name_restricted, household_id)
      values (${id}, ${scope.orgId}, ${scope.communityId}, 1, true, 'unknown',
        ${Buffer.from("x")}, ${Buffer.from("x")}, ${household})
    `;
  } else {
    await direct`
      insert into app.persons
        (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
      values (${id}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult',
        'Synthetic', ${over.family ?? "Adult"})
    `;
  }
  if (over.hidden === true) {
    await direct`update app.persons set deleted_at = now(), deleted_by = ${STAFF} where id = ${id}`;
  }
  emails.set(id, over.email ?? null);
  return id;
}

const sealed = (value: string) => Buffer.from(`sealed:${value}`);
const indexOf = (email: string) => createHash("sha256").update(email).digest();

async function world() {
  const scope = await makeCommunity();
  await direct`
    insert into app.giving_settings (org_id, community_id, legal_name, abn, is_dgr)
    values (${scope.orgId}, ${scope.communityId}, 'Synthetic Parish', '51824753556', true)
  `;
  return { scope, campaignId: await plantCampaign(scope) };
}

type World = Awaited<ReturnType<typeof world>>;

let receiptNumber = 0;
/** A paid gift with a receipt. `on` is a day of 2026 or so; the gift is dated at its noon. */
async function gift(
  w: World,
  over: {
    on?: string;
    cents?: number;
    name?: string | null;
    email?: string | null;
    personId?: string;
    deleted?: boolean;
  } = {},
) {
  const email = over.email === undefined ? "shared@example.test" : over.email;
  const name = over.name === undefined ? "Synthetic Donor" : over.name;
  receiptNumber += 1;
  const planted = await plantManualGift(direct, w.scope, {
    campaignId: w.campaignId,
    at: `${over.on ?? "2026-12-01"}T01:00:00.000Z`,
    cents: over.cents ?? 5000,
    ...(name === null ? {} : { donorName: sealed(name) }),
    ...(email === null ? {} : { donorEmail: sealed(email), emailBidx: indexOf(email) }),
    ...(over.personId === undefined ? {} : { personId: over.personId }),
    ...(over.deleted === true ? { deleted: true } : {}),
    receipt: { number: `R-${receiptNumber}`, status: "held" },
  });
  return { ...planted, number: `R-${receiptNumber}` };
}

/** Turns a planted gift into a card gift that came through the provider. */
async function online(paymentId: string, donationId: string, intent: string = `pi_${newId()}`) {
  await direct`
    update app.payments set provider = 'givingjar', provider_account_id = 'acct_synthetic',
      payment_intent_id = ${intent}
    where id = ${paymentId}
  `;
  await direct`update app.donations set method = 'card' where id = ${donationId}`;
}

const linkedTo = async (donationId: string) =>
  (
    await direct<{ person_id: string | null }[]>`
    select person_id::text as person_id from app.donations where id = ${donationId}
  `
  )[0]?.person_id;

const hide = (personId: string) =>
  direct`update app.persons set deleted_at = now(), deleted_by = ${STAFF} where id = ${personId}`;
const restore = (personId: string) =>
  direct`update app.persons set deleted_at = null, deleted_by = null where id = ${personId}`;

const activity = (personId: string) =>
  direct<{ kind: string; detail: unknown; actor_user_id: string }[]>`
    select kind, detail, actor_user_id::text as actor_user_id from app.person_activity
    where person_id = ${personId}
  `;

describe("linking a gift to a contact", () => {
  it("links, changes and removes one gift", async () => {
    const w = await world();
    const a = await gift(w);
    const one = await contact(w.scope);
    const two = await contact(w.scope, { family: "Second" });
    const told: unknown[] = [];
    const hooks = {
      onCommitting: async (_tx: unknown, done: unknown) => {
        told.push(done);
      },
    };
    expect(await links().link(w.scope, { donationId: a.donationId, personId: one }, hooks)).toEqual(
      { linked: 1, more: false },
    );
    expect((await links().read(w.scope, a.donationId)).contact).toEqual({
      personId: one,
      name: "Synthetic Adult",
    });
    await links().link(w.scope, { donationId: a.donationId, personId: two }, hooks);
    expect(await linkedTo(a.donationId)).toBe(two);
    await links().link(w.scope, { donationId: a.donationId, personId: null }, hooks);
    expect(await linkedTo(a.donationId)).toBeNull();
    expect(told).toEqual([
      { donationIds: [a.donationId], personId: one, before: null },
      { donationIds: [a.donationId], personId: two, before: one },
      { donationIds: [a.donationId], personId: null, before: two },
    ]);
  });

  it("counts the other unlinked gifts of the address, and never relinks one by the box", async () => {
    const w = await world();
    const me = await contact(w.scope);
    const spouse = await contact(w.scope, { family: "Spouse" });
    const a = await gift(w, { name: "Synthetic One" });
    const b = await gift(w, { name: "Synthetic Two" });
    const theirs = await gift(w, { personId: spouse });
    const elsewhere = await gift(w, { email: "else@example.test" });
    const binned = await gift(w, { deleted: true });
    expect((await links().read(w.scope, a.donationId)).sameEmail).toEqual({
      count: 1,
      names: ["Synthetic Two"],
    });
    expect(
      await links().link(w.scope, {
        donationId: a.donationId,
        personId: me,
        includeSameEmail: true,
      }),
    ).toEqual({ linked: 2, more: false });
    expect(await linkedTo(b.donationId)).toBe(me);
    expect(await linkedTo(theirs.donationId)).toBe(spouse);
    expect(await linkedTo(elsewhere.donationId)).toBeNull();
    expect(await linkedTo(binned.donationId)).toBeNull();
    // A later one-off gift stays unlinked.
    const later = await gift(w);
    expect(await linkedTo(later.donationId)).toBeNull();
  });

  it("without the box links that gift alone", async () => {
    const w = await world();
    const me = await contact(w.scope);
    const a = await gift(w);
    const b = await gift(w);
    await links().link(w.scope, { donationId: a.donationId, personId: me });
    expect(await linkedTo(b.donationId)).toBeNull();
  });

  it("refuses a child, a hidden or foreign contact, and a deleted or foreign gift", async () => {
    const w = await world();
    const other = await world();
    const a = await gift(w);
    const binned = await gift(w, { deleted: true });
    for (const personId of [
      await contact(w.scope, { child: true }),
      await contact(w.scope, { hidden: true }),
      await contact(other.scope),
    ]) {
      await expect(
        links().link(w.scope, { donationId: a.donationId, personId }),
      ).rejects.toMatchObject({ code: "contact_gone" });
    }
    const me = await contact(w.scope);
    await expect(
      links().link(w.scope, { donationId: binned.donationId, personId: me }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      links().link(other.scope, {
        donationId: a.donationId,
        personId: await contact(other.scope),
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("keeps the link of a deleted contact and shows no name", async () => {
    const w = await world();
    const me = await contact(w.scope);
    const a = await gift(w, { personId: me });
    await hide(me);
    expect((await links().read(w.scope, a.donationId)).contact).toEqual({
      personId: me,
      name: null,
    });
    await links().link(w.scope, { donationId: a.donationId, personId: null });
    expect(await linkedTo(a.donationId)).toBeNull();
  });
});

/** A monthly gift by card whose first payment is in, and the event of its next one. */
async function repeating(w: World) {
  const first = await gift(w, { on: "2026-10-14" });
  const recurringId = newId();
  const subscriptionId = `sub_${newId().replaceAll("-", "")}`;
  await online(first.paymentId, first.donationId);
  await direct`
    insert into app.giving_recurring
      (org_id, community_id, id, campaign_id, provider_subscription_id, interval, amount_cents,
       status)
    values (${w.scope.orgId}, ${w.scope.communityId}, ${recurringId}, ${w.campaignId},
      ${subscriptionId}, 'month', 5000, 'active')
  `;
  await direct`
    update app.donations set frequency = 'month', recurring_id = ${recurringId}
    where id = ${first.donationId}
  `;
  const pay = async (): Promise<string> => {
    const intent = `pi_${newId().replaceAll("-", "")}`;
    const ledger = createLedgerRepository({
      sql: appSql,
      now: () => NOW,
      sealer,
      provider: {
        refund: async () => {
          throw new Error("no refund here");
        },
        getPayment: async () => ({
          status: "succeeded",
          amountMinor: 5000,
          reference: first.reference,
          subscriptionId,
        }),
        cancelRecurring: async () => {
          throw new Error("no cancel here");
        },
      } as never,
    });
    const outcome = await ledger.apply(
      w.scope,
      { eventId: `evt_${newId()}`, type: "synthetic.event", accountId: "acct_synthetic" },
      {
        kind: "payment_succeeded",
        paymentIntentId: intent,
        reference: null,
        amountCents: 5000,
      },
    );
    expect(outcome).toBe("processed");
    const [row] = await direct<{ id: string }[]>`
      select d.id::text as id from app.donations d
      join app.payments p on p.id = d.payment_id
      where p.payment_intent_id = ${intent}
    `;
    return row!.id;
  };
  return { first, recurringId, pay };
}

describe("a repeating gift's link", () => {
  it("covers all its payments, leaves one linked elsewhere, and is copied to the next", async () => {
    const w = await world();
    const me = await contact(w.scope);
    const spouse = await contact(w.scope, { family: "Spouse" });
    const r = await repeating(w);
    const second = await r.pay();
    const third = await r.pay();
    await direct`update app.donations set person_id = ${spouse} where id = ${third}`;
    expect(await links().link(w.scope, { donationId: r.first.donationId, personId: me })).toEqual({
      linked: 2,
      more: false,
    });
    expect(await linkedTo(second)).toBe(me);
    expect(await linkedTo(third)).toBe(spouse);

    const fourth = await r.pay();
    expect([me, spouse]).toContain(await linkedTo(fourth));

    await links().link(w.scope, { donationId: second, personId: null });
    expect(await linkedTo(r.first.donationId)).toBeNull();
    expect(await linkedTo(third)).toBe(spouse);
  });

  it("has no link to copy after it is removed", async () => {
    const w = await world();
    const me = await contact(w.scope);
    const r = await repeating(w);
    await links().link(w.scope, { donationId: r.first.donationId, personId: me });
    const second = await r.pay();
    expect(await linkedTo(second)).toBe(me);
    await links().link(w.scope, { donationId: second, personId: null });
    expect(await linkedTo(await r.pay())).toBeNull();
  });

  it("records the payment unlinked while the contact is hidden, and links again after", async () => {
    const w = await world();
    const me = await contact(w.scope);
    const r = await repeating(w);
    await links().link(w.scope, { donationId: r.first.donationId, personId: me });
    await hide(me);
    const meanwhile = await r.pay();
    expect(await linkedTo(meanwhile)).toBeNull();
    await restore(me);
    expect(await linkedTo(await r.pay())).toBe(me);
    // The payment made while the contact was hidden waits for staff.
    expect(await linkedTo(meanwhile)).toBeNull();
  });

  it("records the payment when the contact is hidden while it arrives", async () => {
    const w = await world();
    const me = await contact(w.scope);
    const r = await repeating(w);
    await links().link(w.scope, { donationId: r.first.donationId, personId: me });
    let hidden!: () => void;
    const isHidden = new Promise<void>((resolve) => (hidden = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const hiding = direct.begin(async (tx) => {
      await tx`update app.persons set deleted_at = now(), deleted_by = ${STAFF} where id = ${me}`;
      hidden();
      await released;
    });
    await isHidden;
    const paying = r.pay();
    // Long enough for the payment to reach the contact's row and wait on it.
    await new Promise((resolve) => setTimeout(resolve, 500));
    release();
    await hiding;
    expect(await linkedTo(await paying)).toBeNull();
  });
});

describe("a contact's giving", () => {
  it("lists their linked gifts with this and last financial year, and nobody else's", async () => {
    const w = await world();
    const me = await contact(w.scope);
    const spouse = await contact(w.scope, { family: "Spouse" });
    const old = await gift(w, { personId: me, on: "2026-06-30", cents: 100 });
    const now = await gift(w, { personId: me, on: "2026-07-01", cents: 200 });
    await gift(w, { personId: spouse, cents: 400 });
    await gift(w, { cents: 800 });
    await gift(w, { personId: me, deleted: true });
    const disputed = await gift(w, { personId: me, on: "2026-08-01" });
    await online(disputed.paymentId, disputed.donationId);
    await direct`update app.payments set status = 'disputed' where id = ${disputed.paymentId}`;
    const read = await statements().readContactGiving(w.scope, me);
    expect(read).toMatchObject({ financialYear: 2027, thisYearCents: 200, lastYearCents: 100 });
    expect(read.gifts.map((g) => g.id)).toEqual([
      disputed.donationId,
      now.donationId,
      old.donationId,
    ]);
    await hide(me);
    await expect(statements().readContactGiving(w.scope, me)).rejects.toMatchObject({
      code: "contact_gone",
    });
  });
});

const may = { mayReadContacts: true };
const mayNot = { mayReadContacts: false };

describe("the yearly statement", () => {
  it("is a contact's linked gifts, from 1 July to 30 June, by hand and online", async () => {
    const w = await world();
    const me = await contact(w.scope, { email: "me@example.test" });
    const before = await gift(w, { personId: me, on: "2025-06-30", cents: 1 * 100 });
    const first = await gift(w, { personId: me, on: "2025-07-01", cents: 200 });
    const last = await gift(w, { personId: me, on: "2026-06-30", cents: 400 });
    await online(last.paymentId, last.donationId);
    await gift(w, { personId: me, on: "2026-07-01", cents: 800 });
    const statement = await statements().readStatement(w.scope, { personId: me }, 2026, may);
    expect(statement.years).toEqual([2027, 2026, 2025]);
    expect(statement.lines.map((l) => l.receiptNumber)).toEqual([first.number, last.number]);
    expect(statement.totalCents).toBe(600);
    expect(statement).toMatchObject({
      donorName: "Synthetic Adult",
      email: "me@example.test",
      madeOn: "2026-12-14",
    });
    expect(statement.text).not.toContain(`Receipt ${before.number},`);
    // The same from a gift of theirs, with no year asked: the newest.
    const viaGift = await statements().readStatement(
      w.scope,
      { donationId: first.donationId },
      null,
      may,
    );
    expect(viaGift.financialYear).toBe(2027);
    expect(viaGift.totalCents).toBe(800);
    await expect(
      statements().readStatement(w.scope, { donationId: first.donationId }, null, mayNot),
    ).rejects.toMatchObject({ code: "contact_view_required" });
    await expect(
      statements().readStatement(w.scope, { personId: me }, null, mayNot),
    ).rejects.toMatchObject({ code: "contact_view_required" });
  });

  it("puts the contact's name on one line", async () => {
    const w = await world();
    const me = await contact(w.scope, { family: "Line\r\nTwo\u2028Three\t" });
    await gift(w, { personId: me });
    const statement = await statements().readStatement(w.scope, { personId: me }, null, may);
    expect(statement.donorName).toBe("Synthetic Line Two Three");
    expect(statement.text).toContain("Synthetic Line Two Three");
  });

  it("takes off what has been refunded since, and leaves out what does not count", async () => {
    const w = await world();
    const me = await contact(w.scope);
    const part = await gift(w, { personId: me, on: "2026-01-05", cents: 5000 });
    await online(part.paymentId, part.donationId);
    await direct`update app.payments set refunded_cents = 2000 where id = ${part.paymentId}`;
    for (const status of ["disputed", "review", "pending", "failed"]) {
      const out = await gift(w, { personId: me, on: "2026-01-06" });
      await online(out.paymentId, out.donationId);
      await direct`
        update app.payments
        set status = ${status}, review_reason = ${status === "review" ? "amount_mismatch" : null}
        where id = ${out.paymentId}
      `;
    }
    await gift(w, { personId: me, on: "2026-01-07", deleted: true });
    const statement = await statements().readStatement(w.scope, { personId: me }, 2026, may);
    expect(statement.lines).toHaveLength(1);
    expect(statement.lines[0]).toMatchObject({ amountCents: 5000, refundedCents: 2000 });
    expect(statement.totalCents).toBe(3000);
    expect(statement.text).toContain("Refunded $20.00");
    const empty = await statements().readStatement(w.scope, { personId: me }, 2024, may);
    expect(empty).toMatchObject({ lines: [], totalCents: 0, years: [2026] });
  });

  it("is by address every unlinked gift of it, with each name when they differ", async () => {
    const w = await world();
    const spouse = await contact(w.scope, { family: "Spouse" });
    const a = await gift(w, { name: "Synthetic One", cents: 100 });
    await gift(w, { name: "Synthetic Two", cents: 200 });
    await gift(w, { personId: spouse, cents: 400 });
    await gift(w, { email: "else@example.test", cents: 800 });
    const statement = await statements().readStatement(
      w.scope,
      { donationId: a.donationId },
      null,
      mayNot,
    );
    expect(statement.totalCents).toBe(300);
    expect(statement.email).toBe("shared@example.test");
    expect(statement.personId).toBeNull();
    expect(statement.lines.map((l) => l.donorName).sort()).toEqual([
      "Synthetic One",
      "Synthetic Two",
    ]);
    // The contact's holds theirs alone, and no names on the lines.
    const theirs = await statements().readStatement(w.scope, { personId: spouse }, null, may);
    expect(theirs.totalCents).toBe(400);
    expect(theirs.lines[0]?.donorName).toBeNull();
  });

  it("needs a link for a gift with a name only, and the legal name", async () => {
    const w = await world();
    const bare = await gift(w, { email: null });
    await expect(
      statements().readStatement(w.scope, { donationId: bare.donationId }, null, may),
    ).rejects.toMatchObject({ code: "link_first" });
    const a = await gift(w);
    await direct`update app.giving_settings set legal_name = null
      where community_id = ${w.scope.communityId}`;
    await expect(
      statements().readStatement(w.scope, { donationId: a.donationId }, null, may),
    ).rejects.toMatchObject({ code: "legal_name_required" });
  });

  it("is gone with a hidden contact, and an erased one's gift needs a new link", async () => {
    const w = await world();
    const me = await contact(w.scope);
    const a = await gift(w, { personId: me });
    // Hidden long enough ago to be swept.
    await direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
      await tx`update app.persons set deleted_at = now() - interval '800 hours',
        deleted_by = ${STAFF} where id = ${me}`;
      await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
    });
    await expect(
      statements().readStatement(w.scope, { donationId: a.donationId }, null, may),
    ).rejects.toMatchObject({ code: "contact_gone" });
    await withAppTransaction(appSql, w.scope, (tx) => tx`select app.purge_deleted_persons(50)`);
    expect(await linkedTo(a.donationId)).toBeNull();
    await expect(
      statements().readStatement(w.scope, { donationId: a.donationId }, null, mayNot),
    ).rejects.toMatchObject({ code: "link_first" });
  });
});

describe("sending a statement", () => {
  const send = (
    scope: Scope,
    selector: { personId: string } | { donationId: string },
    sentFor: string[] = [],
    year = 2027,
  ) =>
    statements().sendStatement(scope, selector, year, {
      ...may,
      actorUserId: STAFF,
      onSent: async (_tx, ids) => {
        sentFor.push(ids.personId ?? ids.donationId!);
      },
    });

  it("emails a contact their own gifts at their address and adds to their activity", async () => {
    const w = await world();
    const me = await contact(w.scope, { email: "me@example.test" });
    const mine = await gift(w, { personId: me, cents: 100 });
    const other = await gift(w, { cents: 900 });
    const told: string[] = [];
    expect(await send(w.scope, { personId: me }, told)).toBe("sent");
    expect(mailed).toHaveLength(1);
    expect(mailed[0]?.to).toBe("me@example.test");
    expect(mailed[0]?.text).toContain(`Receipt ${mine.number}`);
    expect(mailed[0]?.text).not.toContain(other.number);
    expect(mailed[0]?.text).toContain("Total: $1.00");
    expect(told).toEqual([me]);
    expect(await activity(me)).toEqual([
      { kind: "giving_statement_sent", detail: { financialYear: 2027 }, actor_user_id: STAFF },
    ]);
  });

  it("emails the gift's address for gifts linked to nobody", async () => {
    const w = await world();
    const a = await gift(w);
    expect(await send(w.scope, { donationId: a.donationId })).toBe("sent");
    expect(mailed[0]?.to).toBe("shared@example.test");
  });

  it("records nothing when the mail service refuses", async () => {
    const w = await world();
    const me = await contact(w.scope, { email: "me@example.test" });
    await gift(w, { personId: me });
    mailRefuses = true;
    const told: string[] = [];
    expect(await send(w.scope, { personId: me }, told)).toBe("failed");
    expect(told).toEqual([]);
    expect(await activity(me)).toEqual([]);
  });

  it("refuses a contact with no address and a year with no gifts", async () => {
    const w = await world();
    const me = await contact(w.scope);
    await gift(w, { personId: me });
    await expect(send(w.scope, { personId: me })).rejects.toMatchObject({ code: "no_email" });
    await expect(send(w.scope, { personId: me }, [], 2020)).rejects.toMatchObject({
      code: "no_gifts",
    });
    expect(mailed).toEqual([]);
  });
});

/** Staff delete the contact, and the sweep erases it after 720 hours. */
async function sweep(
  scope: Scope,
  personId: string,
  meanwhile: () => Promise<void> = async () => undefined,
): Promise<void> {
  await direct.begin(async (tx) => {
    await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
    await tx`update app.persons set deleted_at = now() - interval '800 hours',
      deleted_by = ${STAFF} where id = ${personId}`;
    await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
  });
  await meanwhile();
  await withAppTransaction(appSql, scope, (tx) => tx`select app.purge_deleted_persons(50)`);
}

// Both erasing functions set the mark: the migration test runs each. Here the sweep stands for both.
describe("an erased contact's gifts and another person at the same address", () => {
  async function erased() {
    const w = await world();
    const me = await contact(w.scope);
    const other = await contact(w.scope, { family: "Second" });
    const gone = await gift(w, { personId: me, name: "Synthetic Gone", cents: 100 });
    const kept = await gift(w, { name: "Synthetic Kept", cents: 200 });
    const also = await gift(w, { name: "Synthetic Kept", cents: 400 });
    await sweep(w.scope, me);
    expect(await linkedTo(gone.donationId)).toBeNull();
    return { w, other, gone, kept, also };
  }

  const history = (scope: Scope, personId: string | null) =>
    withAppTransaction(appSql, scope, (tx) =>
      readDonorHistoryIn(tx, scope, {
        emailBidx: indexOf("shared@example.test"),
        personId,
        timeZone: "Australia/Sydney",
        now: NOW,
        limit: 50,
      }),
    );

  it("are not in the other member's history", async () => {
    const e = await erased();
    for (const personId of [e.other, null]) {
      const seen = await history(e.w.scope, personId);
      expect(seen.gifts.map((g) => g.id).sort()).toEqual(
        [e.kept.donationId, e.also.donationId].sort(),
      );
      expect(seen.currentYearCents).toBe(600);
    }
  });

  it("are not offered or taken with the other gifts of the address", async () => {
    const e = await erased();
    expect((await links().read(e.w.scope, e.kept.donationId)).sameEmail).toEqual({
      count: 1,
      names: ["Synthetic Kept"],
    });
    expect(
      await links().link(e.w.scope, {
        donationId: e.kept.donationId,
        personId: e.other,
        includeSameEmail: true,
      }),
    ).toEqual({ linked: 2, more: false });
    expect(await linkedTo(e.gone.donationId)).toBeNull();
  });

  it("are on no statement by address, and neither asked for nor sent that way", async () => {
    const e = await erased();
    const theirs = await statements().readStatement(
      e.w.scope,
      { donationId: e.kept.donationId },
      null,
      mayNot,
    );
    expect(theirs.lines.map((l) => l.receiptNumber).sort()).toEqual(
      [e.kept.number, e.also.number].sort(),
    );
    const selector = { donationId: e.gone.donationId };
    await expect(statements().readStatement(e.w.scope, selector, null, may)).rejects.toMatchObject({
      code: "link_first",
    });
    await expect(
      statements().sendStatement(e.w.scope, selector, 2027, { ...may, actorUserId: STAFF }),
    ).rejects.toMatchObject({ code: "link_first" });
    expect(mailed).toEqual([]);
  });

  it("are never listed with those of another erased donor at the address", async () => {
    const w = await world();
    const ids = [];
    for (const family of ["One", "Two"]) {
      const personId = await contact(w.scope, { family });
      const given = await gift(w, { personId, name: `Synthetic ${family}` });
      await sweep(w.scope, personId);
      ids.push(given.donationId);
    }
    for (const donationId of ids) {
      await expect(
        statements().readStatement(w.scope, { donationId }, null, may),
      ).rejects.toMatchObject({ code: "link_first" });
    }
  });

  it("can be linked again, and then show for that contact", async () => {
    const e = await erased();
    await links().link(e.w.scope, { donationId: e.gone.donationId, personId: e.other });
    expect((await history(e.w.scope, e.other)).gifts.map((g) => g.id)).toContain(e.gone.donationId);
    const theirs = await statements().readStatement(e.w.scope, { personId: e.other }, null, may);
    expect(theirs.lines.map((l) => l.receiptNumber)).toEqual([e.gone.number]);
    // The mark stays: unlinked again, it is nobody's by address.
    await links().link(e.w.scope, { donationId: e.gone.donationId, personId: null });
    expect((await history(e.w.scope, e.other)).gifts.map((g) => g.id)).not.toContain(
      e.gone.donationId,
    );
  });
});

const markOf = async (donationId: string) =>
  (
    await direct<{ donor_erased: boolean }[]>`
    select donor_erased from app.donations where id = ${donationId}
  `
  )[0]?.donor_erased;

const historyOf = (scope: Scope, personId: string) =>
  withAppTransaction(appSql, scope, (tx) =>
    readDonorHistoryIn(tx, scope, {
      emailBidx: indexOf("shared@example.test"),
      personId,
      timeZone: "Australia/Sydney",
      now: NOW,
      limit: 50,
    }),
  );

describe("the next payment of an erased contact's repeating gift", () => {
  async function paid() {
    const w = await world();
    const me = await contact(w.scope);
    const other = await contact(w.scope, { family: "Second" });
    const r = await repeating(w);
    await links().link(w.scope, { donationId: r.first.donationId, personId: me });
    await sweep(w.scope, me);
    const next = await r.pay();
    const kept = await gift(w, { name: "Synthetic Kept", cents: 200 });
    return { w, other, r, next, kept };
  }

  it("is not in another member's history", async () => {
    const p = await paid();
    expect(await markOf(p.next)).toBe(true);
    const seen = await historyOf(p.w.scope, p.other);
    expect(seen.gifts.map((g) => g.id)).toEqual([p.kept.donationId]);
  });

  it("is not offered or taken with the other gifts of the address", async () => {
    const p = await paid();
    expect((await links().read(p.w.scope, p.kept.donationId)).sameEmail.count).toBe(0);
    expect(
      await links().link(p.w.scope, {
        donationId: p.kept.donationId,
        personId: p.other,
        includeSameEmail: true,
      }),
    ).toEqual({ linked: 1, more: false });
    expect(await linkedTo(p.next)).toBeNull();
  });

  it("is on no statement of the others at the address", async () => {
    const p = await paid();
    const theirs = await statements().readStatement(
      p.w.scope,
      { donationId: p.kept.donationId },
      null,
      mayNot,
    );
    expect(theirs.lines.map((l) => l.receiptNumber)).toEqual([p.kept.number]);
  });

  it("follows a link staff make again, and keeps the mark", async () => {
    const p = await paid();
    await links().link(p.w.scope, { donationId: p.next, personId: p.other });
    const after = await p.r.pay();
    expect(await linkedTo(after)).toBe(p.other);
    expect(await markOf(after)).toBe(true);
  });

  it("is marked when it arrived while the contact was deleted but not erased", async () => {
    const w = await world();
    const me = await contact(w.scope);
    const other = await contact(w.scope, { family: "Second" });
    const r = await repeating(w);
    await links().link(w.scope, { donationId: r.first.donationId, personId: me });
    let meanwhile = "";
    await sweep(w.scope, me, async () => {
      meanwhile = await r.pay();
      expect(await linkedTo(meanwhile)).toBeNull();
    });
    expect(await markOf(meanwhile)).toBe(true);
    expect((await historyOf(w.scope, other)).gifts).toEqual([]);
    expect(await markOf(await r.pay())).toBe(true);
  });

  it("is unmarked for a donor who isn't erased", async () => {
    const w = await world();
    const me = await contact(w.scope);
    // Another repeating gift of the community is marked; it says nothing about this one.
    const gone = await repeating(w);
    await links().link(w.scope, { donationId: gone.first.donationId, personId: me });
    await sweep(w.scope, me);
    const other = await contact(w.scope, { family: "Second" });
    const r = await repeating(w);
    const next = await r.pay();
    expect(await markOf(next)).toBe(false);
    expect((await historyOf(w.scope, other)).gifts.map((g) => g.id).sort()).toEqual(
      [r.first.donationId, next].sort(),
    );
  });
});

describe("on a connection past row security", () => {
  it("links and states nothing of another community", async () => {
    const mine = await world();
    const theirs = await world();
    const me = await contact(mine.scope);
    const a = await gift(mine);
    const other = await gift(theirs);
    await expect(links(direct).read(mine.scope, other.donationId)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      links(direct).link(mine.scope, { donationId: other.donationId, personId: me }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      statements(direct).readStatement(mine.scope, { donationId: other.donationId }, null, may),
    ).rejects.toMatchObject({ code: "not_found" });
    const statement = await statements(direct).readStatement(
      mine.scope,
      { donationId: a.donationId },
      null,
      may,
    );
    expect(statement.lines).toHaveLength(1);
    expect((await links(direct).read(mine.scope, a.donationId)).sameEmail.count).toBe(0);
    expect(
      await links(direct).link(mine.scope, {
        donationId: a.donationId,
        personId: me,
        includeSameEmail: true,
      }),
    ).toEqual({ linked: 1, more: false });
    expect(await linkedTo(other.donationId)).toBeNull();
  });
});
