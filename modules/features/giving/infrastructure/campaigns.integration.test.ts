import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import type { CampaignInput } from "../domain/campaign.js";
import { GivingError } from "../domain/error.js";
import { createCampaignRepository } from "./campaigns.js";
import { readPublicCampaigns, readPublicCampaignsIn } from "./campaigns-projection.js";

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

// The injected clock: 13:00 on 14 Dec 2026 in Sydney. Each reading is a millisecond later, so two
// writes never share an updated_at.
const CLOCK = new Date("2026-12-14T02:00:00Z");
let tick = 0;
const now = () => new Date(CLOCK.getTime() + tick++);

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

async function makeScope(): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  const tag = newId().replaceAll("-", "").slice(-12);
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`gcp-o-${tag}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`gcp-c-${tag}`}, 'au')`;
  return { orgId, communityId };
}

const AUTHOR = newId();

const fields: CampaignInput = {
  title: "Roof appeal",
  description: "Help us fix the roof.",
  status: "active",
  goalCents: 100_000,
  startDate: null,
  endDate: null,
  presetAmountsCents: [2500, 5000],
  allowRecurring: false,
  showGoal: true,
  showRaised: true,
  splits: [{ name: "Tiles", description: null, iconFileId: null }],
};

const repo = () => createCampaignRepository({ sql: appSql, now });

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof GivingError) {
      return error.code;
    }
    throw error;
  }
  return "none";
}

/** A paid gift to a campaign: the payment, then the donation. */
async function giftTo(
  scope: Scope,
  campaignId: string,
  options: {
    cents: number;
    refunded?: number;
    email?: string;
    status?: string;
    deleted?: boolean;
    splits?: { name: string; cents: number }[];
  },
): Promise<string> {
  const paymentId = newId();
  const reference = `ref${newId().replaceAll("-", "")}`;
  await withAppTransaction(appSql, scope, async (tx) => {
    await tx`
      insert into app.payments
        (org_id, community_id, id, reference, purpose, purpose_id, amount_cents, provider_account_id,
         status, created_at, refunded_cents)
      values (${scope.orgId}, ${scope.communityId}, ${paymentId}, ${reference}, 'donation',
              ${campaignId}, ${options.cents}, 'acct_synthetic', ${options.status ?? "paid"},
              ${CLOCK}, ${options.refunded ?? 0})
    `;
    await tx`
      insert into app.donations
        (org_id, community_id, id, campaign_id, payment_id, frequency, splits, deleted_at, deleted_by)
      values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${campaignId}, ${paymentId}, 'once',
              ${options.splits === undefined ? null : JSON.stringify(options.splits)}::text::jsonb,
              ${options.deleted === true ? CLOCK : null}, ${options.deleted === true ? AUTHOR : null})
    `;
  });
  return paymentId;
}

