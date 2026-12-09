import type { Sql, TransactionSql } from "postgres";

import { BillingUnavailable, type StripeBilling, type StripePrice } from "../domain/port.js";
import {
  appendPlanPrice,
  latestPlanPrice,
  type PlanPrice,
  type PlanPriceKey,
} from "./plan-prices.js";
import { currentSettings } from "./settings.js";
import { productFor, recordProduct } from "./stripe-products.js";

export const PLAN_PRICE_KEYS: readonly PlanPriceKey[] = ["starter", "growth", "setup_fee"];

// Amounts are integer minor units (AUD cents): 1 cent to AUD 100,000.
export const MIN_AMOUNT_MINOR = 1;
export const MAX_AMOUNT_MINOR = 10_000_000;

const PRODUCT_NAMES: Record<PlanPriceKey, string> = {
  starter: "Starter",
  growth: "Growth",
  setup_fee: "Setup fee",
};

export type PriceOperationErrorCode =
  | "invalid_amount"
  | "same_amount"
  | "price_busy"
  | "price_changed"
  | "stripe_ahead"
  | "price_exists"
  | "not_tagged"
  // The plan has no Stripe lookup key: Stripe is not called and nothing is written.
  | "no_lookup_key"
  | "settings_missing"
  | "unsupported_price"
  | "no_active_price"
  // Stripe refused the request: nothing was changed.
  | "stripe_failed"
  // Stripe did not answer (timeout, network): it may have created the Price. Run Sync.
  | "stripe_unknown"
  // Stripe succeeded and the database write failed. Sync records it.
  | "recorded_in_stripe_only";

export type PriceOperationResult<T extends object = object> =
  ({ readonly ok: true } & T) | { readonly ok: false; readonly error: PriceOperationErrorCode };

// Test hook, in the style of `applySubscription`'s `afterLock`.
export interface PriceOperationHooks {
  // Runs after Stripe has created the Price and before the history row is appended.
  beforeAppend?: () => Promise<void>;
}

export interface PriceOperationDeps {
  // The platform SQL handle. A transaction handle is accepted too (savepoints are used then).
  readonly sql: Sql | TransactionSql;
  readonly stripe: StripeBilling;
  readonly operatorUserId: string;
  readonly now: Date;
  readonly hooks?: PriceOperationHooks;
}

class Refused extends Error {
  constructor(readonly code: PriceOperationErrorCode) {
    super(code);
  }
}

async function inTransaction<T>(
  sql: Sql | TransactionSql,
  fn: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  if ("savepoint" in sql) {
    return (await sql.savepoint(fn as never)) as T;
  }
  return (await sql.begin(fn as never)) as T;
}

/** Takes the per-key lock without waiting. Held until the transaction ends. */
async function tryLock(tx: TransactionSql, priceKey: PlanPriceKey): Promise<boolean> {
  const rows = await tx<{ locked: boolean }[]>`
    select pg_try_advisory_xact_lock(hashtextextended('price:' || ${priceKey}::text, 0)) as locked
  `;
  return rows[0]!.locked;
}

// The plan's Stripe lookup key, or null when the plan has no row or no key.
async function lookupKeyFor(
  tx: Sql | TransactionSql,
  priceKey: PlanPriceKey,
): Promise<string | null> {
  if (priceKey === "setup_fee") {
    return "setup_fee";
  }
  const rows = await tx<{ stripe_lookup_key: string | null }[]>`
    select stripe_lookup_key from platform.plans where key = ${priceKey}
  `;
  return rows[0]?.stripe_lookup_key || null;
}

function validAmount(amountMinor: number): boolean {
  return (
    Number.isInteger(amountMinor) &&
    amountMinor >= MIN_AMOUNT_MINOR &&
    amountMinor <= MAX_AMOUNT_MINOR
  );
}

// A Price the history table can record for this key: AUD, a fixed amount in range, and an
// interval that fits the key. Plans bill every one month; the setup fee is one-time.
function supported(
  price: StripePrice,
  priceKey: PlanPriceKey,
): price is StripePrice & { unitAmount: number } {
  return (
    price.currency.toLowerCase() === "aud" &&
    price.unitAmount !== null &&
    validAmount(price.unitAmount) &&
    (priceKey === "setup_fee"
      ? !price.recurring && price.interval === null
      : price.recurring && price.interval === "month" && price.intervalCount === 1)
  );
}

