import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";
import { setPlanBilling, upsertPlan } from "@community-hub/entitlements";
import type { Sql, TransactionSql } from "postgres";

import { readAccountPriceInfo, setMode } from "./accounts.js";
import {
  appendPlanPrice,
  latestPlanPrice,
  planPriceByStripeId,
  planPriceHistory,
  subscriptionsOnOlderPrice,
  subscriptionsWithUnknownPrice,
} from "./plan-prices.js";
import { productFor, recordProduct } from "./stripe-products.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function platformUrl(runtime: Runtime): string {
  const password = encodeURIComponent(runtime.passwords.platform);
  return `postgres://platform:${password}@127.0.0.1:5432/hub_product_only`;
}

let counter = 0;
function token(prefix: string): string {
  counter += 1;
  return `${prefix}_${counter}_${newId().replaceAll("-", "")}`;
}

// plan_prices and stripe_products are append-only for the platform role, so every
// case runs in a transaction that is rolled back.
const ROLLBACK = "ROLLBACK_FOR_TEST";
async function rolledBack(sql: Sql, body: (tx: TransactionSql) => Promise<void>): Promise<void> {
  try {
    await sql.begin(async (tx) => {
      await body(tx);
      throw new Error(ROLLBACK);
    });
  } catch (error) {
    if ((error as Error).message !== ROLLBACK) {
      throw error;
    }
  }
}

async function createAccount(
  tx: TransactionSql,
  fields: { lookupKey: string; priceId: string | null; mode?: "self_serve" | "invoiced" },
): Promise<void> {
  const orgId = newId();
  await tx`
    insert into platform.organisations (id, slug, region, kind)
    values (${orgId}::uuid, ${`org-${orgId.replaceAll("-", "")}`}, 'au', 'explicit')
  `;
  await setMode(tx as unknown as Sql, orgId, fields.mode ?? "self_serve");
  await tx`
    update platform.billing_accounts
    set plan_lookup_key = ${fields.lookupKey}, stripe_price_id = ${fields.priceId}
    where organisation_id = ${orgId}::uuid
  `;
}