describe("giving campaigns repository", () => {
  it("creates, reads, updates and lists a campaign", async () => {
    const scope = await makeScope();
    const created = await repo().create(scope, fields, { userId: AUTHOR });
    expect(created).toMatchObject({
      title: "Roof appeal",
      slug: "roof-appeal",
      status: "active",
      raisedCents: 0,
      donors: 0,
      donations: 0,
      presetAmountsCents: [2500, 5000],
    });
    const read = await repo().get(scope, created.id);
    expect(read.splits).toEqual([{ name: "Tiles", description: null, iconFileId: null }]);

    const updated = await repo().update(scope, {
      ...fields,
      title: "New roof",
      id: created.id,
      expectedUpdatedAt: created.updatedAt,
    });
    expect(updated.title).toBe("New roof");
    // The slug follows the title.
    expect(updated.slug).toBe("new-roof");

    const list = await repo().list(scope);
    expect(list.total).toBe(1);
    expect(list.campaigns.map((c) => c.title)).toEqual(["New roof"]);
  });

  it("keeps the slug when the title is unchanged, and refuses a stale version", async () => {
    const scope = await makeScope();
    const created = await repo().create(scope, fields, { userId: AUTHOR });
    const kept = await repo().update(scope, {
      ...fields,
      description: "Changed text",
      id: created.id,
      expectedUpdatedAt: created.updatedAt,
    });
    expect(kept.slug).toBe("roof-appeal");
    expect(
      await codeOf(() =>
        repo().update(scope, {
          ...fields,
          id: created.id,
          expectedUpdatedAt: created.updatedAt,
        }),
      ),
    ).toBe("stale");
  });

  it("makes the slug unique per community, and frees it on delete", async () => {
    const scope = await makeScope();
    const first = await repo().create(scope, fields, { userId: AUTHOR });
    const second = await repo().create(scope, fields, { userId: AUTHOR });
    expect([first.slug, second.slug]).toEqual(["roof-appeal", "roof-appeal-2"]);
    await repo().remove(scope, first.id);
    const third = await repo().create(scope, fields, { userId: AUTHOR });
    expect(third.slug).toBe("roof-appeal");
    // Another community may use the same slug.
    const other = await makeScope();
    expect((await repo().create(other, fields, { userId: AUTHOR })).slug).toBe("roof-appeal");
  });

  it("refuses a title that carries an address or a long number, in the database too", async () => {
    const scope = await makeScope();
    expect(
      await codeOf(() =>
        repo().create(scope, { ...fields, title: "Mail us@example.org" }, { userId: AUTHOR }),
      ),
    ).toBe("invalid_input");
    await expect(
      withAppTransaction(
        appSql,
        scope,
        (tx) => tx`
        insert into app.giving_campaigns
          (org_id, community_id, id, title, description, slug, status, author_user_id, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, 'Call 12345678', 'd', 'x', 'active', ${AUTHOR}, ${CLOCK}, ${CLOCK})
      `,
      ),
    ).rejects.toThrow();
  });

  it("totals paid gifts net of refunds, counts distinct donors, and leaves out deleted and unpaid gifts", async () => {
    const scope = await makeScope();
    const campaign = await repo().create(scope, fields, { userId: AUTHOR });
    await giftTo(scope, campaign.id, { cents: 5000 });
    await giftTo(scope, campaign.id, { cents: 3000, refunded: 1000 });
    await giftTo(scope, campaign.id, { cents: 9000, deleted: true });
    await giftTo(scope, campaign.id, { cents: 7000, status: "pending" });
    await giftTo(scope, campaign.id, { cents: 7000, status: "failed" });
    const read = await repo().get(scope, campaign.id);
    expect(read.raisedCents).toBe(7000);
    expect(read.donations).toBe(2);
    const list = await repo().list(scope);
    expect(list.campaigns[0]).toMatchObject({ raisedCents: 7000, donations: 2 });
  });

  it("counts distinct donors by the email blind index", async () => {
    const scope = await makeScope();
    const campaign = await repo().create(scope, fields, { userId: AUTHOR });
    // The blind index is a 32-byte value; two gifts from one donor share it. The sealed email is
    // an opaque stand-in here: the totals read only the index.
    const same = Buffer.alloc(32, 7);
    const other = Buffer.alloc(32, 9);
    for (const bidx of [same, same, other]) {
      const paymentId = newId();
      await withAppTransaction(appSql, scope, async (tx) => {
        await tx`
          insert into app.payments
            (org_id, community_id, id, reference, purpose, purpose_id, amount_cents, provider_account_id, status, created_at)
          values (${scope.orgId}, ${scope.communityId}, ${paymentId}, ${`ref${newId().replaceAll("-", "")}`}, 'donation', ${campaign.id}, 1000, 'acct_synthetic', 'paid', ${CLOCK})
        `;
        await tx`
          insert into app.donations
            (org_id, community_id, id, campaign_id, payment_id, frequency, donor_email, donor_email_bidx)
          values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${campaign.id}, ${paymentId}, 'once', ${Buffer.from("sealed")}, ${bidx})
        `;
      });
    }
    const read = await repo().get(scope, campaign.id);
    expect(read.donations).toBe(3);
    expect(read.donors).toBe(2);
    expect(read.raisedCents).toBe(3000);
  });

  it("computes the status and filters by it", async () => {
    const scope = await makeScope();
    const open = await repo().create(scope, { ...fields, title: "Open" }, { userId: AUTHOR });
    await repo().create(
      scope,
      { ...fields, title: "Ended", endDate: "2026-12-13" },
      { userId: AUTHOR },
    );
    await repo().create(scope, { ...fields, title: "Off", status: "inactive" }, { userId: AUTHOR });
    const done = await repo().create(
      scope,
      { ...fields, title: "Done", goalCents: 1000 },
      { userId: AUTHOR },
    );
    await giftTo(scope, done.id, { cents: 1000 });
    const byStatus = async (status: "active" | "completed" | "ended" | "inactive") =>
      (await repo().list(scope, { status })).campaigns.map((c) => c.title);
    expect(await byStatus("active")).toEqual(["Open"]);
    expect(await byStatus("ended")).toEqual(["Ended"]);
    expect(await byStatus("inactive")).toEqual(["Off"]);
    expect(await byStatus("completed")).toEqual(["Done"]);
    expect((await repo().list(scope, { status: "ended" })).total).toBe(1);
    expect(open.status).toBe("active");
  });

  it("pages 25 at a time and searches by title, escaping wildcard characters", async () => {
    const scope = await makeScope();
    for (let i = 0; i < 27; i += 1) {
      await repo().create(scope, { ...fields, title: `Appeal ${i}` }, { userId: AUTHOR });
    }
    await repo().create(scope, { ...fields, title: "100% hall" }, { userId: AUTHOR });
    const first = await repo().list(scope);
    expect(first.campaigns).toHaveLength(25);
    expect(first.total).toBe(28);
    expect((await repo().list(scope, { page: 2 })).campaigns).toHaveLength(3);
    expect((await repo().list(scope, { search: "appeal 1" })).total).toBe(11);
    expect((await repo().list(scope, { search: "%" })).campaigns.map((c) => c.title)).toEqual([
      "100% hall",
    ]);
  });

  it("deletes softly: the campaign leaves lists, its donations stay and show the campaign as deleted", async () => {
    const scope = await makeScope();
    const campaign = await repo().create(scope, fields, { userId: AUTHOR });
    await giftTo(scope, campaign.id, { cents: 5000 });
    const removed = await repo().remove(scope, campaign.id);
    expect(removed.donations).toBe(1);
    expect((await repo().list(scope)).total).toBe(0);
    expect(await codeOf(() => repo().get(scope, campaign.id))).toBe("not_found");
    const kept = await withAppTransaction(
      appSql,
      scope,
      (tx) => tx`select count(*)::int as n from app.donations where campaign_id = ${campaign.id}`,
    );
    expect(kept[0]?.n).toBe(1);
    const row = await withAppTransaction(
      appSql,
      scope,
      (tx) => tx`select deleted_at from app.giving_campaigns where id = ${campaign.id}`,
    );
    expect(row[0]?.deleted_at).not.toBeNull();
  });

  it("refuses to delete a campaign with an open recurring gift, and allows it once cancelled", async () => {
    const scope = await makeScope();
    const campaign = await repo().create(
      scope,
      { ...fields, allowRecurring: true },
      { userId: AUTHOR },
    );
    const recurringId = newId();
    await withAppTransaction(
      appSql,
      scope,
      (tx) => tx`
        insert into app.giving_recurring
          (org_id, community_id, id, campaign_id, interval, amount_cents, status)
        values (${scope.orgId}, ${scope.communityId}, ${recurringId}, ${campaign.id}, 'month', 2500, 'active')
      `,
    );
    expect(await codeOf(() => repo().remove(scope, campaign.id))).toBe(
      "campaign_has_recurring_gifts",
    );
    expect((await repo().list(scope)).total).toBe(1);
    await withAppTransaction(
      appSql,
      scope,
      (tx) => tx`
        update app.giving_recurring set status = 'cancelled', cancelled_at = ${CLOCK}
        where id = ${recurringId}
      `,
    );
    await repo().remove(scope, campaign.id);
    expect((await repo().list(scope)).total).toBe(0);
  });

  it("rolls the change back when the audit hook fails", async () => {
    const scope = await makeScope();
    await expect(
      repo().create(
        scope,
        fields,
        {
          userId: AUTHOR,
        },
        {
          onCommitting: () => Promise.reject(new Error("audit failed")),
        },
      ),
    ).rejects.toThrow("audit failed");
    expect((await repo().list(scope)).total).toBe(0);
  });

  it("is tenant isolated: another community cannot read, update, delete or list a campaign", async () => {
    const a = await makeScope();
    const b = await makeScope();
    const campaign = await repo().create(a, fields, { userId: AUTHOR });
    expect((await repo().list(b)).total).toBe(0);
    expect(await codeOf(() => repo().get(b, campaign.id))).toBe("not_found");
    expect(
      await codeOf(() =>
        repo().update(b, { ...fields, id: campaign.id, expectedUpdatedAt: campaign.updatedAt }),
      ),
    ).toBe("not_found");
    expect(await codeOf(() => repo().remove(b, campaign.id))).toBe("not_found");
    expect((await repo().get(a, campaign.id)).title).toBe("Roof appeal");
  });

  it("finds a campaign for a gift by id or slug, and says whether it takes gifts", async () => {
    const scope = await makeScope();
    const open = await repo().create(scope, fields, { userId: AUTHOR });
    const ended = await repo().create(
      scope,
      { ...fields, title: "Ended", endDate: "2026-12-13" },
      { userId: AUTHOR },
    );
    expect((await repo().findForGift(scope, open.id))?.open).toBe(true);
    expect((await repo().findForGift(scope, "roof-appeal"))?.id).toBe(open.id);
    expect((await repo().findForGift(scope, ended.id))?.open).toBe(false);
    expect(await repo().findForGift(scope, "nothing")).toBeNull();
    const other = await makeScope();
    expect(await repo().findForGift(other, open.id)).toBeNull();
  });
});