export type StripeFailure = "stripe_failed" | "stripe_unknown";

// A refusal from Stripe (we know nothing was created) is told apart from an answer that
// never came (Stripe may have created the Price). Anything unrecognised counts as unknown.
export function classifyStripeError(error: unknown): StripeFailure {
  if (error instanceof BillingUnavailable) {
    switch (error.code) {
      case "BILLING_KEY_UNAVAILABLE":
      case "BILLING_KEY_MODE_MISMATCH":
      case "STRIPE_AUTH":
      case "STRIPE_RATE_LIMIT":
      case "STRIPE_INVALID_REQUEST":
        return "stripe_failed";
      // STRIPE_IDEMPOTENCY is deliberately not listed: an idempotency conflict means an earlier
      // request with the same key may still be in flight and may yet create the Price, so the
      // outcome is unknown, not a refusal.
      default:
        return "stripe_unknown";
    }
  }
  return "stripe_unknown";
}

async function stripeCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new Refused(classifyStripeError(error));
  }
}

function refusal(error: unknown): { ok: false; error: PriceOperationErrorCode } | null {
  if (error instanceof Refused) {
    return { ok: false, error: error.code };
  }
  return null;
}

async function ensureProduct(
  tx: TransactionSql,
  deps: PriceOperationDeps,
  priceKey: PlanPriceKey,
): Promise<string> {
  const existing = await productFor(tx, priceKey);
  if (existing) {
    return existing.stripeProductId;
  }
  const created = await stripeCall(() =>
    deps.stripe.createPlatformProduct({
      priceKey,
      name: PRODUCT_NAMES[priceKey],
      idempotencyKey: `product:${priceKey}`,
    }),
  );
  return (await recordProduct(tx, priceKey, created.id)).stripeProductId;
}

export type TagStatus =
  | "tagged"
  | "unchanged"
  | "no_active_price"
  | "no_lookup_key"
  | "unsupported_price"
  | "price_busy"
  | "stripe_failed"
  | "stripe_unknown";

export interface TagResult {
  readonly priceKey: PlanPriceKey;
  readonly status: TagStatus;
}

/**
 * Adds `metadata.ch_plan_key` to the active Price of each key, records its Product, and
 * appends the first history row. Keys are taken one at a time; running it twice changes nothing.
 */
export async function tagCurrentPrices(
  deps: PriceOperationDeps,
): Promise<{ readonly results: readonly TagResult[] }> {
  const results: TagResult[] = [];
  for (const priceKey of PLAN_PRICE_KEYS) {
    try {
      const status = await inTransaction(deps.sql, (tx) => tagOne(tx, deps, priceKey));
      results.push({ priceKey, status });
    } catch (error) {
      if (error instanceof Refused) {
        results.push({ priceKey, status: error.code as TagStatus });
        continue;
      }
      throw error;
    }
  }
  return { results };
}

async function tagOne(
  tx: TransactionSql,
  deps: PriceOperationDeps,
  priceKey: PlanPriceKey,
): Promise<TagStatus> {
  if (!(await tryLock(tx, priceKey))) {
    return "price_busy";
  }
  const lookupKey = await lookupKeyFor(tx, priceKey);
  if (lookupKey === null) {
    return "no_lookup_key";
  }
  const price = await stripeCall(() => deps.stripe.findPriceByLookupKey(lookupKey));
  if (price === null) {
    return "no_active_price";
  }
  // A Price the plan_prices checks would refuse, or one tagged as something else, is never
  // touched, so nothing fails half-way.
  if (!supported(price, priceKey) || (price.planKeyTag !== null && price.planKeyTag !== priceKey)) {
    return "unsupported_price";
  }

  let changed = false;
  if (price.planKeyTag === null) {
    await stripeCall(() =>
      deps.stripe.updatePriceMetadata(price.id, { planKeyTag: priceKey }, `tag:${price.id}`),
    );
    changed = true;
  }
  if ((await productFor(tx, priceKey)) === null) {
    await recordProduct(tx, priceKey, price.productId);
    changed = true;
  }
  const latest = await latestPlanPrice(tx, priceKey);
  if (latest?.stripePriceId !== price.id) {
    await appendPlanPrice(tx, {
      priceKey,
      amountMinor: price.unitAmount,
      stripePriceId: price.id,
      previousStripePriceId: latest?.stripePriceId ?? null,
      reason: "tagged",
      operatorUserId: deps.operatorUserId,
      createdAt: deps.now,
    });
    changed = true;
  }
  return changed ? "tagged" : "unchanged";
}