describe("plan price history and product store integration", () => {
  let platformSql: Sql;
  const operator = newId();

  beforeAll(async () => {
    const runtime = loadRuntime();
    const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    platformSql = createPlaintextPlatformSql(platformUrl(runtime));
    await upsertPlan(platformSql, {
      key: "growth",
      entitlements: [{ key: "members.view", limit: null }],
    });
    await setPlanBilling(platformSql, "growth", {
      stripeLookupKey: "growth_monthly",
      trialEligible: false,
    });
  });

  afterAll(async () => {
    await platformSql.end({ timeout: 1 });
  });

  it("appends a row and reads it back", async () => {
    await rolledBack(platformSql, async (tx) => {
      const priceId = token("price");
      const appended = await appendPlanPrice(tx, {
        priceKey: "setup_fee",
        amountMinor: 49900,
        stripePriceId: priceId,
        previousStripePriceId: null,
        reason: "created",
        operatorUserId: operator,
        createdAt: new Date("2099-01-01T00:00:00.000Z"),
      });
      expect(appended).toMatchObject({
        priceKey: "setup_fee",
        amountMinor: 49900,
        currency: "AUD",
        stripePriceId: priceId,
        previousStripePriceId: null,
        reason: "created",
        operatorUserId: operator,
      });

      const latest = await latestPlanPrice(tx, "setup_fee");
      expect(latest).toEqual(appended);
    });
  });

  it("the newest row wins by created_at, then by id, and history is newest first", async () => {
    await rolledBack(platformSql, async (tx) => {
      const base = new Date("2099-06-01T00:00:00.000Z").getTime();
      const older = await appendPlanPrice(tx, {
        priceKey: "starter",
        amountMinor: 1000,
        stripePriceId: token("price"),
        previousStripePriceId: null,
        reason: "tagged",
        operatorUserId: operator,
        createdAt: new Date(base),
      });
      const newer = await appendPlanPrice(tx, {
        priceKey: "starter",
        amountMinor: 1100,
        stripePriceId: token("price"),
        previousStripePriceId: older.stripePriceId,
        reason: "changed",
        operatorUserId: operator,
        createdAt: new Date(base + 1000),
      });
      expect((await latestPlanPrice(tx, "starter"))?.id).toBe(newer.id);

      const tied = new Date(base + 2000);
      const lowId = "ffffffff-ffff-4fff-8fff-fffffff00001";
      const highId = "ffffffff-ffff-4fff-8fff-fffffff00002";
      await appendPlanPrice(tx, {
        id: lowId,
        priceKey: "starter",
        amountMinor: 1200,
        stripePriceId: token("price"),
        previousStripePriceId: newer.stripePriceId,
        reason: "changed",
        operatorUserId: operator,
        createdAt: tied,
      });
      await appendPlanPrice(tx, {
        id: highId,
        priceKey: "starter",
        amountMinor: 1300,
        stripePriceId: token("price"),
        previousStripePriceId: null,
        reason: "synced",
        operatorUserId: operator,
        createdAt: tied,
      });

      expect((await latestPlanPrice(tx, "starter"))?.id).toBe(highId);
      const history = await planPriceHistory(tx, "starter", 4);
      expect(history.map((row) => row.id)).toEqual([highId, lowId, newer.id, older.id]);
      expect(await planPriceHistory(tx, "starter", 2)).toHaveLength(2);
    });
  });

  it("history and latest are per key", async () => {
    await rolledBack(platformSql, async (tx) => {
      const growth = await appendPlanPrice(tx, {
        priceKey: "growth",
        amountMinor: 2000,
        stripePriceId: token("price"),
        previousStripePriceId: null,
        reason: "created",
        operatorUserId: operator,
        createdAt: new Date("2099-09-01T00:00:00.000Z"),
      });
      const history = await planPriceHistory(tx, "growth", 100);
      expect(history.every((row) => row.priceKey === "growth")).toBe(true);
      expect(history[0]?.id).toBe(growth.id);
    });
  });

  it("counts self-serve accounts on an older Price: three accounts on two Prices", async () => {
    await rolledBack(platformSql, async (tx) => {
      const before = await subscriptionsOnOlderPrice(tx, "growth");

      const oldPrice = token("price_old");
      const newPrice = token("price_new");
      await appendPlanPrice(tx, {
        priceKey: "growth",
        amountMinor: 2000,
        stripePriceId: oldPrice,
        previousStripePriceId: null,
        reason: "created",
        operatorUserId: operator,
        createdAt: new Date("2099-10-01T00:00:00.000Z"),
      });
      await appendPlanPrice(tx, {
        priceKey: "growth",
        amountMinor: 2500,
        stripePriceId: newPrice,
        previousStripePriceId: oldPrice,
        reason: "changed",
        operatorUserId: operator,
        createdAt: new Date("2099-10-02T00:00:00.000Z"),
      });

      await createAccount(tx, { lookupKey: "growth_monthly", priceId: oldPrice });
      await createAccount(tx, { lookupKey: "growth_monthly", priceId: oldPrice });
      await createAccount(tx, { lookupKey: "growth_monthly", priceId: newPrice });
      // Not counted: no recorded Price, invoiced, another plan.
      await createAccount(tx, { lookupKey: "growth_monthly", priceId: null });
      await createAccount(tx, { lookupKey: "growth_monthly", priceId: oldPrice, mode: "invoiced" });
      await createAccount(tx, { lookupKey: "starter_monthly", priceId: oldPrice });

      const after = await subscriptionsOnOlderPrice(tx, "growth");
      // Accounts left by other cases are on neither of these Prices, so they add the same
      // amount before and after, except those on a Price that is no longer the latest.
      const others = await tx<{ count: string }[]>`
        select count(*)::text as count
        from platform.billing_accounts
        where plan_lookup_key = 'growth_monthly' and mode = 'self_serve'
          and stripe_price_id is not null
          and stripe_price_id not in (${oldPrice}, ${newPrice})
      `;
      expect(after).toBe(2 + Number(others[0]!.count));
      expect(after).toBeGreaterThanOrEqual(before);
    });
  });

  it("is 0 for the setup fee and 0 with no history", async () => {
    await rolledBack(platformSql, async (tx) => {
      await appendPlanPrice(tx, {
        priceKey: "setup_fee",
        amountMinor: 1000,
        stripePriceId: token("price"),
        previousStripePriceId: null,
        reason: "created",
        operatorUserId: operator,
        createdAt: new Date("2099-11-01T00:00:00.000Z"),
      });
      await createAccount(tx, { lookupKey: "growth_monthly", priceId: token("price") });
      expect(await subscriptionsOnOlderPrice(tx, "setup_fee")).toBe(0);
    });
  });

  it("counts self-serve accounts with no recorded Price, and finds a row by its Stripe Price", async () => {
    await rolledBack(platformSql, async (tx) => {
      const before = await subscriptionsWithUnknownPrice(tx, "growth");
      await createAccount(tx, { lookupKey: "growth_monthly", priceId: null });
      await createAccount(tx, { lookupKey: "growth_monthly", priceId: null });
      // Not counted: a known Price, invoiced, another plan.
      await createAccount(tx, { lookupKey: "growth_monthly", priceId: token("price") });
      await createAccount(tx, { lookupKey: "growth_monthly", priceId: null, mode: "invoiced" });
      await createAccount(tx, { lookupKey: "starter_monthly", priceId: null });
      expect(await subscriptionsWithUnknownPrice(tx, "growth")).toBe(before + 2);
      expect(await subscriptionsWithUnknownPrice(tx, "setup_fee")).toBe(0);

      const priceId = token("price_find");
      const row = await appendPlanPrice(tx, {
        priceKey: "starter",
        amountMinor: 1234,
        stripePriceId: priceId,
        previousStripePriceId: null,
        reason: "tagged",
        operatorUserId: operator,
        createdAt: new Date("2099-12-01T00:00:00.000Z"),
      });
      expect(await planPriceByStripeId(tx, priceId)).toEqual(row);
      expect(await planPriceByStripeId(tx, token("price_none"))).toBeNull();
    });
  });

  it("reads the recorded Price and the setup fee time of an account, or null with no row", async () => {
    await rolledBack(platformSql, async (tx) => {
      const orgId = newId();
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`org-${orgId.replaceAll("-", "")}`}, 'au', 'explicit')
      `;
      expect(await readAccountPriceInfo(tx as unknown as Sql, orgId)).toBeNull();
      await setMode(tx as unknown as Sql, orgId, "self_serve");
      expect(await readAccountPriceInfo(tx as unknown as Sql, orgId)).toEqual({
        stripePriceId: null,
        setupFeePaidAt: null,
      });
      const paidAt = new Date("2099-12-02T00:00:00.000Z");
      await tx`
        update platform.billing_accounts
        set stripe_price_id = 'price_info_1', setup_fee_paid_at = ${paidAt}
        where organisation_id = ${orgId}::uuid
      `;
      expect(await readAccountPriceInfo(tx as unknown as Sql, orgId)).toEqual({
        stripePriceId: "price_info_1",
        setupFeePaidAt: paidAt,
      });
    });
  });

  it("recordProduct inserts once and a conflicting insert returns the existing row", async () => {
    await rolledBack(platformSql, async (tx) => {
      // The table may already hold a row for this key from another run; start from its state.
      const existing = await productFor(tx, "starter");
      if (existing === null) {
        const first = await recordProduct(tx, "starter", "prod_first");
        expect(first.stripeProductId).toBe("prod_first");
        expect(await productFor(tx, "starter")).toEqual(first);
        const second = await recordProduct(tx, "starter", "prod_second");
        expect(second).toEqual(first);
      } else {
        const again = await recordProduct(tx, "starter", "prod_other");
        expect(again).toEqual(existing);
        expect(again.stripeProductId).not.toBe("prod_other");
      }
    });
  });
});
