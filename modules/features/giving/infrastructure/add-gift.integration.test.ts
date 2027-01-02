// Adding a cash, cheque or bank transfer gift (spec 2026-12-31-gifts-by-hand, plan task 3).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import type { ManualGiftFields } from "../domain/manual-gift.js";
import { plantManualGift } from "../public/testing.js";
import { createManualGiftsRepository, type GiftContacts } from "./add-gift.js";
import { createDonationsRepository } from "./donations.js";
import { createFinanceRepository } from "./finance.js";
import type { DonorSealer } from "./ledger.js";
import { createReceiptsRepository } from "./receipts.js";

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
const TODAY = "2026-12-14";
const STAFF = newId();

// Not real ciphertext: a "sealed" value is its text behind a mark, and the index a plain hash.
const sealer: DonorSealer = {
  seal: async (_tx, input) => Buffer.from(`sealed:${input.value}`),
  open: async (_tx, input) => Buffer.from(input.bytes).toString().slice("sealed:".length),
  index: async (_tx, input) => createHash("sha256").update(input.value).digest(),
};

/** Reads the clear name of an adult, and the address the test gave it. */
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
beforeEach(() => {
  mailed = [];
});

let clock = NOW;
beforeEach(() => {
  clock = NOW;
});

const gifts = () =>
  createManualGiftsRepository({ sql: appSql, now: () => clock, sealer, contacts });

const receipts = () =>
  createReceiptsRepository({
    sql: appSql,
    now: () => clock,
    sealer,
    mail: {
      send: async (message) => {
        mailed.push(message);
      },
    },
    defaultWording: async () => null,
  });