export interface CreatePriceInput {
  readonly priceKey: PlanPriceKey;
  readonly amountMinor: number;
}

/** The first Price for a key that has none in Stripe and no history. */
export async function createPrice(
  deps: PriceOperationDeps,
  input: CreatePriceInput,
): Promise<PriceOperationResult<{ readonly price: PlanPrice }>> {
  if (!validAmount(input.amountMinor)) {
    return { ok: false, error: "invalid_amount" };
  }
  return writePrice(deps, input.priceKey, input.amountMinor, async (tx, lookupKey) => {
    if ((await latestPlanPrice(tx, input.priceKey)) !== null) {
      throw new Refused("price_exists");
    }
    if ((await stripeCall(() => deps.stripe.findPriceByLookupKey(lookupKey))) !== null) {
      throw new Refused("price_exists");
    }
    return { previousPriceId: null, reason: "created" };
  });
}

export interface ChangePriceInput {
  readonly priceKey: PlanPriceKey;
  readonly amountMinor: number;
  readonly expectedCurrentPriceId: string;
}

export async function changePrice(
  deps: PriceOperationDeps,
  input: ChangePriceInput,
): Promise<PriceOperationResult<{ readonly price: PlanPrice }>> {
  if (!validAmount(input.amountMinor)) {
    return { ok: false, error: "invalid_amount" };
  }
  const before = await latestPlanPrice(deps.sql, input.priceKey);
  if (before === null) {
    return { ok: false, error: "not_tagged" };
  }
  if (before.amountMinor === input.amountMinor) {
    return { ok: false, error: "same_amount" };
  }
  return writePrice(deps, input.priceKey, input.amountMinor, async (tx, lookupKey) => {
    // Under the lock: the history, then Stripe, must both still show the Price the
    // operator was looking at.
    const latest = await latestPlanPrice(tx, input.priceKey);
    if (latest === null || latest.stripePriceId !== input.expectedCurrentPriceId) {
      throw new Refused("price_changed");
    }
    const active = await stripeCall(() => deps.stripe.findPriceByLookupKey(lookupKey));
    if (active === null || active.id !== latest.stripePriceId) {
      throw new Refused("stripe_ahead");
    }
    return { previousPriceId: latest.stripePriceId, reason: "changed" };
  });
}

type Checked = { previousPriceId: string | null; reason: "created" | "changed" };

// The shared write: lock, the caller's checks, Stripe create, history row, commit.
async function writePrice(
  deps: PriceOperationDeps,
  priceKey: PlanPriceKey,
  amountMinor: number,
  check: (tx: TransactionSql, lookupKey: string) => Promise<Checked>,
): Promise<PriceOperationResult<{ readonly price: PlanPrice }>> {
  let stripeCreated = false;
  try {
    const price = await inTransaction(deps.sql, async (tx) => {
      if (!(await tryLock(tx, priceKey))) {
        throw new Refused("price_busy");
      }
      const lookupKey = await lookupKeyFor(tx, priceKey);
      if (lookupKey === null) {
        throw new Refused("no_lookup_key");
      }
      const checked = await check(tx, lookupKey);
      const settings = await currentSettings(tx);
      if (settings === null) {
        throw new Refused("settings_missing");
      }
      const productId = await ensureProduct(tx, deps, priceKey);
      const created = await stripeCall(() =>
        deps.stripe.createPlatformPrice({
          productId,
          amountMinor,
          recurring: priceKey !== "setup_fee",
          taxBehavior: settings.pricesIncludeGst ? "inclusive" : "exclusive",
          lookupKey,
          planKeyTag: priceKey,
          idempotencyKey: `price:${priceKey}:${checked.previousPriceId ?? "none"}:${amountMinor}`,
        }),
      );
      stripeCreated = true;
      // An idempotent replay answers with the Price made the first time. If another Price has
      // taken the lookup key since, this one does not hold it: nothing is recorded as current.
      if (created.lookupKey !== lookupKey) {
        throw new Refused("stripe_ahead");
      }
      await deps.hooks?.beforeAppend?.();
      return appendPlanPrice(tx, {
        priceKey,
        amountMinor,
        stripePriceId: created.id,
        previousStripePriceId: checked.previousPriceId,
        reason: checked.reason,
        operatorUserId: deps.operatorUserId,
        createdAt: deps.now,
      });
    });
    return { ok: true, price };
  } catch (error) {
    const refused = refusal(error);
    if (refused) {
      return refused;
    }
    if (stripeCreated) {
      return { ok: false, error: "recorded_in_stripe_only" };
    }
    throw error;
  }
}

