import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";
import type { Sql, TransactionSql } from "postgres";

import { BillingUnavailable, type StripeBilling } from "../domain/port.js";
import { readAccount, setMode } from "./accounts.js";
import { currentSettings, insertSettings } from "./settings.js";
import { applyCurrentTaxRate, changeTaxSettings, TaxSettingsError } from "./tax-settings.js";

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

// billing_settings is append-only in practice, so every case runs in a rolled-back
// transaction. The transaction stands in for the platform connection.
const ROLLBACK = "ROLLBACK_FOR_TEST";
async function rolledBack(sql: Sql, body: (tx: Sql) => Promise<void>): Promise<void> {
  try {
    await sql.begin(async (tx: TransactionSql) => {
      await body(tx as unknown as Sql);
      throw new Error(ROLLBACK);
    });
  } catch (error) {
    if ((error as Error).message !== ROLLBACK) {
      throw error;
    }
  }
}

function fakeStripe(): {
  stripe: StripeBilling;
  createTaxRate: ReturnType<typeof vi.fn>;
  updateDefaultTaxRate: ReturnType<typeof vi.fn>;
} {
  const createTaxRate = vi.fn(async () => ({ id: "txr_new_rate" }));
  const updateDefaultTaxRate = vi.fn(async () => undefined);
  return {
    stripe: { createTaxRate, updateDefaultTaxRate } as unknown as StripeBilling,
    createTaxRate,
    updateDefaultTaxRate,
  };
}

