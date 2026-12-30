import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";
import type { Sql, TransactionSql } from "postgres";

import {
  changeMode,
  findByCustomer,
  findBySubscription,
  linkSubscription,
  markSetupFeePaid,
  readAccount,
  readBillingSummaries,
  setAccountTaxRate,
  setMode,
} from "./accounts.js";
import { claimCheckoutSlot } from "./checkout-slot.js";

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

function orgSlug(): string {
  counter += 1;
  return `org-${counter}-${newId().replaceAll("-", "").toLowerCase()}`;
}

async function createTestOrg(sql: Sql): Promise<string> {
  const orgId = newId();
  await sql`
    insert into platform.organisations (id, slug, region, kind)
    values (${orgId}::uuid, ${orgSlug()}, 'au', 'explicit')
  `;
  return orgId;
}

describe("accounts repository integration", () => {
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

  it("readAccount returns null for org without account; setMode inserts and updates mode", async () => {
    const orgId = await createTestOrg(platformSql);

    const initial = await readAccount(platformSql, orgId);
    expect(initial).toBeNull();

    const created = await setMode(platformSql, orgId, "self_serve");
    expect(created.organisationId).toBe(orgId);
    expect(created.mode).toBe("self_serve");

    const read = await readAccount(platformSql, orgId);
    expect(read).not.toBeNull();
    expect(read?.organisationId).toBe(orgId);
    expect(read?.mode).toBe("self_serve");

    const updated = await setMode(platformSql, orgId, "invoiced");
    expect(updated.mode).toBe("invoiced");

    const readAgain = await readAccount(platformSql, orgId);
    expect(readAgain?.mode).toBe("invoiced");
  });

  it("an invoiced organisation and a missing row both return invoiced; an unknown organisation returns missing", async () => {
    // 1. Unknown organisation (not in platform.organisations)
    const unknownOrgId = newId();
    const missingRes = await linkSubscription(
      platformSql,
      unknownOrgId,
      token("cus"),
      token("sub"),
      "active",
    );
    expect(missingRes).toBe("missing");

    // 2. Existing organisation with no row in platform.billing_accounts (missing row = invoiced)
    const orgMissingAccount = await createTestOrg(platformSql);
    const noRowRes = await linkSubscription(
      platformSql,
      orgMissingAccount,
      token("cus"),
      token("sub"),
      "active",
    );
    expect(noRowRes).toBe("invoiced");

    // 3. Organisation with explicit mode = invoiced
    const orgInvoiced = await createTestOrg(platformSql);
    await setMode(platformSql, orgInvoiced, "invoiced");
    const invoicedRes = await linkSubscription(
      platformSql,
      orgInvoiced,
      token("cus"),
      token("sub"),
      "active",
    );
    expect(invoicedRes).toBe("invoiced");
  });

  it("link to an empty account, then link the same subscription again: both linked; satisfies extra id+status rule", async () => {
    const orgId = await createTestOrg(platformSql);
    await setMode(platformSql, orgId, "self_serve");

    const customerId = token("cus");
    const subscriptionId = token("sub");

    // Link to empty account
    const res1 = await linkSubscription(platformSql, orgId, customerId, subscriptionId, "active");
    expect(res1).toBe("linked");

    // Extra rule (L2): after linkSubscription returns linked, stripe_subscription_id and stripe_status are both non-null
    const row = await readAccount(platformSql, orgId);
    expect(row).not.toBeNull();
    expect(row?.stripeSubscriptionId).toBe(subscriptionId);
    expect(row?.stripeStatus).toBe("active");
    expect(row?.stripeCustomerId).toBe(customerId);

    // Link same subscription again: both linked
    const res2 = await linkSubscription(platformSql, orgId, customerId, subscriptionId, "active");
    expect(res2).toBe("linked");

    const rowAfter = await readAccount(platformSql, orgId);
    expect(rowAfter?.stripeSubscriptionId).toBe(subscriptionId);
    expect(rowAfter?.stripeStatus).toBe("active");

    // findBySubscription and findByCustomer find the account
    const foundBySub = await findBySubscription(platformSql, subscriptionId);
    expect(foundBySub?.organisationId).toBe(orgId);

    const foundByCus = await findByCustomer(platformSql, customerId);
    expect(foundByCus?.organisationId).toBe(orgId);

    const notFoundSub = await findBySubscription(platformSql, token("sub_none"));
    expect(notFoundSub).toBeNull();

    const notFoundCus = await findByCustomer(platformSql, token("cus_none"));
    expect(notFoundCus).toBeNull();
  });

  it("pin 9: a different subscription while stored is active returns duplicate, first link kept", async () => {
    const orgId = await createTestOrg(platformSql);
    await setMode(platformSql, orgId, "self_serve");

    const customer1 = token("cus");
    const sub1 = token("sub");
    await linkSubscription(platformSql, orgId, customer1, sub1, "active");

    const customer2 = token("cus");
    const sub2 = token("sub");
    const res = await linkSubscription(platformSql, orgId, customer2, sub2, "active");
    expect(res).toBe("duplicate");

    // First subscription kept
    const current = await readAccount(platformSql, orgId);
    expect(current?.stripeSubscriptionId).toBe(sub1);
    expect(current?.stripeCustomerId).toBe(customer1);
    expect(current?.stripeStatus).toBe("active");
  });

  it("pin 9: a different subscription while stored is past_due returns duplicate, first link kept", async () => {
    const orgId = await createTestOrg(platformSql);
    await setMode(platformSql, orgId, "self_serve");

    const customer1 = token("cus");
    const sub1 = token("sub");
    await linkSubscription(platformSql, orgId, customer1, sub1, "past_due");

    const customer2 = token("cus");
    const sub2 = token("sub");
    const res = await linkSubscription(platformSql, orgId, customer2, sub2, "active");
    expect(res).toBe("duplicate");

    // First subscription kept
    const current = await readAccount(platformSql, orgId);
    expect(current?.stripeSubscriptionId).toBe(sub1);
    expect(current?.stripeCustomerId).toBe(customer1);
    expect(current?.stripeStatus).toBe("past_due");
  });

  it("stored canceled, then incomplete_expired: new subscription replaces it (linked), clears unpaid_since and grace_until", async () => {
    const orgId = await createTestOrg(platformSql);
    await setMode(platformSql, orgId, "self_serve");

    const customer1 = token("cus");
    const sub1 = token("sub");
    await linkSubscription(platformSql, orgId, customer1, sub1, "canceled");

    // Artificially set unpaid_since and grace_until to simulate unpaid history
    const unpaidTime = new Date("2026-10-10T00:00:00.000Z");
    const graceTime = new Date("2026-10-17T00:00:00.000Z");
    await platformSql`
      update platform.billing_accounts
      set unpaid_since = ${unpaidTime}, grace_until = ${graceTime}
      where organisation_id = ${orgId}::uuid
    `;

    const customer2 = token("cus");
    const sub2 = token("sub");
    const res1 = await linkSubscription(platformSql, orgId, customer2, sub2, "active");
    expect(res1).toBe("linked");

    const rowAfterCanceled = await readAccount(platformSql, orgId);
    expect(rowAfterCanceled?.stripeSubscriptionId).toBe(sub2);
    expect(rowAfterCanceled?.stripeCustomerId).toBe(customer2);
    expect(rowAfterCanceled?.stripeStatus).toBe("active");
    expect(rowAfterCanceled?.unpaidSince).toBeNull();
    expect(rowAfterCanceled?.graceUntil).toBeNull();

    // Now set status to incomplete_expired and re-populate unpaid_since / grace_until
    await platformSql`
      update platform.billing_accounts
      set
        stripe_status = 'incomplete_expired',
        unpaid_since = ${unpaidTime},
        grace_until = ${graceTime}
      where organisation_id = ${orgId}::uuid
    `;

    const customer3 = token("cus");
    const sub3 = token("sub");
    const res2 = await linkSubscription(platformSql, orgId, customer3, sub3, "incomplete");
    expect(res2).toBe("linked");

    const rowAfterIncompleteExpired = await readAccount(platformSql, orgId);
    expect(rowAfterIncompleteExpired?.stripeSubscriptionId).toBe(sub3);
    expect(rowAfterIncompleteExpired?.stripeCustomerId).toBe(customer3);
    expect(rowAfterIncompleteExpired?.stripeStatus).toBe("incomplete");
    expect(rowAfterIncompleteExpired?.unpaidSince).toBeNull();
    expect(rowAfterIncompleteExpired?.graceUntil).toBeNull();
  });

  it("linkSubscription rejects empty or null status to enforce non-null status invariant", async () => {
    const orgId = await createTestOrg(platformSql);
    await setMode(platformSql, orgId, "self_serve");

    await expect(
      linkSubscription(platformSql, orgId, token("cus"), token("sub"), ""),
    ).rejects.toThrow();

    await expect(
      linkSubscription(platformSql, orgId, token("cus"), token("sub"), null as unknown as string),
    ).rejects.toThrow();
  });

  it("two organisations: linking in A never touches B", async () => {
    const orgA = await createTestOrg(platformSql);
    const orgB = await createTestOrg(platformSql);
    await setMode(platformSql, orgA, "self_serve");
    await setMode(platformSql, orgB, "self_serve");

    const cusA = token("cus");
    const subA = token("sub");
    const cusB = token("cus");
    const subB = token("sub");

    // Link A and B with their own subscriptions
    await linkSubscription(platformSql, orgA, cusA, subA, "active");
    await linkSubscription(platformSql, orgB, cusB, subB, "active");

    const accountBBefore = await readAccount(platformSql, orgB);
    expect(accountBBefore?.stripeSubscriptionId).toBe(subB);
    expect(accountBBefore?.stripeCustomerId).toBe(cusB);

    // Re-link or update org A (simulate A cancels and gets new sub)
    await platformSql`
      update platform.billing_accounts
      set stripe_status = 'canceled'
      where organisation_id = ${orgA}::uuid
    `;
    const cusA2 = token("cus");
    const subA2 = token("sub");
    const resA = await linkSubscription(platformSql, orgA, cusA2, subA2, "active");
    expect(resA).toBe("linked");

    // Org B is completely unchanged
    const accountBAfter = await readAccount(platformSql, orgB);
    expect(accountBAfter?.stripeSubscriptionId).toBe(subB);
    expect(accountBAfter?.stripeCustomerId).toBe(cusB);
    expect(accountBAfter?.stripeStatus).toBe("active");

    // Attempting duplicate in A leaves B untouched
    const cusA3 = token("cus");
    const subA3 = token("sub");
    await linkSubscription(platformSql, orgA, cusA3, subA3, "active");

    const accountBFinal = await readAccount(platformSql, orgB);
    expect(accountBFinal?.stripeSubscriptionId).toBe(subB);
    expect(accountBFinal?.stripeCustomerId).toBe(cusB);
  });

  it("linkSubscription serialises on row lock: concurrent link sees committed subscription as duplicate", async () => {
    const orgId = await createTestOrg(platformSql);
    await setMode(platformSql, orgId, "self_serve");

    const holder = await platformSql.reserve();
    let committed = false;
    try {
      await holder`begin`;
      await holder`
        select organisation_id
        from platform.billing_accounts
        where organisation_id = ${orgId}::uuid
        for update
      `;

      const cusB = token("cus");
      const subB = token("sub");
      const linkPromise = linkSubscription(platformSql, orgId, cusB, subB, "active");

      let lockCount = 0;
      for (let i = 0; i < 5000; i++) {
        const rows = await platformSql<{ count: string }[]>`
          select count(*)::text as count
          from pg_stat_activity
          where wait_event_type = 'Lock'
            and query like '%billing_accounts%'
            and pid != pg_backend_pid()
        `;
        lockCount = Number(rows[0]?.count ?? "0");
        if (lockCount === 1) {
          break;
        }
      }
      expect(lockCount).toBe(1);

      const cusA = token("cus");
      const subA = token("sub");
      await holder`
        update platform.billing_accounts
        set
          stripe_customer_id = ${cusA},
          stripe_subscription_id = ${subA},
          stripe_status = 'active'
        where organisation_id = ${orgId}::uuid
      `;
      await holder`commit`;
      committed = true;

      const res = await linkPromise;
      expect(res).toBe("duplicate");

      const stored = await readAccount(platformSql, orgId);
      expect(stored?.stripeSubscriptionId).toBe(subA);
      expect(stored?.stripeCustomerId).toBe(cusA);
    } finally {
      if (!committed) {
        try {
          await holder`rollback`;
        } catch {
          // ignore
        }
      }
      holder.release();
    }
  });

  it("setAccountTaxRate updates only that organisation's tax_rate_id; org B unchanged", async () => {
    const orgA = await createTestOrg(platformSql);
    const orgB = await createTestOrg(platformSql);
    await setMode(platformSql, orgA, "self_serve");
    await setMode(platformSql, orgB, "self_serve");

    const taxRateA = token("txr");
    await setAccountTaxRate(platformSql, orgA, taxRateA);

    const accountA = await readAccount(platformSql, orgA);
    expect(accountA?.taxRateId).toBe(taxRateA);

    const accountB = await readAccount(platformSql, orgB);
    expect(accountB?.taxRateId).toBeNull();
  });

  it("markSetupFeePaid records the first payment only; a replay keeps the first time", async () => {
    const orgId = await createTestOrg(platformSql);
    await setMode(platformSql, orgId, "self_serve");
    const first = new Date("2026-12-01T01:00:00.000Z");
    const later = new Date("2026-12-02T02:00:00.000Z");

    expect(await markSetupFeePaid(platformSql, orgId, first)).toBe(true);
    expect(await markSetupFeePaid(platformSql, orgId, later)).toBe(false);

    const rows = await platformSql<{ setup_fee_paid_at: Date }[]>`
      select setup_fee_paid_at from platform.billing_accounts where organisation_id = ${orgId}::uuid
    `;
    expect(rows[0]?.setup_fee_paid_at.toISOString()).toBe(first.toISOString());
  });

  it("markSetupFeePaid touches only that organisation and nothing when there is no account", async () => {
    const orgA = await createTestOrg(platformSql);
    const orgB = await createTestOrg(platformSql);
    const noAccount = await createTestOrg(platformSql);
    await setMode(platformSql, orgA, "self_serve");
    await setMode(platformSql, orgB, "self_serve");

    expect(await markSetupFeePaid(platformSql, noAccount, new Date())).toBe(false);
    expect(await markSetupFeePaid(platformSql, orgA, new Date())).toBe(true);

    const rows = await platformSql<{ organisation_id: string; setup_fee_paid_at: Date | null }[]>`
      select organisation_id, setup_fee_paid_at from platform.billing_accounts
      where organisation_id in (${orgA}::uuid, ${orgB}::uuid)
    `;
    const byOrg = new Map(rows.map((r) => [r.organisation_id, r.setup_fee_paid_at]));
    expect(byOrg.get(orgA)).not.toBeNull();
    expect(byOrg.get(orgB)).toBeNull();
  });
  it("readBillingSummaries gives the derived state, plan and quantity of many organisations in one read", async () => {
    const now = new Date("2026-12-10T00:00:00.000Z");
    const paying = await createTestOrg(platformSql);
    const readOnly = await createTestOrg(platformSql);
    const grace = await createTestOrg(platformSql);
    const invoiced = await createTestOrg(platformSql);
    const noSubscription = await createTestOrg(platformSql);
    const noAccount = await createTestOrg(platformSql);

    for (const [orgId, status, graceUntil] of [
      [paying, "active", null],
      [readOnly, "canceled", null],
      [grace, "unpaid", new Date("2026-12-20T00:00:00.000Z")],
    ] as const) {
      await setMode(platformSql, orgId, "self_serve");
      await linkSubscription(platformSql, orgId, token("cus"), token("sub"), status);
      await platformSql`
        update platform.billing_accounts
        set plan_lookup_key = 'starter_monthly', quantity = 3, grace_until = ${graceUntil}
        where organisation_id = ${orgId}::uuid
      `;
    }
    await setMode(platformSql, invoiced, "invoiced");
    await setMode(platformSql, noSubscription, "self_serve");

    const summaries = await readBillingSummaries(
      platformSql,
      [paying, readOnly, grace, invoiced, noSubscription, noAccount],
      now,
    );
    expect(summaries.get(paying)).toEqual({
      state: "ok",
      planLookupKey: "starter_monthly",
      quantity: 3,
    });
    expect(summaries.get(readOnly)?.state).toBe("read_only");
    expect(summaries.get(grace)?.state).toBe("grace");
    expect(summaries.get(invoiced)).toEqual({
      state: "invoiced",
      planLookupKey: null,
      quantity: null,
    });
    expect(summaries.get(noSubscription)?.state).toBe("none");
    // No account: absent, so the console says "Not set up".
    expect(summaries.has(noAccount)).toBe(false);
    expect(await readBillingSummaries(platformSql, [], now)).toEqual(new Map());
  });

  async function row(orgId: string) {
    const rows = await platformSql<{ mode: string; checkout_session_id: string | null }[]>`
      select mode, checkout_session_id from platform.billing_accounts
      where organisation_id = ${orgId}::uuid
    `;
    return rows[0];
  }

  // Until `count` statements wait for a lock.
  async function lockWaiters(count: number): Promise<void> {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const rows = await platformSql<{ waiting: number }[]>`
        select count(distinct pid)::int as waiting from pg_locks where not granted
      `;
      if ((rows[0]?.waiting ?? 0) >= count) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`fewer than ${count} statements are waiting for a lock`);
  }

  // Holds the account's row lock on its own connection while `during` runs, then writes and commits.
  async function underRowLock<T>(
    orgId: string,
    write: (tx: TransactionSql) => Promise<unknown>,
    during: () => Promise<T>,
  ): Promise<T> {
    const other = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      let pending: Promise<T> | undefined;
      await other.begin(async (tx) => {
        await tx`
          select 1 from platform.billing_accounts
          where organisation_id = ${orgId}::uuid for update
        `;
        pending = during();
        await lockWaiters(1);
        await write(tx);
      });
      return await pending!;
    } finally {
      await other.end({ timeout: 1 });
    }
  }

  const liveSubscription = (sql: Sql | TransactionSql, orgId: string, status: string) => sql`
    update platform.billing_accounts
    set stripe_subscription_id = ${token("sub")}, stripe_status = ${status}
    where organisation_id = ${orgId}::uuid
  `;

  it("changeMode changes to card and back, with and without a record", async () => {
    const without = await createTestOrg(platformSql);
    expect(await changeMode(platformSql, without, "self_serve")).toBe("changed");
    expect((await row(without))?.mode).toBe("self_serve");
    expect(await changeMode(platformSql, without, "invoiced")).toBe("changed");
    expect((await row(without))?.mode).toBe("invoiced");

    const withRecord = await createTestOrg(platformSql);
    await setMode(platformSql, withRecord, "invoiced");
    expect(await changeMode(platformSql, withRecord, "self_serve")).toBe("changed");
    expect((await row(withRecord))?.mode).toBe("self_serve");
    expect(await changeMode(platformSql, withRecord, "invoiced")).toBe("changed");
    expect((await row(withRecord))?.mode).toBe("invoiced");
  });

  it("changeMode refuses a change that changes nothing", async () => {
    const orgId = await createTestOrg(platformSql);
    // No record means the client pays by invoice already.
    expect(await changeMode(platformSql, orgId, "invoiced")).toBe("unchanged");
    await setMode(platformSql, orgId, "self_serve");
    expect(await changeMode(platformSql, orgId, "self_serve")).toBe("unchanged");
  });

  it("changeMode refuses the change to invoice while a subscription is live", async () => {
    for (const status of ["active", "trialing", "past_due", "unpaid", "incomplete"]) {
      const orgId = await createTestOrg(platformSql);
      await setMode(platformSql, orgId, "self_serve");
      await liveSubscription(platformSql, orgId, status);
      expect(await changeMode(platformSql, orgId, "invoiced"), status).toBe("live_subscription");
      expect((await row(orgId))?.mode).toBe("self_serve");
    }
    for (const status of ["canceled", "incomplete_expired"]) {
      const orgId = await createTestOrg(platformSql);
      await setMode(platformSql, orgId, "self_serve");
      await liveSubscription(platformSql, orgId, status);
      expect(await changeMode(platformSql, orgId, "invoiced"), status).toBe("changed");
    }
  });

  it("changeMode refuses the change to invoice while a payment page is held, until it lapses", async () => {
    const orgId = await createTestOrg(platformSql);
    await setMode(platformSql, orgId, "self_serve");
    expect(await claimCheckoutSlot(platformSql, orgId, newId())).not.toBeNull();
    expect(await changeMode(platformSql, orgId, "invoiced")).toBe("checkout_open");
    expect((await row(orgId))?.mode).toBe("self_serve");

    await platformSql`
      update platform.billing_accounts set checkout_session_expires_at = now() - interval '1 second'
      where organisation_id = ${orgId}::uuid
    `;
    expect(await changeMode(platformSql, orgId, "invoiced")).toBe("changed");
  });

  it("changeMode refuses either change while special pricing or a price move is open", async () => {
    for (const mode of ["self_serve", "invoiced"] as const) {
      const target = mode === "self_serve" ? "invoiced" : "self_serve";
      const special = await createTestOrg(platformSql);
      await setMode(platformSql, special, mode);
      await platformSql`
        insert into platform.special_prices (
          id, organisation_id, kind, percent_off, plan_key, duration, starts, reason,
          invoice_label, state, created_by, created_at
        ) values (
          ${newId()}, ${special}::uuid, 'percent_off', 20, 'growth', 'forever', 'next_invoice',
          'partner', 'Partner discount', 'waiting', ${newId()}, now()
        )
      `;
      expect(await changeMode(platformSql, special, target)).toBe("open_change");
      expect((await row(special))?.mode).toBe(mode);

      const moved = await createTestOrg(platformSql);
      await setMode(platformSql, moved, mode);
      await platformSql`
        insert into platform.price_moves (
          id, organisation_id, plan_key, from_stripe_price_id, to_stripe_price_id,
          from_amount_minor, to_amount_minor, quantity, state, created_by, created_at
        ) values (
          ${newId()}, ${moved}::uuid, 'growth', ${token("price")}, ${token("price")}, 100, 200, 1,
          'queued', ${newId()}, now()
        )
      `;
      expect(await changeMode(platformSql, moved, target)).toBe("open_change");
      expect((await row(moved))?.mode).toBe(mode);
    }
  });

  it("changeMode sees a subscription linked while it waits for the row", async () => {
    const orgId = await createTestOrg(platformSql);
    await setMode(platformSql, orgId, "self_serve");
    const answer = await underRowLock(
      orgId,
      (tx) => liveSubscription(tx, orgId, "active"),
      () => changeMode(platformSql, orgId, "invoiced"),
    );
    expect(answer).toBe("live_subscription");
    expect((await row(orgId))?.mode).toBe("self_serve");
  });

  it("two changes at once leave one winner", async () => {
    const orgId = await createTestOrg(platformSql);
    await setMode(platformSql, orgId, "invoiced");
    const one = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    const two = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    const blocker = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      let both: Promise<string[]> | undefined;
      await blocker.begin(async (tx) => {
        await tx`
          select 1 from platform.billing_accounts
          where organisation_id = ${orgId}::uuid for update
        `;
        both = Promise.all([
          changeMode(one, orgId, "self_serve"),
          changeMode(two, orgId, "self_serve"),
        ]);
        await lockWaiters(2);
      });
      expect((await both!).sort()).toEqual(["changed", "unchanged"]);
      expect((await row(orgId))?.mode).toBe("self_serve");
    } finally {
      await Promise.all([one, two, blocker].map((sql) => sql.end({ timeout: 1 })));
    }
  });

  it("claimCheckoutSlot takes no slot for a client who pays by invoice", async () => {
    const orgId = await createTestOrg(platformSql);
    await setMode(platformSql, orgId, "invoiced");
    expect(await claimCheckoutSlot(platformSql, orgId, newId())).toBeNull();
    expect((await row(orgId))?.checkout_session_id).toBeNull();
  });

  it("claimCheckoutSlot sees a change to invoice made while it waits for the row", async () => {
    const orgId = await createTestOrg(platformSql);
    await setMode(platformSql, orgId, "self_serve");
    const claim = await underRowLock(
      orgId,
      (tx) => tx`
        update platform.billing_accounts set mode = 'invoiced'
        where organisation_id = ${orgId}::uuid
      `,
      () => claimCheckoutSlot(platformSql, orgId, newId()),
    );
    expect(claim).toBeNull();
    expect((await row(orgId))?.checkout_session_id).toBeNull();
  });
});
