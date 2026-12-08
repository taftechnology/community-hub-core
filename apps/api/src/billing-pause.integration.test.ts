import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applySubscription,
  assertWritable,
  linkSubscription,
  readAccount,
  setMode,
} from "@community-hub/billing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { setPlanBilling, upsertPlan } from "@community-hub/entitlements";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { createStripeBilling, type StripeClient } from "./billing/stripe-adapter.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = { productOnlyUrl: string; passwords: { platform: string } };

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

// Spec setting 12, through the real adapter: Stripe keeps the status `active` while collection is
// paused, and the adapter must not turn the pause into a status that closes writes.
describe("a paused collection through the Stripe adapter and apply", () => {
  it("keeps stripe_status active, the billing state ok and writes allowed", async () => {
    const runtime = loadRuntime();
    const password = encodeURIComponent(runtime.passwords.platform);
    const platform = createPlaintextPlatformSql(
      `postgres://platform:${password}@127.0.0.1:5432/hub_product_only`,
    );
    try {
      const planKey = `pause${newId().slice(0, 8)}`;
      await upsertPlan(platform, {
        key: planKey,
        entitlements: [{ key: "members.view", limit: null }],
      });
      await setPlanBilling(platform, planKey, {
        stripeLookupKey: `${planKey}_monthly`,
        trialEligible: false,
      });
      const orgId = newId();
      await platform`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`pause-${orgId.slice(0, 8)}`}, 'au', 'explicit')
      `;
      await setMode(platform, orgId, "self_serve");
      const subscriptionId = `sub_pause_${orgId.slice(0, 8)}`;
      await linkSubscription(platform, orgId, "cus_pause", subscriptionId, "active");

      const retrieve = vi.fn(async () => ({
        id: subscriptionId,
        customer: "cus_pause",
        status: "active",
        items: {
          data: [
            {
              id: "si_1",
              quantity: 1,
              current_period_end: 1790000000,
              price: { lookup_key: `${planKey}_monthly` },
            },
          ],
        },
        trial_end: null,
        default_tax_rates: [],
        metadata: { organisation_id: orgId },
        pause_collection: { behavior: "keep_as_draft", resumes_at: null },
      }));
      const client = { subscriptions: { retrieve } } as unknown as StripeClient;
      const port = createStripeBilling({
        secret: {
          get: async () => ({ secretKey: "sk_test_synthetic", webhookSecret: "whsec_synthetic" }),
          invalidate: () => undefined,
        },
        clientFor: () => client,
      });

      const now = new Date("2026-12-08T10:00:00.000Z");
      expect(await applySubscription(platform, port, subscriptionId, now)).toBe("applied");
      const account = await readAccount(platform, orgId);
      expect(account?.stripeStatus).toBe("active");
      expect(account?.unpaidSince).toBeNull();
      expect(account?.graceUntil).toBeNull();
      expect(await assertWritable(platform, orgId, now)).toBe("ok");
    } finally {
      await platform.end({ timeout: 1 });
    }
  });
});