export interface SyncRow {
  readonly priceKey: PlanPriceKey;
  // Null for a plan with no Stripe lookup key: then `stripe` is null and `differs` is false.
  readonly lookupKey: string | null;
  // The active Stripe Price, or null when Stripe has none for the key.
  readonly stripe: {
    readonly priceId: string;
    readonly amountMinor: number | null;
    readonly currency: string;
    readonly tagged: boolean;
    readonly supported: boolean;
  } | null;
  readonly latest: PlanPrice | null;
  // True when Stripe's active Price is not the Price the newest history row names.
  readonly differs: boolean;
}

/** Reads Stripe and the history for each key. Writes nothing. A Stripe failure throws. */
export async function previewSync(
  deps: Pick<PriceOperationDeps, "sql" | "stripe">,
): Promise<readonly SyncRow[]> {
  const rows: SyncRow[] = [];
  for (const priceKey of PLAN_PRICE_KEYS) {
    const lookupKey = await lookupKeyFor(deps.sql, priceKey);
    if (lookupKey === null) {
      rows.push({
        priceKey,
        lookupKey: null,
        stripe: null,
        latest: await latestPlanPrice(deps.sql, priceKey),
        differs: false,
      });
      continue;
    }
    const price = await deps.stripe.findPriceByLookupKey(lookupKey);
    const latest = await latestPlanPrice(deps.sql, priceKey);
    rows.push({
      priceKey,
      lookupKey,
      stripe: price
        ? {
            priceId: price.id,
            amountMinor: price.unitAmount,
            currency: price.currency,
            tagged: price.planKeyTag === priceKey,
            supported: supported(price, priceKey),
          }
        : null,
      latest,
      differs: price === null ? latest !== null : latest?.stripePriceId !== price.id,
    });
  }
  return rows;
}

export interface RecordSyncInput {
  readonly priceKey: PlanPriceKey;
  // The Price the operator saw in the preview.
  readonly stripePriceId: string;
}

/** Records the Price Stripe holds now. Refuses if it is no longer the one the operator saw. */
export async function recordSync(
  deps: PriceOperationDeps,
  input: RecordSyncInput,
): Promise<PriceOperationResult<{ readonly price: PlanPrice | null }>> {
  const { priceKey } = input;
  try {
    return await inTransaction(deps.sql, async (tx) => {
      if (!(await tryLock(tx, priceKey))) {
        throw new Refused("price_busy");
      }
      const lookupKey = await lookupKeyFor(tx, priceKey);
      if (lookupKey === null) {
        throw new Refused("no_lookup_key");
      }
      const active = await stripeCall(() => deps.stripe.findPriceByLookupKey(lookupKey));
      if (active === null || active.id !== input.stripePriceId) {
        throw new Refused("price_changed");
      }
      if (
        !supported(active, priceKey) ||
        (active.planKeyTag !== null && active.planKeyTag !== priceKey)
      ) {
        throw new Refused("unsupported_price");
      }
      if (active.planKeyTag === null) {
        await stripeCall(() =>
          deps.stripe.updatePriceMetadata(active.id, { planKeyTag: priceKey }, `tag:${active.id}`),
        );
      }
      if ((await productFor(tx, priceKey)) === null) {
        await recordProduct(tx, priceKey, active.productId);
      }
      const latest = await latestPlanPrice(tx, priceKey);
      if (latest?.stripePriceId === active.id) {
        return { ok: true as const, price: null };
      }
      const price = await appendPlanPrice(tx, {
        priceKey,
        amountMinor: active.unitAmount,
        stripePriceId: active.id,
        previousStripePriceId: latest?.stripePriceId ?? null,
        reason: "synced",
        operatorUserId: deps.operatorUserId,
        createdAt: deps.now,
      });
      return { ok: true as const, price };
    });
  } catch (error) {
    const refused = refusal(error);
    if (refused) {
      return refused;
    }
    throw error;
  }
}
