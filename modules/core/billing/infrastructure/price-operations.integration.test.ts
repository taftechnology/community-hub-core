import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";
import { setPlanBilling, upsertPlan } from "@community-hub/entitlements";
import type { Sql, TransactionSql } from "postgres";

import {
  BillingUnavailable,
  type CreatePlatformPriceInput,
  type StripeBilling,
  type StripePrice,
} from "../domain/port.js";
import { appendPlanPrice, latestPlanPrice, planPriceHistory } from "./plan-prices.js";
import {
  changePrice,
  createPrice,
  previewSync,
  recordSync,
  tagCurrentPrices,
  type PriceOperationDeps,
} from "./price-operations.js";
import { insertSettings } from "./settings.js";
import { productFor } from "./stripe-products.js";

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

// plan_prices and stripe_products are append-only for the platform role, so every case
// runs in a transaction that is rolled back. The operations take that transaction as their
// SQL handle and use savepoints.
const ROLLBACK = "ROLLBACK_FOR_TEST";
async function rolledBackOn(sql: Sql, body: (tx: TransactionSql) => Promise<void>): Promise<void> {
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

function rolledBack(sql: Sql, body: (tx: TransactionSql) => Promise<void>): Promise<void> {
  return rolledBackOn(sql, body);
}

const LOOKUP: Record<string, string> = {
  starter: "starter_monthly",
  growth: "growth_monthly",
  setup_fee: "setup_fee",
};

type FakePrice = StripePrice & { unitAmount: number | null };

interface Fake {
  stripe: StripeBilling;
  active: Map<string, FakePrice>;
  calls: {
    find: ReturnType<typeof vi.fn>;
    createPrice: ReturnType<typeof vi.fn>;
    createProduct: ReturnType<typeof vi.fn>;
    updateMetadata: ReturnType<typeof vi.fn>;
  };
  failNext: { price?: unknown; metadata?: unknown; product?: unknown };
}

let counter = 0;
function priceId(): string {
  counter += 1;
  return `price_fake_${counter}_${newId().replaceAll("-", "").slice(0, 8)}`;
}

function untagged(key: string, amount: number | null, extra: Partial<FakePrice> = {}): FakePrice {
  return {
    id: priceId(),
    lookupKey: LOOKUP[key]!,
    productId: `prod_${key}`,
    currency: "aud",
    planKeyTag: null,
    unitAmount: amount,
    recurring: key !== "setup_fee",
    interval: key !== "setup_fee" ? "month" : null,
    intervalCount: key !== "setup_fee" ? 1 : null,
    taxBehavior: "exclusive",
    ...extra,
  };
}

function fakeStripe(initial: Record<string, FakePrice | null> = {}): Fake {
  const active = new Map<string, FakePrice>();
  for (const [key, price] of Object.entries(initial)) {
    if (price) {
      active.set(LOOKUP[key]!, price);
    }
  }
  const failNext: Fake["failNext"] = {};
  const find = vi.fn(async (lookupKey: string) => active.get(lookupKey) ?? null);
  const createPrice = vi.fn(async (input: CreatePlatformPriceInput) => {
    if (failNext.price !== undefined) {
      const error = failNext.price;
      delete failNext.price;
      throw error;
    }
    const created: FakePrice = {
      id: priceId(),
      lookupKey: input.lookupKey,
      productId: input.productId,
      currency: "aud",
      planKeyTag: input.planKeyTag,
      unitAmount: input.amountMinor,
      recurring: input.recurring,
      interval: input.recurring ? "month" : null,
      intervalCount: input.recurring ? 1 : null,
      taxBehavior: input.taxBehavior,
    };
    active.set(input.lookupKey, created);
    return created;
  });
  const createProduct = vi.fn(async () => {
    if (failNext.product !== undefined) {
      const error = failNext.product;
      delete failNext.product;
      throw error;
    }
    return { id: `prod_new_${newId().replaceAll("-", "").slice(0, 8)}` };
  });
  const updateMetadata = vi.fn(async (id: string, metadata: { planKeyTag: string }) => {
    if (failNext.metadata !== undefined) {
      const error = failNext.metadata;
      delete failNext.metadata;
      throw error;
    }
    for (const [lookupKey, price] of active) {
      if (price.id === id) {
        const updated = { ...price, planKeyTag: metadata.planKeyTag };
        active.set(lookupKey, updated);
        return updated;
      }
    }
    throw new Error("unknown price");
  });
  return {
    stripe: {
      findPriceByLookupKey: find,
      createPlatformPrice: createPrice,
      createPlatformProduct: createProduct,
      updatePriceMetadata: updateMetadata,
    } as unknown as StripeBilling,
    active,
    calls: { find, createPrice, createProduct, updateMetadata },
    failNext,
  };
}

describe("price operations integration", () => {
  let platformSql: Sql;
  let direct: Sql;
  let observer: Sql;
  const operator = newId();
  const now = new Date("2099-03-01T00:00:00.000Z");

  beforeAll(async () => {
    const runtime = loadRuntime();
    const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    platformSql = createPlaintextPlatformSql(platformUrl(runtime));
    for (const [key, lookup] of [
      ["starter", "starter_monthly"],
      ["growth", "growth_monthly"],
    ] as const) {
      await upsertPlan(platformSql, {
        key,
        entitlements: [{ key: "members.view", limit: null }],
      });
      await setPlanBilling(platformSql, key, { stripeLookupKey: lookup, trialEligible: false });
    }
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    observer = createPlaintextDirectSql(runtime.productOnlyUrl);
  });

  afterAll(async () => {
    await platformSql.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
    await observer.end({ timeout: 1 });
  });

  async function withSettings(tx: TransactionSql, includeGst = false): Promise<void> {
    await insertSettings(tx, {
      gstRateBps: 1000,
      pricesIncludeGst: includeGst,
      trialDays: 14,
      graceDays: 7,
      stripeTaxRateId: "txr_fake",
      note: "test",
      createdAt: new Date("2099-01-01T00:00:00.000Z"),
    });
  }

  function deps(
    tx: TransactionSql,
    fake: Fake,
    hooks?: PriceOperationDeps["hooks"],
  ): PriceOperationDeps {
    return {
      sql: tx,
      stripe: fake.stripe,
      operatorUserId: operator,
      now,
      ...(hooks ? { hooks } : {}),
    };
  }

  // Seeds a tagged history row and the matching active Stripe Price for a key.
  async function seedTagged(
    tx: TransactionSql,
    fake: Fake,
    key: "starter" | "growth" | "setup_fee",
    amount: number,
  ): Promise<FakePrice> {
    const price = untagged(key, amount, { planKeyTag: key });
    fake.active.set(LOOKUP[key]!, price);
    await appendPlanPrice(tx, {
      priceKey: key,
      amountMinor: amount,
      stripePriceId: price.id,
      previousStripePriceId: null,
      reason: "tagged",
      operatorUserId: operator,
      createdAt: new Date("2099-02-01T00:00:00.000Z"),
    });
    return price;
  }

  // Holds the key's advisory lock on a separate connection until released.
  async function holdLock(key: string): Promise<{ release: () => Promise<void> }> {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired = false;
    const done = direct.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${"price:" + key}::text, 0))`;
      acquired = true;
      await held;
    });
    const started = Date.now();
    while (!acquired && Date.now() - started < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(acquired).toBe(true);
    return {
      release: async () => {
        release();
        await done;
      },
    };
  }

  describe("a plan with no Stripe lookup key", () => {
    // Growth is made keyless two ways: its row with a null key, then no row at all. The platform
    // role cannot delete a plan, so the second case runs on the owner connection. Both roll back.
    const keyless: readonly [string, () => Sql, (tx: TransactionSql) => Promise<void>][] = [
      [
        "a null lookup key",
        () => platformSql,
        async (tx) => {
          await tx`update platform.plans set stripe_lookup_key = null where key = 'growth'`;
        },
      ],
      [
        "no plan row",
        () => observer,
        async (tx) => {
          await tx`delete from platform.plan_entitlements where plan_id in (select id from platform.plans where key = 'growth')`;
          await tx`delete from platform.plans where key = 'growth'`;
        },
      ],
    ];

    for (const [label, connection, makeKeyless] of keyless) {
      describe(label, () => {
        const rolledBack = (body: (tx: TransactionSql) => Promise<void>) =>
          rolledBackOn(connection(), body);
        it("tag answers no_lookup_key for that plan, never calls Stripe for it and tags the others", async () => {
          await rolledBack(async (tx) => {
            await makeKeyless(tx);
            const fake = fakeStripe({
              starter: untagged("starter", 20000),
              growth: untagged("growth", 50000),
              setup_fee: untagged("setup_fee", 150000),
            });
            const result = await tagCurrentPrices(deps(tx, fake));
            expect(result.results).toEqual([
              { priceKey: "starter", status: "tagged" },
              { priceKey: "growth", status: "no_lookup_key" },
              { priceKey: "setup_fee", status: "tagged" },
            ]);
            expect(fake.calls.find.mock.calls.map((call) => call[0])).toEqual([
              "starter_monthly",
              "setup_fee",
            ]);
            expect(await planPriceHistory(tx, "growth", 10)).toHaveLength(0);
          });
        });

        it("create price answers no_lookup_key with no Stripe call and no history row", async () => {
          await rolledBack(async (tx) => {
            await withSettings(tx);
            await makeKeyless(tx);
            const fake = fakeStripe();
            expect(
              await createPrice(deps(tx, fake), { priceKey: "growth", amountMinor: 50000 }),
            ).toEqual({ ok: false, error: "no_lookup_key" });
            expect(fake.calls.find).not.toHaveBeenCalled();
            expect(fake.calls.createPrice).not.toHaveBeenCalled();
            expect(fake.calls.createProduct).not.toHaveBeenCalled();
            expect(await planPriceHistory(tx, "growth", 10)).toHaveLength(0);
          });
        });

        it("create price still answers invalid_amount and price_busy before no_lookup_key", async () => {
          await rolledBack(async (tx) => {
            await makeKeyless(tx);
            const fake = fakeStripe();
            expect(
              await createPrice(deps(tx, fake), { priceKey: "growth", amountMinor: 0 }),
            ).toEqual({ ok: false, error: "invalid_amount" });
          });
          const lock = await holdLock("growth");
          try {
            await rolledBack(async (tx) => {
              await makeKeyless(tx);
              const fake = fakeStripe();
              expect(
                await createPrice(deps(tx, fake), { priceKey: "growth", amountMinor: 50000 }),
              ).toEqual({ ok: false, error: "price_busy" });
            });
          } finally {
            await lock.release();
          }
        });

        it("change price with no history is not_tagged, as before", async () => {
          await rolledBack(async (tx) => {
            await withSettings(tx);
            await makeKeyless(tx);
            const fake = fakeStripe();
            expect(
              await changePrice(deps(tx, fake), {
                priceKey: "growth",
                amountMinor: 50000,
                expectedCurrentPriceId: "price_x",
              }),
            ).toEqual({ ok: false, error: "not_tagged" });
          });
        });

        it("change price with a history row answers no_lookup_key and calls nothing in Stripe", async () => {
          await rolledBack(async (tx) => {
            await withSettings(tx);
            const fake = fakeStripe();
            const current = await seedTagged(tx, fake, "growth", 50000);
            await makeKeyless(tx);
            fake.calls.find.mockClear();
            expect(
              await changePrice(deps(tx, fake), {
                priceKey: "growth",
                amountMinor: 55000,
                expectedCurrentPriceId: current.id,
              }),
            ).toEqual({ ok: false, error: "no_lookup_key" });
            expect(fake.calls.find).not.toHaveBeenCalled();
            expect(fake.calls.createPrice).not.toHaveBeenCalled();
            expect(await planPriceHistory(tx, "growth", 10)).toHaveLength(1);
          });
        });

        it("change price keeps same_amount ahead of no_lookup_key", async () => {
          await rolledBack(async (tx) => {
            await withSettings(tx);
            const fake = fakeStripe();
            const current = await seedTagged(tx, fake, "growth", 50000);
            await makeKeyless(tx);
            expect(
              await changePrice(deps(tx, fake), {
                priceKey: "growth",
                amountMinor: 50000,
                expectedCurrentPriceId: current.id,
              }),
            ).toEqual({ ok: false, error: "same_amount" });
          });
        });

        it("sync preview shows a null-key row with no Stripe call and leaves the others alone", async () => {
          await rolledBack(async (tx) => {
            await makeKeyless(tx);
            const fake = fakeStripe({ starter: untagged("starter", 20000) });
            const rows = await previewSync(deps(tx, fake));
            expect(rows.find((r) => r.priceKey === "growth")).toEqual({
              priceKey: "growth",
              lookupKey: null,
              stripe: null,
              latest: null,
              differs: false,
            });
            expect(rows.find((r) => r.priceKey === "starter")).toMatchObject({
              lookupKey: "starter_monthly",
              stripe: { amountMinor: 20000 },
              differs: true,
            });
            expect(fake.calls.find.mock.calls.map((call) => call[0])).toEqual([
              "starter_monthly",
              "setup_fee",
            ]);
          });
        });

        it("sync record answers no_lookup_key with no Stripe call", async () => {
          await rolledBack(async (tx) => {
            await makeKeyless(tx);
            const fake = fakeStripe();
            expect(
              await recordSync(deps(tx, fake), { priceKey: "growth", stripePriceId: "price_x" }),
            ).toEqual({ ok: false, error: "no_lookup_key" });
            expect(fake.calls.find).not.toHaveBeenCalled();
          });
        });
      });
    }
  });

  describe("change price", () => {
    it("creates the Price with the exact idempotency key, the settings tax behaviour and a changed row", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx, false);
        const fake = fakeStripe();
        const current = await seedTagged(tx, fake, "starter", 20000);
        await tx`insert into platform.stripe_products (price_key, stripe_product_id, created_at)
          values ('starter', 'prod_starter', ${now}) on conflict do nothing`;

        const result = await changePrice(deps(tx, fake), {
          priceKey: "starter",
          amountMinor: 22000,
          expectedCurrentPriceId: current.id,
        });

        expect(result.ok).toBe(true);
        expect(fake.calls.createPrice).toHaveBeenCalledTimes(1);
        const input = fake.calls.createPrice.mock.calls[0]![0] as CreatePlatformPriceInput;
        expect(input).toMatchObject({
          amountMinor: 22000,
          recurring: true,
          taxBehavior: "exclusive",
          lookupKey: "starter_monthly",
          planKeyTag: "starter",
          idempotencyKey: `price:starter:${current.id}:22000`,
        });
        const latest = await latestPlanPrice(tx, "starter");
        expect(latest).toMatchObject({
          amountMinor: 22000,
          reason: "changed",
          previousStripePriceId: current.id,
          operatorUserId: operator,
        });
      });
    });

    it("the setup fee is a one-time Price on the setup_fee lookup key, inclusive when settings say so", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx, true);
        const fake = fakeStripe();
        const current = await seedTagged(tx, fake, "setup_fee", 150000);
        const result = await changePrice(deps(tx, fake), {
          priceKey: "setup_fee",
          amountMinor: 160000,
          expectedCurrentPriceId: current.id,
        });
        expect(result.ok).toBe(true);
        expect(fake.calls.createPrice.mock.calls[0]![0]).toMatchObject({
          lookupKey: "setup_fee",
          recurring: false,
          taxBehavior: "inclusive",
          planKeyTag: "setup_fee",
        });
      });
    });

    it("answers price_busy at once when the key's lock is held, and never waits on it", async () => {
      const holder = await holdLock("starter");
      try {
        await rolledBack(platformSql, async (tx) => {
          await withSettings(tx);
          const fake = fakeStripe();
          const current = await seedTagged(tx, fake, "starter", 20000);

          let settled = false;
          const call = changePrice(deps(tx, fake), {
            priceKey: "starter",
            amountMinor: 21000,
            expectedCurrentPriceId: current.id,
          }).finally(() => {
            settled = true;
          });
          const started = Date.now();
          let sawWaiting = false;
          while (!settled && Date.now() - started < 3000) {
            const waiting = await observer<{ pid: number }[]>`
              select pid from pg_stat_activity
              where datname = current_database()
                and wait_event_type = 'Lock'
                and wait_event = 'advisory'
                and pid <> pg_backend_pid()
            `;
            if (waiting.length > 0) {
              sawWaiting = true;
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          const result = await call;
          expect(Date.now() - started).toBeLessThan(1000);
          expect(result).toEqual({ ok: false, error: "price_busy" });
          expect(sawWaiting).toBe(false);
          expect(fake.calls.createPrice).not.toHaveBeenCalled();
          expect(fake.calls.find).not.toHaveBeenCalled();
        });
      } finally {
        await holder.release();
      }
    });

    it("answers price_changed when the expected Price is not the newest row, with no create", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx);
        const fake = fakeStripe();
        const older = await seedTagged(tx, fake, "starter", 20000);
        const newer = untagged("starter", 21000, { planKeyTag: "starter" });
        fake.active.set("starter_monthly", newer);
        await appendPlanPrice(tx, {
          priceKey: "starter",
          amountMinor: 21000,
          stripePriceId: newer.id,
          previousStripePriceId: older.id,
          reason: "changed",
          operatorUserId: operator,
          createdAt: new Date("2099-02-02T00:00:00.000Z"),
        });
        const result = await changePrice(deps(tx, fake), {
          priceKey: "starter",
          amountMinor: 23000,
          expectedCurrentPriceId: older.id,
        });
        expect(result).toEqual({ ok: false, error: "price_changed" });
        expect(fake.calls.createPrice).not.toHaveBeenCalled();
      });
    });

    it("answers stripe_ahead when Stripe's active Price is not the newest row, with no create", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx);
        const fake = fakeStripe();
        const current = await seedTagged(tx, fake, "starter", 20000);
        fake.active.set("starter_monthly", untagged("starter", 25000, { planKeyTag: "starter" }));
        const result = await changePrice(deps(tx, fake), {
          priceKey: "starter",
          amountMinor: 21000,
          expectedCurrentPriceId: current.id,
        });
        expect(result).toEqual({ ok: false, error: "stripe_ahead" });
        expect(fake.calls.createPrice).not.toHaveBeenCalled();
        expect(await planPriceHistory(tx, "starter", 10)).toHaveLength(1);
      });
    });

    it("refuses the same amount, fractions, zero and amounts above AUD 100,000, with no Stripe call", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx);
        const fake = fakeStripe();
        const current = await seedTagged(tx, fake, "starter", 20000);
        const attempt = (amountMinor: number) =>
          changePrice(deps(tx, fake), {
            priceKey: "starter",
            amountMinor,
            expectedCurrentPriceId: current.id,
          });
        expect(await attempt(20000)).toEqual({ ok: false, error: "same_amount" });
        expect(await attempt(20000.5)).toEqual({ ok: false, error: "invalid_amount" });
        expect(await attempt(0)).toEqual({ ok: false, error: "invalid_amount" });
        expect(await attempt(-5)).toEqual({ ok: false, error: "invalid_amount" });
        expect(await attempt(10_000_001)).toEqual({ ok: false, error: "invalid_amount" });
        expect(await attempt(Number.NaN)).toEqual({ ok: false, error: "invalid_amount" });
        expect(fake.calls.createPrice).not.toHaveBeenCalled();
        // The upper bound itself is allowed.
        expect((await attempt(10_000_000)).ok).toBe(true);
      });
    });

    it("refuses a key with no history as not_tagged", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx);
        const fake = fakeStripe();
        expect(
          await changePrice(deps(tx, fake), {
            priceKey: "growth",
            amountMinor: 50000,
            expectedCurrentPriceId: "price_x",
          }),
        ).toEqual({ ok: false, error: "not_tagged" });
      });
    });

    it("a Stripe refusal answers stripe_failed, a timeout answers stripe_unknown, and neither stores a row", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx);
        const fake = fakeStripe();
        const current = await seedTagged(tx, fake, "starter", 20000);
        const input = {
          priceKey: "starter" as const,
          amountMinor: 21000,
          expectedCurrentPriceId: current.id,
        };

        fake.failNext.price = new BillingUnavailable("STRIPE_INVALID_REQUEST");
        expect(await changePrice(deps(tx, fake), input)).toEqual({
          ok: false,
          error: "stripe_failed",
        });
        fake.failNext.price = new BillingUnavailable("STRIPE_CONNECTION");
        expect(await changePrice(deps(tx, fake), input)).toEqual({
          ok: false,
          error: "stripe_unknown",
        });
        fake.failNext.price = new BillingUnavailable("STRIPE_IDEMPOTENCY");
        expect(await changePrice(deps(tx, fake), input)).toEqual({
          ok: false,
          error: "stripe_unknown",
        });
        expect(await planPriceHistory(tx, "starter", 10)).toHaveLength(1);
      });
    });

    it("a database failure after Stripe answers recorded_in_stripe_only; the next change is stripe_ahead until Sync records it", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx);
        const fake = fakeStripe();
        const current = await seedTagged(tx, fake, "starter", 20000);
        const input = {
          priceKey: "starter" as const,
          amountMinor: 21000,
          expectedCurrentPriceId: current.id,
        };

        const failed = await changePrice(
          deps(tx, fake, {
            beforeAppend: async () => {
              throw new Error("database went away");
            },
          }),
          input,
        );
        expect(failed).toEqual({ ok: false, error: "recorded_in_stripe_only" });
        expect(fake.calls.createPrice).toHaveBeenCalledTimes(1);
        expect(await planPriceHistory(tx, "starter", 10)).toHaveLength(1);

        expect(await changePrice(deps(tx, fake), input)).toEqual({
          ok: false,
          error: "stripe_ahead",
        });
        expect(fake.calls.createPrice).toHaveBeenCalledTimes(1);

        const shown = fake.active.get("starter_monthly")!;
        const recorded = await recordSync(deps(tx, fake), {
          priceKey: "starter",
          stripePriceId: shown.id,
        });
        expect(recorded.ok).toBe(true);
        expect((await latestPlanPrice(tx, "starter"))?.stripePriceId).toBe(shown.id);

        const next = await changePrice(deps(tx, fake), {
          priceKey: "starter",
          amountMinor: 22000,
          expectedCurrentPriceId: shown.id,
        });
        expect(next.ok).toBe(true);
      });
    });

    it("a replayed change sends the same idempotency key", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx);
        const fake = fakeStripe();
        const current = await seedTagged(tx, fake, "starter", 20000);
        const input = {
          priceKey: "starter" as const,
          amountMinor: 21000,
          expectedCurrentPriceId: current.id,
        };
        await changePrice(
          deps(tx, fake, {
            beforeAppend: async () => {
              throw new Error("database went away");
            },
          }),
          input,
        );
        // Stripe's own active Price is back where it was, as when the first try never landed.
        fake.active.set("starter_monthly", current);
        await changePrice(deps(tx, fake), input);
        const keys = fake.calls.createPrice.mock.calls.map(
          (call) => (call[0] as CreatePlatformPriceInput).idempotencyKey,
        );
        expect(keys).toEqual([
          `price:starter:${current.id}:21000`,
          `price:starter:${current.id}:21000`,
        ]);
      });
    });
  });

  describe("a replay that does not hold the lookup key", () => {
    it("answers stripe_ahead and appends nothing when the created Price no longer holds the key", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx);
        const fake = fakeStripe();
        const current = await seedTagged(tx, fake, "starter", 20000);
        // Stripe answers the replayed idempotency key with the Price made earlier. Another Price
        // has taken the lookup key since, so the replayed one holds none.
        fake.calls.createPrice.mockImplementationOnce(async (input: CreatePlatformPriceInput) => ({
          id: priceId(),
          lookupKey: null,
          productId: input.productId,
          currency: "aud",
          planKeyTag: input.planKeyTag,
          unitAmount: input.amountMinor,
          recurring: input.recurring,
          interval: input.recurring ? "month" : null,
          intervalCount: input.recurring ? 1 : null,
          taxBehavior: input.taxBehavior,
        }));
        const result = await changePrice(deps(tx, fake), {
          priceKey: "starter",
          amountMinor: 21000,
          expectedCurrentPriceId: current.id,
        });
        expect(result).toEqual({ ok: false, error: "stripe_ahead" });
        expect(await planPriceHistory(tx, "starter", 10)).toHaveLength(1);
        expect((await latestPlanPrice(tx, "starter"))?.stripePriceId).toBe(current.id);
      });
    });
  });

  describe("tag current prices", () => {
    it("tags each active Price once, records the Product and appends one tagged row per key", async () => {
      await rolledBack(platformSql, async (tx) => {
        const fake = fakeStripe({
          starter: untagged("starter", 20000),
          growth: untagged("growth", 50000),
          setup_fee: untagged("setup_fee", 150000),
        });
        const first = await tagCurrentPrices(deps(tx, fake));
        expect(first.results.map((r) => r.status)).toEqual(["tagged", "tagged", "tagged"]);
        expect(fake.calls.updateMetadata).toHaveBeenCalledTimes(3);
        const keys = fake.calls.updateMetadata.mock.calls.map((call) => call[2]);
        expect(keys).toEqual([...fake.active.values()].map((price) => `tag:${price.id}`));
        expect(fake.calls.updateMetadata.mock.calls.map((call) => call[1])).toEqual([
          { planKeyTag: "starter" },
          { planKeyTag: "growth" },
          { planKeyTag: "setup_fee" },
        ]);
        for (const key of ["starter", "growth", "setup_fee"] as const) {
          const rows = await planPriceHistory(tx, key, 10);
          expect(rows).toHaveLength(1);
          expect(rows[0]).toMatchObject({ reason: "tagged", previousStripePriceId: null });
          expect((await productFor(tx, key))?.stripeProductId).toBe(`prod_${key}`);
        }

        const second = await tagCurrentPrices(deps(tx, fake));
        expect(second.results.map((r) => r.status)).toEqual([
          "unchanged",
          "unchanged",
          "unchanged",
        ]);
        expect(fake.calls.updateMetadata).toHaveBeenCalledTimes(3);
        expect(await planPriceHistory(tx, "starter", 10)).toHaveLength(1);
      });
    });

    it("skips the metadata call for a Price that already carries the tag, but still records it", async () => {
      await rolledBack(platformSql, async (tx) => {
        const fake = fakeStripe({
          starter: untagged("starter", 20000, { planKeyTag: "starter" }),
        });
        const result = await tagCurrentPrices(deps(tx, fake));
        expect(result.results[0]).toEqual({ priceKey: "starter", status: "tagged" });
        expect(result.results[1]).toEqual({ priceKey: "growth", status: "no_active_price" });
        expect(fake.calls.updateMetadata).not.toHaveBeenCalled();
        expect(await planPriceHistory(tx, "starter", 10)).toHaveLength(1);
      });
    });

    it("refuses a Price with no fixed amount or a non-AUD currency, with no row and no write", async () => {
      await rolledBack(platformSql, async (tx) => {
        const fake = fakeStripe({
          starter: untagged("starter", null),
          growth: untagged("growth", 50000, { currency: "usd" }),
          setup_fee: untagged("setup_fee", 150000),
        });
        const result = await tagCurrentPrices(deps(tx, fake));
        expect(result.results.map((r) => r.status)).toEqual([
          "unsupported_price",
          "unsupported_price",
          "tagged",
        ]);
        expect(await planPriceHistory(tx, "starter", 10)).toHaveLength(0);
        expect(await planPriceHistory(tx, "growth", 10)).toHaveLength(0);
        expect(fake.calls.updateMetadata).toHaveBeenCalledTimes(1);
      });
    });

    it("tags nothing and records nothing for a yearly plan Price, whatever else is in order", async () => {
      await rolledBack(platformSql, async (tx) => {
        const fake = fakeStripe({
          starter: untagged("starter", 20000, { interval: "year" }),
        });
        const result = await tagCurrentPrices(deps(tx, fake));
        expect(result.results.find((r) => r.priceKey === "starter")?.status).toBe(
          "unsupported_price",
        );
        expect(await planPriceHistory(tx, "starter", 10)).toHaveLength(0);
        expect(fake.calls.updateMetadata).not.toHaveBeenCalled();
      });
    });

    it("refuses a recurring setup fee and a one-time plan Price as unsupported, with no row and no write", async () => {
      await rolledBack(platformSql, async (tx) => {
        const fake = fakeStripe({
          starter: untagged("starter", 20000, {
            recurring: false,
            interval: null,
            intervalCount: null,
          }),
          setup_fee: untagged("setup_fee", 150000, {
            recurring: true,
            interval: "month",
            intervalCount: 1,
          }),
        });
        const result = await tagCurrentPrices(deps(tx, fake));
        expect(result.results.map((r) => r.status)).toEqual([
          "unsupported_price",
          "no_active_price",
          "unsupported_price",
        ]);
        expect(await planPriceHistory(tx, "starter", 10)).toHaveLength(0);
        expect(await planPriceHistory(tx, "setup_fee", 10)).toHaveLength(0);
        expect(fake.calls.updateMetadata).not.toHaveBeenCalled();
        expect(await productFor(tx, "starter")).toBeNull();
        expect(await productFor(tx, "setup_fee")).toBeNull();
      });
    });

    it("never re-tags a Price that already carries another key's tag", async () => {
      await rolledBack(platformSql, async (tx) => {
        const fake = fakeStripe({
          starter: untagged("starter", 20000, { planKeyTag: "growth" }),
        });
        const result = await tagCurrentPrices(deps(tx, fake));
        expect(result.results.find((r) => r.priceKey === "starter")?.status).toBe(
          "unsupported_price",
        );
        expect(await planPriceHistory(tx, "starter", 10)).toHaveLength(0);
        expect(fake.calls.updateMetadata).not.toHaveBeenCalled();
        expect(fake.active.get("starter_monthly")?.planKeyTag).toBe("growth");
      });
    });

    it("answers price_busy for a key whose lock is held and still tags the others", async () => {
      const holder = await holdLock("growth");
      try {
        await rolledBack(platformSql, async (tx) => {
          const fake = fakeStripe({
            starter: untagged("starter", 20000),
            growth: untagged("growth", 50000),
          });
          const result = await tagCurrentPrices(deps(tx, fake));
          expect(result.results.map((r) => r.status)).toEqual([
            "tagged",
            "price_busy",
            "no_active_price",
          ]);
          expect(await planPriceHistory(tx, "growth", 10)).toHaveLength(0);
        });
      } finally {
        await holder.release();
      }
    });
  });

  describe("create price", () => {
    it("creates the Product and the Price with the none key and appends a created row", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx);
        const fake = fakeStripe();
        const result = await createPrice(deps(tx, fake), {
          priceKey: "setup_fee",
          amountMinor: 150000,
        });
        expect(result.ok).toBe(true);
        expect(fake.calls.createProduct).toHaveBeenCalledWith(
          expect.objectContaining({ priceKey: "setup_fee", idempotencyKey: "product:setup_fee" }),
        );
        expect(fake.calls.createPrice.mock.calls[0]![0] as CreatePlatformPriceInput).toMatchObject({
          idempotencyKey: "price:setup_fee:none:150000",
          recurring: false,
          lookupKey: "setup_fee",
        });
        expect(await latestPlanPrice(tx, "setup_fee")).toMatchObject({
          reason: "created",
          previousStripePriceId: null,
          amountMinor: 150000,
        });
        expect(await productFor(tx, "setup_fee")).not.toBeNull();
      });
    });

    it("is refused when Stripe already has an active Price, or a history row exists", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx);
        const inStripe = fakeStripe({ setup_fee: untagged("setup_fee", 1000) });
        expect(
          await createPrice(deps(tx, inStripe), { priceKey: "setup_fee", amountMinor: 2000 }),
        ).toEqual({ ok: false, error: "price_exists" });
        expect(inStripe.calls.createPrice).not.toHaveBeenCalled();

        const empty = fakeStripe();
        await seedTagged(tx, fakeStripe(), "starter", 20000);
        expect(
          await createPrice(deps(tx, empty), { priceKey: "starter", amountMinor: 21000 }),
        ).toEqual({ ok: false, error: "price_exists" });
        expect(empty.calls.createPrice).not.toHaveBeenCalled();
        expect(await createPrice(deps(tx, empty), { priceKey: "growth", amountMinor: 0 })).toEqual({
          ok: false,
          error: "invalid_amount",
        });
      });
    });

    it("answers price_busy while the key's lock is held", async () => {
      const holder = await holdLock("setup_fee");
      try {
        await rolledBack(platformSql, async (tx) => {
          await withSettings(tx);
          const fake = fakeStripe();
          expect(
            await createPrice(deps(tx, fake), { priceKey: "setup_fee", amountMinor: 150000 }),
          ).toEqual({ ok: false, error: "price_busy" });
          expect(fake.calls.createPrice).not.toHaveBeenCalled();
          expect(fake.calls.createProduct).not.toHaveBeenCalled();
        });
      } finally {
        await holder.release();
      }
    });
  });

  describe("sync", () => {
    it("previews the active Price beside the newest row, and records it as synced and tagged", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx);
        const fake = fakeStripe();
        const known = await seedTagged(tx, fake, "starter", 20000);
        const dashboard = untagged("starter", 21000);
        fake.active.set("starter_monthly", dashboard);

        const rows = await previewSync(deps(tx, fake));
        const starter = rows.find((r) => r.priceKey === "starter")!;
        expect(starter).toMatchObject({
          differs: true,
          stripe: { priceId: dashboard.id, amountMinor: 21000, tagged: false, supported: true },
        });
        expect(starter.latest?.stripePriceId).toBe(known.id);
        expect(rows.find((r) => r.priceKey === "growth")).toMatchObject({
          stripe: null,
          latest: null,
          differs: false,
        });

        const recorded = await recordSync(deps(tx, fake), {
          priceKey: "starter",
          stripePriceId: dashboard.id,
        });
        expect(recorded.ok).toBe(true);
        expect(fake.calls.updateMetadata).toHaveBeenCalledWith(
          dashboard.id,
          { planKeyTag: "starter" },
          `tag:${dashboard.id}`,
        );
        expect(await latestPlanPrice(tx, "starter")).toMatchObject({
          reason: "synced",
          amountMinor: 21000,
          previousStripePriceId: known.id,
        });
      });
    });

    it("refuses to record when the active Price is no longer the one shown", async () => {
      await rolledBack(platformSql, async (tx) => {
        await withSettings(tx);
        const fake = fakeStripe({ starter: untagged("starter", 21000) });
        expect(
          await recordSync(deps(tx, fake), { priceKey: "starter", stripePriceId: "price_old" }),
        ).toEqual({ ok: false, error: "price_changed" });
        expect(await planPriceHistory(tx, "starter", 10)).toHaveLength(0);
      });
    });

    it("answers price_busy while the key's lock is held, and records nothing twice", async () => {
      await rolledBack(platformSql, async (tx) => {
        const fake = fakeStripe({ starter: untagged("starter", 21000) });
        const shown = fake.active.get("starter_monthly")!;
        const first = await recordSync(deps(tx, fake), {
          priceKey: "starter",
          stripePriceId: shown.id,
        });
        expect(first.ok).toBe(true);
        const again = await recordSync(deps(tx, fake), {
          priceKey: "starter",
          stripePriceId: shown.id,
        });
        expect(again).toEqual({ ok: true, price: null });
        expect(await planPriceHistory(tx, "starter", 10)).toHaveLength(1);
      });
      const holder = await holdLock("starter");
      try {
        await rolledBack(platformSql, async (tx) => {
          const fake = fakeStripe({ starter: untagged("starter", 21000) });
          expect(
            await recordSync(deps(tx, fake), {
              priceKey: "starter",
              stripePriceId: fake.active.get("starter_monthly")!.id,
            }),
          ).toEqual({ ok: false, error: "price_busy" });
        });
      } finally {
        await holder.release();
      }
    });

    it("refuses to record a Price the history cannot hold, a Price tagged as another key, or one whose interval does not fit", async () => {
      const cases: Array<[string, Partial<FakePrice>, "starter" | "setup_fee"]> = [
        ["non-AUD", { currency: "usd" }, "starter"],
        ["no fixed amount", { unitAmount: null }, "starter"],
        ["another key's tag", { planKeyTag: "growth" }, "starter"],
        ["a one-time plan", { recurring: false, interval: null, intervalCount: null }, "starter"],
        ["a yearly plan", { interval: "year" }, "starter"],
        ["a weekly plan", { interval: "week" }, "starter"],
        ["a plan billed every 2 months", { intervalCount: 2 }, "starter"],
        [
          "a recurring setup fee",
          { recurring: true, interval: "month", intervalCount: 1 },
          "setup_fee",
        ],
      ];
      for (const [label, extra, key] of cases) {
        await rolledBack(platformSql, async (tx) => {
          const price = untagged(key, 21000, extra);
          const fake = fakeStripe();
          fake.active.set(LOOKUP[key]!, price);
          expect(
            await recordSync(deps(tx, fake), { priceKey: key, stripePriceId: price.id }),
            label,
          ).toEqual({ ok: false, error: "unsupported_price" });
          expect(await planPriceHistory(tx, key, 10), label).toHaveLength(0);
          expect(fake.calls.updateMetadata, label).not.toHaveBeenCalled();
          expect(await productFor(tx, key), label).toBeNull();
        });
      }
    });
  });
});
