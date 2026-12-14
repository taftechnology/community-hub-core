import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

const APP_TABLES = [
  "giving_campaigns",
  "payments",
  "payment_refunds",
  "payment_events",
  "donations",
  "giving_recurring",
  "giving_receipts",
  "giving_settings",
] as const;

const PLATFORM_TABLES = ["giving_accounts", "giving_receipt_default"] as const;

type Direct = ReturnType<typeof createPlaintextDirectSql>;
type AppSql = ReturnType<typeof createPlaintextAppSql>;

let direct: Direct;
let appSql: AppSql;

beforeAll(async () => {
  const runtime = loadRuntime();
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  appSql = createPlaintextAppSql(roleUrl(runtime, "app"));
});

afterAll(async () => {
  await appSql.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

type Scope = { orgId: string; communityId: string };

async function makeScope(): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  const tag = newId().replaceAll("-", "").slice(0, 12);
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`giv-o-${tag}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`giv-c-${tag}`}, 'au')`;
  return { orgId, communityId };
}

async function seedGift(
  scope: Scope,
): Promise<{ campaignId: string; paymentId: string; donationId: string }> {
  const campaignId = newId();
  const paymentId = newId();
  const donationId = newId();
  await withAppTransaction(appSql, scope, async (tx) => {
    await tx`
      insert into app.giving_campaigns
        (org_id, community_id, id, title, description, slug, status, author_user_id, created_at, updated_at)
      values
        (${scope.orgId}, ${scope.communityId}, ${campaignId}, 'Roof fund', 'Mend the roof', 'roof-fund',
         'active', ${newId()}, now(), now())
    `;
    await tx`
      insert into app.payments
        (org_id, community_id, id, reference, purpose, purpose_id, amount_cents, provider_account_id,
         status, created_at)
      values
        (${scope.orgId}, ${scope.communityId}, ${paymentId}, ${`ref_${newId().replaceAll("-", "")}`},
         'donation', ${donationId}, 5000, 'acct_synthetic1', 'pending', now())
    `;
    await tx`
      insert into app.donations
        (org_id, community_id, id, campaign_id, payment_id, frequency, anonymous)
      values
        (${scope.orgId}, ${scope.communityId}, ${donationId}, ${campaignId}, ${paymentId}, 'once', false)
    `;
  });
  return { campaignId, paymentId, donationId };
}

describe("giving app tables", () => {
  it("has RLS and FORCE RLS on every table", async () => {
    const rows = await direct<
      { relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]
    >`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app' and c.relname in ${direct([...APP_TABLES])}
      order by c.relname
    `;
    expect(rows.map((row) => row.relname).sort()).toEqual([...APP_TABLES].sort());
    for (const row of rows) {
      expect(row, row.relname).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
    }
  });

  it("has an org_id and community_id column on every table", async () => {
    const rows = await direct<{ table_name: string; n: number }[]>`
      select table_name, count(*)::int as n
      from information_schema.columns
      where table_schema = 'app' and table_name in ${direct([...APP_TABLES])}
        and column_name in ('org_id', 'community_id')
      group by table_name
    `;
    expect(rows).toHaveLength(APP_TABLES.length);
    for (const row of rows) {
      expect(row.n, row.table_name).toBe(2);
    }
  });

  it("keeps a second organisation and a second community from reading or writing a gift", async () => {
    const first = await makeScope();
    const other = await makeScope();
    const sameOrgOtherCommunity: Scope = { orgId: first.orgId, communityId: newId() };
    await direct`insert into platform.communities (id, organisation_id, slug, region) values (${sameOrgOtherCommunity.communityId}, ${first.orgId}, ${`giv-x-${newId().replaceAll("-", "").slice(0, 12)}`}, 'au')`;
    const { paymentId, donationId, campaignId } = await seedGift(first);

    for (const scope of [other, sameOrgOtherCommunity]) {
      await withAppTransaction(appSql, scope, async (tx) => {
        expect(await tx`select 1 from app.giving_campaigns`).toHaveLength(0);
        expect(await tx`select 1 from app.payments`).toHaveLength(0);
        const donations = await tx`select id from app.donations`;
        expect(donations).toHaveLength(0);
        const updated =
          await tx`update app.payments set status = 'paid' where id = ${paymentId} returning id`;
        expect(updated).toHaveLength(0);
      });
      // A row for another tenant is refused outright by the policy's check.
      await expect(
        withAppTransaction(appSql, scope, async (tx) => {
          await tx`
            insert into app.donations (org_id, community_id, id, campaign_id, payment_id, frequency)
            values (${first.orgId}, ${first.communityId}, ${newId()}, ${campaignId}, ${paymentId}, 'once')
          `;
        }),
      ).rejects.toMatchObject({ code: "42501" });
    }

    await withAppTransaction(appSql, first, async (tx) => {
      const rows = await tx<{ id: string }[]>`select id from app.donations`;
      expect(rows.map((row) => row.id)).toEqual([donationId]);
    });
  });

  it("refuses a donation that names another community's payment", async () => {
    const one = await makeScope();
    const two = await makeScope();
    const giftOne = await seedGift(one);
    const giftTwo = await seedGift(two);
    await expect(
      withAppTransaction(appSql, two, async (tx) => {
        await tx`
          insert into app.donations (org_id, community_id, id, campaign_id, payment_id, frequency)
          values (${two.orgId}, ${two.communityId}, ${newId()}, ${giftTwo.campaignId}, ${giftOne.paymentId}, 'once')
        `;
      }),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("never lets the app role delete a payment, a refund, an event, a donation or a receipt", async () => {
    for (const table of [
      "payments",
      "payment_refunds",
      "payment_events",
      "donations",
      "giving_receipts",
    ]) {
      const [row] = await direct<{ granted: boolean }[]>`
        select has_table_privilege('app', ${`app.${table}`}, 'DELETE') as granted
      `;
      expect(row?.granted, table).toBe(false);
    }
    const [update] = await direct<{ granted: boolean }[]>`
      select has_table_privilege('app', 'app.payment_events', 'UPDATE') as granted
    `;
    expect(update?.granted).toBe(false);
    const [insert] = await direct<{ granted: boolean }[]>`
      select has_table_privilege('app', 'app.payment_events', 'INSERT') as granted
    `;
    expect(insert?.granted).toBe(true);
  });

  it("refuses a second PaymentIntent row for one payment intent and a second event id", async () => {
    const scope = await makeScope();
    const gift = await seedGift(scope);
    await withAppTransaction(appSql, scope, async (tx) => {
      await tx`update app.payments set payment_intent_id = 'pi_synthetic1' where id = ${gift.paymentId}`;
    });
    await expect(
      withAppTransaction(appSql, scope, async (tx) => {
        await tx`
          insert into app.payments
            (org_id, community_id, id, reference, purpose, purpose_id, amount_cents, provider_account_id,
             status, created_at, payment_intent_id)
          values
            (${scope.orgId}, ${scope.communityId}, ${newId()}, ${`ref_${newId().replaceAll("-", "")}`},
             'donation', ${newId()}, 5000, 'acct_synthetic1', 'pending', now(), 'pi_synthetic1')
        `;
      }),
    ).rejects.toMatchObject({ code: "23505", constraint_name: "payments_payment_intent_unique" });

    await withAppTransaction(appSql, scope, async (tx) => {
      await tx`
        insert into app.payment_events (org_id, community_id, payment_id, provider_event_id, type, received_at)
        values (${scope.orgId}, ${scope.communityId}, ${gift.paymentId}, 'evt_synthetic1', 'charge.refunded', now())
      `;
    });
    await expect(
      withAppTransaction(appSql, scope, async (tx) => {
        await tx`
          insert into app.payment_events (org_id, community_id, provider_event_id, type, received_at)
          values (${scope.orgId}, ${scope.communityId}, 'evt_synthetic1', 'charge.refunded', now())
        `;
      }),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("refuses a campaign title that could carry personal data, and a DGR receipt with no ABN", async () => {
    const scope = await makeScope();
    for (const title of ["Write to a@b.example", "See https://x.example", "Call 0412345678"]) {
      await expect(
        withAppTransaction(appSql, scope, async (tx) => {
          await tx`
            insert into app.giving_campaigns
              (org_id, community_id, id, title, description, slug, status, author_user_id, created_at, updated_at)
            values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${title}, 'd', ${`s-${newId().slice(0, 8)}`},
                    'active', ${newId()}, now(), now())
          `;
        }),
      ).rejects.toMatchObject({
        code: "23514",
        constraint_name: "giving_campaigns_title_no_personal_data",
      });
    }
    await expect(
      withAppTransaction(appSql, scope, async (tx) => {
        await tx`
          insert into app.giving_settings (org_id, community_id, is_dgr)
          values (${scope.orgId}, ${scope.communityId}, true)
        `;
      }),
    ).rejects.toMatchObject({ code: "23514", constraint_name: "giving_settings_dgr_needs_abn" });
  });
});

describe("giving rate limits", () => {
  it("are visible only inside their own community, and refuse a short hash and a zero count", async () => {
    const first = await makeScope();
    const other = await makeScope();
    const hash = Buffer.alloc(32, 7);
    await withAppTransaction(appSql, first, async (tx) => {
      await tx`
        insert into app.giving_rate_limits (org_id, community_id, key_hash, window_start, count)
        values (${first.orgId}, ${first.communityId}, ${hash}, date_trunc('minute', now()), 1)
      `;
    });
    const seen = await withAppTransaction(
      appSql,
      other,
      (tx) => tx<{ n: number }[]>`select count(*)::int as n from app.giving_rate_limits`,
    );
    expect(seen[0]?.n).toBe(0);
    await expect(
      withAppTransaction(
        appSql,
        first,
        (tx) =>
          tx`insert into app.giving_rate_limits (org_id, community_id, key_hash, window_start, count)
           values (${first.orgId}, ${first.communityId}, ${Buffer.alloc(4)}, now(), 1)`,
      ),
    ).rejects.toThrow();
    await expect(
      withAppTransaction(
        appSql,
        first,
        (tx) =>
          tx`insert into app.giving_rate_limits (org_id, community_id, key_hash, window_start, count)
           values (${first.orgId}, ${first.communityId}, ${hash}, now() + interval '1 hour', 0)`,
      ),
    ).rejects.toThrow();
  });
});

describe("giving platform tables", () => {
  it("are visible to the platform role and to no other role", async () => {
    for (const table of PLATFORM_TABLES) {
      for (const kind of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
        const [appRow] = await direct<{ granted: boolean }[]>`
          select has_table_privilege('app', ${`platform.${table}`}, ${kind}) as granted
        `;
        expect(appRow?.granted, `app ${kind} ${table}`).toBe(false);
        const [identityRow] = await direct<{ granted: boolean }[]>`
          select has_table_privilege('identity', ${`platform.${table}`}, ${kind}) as granted
        `;
        expect(identityRow?.granted, `identity ${kind} ${table}`).toBe(false);
      }
      for (const kind of ["SELECT", "INSERT", "UPDATE"]) {
        const [platformRow] = await direct<{ granted: boolean }[]>`
          select has_table_privilege('platform', ${`platform.${table}`}, ${kind}) as granted
        `;
        expect(platformRow?.granted, `platform ${kind} ${table}`).toBe(true);
      }
    }
    const [mapping] = await direct<{ granted: boolean }[]>`
      select has_table_privilege('platform', 'platform.giving_accounts', 'DELETE') as granted
    `;
    expect(mapping?.granted).toBe(false);
  });

  it("have no org_id column and no row level security", async () => {
    const columns = await direct<{ table_name: string; column_name: string }[]>`
      select table_name, column_name from information_schema.columns
      where table_schema = 'platform' and table_name in ${direct([...PLATFORM_TABLES])}
    `;
    expect(columns.length).toBeGreaterThan(0);
    expect(columns.filter((column) => column.column_name === "org_id")).toEqual([]);
    const rls = await direct<{ relname: string; relrowsecurity: boolean }[]>`
      select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'platform' and c.relname in ${direct([...PLATFORM_TABLES])}
    `;
    for (const row of rls) {
      expect(row.relrowsecurity, row.relname).toBe(false);
    }
  });
});