describe("giving.campaigns collection (database)", () => {
  it("returns only open campaigns, with goal and raised only when shown, and no stored status or donor data", async () => {
    const scope = await makeScope();
    const shown = await repo().create(scope, { ...fields, title: "Shown" }, { userId: AUTHOR });
    await repo().create(
      scope,
      { ...fields, title: "Hidden numbers", showGoal: false, showRaised: false },
      { userId: AUTHOR },
    );
    await repo().create(
      scope,
      { ...fields, title: "Inactive", status: "inactive" },
      { userId: AUTHOR },
    );
    const deleted = await repo().create(scope, { ...fields, title: "Deleted" }, { userId: AUTHOR });
    await repo().remove(scope, deleted.id);
    await giftTo(scope, shown.id, { cents: 4000, refunded: 1000 });
    const items = await readPublicCampaigns({ sql: appSql, now }, scope);
    // The same read inside the caller's own transaction.
    expect(
      await withAppTransaction(appSql, scope, (tx) =>
        readPublicCampaignsIn(tx, scope, { now: CLOCK }),
      ),
    ).toEqual(items);
    expect(items.map((i) => i.title)).toEqual(["Hidden numbers", "Shown"]);
    const [hidden, visible] = items;
    expect(hidden).not.toHaveProperty("goalCents");
    expect(hidden).not.toHaveProperty("raisedCents");
    expect(visible).toMatchObject({ goalCents: 100_000, raisedCents: 3000, state: "active" });
    expect(JSON.stringify(items)).not.toContain("author");
  });

  it("does not show another community's campaigns", async () => {
    const a = await makeScope();
    const b = await makeScope();
    await repo().create(a, fields, { userId: AUTHOR });
    expect(await readPublicCampaigns({ sql: appSql, now }, b)).toEqual([]);
  });
});