/** No provider: nothing about a gift added by hand may need one. */
const donations = () =>
  createDonationsRepository({
    sql: appSql,
    now: () => clock,
    sealer,
    provider: {
      refund: async () => {
        throw new Error("no provider");
      },
      getPayment: async () => {
        throw new Error("no provider");
      },
      cancelRecurring: async () => {
        throw new Error("no provider");
      },
    } as never,
    receipts: receipts(),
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

/** A community that has filled in its legal name and never connected Stripe, with a campaign. */
async function world(options: { legalName?: string | null } = {}) {
  const scope = await makeCommunity();
  const legalName = options.legalName === undefined ? "Synthetic Parish" : options.legalName;
  if (legalName !== null) {
    await direct`
      insert into app.giving_settings (org_id, community_id, legal_name)
      values (${scope.orgId}, ${scope.communityId}, ${legalName})
    `;
  }
  return { scope, campaignId: await plantCampaign(scope) };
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

const fields = (campaignId: string, over: Partial<ManualGiftFields> = {}): ManualGiftFields => ({
  id: newId(),
  campaignId,
  amountCents: 5000,
  method: "cheque",
  receivedOn: TODAY,
  donor: { kind: "other", name: "Synthetic Donor", email: "donor@example.test" },
  anonymous: false,
  note: null,
  emailReceipt: true,
  confirmDuplicate: false,
  ...over,
});

const add = (scope: Scope, input: ManualGiftFields) => gifts().add(scope, input, STAFF);

const rows = (scope: Scope) =>
  direct<
    {
      id: string;
      method: string;
      person_id: string | null;
      note: Buffer | null;
      entered_by: string;
      created_at: string;
      settled_at: string;
      provider: string;
      provider_account_id: string | null;
    }[]
  >`
    select d.id, d.method, d.person_id, d.note, d.entered_by, p.created_at, p.settled_at,
           p.provider, p.provider_account_id
    from app.donations d
    join app.payments p on p.org_id = d.org_id and p.id = d.payment_id
    where d.community_id = ${scope.communityId}
    order by p.created_at, d.id
  `;

const numbers = async (scope: Scope) =>
  (
    await direct<{ number: string }[]>`
      select number from app.giving_receipts where community_id = ${scope.communityId}
      order by number
    `
  ).map((r) => r.number);

describe("adding a gift by hand", () => {
  it("writes a paid gift with no provider, before Stripe and with no settings row", async () => {
    const w = await world({ legalName: null });
    const made = await add(w.scope, fields(w.campaignId, { note: "Envelope 12" }));
    expect(made).toMatchObject({
      repeated: false,
      legalNameMissing: true,
      receipt: { number: "R-1", status: "held" },
    });
    expect(await rows(w.scope)).toEqual([
      {
        id: made.donationId,
        method: "cheque",
        person_id: null,
        note: Buffer.from("sealed:Envelope 12"),
        entered_by: STAFF,
        created_at: expect.anything(),
        settled_at: expect.anything(),
        provider: "manual",
        provider_account_id: null,
      },
    ]);
    expect(new Date((await rows(w.scope))[0]!.created_at)).toEqual(NOW);
    expect(new Date((await rows(w.scope))[0]!.settled_at)).toEqual(NOW);
    const view = await donations().get(w.scope, made.donationId);
    expect(view).toMatchObject({
      note: "Envelope 12",
      donorName: "Synthetic Donor",
      donorEmail: "donor@example.test",
      amountCents: 5000,
      status: "paid",
    });
    expect((await donations().list(w.scope, { email: "donor@example.test" })).total).toBe(1);
    expect(JSON.stringify((await donations().list(w.scope)).donations)).not.toContain("Envelope");
  });

  it.each([
    // Daylight saving ends in Sydney on 5 April and starts on 4 October 2026.
    ["2026-04-04", "2026-04-04T01:00:00.000Z"],
    ["2026-04-05", "2026-04-05T02:00:00.000Z"],
    ["2026-10-04", "2026-10-04T01:00:00.000Z"],
    ["2026-06-30", "2026-06-30T02:00:00.000Z"],
    ["2026-01-01", "2026-01-01T01:00:00.000Z"],
    ["2025-12-31", "2025-12-31T01:00:00.000Z"],
  ])("dates a gift received on %s at noon of that day in Sydney", async (receivedOn, at) => {
    const w = await world();
    await add(w.scope, fields(w.campaignId, { receivedOn }));
    const [row] = await rows(w.scope);
    expect(new Date(row!.created_at).toISOString()).toBe(at);
    expect(new Date(row!.settled_at).toISOString()).toBe(at);
  });

  it("judges today in Sydney, and counts a gift of this morning in this week", async () => {
    const w = await world();
    // 09:00 on Monday 14 December in Sydney, which is still Sunday in UTC.
    clock = new Date("2026-12-13T22:00:00Z");
    await add(w.scope, fields(w.campaignId));
    await expect(
      add(w.scope, fields(w.campaignId, { receivedOn: "2026-12-15" })),
    ).rejects.toMatchObject({ code: "date_out_of_range" });
    expect(
      await createFinanceRepository({ sql: appSql, sealer }).week(
        w.scope,
        new Date(clock.getTime() + 1000),
        "Australia/Sydney",
      ),
    ).toEqual({ thisWeekCents: 5000, lastWeekCents: 0 });
  });

  it("takes an ended campaign, and refuses a deleted or another community's", async () => {
    const w = await world();
    const other = await world();
    const ended = await plantCampaign(w.scope, { endDate: "2025-01-01" });
    await expect(add(w.scope, fields(ended))).resolves.toMatchObject({ repeated: false });
    await direct`update app.giving_campaigns set deleted_at = now() where id = ${w.campaignId}`;
    for (const campaignId of [w.campaignId, other.campaignId, newId()]) {
      await expect(add(w.scope, fields(campaignId))).rejects.toMatchObject({
        code: "campaign_gone",
      });
    }
  });

  it("copies the contact's name and email onto the gift and links it", async () => {
    const w = await world();
    const personId = await contact(w.scope, { email: "Adult@Example.test" });
    const made = await add(w.scope, fields(w.campaignId, { donor: { kind: "contact", personId } }));
    expect(made.receipt?.status).toBe("pending");
    expect((await rows(w.scope))[0]?.person_id).toBe(personId);
    expect(await donations().get(w.scope, made.donationId)).toMatchObject({
      donorName: "Synthetic Adult",
      donorEmail: "adult@example.test",
    });
    expect((await donations().list(w.scope, { email: "adult@example.test" })).total).toBe(1);
  });

  it("puts a contact's name on one line, without refusing the gift", async () => {
    const w = await world();
    const personId = await contact(w.scope, {
      email: "adult@example.test",
      family: "Line\r\nTwo\u2028Three\t",
    });
    const made = await add(w.scope, fields(w.campaignId, { donor: { kind: "contact", personId } }));
    expect((await donations().get(w.scope, made.donationId)).donor).toBe(
      "Synthetic Line Two Three",
    );
    await receipts().sendPending(w.scope);
    expect(mailed[0]?.text).toContain("Dear Synthetic Line Two Three,");
  });

  it("refuses a child, a hidden contact and another community's, and writes nothing", async () => {
    const w = await world();
    const other = await world();
    for (const personId of [
      await contact(w.scope, { child: true }),
      await contact(w.scope, { hidden: true }),
      await contact(other.scope),
    ]) {
      await expect(
        add(w.scope, fields(w.campaignId, { donor: { kind: "contact", personId } })),
      ).rejects.toMatchObject({ code: "contact_gone" });
    }
    expect(await rows(w.scope)).toEqual([]);
    expect(await numbers(w.scope)).toEqual([]);
  });

  it("gives a gift with no name no receipt", async () => {
    const w = await world();
    const made = await add(w.scope, fields(w.campaignId, { donor: { kind: "none" } }));
    expect(made).toMatchObject({ receipt: null, legalNameMissing: false });
    expect(await numbers(w.scope)).toEqual([]);
    expect((await donations().get(w.scope, made.donationId)).receiptStatus).toBe("none");
  });

  it.each([
    ["the box is not ticked", { emailReceipt: false }],
    ["there is no email", { donor: { kind: "other" as const, name: "Synthetic", email: null } }],
  ])("holds the receipt when %s", async (_label, over) => {
    const w = await world();
    const made = await add(w.scope, fields(w.campaignId, over));
    expect(made.receipt?.status).toBe("held");
    expect(await receipts().sendPending(w.scope)).toEqual([]);
    expect(mailed).toEqual([]);
  });

  it("numbers in one series, with no gap when the saving fails", async () => {
    const w = await world();
    await add(w.scope, fields(w.campaignId));
    await expect(
      gifts().add(w.scope, fields(w.campaignId, { amountCents: 100 }), STAFF, {
        onCommitting: async () => {
          throw new Error("audit failed");
        },
      }),
    ).rejects.toThrow("audit failed");
    await add(w.scope, fields(w.campaignId, { amountCents: 200 }));
    expect(await numbers(w.scope)).toEqual(["R-1", "R-2"]);
    expect(await rows(w.scope)).toHaveLength(2);
  });

  it("gives two gifts added at once consecutive numbers", async () => {
    const w = await world();
    await Promise.all([
      add(w.scope, fields(w.campaignId, { amountCents: 100 })),
      add(w.scope, fields(w.campaignId, { amountCents: 200 })),
    ]);
    expect(await numbers(w.scope)).toEqual(["R-1", "R-2"]);
  });

  it("calls the commit hook with ids, once for one gift", async () => {
    const w = await world();
    const input = fields(w.campaignId);
    const told: unknown[] = [];
    const hooks = {
      onCommitting: async (_tx: unknown, done: unknown) => {
        told.push(done);
      },
    };
    const made = await gifts().add(w.scope, input, STAFF, hooks);
    await gifts().add(w.scope, input, STAFF, hooks);
    expect(told).toEqual([{ donationId: made.donationId, paymentId: made.paymentId }]);
  });
});

describe("the form's key", () => {
  it("records one gift for a retry, also two at once", async () => {
    const w = await world();
    const input = fields(w.campaignId, { note: "Envelope 3" });
    const both = await Promise.all([add(w.scope, input), add(w.scope, input)]);
    const again = await add(w.scope, input);
    expect(both.map((g) => g.repeated).sort()).toEqual([false, true]);
    expect(again).toMatchObject({
      repeated: true,
      donationId: input.id,
      paymentId: both[0].paymentId,
      receipt: { number: "R-1", status: "pending" },
    });
    expect(await rows(w.scope)).toHaveLength(1);
    expect(await numbers(w.scope)).toEqual(["R-1"]);
  });

  it("refuses the same key with other contents", async () => {
    const w = await world();
    const otherCampaign = await plantCampaign(w.scope);
    const input = fields(w.campaignId);
    await add(w.scope, input);
    const changes: Partial<ManualGiftFields>[] = [
      { amountCents: 5001 },
      { method: "cash" },
      { campaignId: otherCampaign },
      { receivedOn: "2026-12-13" },
      { anonymous: true },
      { note: "Envelope 9" },
      { donor: { kind: "none" } },
      { donor: { kind: "other", name: "Somebody Else", email: "donor@example.test" } },
      { donor: { kind: "other", name: "Synthetic Donor", email: null } },
      { donor: { kind: "contact", personId: await contact(w.scope) } },
    ];
    for (const change of changes) {
      await expect(add(w.scope, { ...input, ...change })).rejects.toMatchObject({
        code: "id_conflict",
      });
    }
    expect(await rows(w.scope)).toHaveLength(1);
  });

  it("refuses a key another community of the organisation has used", async () => {
    const w = await world();
    const second = await makeCommunity(w.scope.orgId);
    const campaignId = await plantCampaign(second);
    const input = fields(w.campaignId);
    await add(w.scope, input);
    await expect(add(second, { ...input, campaignId })).rejects.toMatchObject({
      code: "id_conflict",
    });
    expect(await rows(second)).toEqual([]);
  });
});

describe("a gift that looks like one already there", () => {
  const again = (campaignId: string, over: Partial<ManualGiftFields>) =>
    fields(campaignId, { amountCents: 5000, ...over });

  it("is asked about before it is written, and added when confirmed", async () => {
    const w = await world();
    await add(w.scope, again(w.campaignId, {}));
    // The same address under another name, and another campaign and method.
    const second = again(w.campaignId, {
      method: "cash",
      donor: { kind: "other", name: "S Donor", email: "donor@example.test" },
    });
    await expect(add(w.scope, second)).rejects.toMatchObject({ code: "likely_duplicate" });
    expect(await rows(w.scope)).toHaveLength(1);
    await add(w.scope, { ...second, confirmDuplicate: true });
    expect(await rows(w.scope)).toHaveLength(2);
  });

  it("is not another amount, day or donor, and not a gift with no name", async () => {
    const w = await world();
    await add(w.scope, again(w.campaignId, {}));
    await add(w.scope, again(w.campaignId, { amountCents: 5001 }));
    await add(w.scope, again(w.campaignId, { receivedOn: "2026-12-13" }));
    await add(
      w.scope,
      again(w.campaignId, {
        donor: { kind: "other", name: "Synthetic Donor", email: "else@example.test" },
      }),
    );
    // A name with no address does not match a gift that has one.
    await add(
      w.scope,
      again(w.campaignId, { donor: { kind: "other", name: "Synthetic Donor", email: null } }),
    );
    await add(w.scope, again(w.campaignId, { donor: { kind: "none" } }));
    await add(w.scope, again(w.campaignId, { donor: { kind: "none" } }));
    expect(await rows(w.scope)).toHaveLength(7);
  });

  it("matches a name when neither has an address, and a contact by the link", async () => {
    const w = await world();
    await add(
      w.scope,
      again(w.campaignId, { donor: { kind: "other", name: "Synthetic  adult", email: null } }),
    );
    const personId = await contact(w.scope);
    const byContact = again(w.campaignId, { donor: { kind: "contact", personId } });
    await expect(add(w.scope, byContact)).rejects.toMatchObject({ code: "likely_duplicate" });
    await add(w.scope, { ...byContact, confirmDuplicate: true });
    // Renamed since: the link still says it is the same donor.
    await direct`update app.persons set family_name = 'Changed' where id = ${personId}`;
    await expect(
      add(w.scope, again(w.campaignId, { donor: { kind: "contact", personId } })),
    ).rejects.toMatchObject({ code: "likely_duplicate" });
  });

  it("matches an online gift, and not a deleted one or an unfinished one", async () => {
    const w = await world();
    const index = createHash("sha256").update("donor@example.test").digest();
    const planted = await plantManualGift(direct, w.scope, {
      campaignId: w.campaignId,
      at: "2026-12-14T00:00:00.000Z",
      donorEmail: Buffer.from("sealed:donor@example.test"),
      emailBidx: index,
    });
    await direct`
      update app.payments set provider = 'givingjar', provider_account_id = 'acct_synthetic'
      where id = ${planted.paymentId}
    `;
    await expect(add(w.scope, again(w.campaignId, {}))).rejects.toMatchObject({
      code: "likely_duplicate",
    });
    await direct`update app.payments set status = 'pending' where id = ${planted.paymentId}`;
    await add(w.scope, again(w.campaignId, {}));
    await direct`update app.donations set deleted_at = now(), deleted_by = ${STAFF}
      where community_id = ${w.scope.communityId}`;
    await expect(add(w.scope, again(w.campaignId, {}))).resolves.toMatchObject({
      repeated: false,
    });
  });
});

describe("the limit of a day", () => {
  it("takes 300 gifts in a day, two at once included, and more the next day", async () => {
    const w = await world();
    for (let i = 0; i < 299; i += 1) {
      await plantManualGift(direct, w.scope, {
        campaignId: w.campaignId,
        at: "2026-01-02T00:00:00.000Z",
        // Deleted ones count too.
        deleted: i < 2,
      });
    }
    await direct`update app.donations set entered_at = ${NOW.toISOString()}::timestamptz
      where community_id = ${w.scope.communityId}`;
    const outcome = await Promise.allSettled([
      add(w.scope, fields(w.campaignId, { amountCents: 100 })),
      add(w.scope, fields(w.campaignId, { amountCents: 200 })),
    ]);
    expect(outcome.map((o) => o.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(outcome.find((o) => o.status === "rejected")).toMatchObject({
      reason: { code: "daily_limit" },
    });
    // 00:30 on the next day in Sydney.
    clock = new Date("2026-12-14T13:30:00Z");
    await expect(add(w.scope, fields(w.campaignId, { amountCents: 300 }))).resolves.toMatchObject({
      repeated: false,
    });
  });
});

describe("a receipt of a gift added by hand", () => {
  it("is emailed with how it was paid, and its date is the day it was received", async () => {
    const w = await world();
    const made = await add(w.scope, fields(w.campaignId, { receivedOn: "2026-06-30" }));
    expect(await receipts().resend(w.scope, made.paymentId)).toBe("sent");
    expect(mailed).toHaveLength(1);
    expect(mailed[0]?.to).toBe("donor@example.test");
    expect(mailed[0]?.text).toContain("Date: 30 June 2026");
    expect(mailed[0]?.text).toContain("Paid by: Cheque");
  });

  it("can be sent later when it was held", async () => {
    const w = await world();
    const made = await add(w.scope, fields(w.campaignId, { emailReceipt: false }));
    expect(await donations().resendReceipt(w.scope, made.donationId)).toBe("sent");
    expect(mailed).toHaveLength(1);
  });

  it("is neither emailed nor printed without the legal name", async () => {
    const w = await world({ legalName: null });
    const made = await add(w.scope, fields(w.campaignId));
    await expect(donations().resendReceipt(w.scope, made.donationId)).rejects.toMatchObject({
      code: "legal_name_required",
    });
    expect(await receipts().resend(w.scope, made.paymentId)).toBe("skipped");
    await expect(receipts().print(w.scope, made.donationId)).rejects.toMatchObject({
      code: "legal_name_required",
    });
    // Even a receipt left pending stays unsent and is held.
    await direct`update app.giving_receipts set status = 'pending'
      where community_id = ${w.scope.communityId}`;
    expect(await receipts().sendPending(w.scope)).toEqual(["skipped"]);
    expect(
      await direct`select status from app.giving_receipts
        where community_id = ${w.scope.communityId}`,
    ).toEqual([{ status: "held" }]);
    expect(mailed).toEqual([]);
    await direct`update app.giving_settings set legal_name = 'Synthetic Parish'
      where community_id = ${w.scope.communityId}`;
    expect(await donations().resendReceipt(w.scope, made.donationId)).toBe("sent");
  });

  it("is not emailed for a gift deleted before it went", async () => {
    const w = await world();
    const made = await add(w.scope, fields(w.campaignId));
    await donations().remove(w.scope, [made.donationId], STAFF, {}, { includePaid: true });
    expect(await receipts().sendPending(w.scope)).toEqual([]);
    expect(mailed).toEqual([]);
  });

  it("prints as the words of the email, with no address needed", async () => {
    const w = await world();
    const made = await add(
      w.scope,
      fields(w.campaignId, {
        donor: { kind: "other", name: "Synthetic Donor", email: null },
        anonymous: true,
      }),
    );
    const printed = await receipts().print(w.scope, made.donationId);
    expect(printed.number).toBe("R-1");
    expect(printed.text).toContain("Dear Synthetic Donor,");
    expect(printed.text).toContain("Paid by: Cheque");
    expect(printed.text).toContain("Received by: Synthetic Parish");
    expect(mailed).toEqual([]);
    expect(await numbers(w.scope)).toEqual(["R-1"]);
  });

  it("prints an online receipt too, without a way of paying, and only with the legal name", async () => {
    const w = await world();
    const planted = await plantManualGift(direct, w.scope, {
      campaignId: w.campaignId,
      at: "2026-12-14T00:00:00.000Z",
      receipt: { number: "R9", status: "sent" },
    });
    await direct`
      update app.payments set provider = 'givingjar', provider_account_id = 'acct_synthetic'
      where id = ${planted.paymentId}
    `;
    await direct`update app.donations set method = 'card' where id = ${planted.donationId}`;
    const told: unknown[] = [];
    const printed = await receipts().print(w.scope, planted.donationId, {
      onPrinting: async (_tx, ids) => {
        told.push(ids);
      },
    });
    expect(printed.text).toContain("Receipt R9");
    expect(printed.text).not.toContain("Paid by");
    expect(told).toEqual([{ donationId: planted.donationId, paymentId: planted.paymentId }]);
    await direct`update app.giving_settings set legal_name = null
      where community_id = ${w.scope.communityId}`;
    await expect(receipts().print(w.scope, planted.donationId)).rejects.toMatchObject({
      code: "legal_name_required",
    });
  });

  it("has nothing to print for a gift with no receipt, a deleted gift or another community's", async () => {
    const w = await world();
    const other = await world();
    const bare = await add(w.scope, fields(w.campaignId, { donor: { kind: "none" } }));
    await expect(receipts().print(w.scope, bare.donationId)).rejects.toMatchObject({
      code: "no_receipt",
    });
    const made = await add(w.scope, fields(w.campaignId, { amountCents: 100 }));
    await expect(receipts().print(other.scope, made.donationId)).rejects.toMatchObject({
      code: "not_found",
    });
    await donations().remove(w.scope, [made.donationId], STAFF, {}, { includePaid: true });
    await expect(receipts().print(w.scope, made.donationId)).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

// The rows are kept apart twice: by row security, and by each query naming its community.
describe("on a connection past row security", () => {
  it("never reads another community's gifts, campaigns, receipts or day", async () => {
    const mine = await world();
    const theirs = await world();
    const index = createHash("sha256").update("donor@example.test").digest();
    const planted = await plantManualGift(direct, theirs.scope, {
      campaignId: theirs.campaignId,
      at: "2026-12-14T01:00:00.000Z",
      donorEmail: Buffer.from("sealed:donor@example.test"),
      emailBidx: index,
      receipt: { number: "R9", status: "held" },
    });
    for (let i = 1; i < 300; i += 1) {
      await plantManualGift(direct, theirs.scope, {
        campaignId: theirs.campaignId,
        at: "2026-01-02T00:00:00.000Z",
      });
    }
    await direct`update app.donations set entered_at = ${NOW.toISOString()}::timestamptz
      where community_id = ${theirs.scope.communityId}`;

    const past = createManualGiftsRepository({ sql: direct, now: () => clock, sealer, contacts });
    await expect(past.add(mine.scope, fields(theirs.campaignId), STAFF)).rejects.toMatchObject({
      code: "campaign_gone",
    });
    await expect(past.add(mine.scope, fields(mine.campaignId), STAFF)).resolves.toMatchObject({
      repeated: false,
    });
    await expect(
      createReceiptsRepository({
        sql: direct,
        now: () => clock,
        sealer,
        mail: { send: async () => {} },
        defaultWording: async () => null,
      }).print(mine.scope, planted.donationId),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      past.add(mine.scope, fields(mine.campaignId, { id: planted.donationId }), STAFF),
    ).rejects.toThrow();
  });
});