describe("tax settings functions integration", () => {
  let platformSql: Sql;

  beforeAll(async () => {
    const runtime = loadRuntime();
    const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    platformSql = createPlaintextPlatformSql(platformUrl(runtime));
  });

  afterAll(async () => {
    await platformSql.end({ timeout: 1 });
  });

  it("changeTaxSettings creates the TaxRate with the row-id key, then appends the row", async () => {
    await rolledBack(platformSql, async (tx) => {
      const { stripe, createTaxRate } = fakeStripe();
      const changed = await changeTaxSettings(
        { platform: tx, stripe },
        {
          gstRateBps: 1000,
          pricesIncludeGst: false,
          trialDays: 14,
          graceDays: 5,
          note: "exclusive GST",
        },
      );

      expect(createTaxRate).toHaveBeenCalledTimes(1);
      expect(createTaxRate).toHaveBeenCalledWith({
        percentage: 10,
        inclusive: false,
        country: "AU",
        displayName: "GST",
        idempotencyKey: `taxrate:${changed.id}`,
      });

      const current = await currentSettings(tx);
      expect(current).toMatchObject({
        id: changed.id,
        gstRateBps: 1000,
        pricesIncludeGst: false,
        trialDays: 14,
        graceDays: 5,
        stripeTaxRateId: "txr_new_rate",
        note: "exclusive GST",
      });
    });
  });

  it("a change without trial and grace days keeps the current row's values", async () => {
    await rolledBack(platformSql, async (tx) => {
      await insertSettings(tx, {
        gstRateBps: 1000,
        pricesIncludeGst: true,
        trialDays: 21,
        graceDays: 9,
        stripeTaxRateId: "txr_before",
        note: "before",
        createdAt: new Date("2099-01-01T00:00:00.000Z"),
      });
      const { stripe } = fakeStripe();
      const changed = await changeTaxSettings(
        { platform: tx, stripe },
        { gstRateBps: 1000, pricesIncludeGst: false, note: "no days given" },
      );
      const rows = await tx<
        { trial_days: number; grace_days: number; prices_include_gst: boolean; note: string }[]
      >`
        select trial_days, grace_days, prices_include_gst, note
        from platform.billing_settings where id = ${changed.id}::uuid
      `;
      expect(rows[0]).toEqual({
        trial_days: 21,
        grace_days: 9,
        prices_include_gst: false,
        note: "no days given",
      });
    });
  });

  it("no current row refuses with BILLING_SETTINGS_MISSING when the days are not given", async () => {
    const { stripe, createTaxRate } = fakeStripe();
    const empty = {
      currentSettings: async () => null,
      insertSettings,
      readAccount,
      setAccountTaxRate: async () => undefined,
    };
    await expect(
      changeTaxSettings(
        { platform: platformSql, stripe, store: empty },
        { gstRateBps: 1000, pricesIncludeGst: true, note: "nothing to carry over" },
      ),
    ).rejects.toMatchObject({ code: "BILLING_SETTINGS_MISSING" });
    expect(createTaxRate).not.toHaveBeenCalled();
  });

  it("refuses out-of-range values and a bad note before any Stripe call", async () => {
    const { stripe, createTaxRate } = fakeStripe();
    const base = { gstRateBps: 1000, pricesIncludeGst: true, trialDays: 30, graceDays: 7 };
    const bad = [
      { ...base, gstRateBps: -1, note: "n" },
      { ...base, gstRateBps: 5001, note: "n" },
      { ...base, gstRateBps: 10.5, note: "n" },
      { ...base, trialDays: 91, note: "n" },
      { ...base, graceDays: 31, note: "n" },
      { ...base, note: "" },
      { ...base, note: "x".repeat(201) },
      { ...base, note: "two\nlines" },
    ];
    for (const input of bad) {
      await expect(
        changeTaxSettings({ platform: platformSql, stripe }, input),
      ).rejects.toBeInstanceOf(TaxSettingsError);
    }
    expect(createTaxRate).not.toHaveBeenCalled();

    // The edges are accepted.
    await rolledBack(platformSql, async (tx) => {
      await changeTaxSettings(
        { platform: tx, stripe },
        { ...base, gstRateBps: 5000, trialDays: 90, graceDays: 30, note: "x".repeat(200) },
      );
      await changeTaxSettings(
        { platform: tx, stripe },
        { ...base, gstRateBps: 0, trialDays: 0, graceDays: 0, note: "n" },
      );
    });
  });

  it("a failing TaxRate call writes no settings row", async () => {
    await rolledBack(platformSql, async (tx) => {
      const before = await currentSettings(tx);
      const { stripe, createTaxRate } = fakeStripe();
      createTaxRate.mockRejectedValueOnce(new BillingUnavailable("STRIPE_API"));
      await expect(
        changeTaxSettings(
          { platform: tx, stripe },
          { gstRateBps: 1000, pricesIncludeGst: true, trialDays: 30, graceDays: 7, note: "n" },
        ),
      ).rejects.toBeInstanceOf(BillingUnavailable);
      expect((await currentSettings(tx))?.id).toBe(before?.id);
    });
  });

  it("applyCurrentTaxRate moves the subscription with the taxmove key and records the rate", async () => {
    await rolledBack(platformSql, async (tx) => {
      const settings = await insertSettings(tx, {
        gstRateBps: 1000,
        pricesIncludeGst: false,
        trialDays: 30,
        graceDays: 7,
        stripeTaxRateId: "txr_current",
        note: "current",
        createdAt: new Date("2099-02-01T00:00:00.000Z"),
      });
      const orgId = newId();
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`org-${orgId}`}, 'au', 'explicit')
      `;
      await setMode(tx, orgId, "self_serve");
      await tx`
        update platform.billing_accounts
        set stripe_customer_id = ${`cus_${newId()}`}, stripe_subscription_id = ${`sub_${newId()}`},
          stripe_status = 'active'
        where organisation_id = ${orgId}::uuid
      `;
      const subscriptionId = (await readAccount(tx, orgId))!.stripeSubscriptionId!;

      const { stripe, updateDefaultTaxRate } = fakeStripe();
      await applyCurrentTaxRate({ platform: tx, stripe }, { organisationId: orgId });

      expect(updateDefaultTaxRate).toHaveBeenCalledWith({
        subscriptionId,
        taxRateId: "txr_current",
        scheduleId: null,
        idempotencyKey: `taxmove:${subscriptionId}:${settings.id}`,
      });
      expect((await readAccount(tx, orgId))?.taxRateId).toBe("txr_current");
    });
  });

  it("applyCurrentTaxRate passes the recorded schedule so every open phase takes the rate", async () => {
    await rolledBack(platformSql, async (tx) => {
      await insertSettings(tx, {
        gstRateBps: 1000,
        pricesIncludeGst: false,
        trialDays: 30,
        graceDays: 7,
        stripeTaxRateId: "txr_sched",
        note: "current",
        createdAt: new Date("2099-03-01T00:00:00.000Z"),
      });
      const orgId = newId();
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`org-${orgId}`}, 'au', 'explicit')
      `;
      await setMode(tx, orgId, "self_serve");
      await tx`
        update platform.billing_accounts
        set stripe_customer_id = ${`cus_${newId()}`}, stripe_subscription_id = ${`sub_${newId()}`},
          stripe_status = 'active', stripe_schedule_id = 'sub_sched_test'
        where organisation_id = ${orgId}::uuid
      `;
      const { stripe, updateDefaultTaxRate } = fakeStripe();
      await applyCurrentTaxRate({ platform: tx, stripe }, { organisationId: orgId });
      expect(updateDefaultTaxRate).toHaveBeenCalledWith(
        expect.objectContaining({ taxRateId: "txr_sched", scheduleId: "sub_sched_test" }),
      );
    });
  });

  it("applyCurrentTaxRate refuses with no tax rate, or an organisation that is not linked", async () => {
    await rolledBack(platformSql, async (tx) => {
      const { stripe, updateDefaultTaxRate } = fakeStripe();

      const orgId = newId();
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`org-${orgId}`}, 'au', 'explicit')
      `;
      await setMode(tx, orgId, "self_serve");

      await insertSettings(tx, {
        gstRateBps: 1000,
        pricesIncludeGst: false,
        trialDays: 30,
        graceDays: 7,
        stripeTaxRateId: "txr_current",
        note: "current",
        createdAt: new Date("2099-03-01T00:00:00.000Z"),
      });
      await expect(
        applyCurrentTaxRate({ platform: tx, stripe }, { organisationId: orgId }),
      ).rejects.toMatchObject({ code: "BILLING_NOT_LINKED" });
      await expect(
        applyCurrentTaxRate({ platform: tx, stripe }, { organisationId: newId() }),
      ).rejects.toMatchObject({ code: "BILLING_NOT_LINKED" });

      // A current row with no TaxRate id.
      await tx`
        insert into platform.billing_settings
          (id, gst_rate_bps, prices_include_gst, trial_days, grace_days, stripe_tax_rate_id, note, created_at)
        values (${newId()}::uuid, 1000, false, 30, 7, null, 'no rate', ${new Date("2099-04-01T00:00:00.000Z")})
      `;
      await expect(
        applyCurrentTaxRate({ platform: tx, stripe }, { organisationId: orgId }),
      ).rejects.toMatchObject({ code: "BILLING_SETTINGS_MISSING" });

      expect(updateDefaultTaxRate).not.toHaveBeenCalled();
    });
  });
});
