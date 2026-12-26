import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";
import type { Sql } from "postgres";
import postgres from "postgres";

import { BillingUnavailable, type PauseBehavior, type StripeBilling } from "../domain/port.js";
import { linkSubscription, readAccount, setMode } from "./accounts.js";
import { readCollectionState, reconcileCollection } from "./reconcile.js";
import { communityCount, lockedCommunityCount } from "./schedule-support.js";

type Runtime = { productOnlyUrl: string; passwords: { platform: string } };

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
function slug(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}-${newId().replaceAll("-", "").toLowerCase()}`;
}

async function createOrg(sql: Sql): Promise<string> {
  const id = newId();
  await sql`
    insert into platform.organisations (id, slug, region, kind)
    values (${id}::uuid, ${slug("org")}, 'au', 'explicit')
  `;
  return id;
}

async function createCommunity(sql: Sql, orgId: string): Promise<string> {
  const id = newId();
  await sql`
    insert into platform.communities (id, organisation_id, slug, region)
    values (${id}::uuid, ${orgId}::uuid, ${slug("comm")}, 'au')
  `;
  return id;
}

async function suspend(sql: Sql, communityId: string): Promise<void> {
  await sql`
    update platform.communities
    set suspended_at = now(), suspended_reason = 'non_payment'
    where id = ${communityId}::uuid
  `;
}

async function unsuspend(sql: Sql, communityId: string): Promise<void> {
  await sql`
    update platform.communities
    set suspended_at = null, suspended_reason = null
    where id = ${communityId}::uuid
  `;
}

type Call = { subscriptionId: string; behavior: PauseBehavior | null; key: string };
type QuantityCall = Parameters<StripeBilling["updateQuantity"]>[0];

// A Stripe that keeps its own pause state and quantity, so a second reconcile sees what the first
// one did. As Stripe does, it ignores a write that repeats an idempotency key. It never touches the
// network.
function fakeStripe(
  subscriptionId: string,
  initial: PauseBehavior | null = null,
  status = "active",
  quantity = 1,
): {
  port: Pick<StripeBilling, "retrieveSubscription" | "setPauseCollection" | "updateQuantity">;
  calls: Call[];
  quantityCalls: QuantityCall[];
  // Every write, in the order it reached Stripe.
  order: string[];
  retrieves: { count: number };
  state: { pause: PauseBehavior | null; quantity: number };
  failNext: { retrieve: boolean; pause: boolean; quantity: boolean };
} {
  const calls: Call[] = [];
  const quantityCalls: QuantityCall[] = [];
  const order: string[] = [];
  const usedKeys = new Set<string>();
  const retrieves = { count: 0 };
  const state = { pause: initial, quantity };
  const failNext = { retrieve: false, pause: false, quantity: false };
  return {
    calls,
    quantityCalls,
    order,
    retrieves,
    state,
    failNext,
    port: {
      retrieveSubscription: async (id) => {
        retrieves.count += 1;
        if (failNext.retrieve) {
          failNext.retrieve = false;
          throw new BillingUnavailable("STRIPE_CONNECTION");
        }
        return {
          id,
          customerId: "cus_fake",
          status,
          lookupKey: "starter_monthly",
          quantity: state.quantity,
          currentPeriodEnd: null,
          trialEnd: null,
          taxRateId: null,
          organisationIdMetadata: null,
          priceId: "price_test_1",
          planKeyTag: null,
          pauseCollection: state.pause,
        };
      },
      setPauseCollection: async (id, behavior, key) => {
        if (failNext.pause) {
          failNext.pause = false;
          throw new BillingUnavailable("STRIPE_API");
        }
        calls.push({ subscriptionId: id, behavior, key });
        order.push("pause");
        state.pause = behavior;
      },
      updateQuantity: async (input) => {
        if (failNext.quantity) {
          failNext.quantity = false;
          throw new BillingUnavailable("STRIPE_API");
        }
        quantityCalls.push(input);
        order.push("quantity");
        if (!usedKeys.has(input.idempotencyKey)) {
          usedKeys.add(input.idempotencyKey);
          state.quantity = input.quantity;
        }
      },
    },
  };
}

describe("reconcileCollection against Postgres", () => {
  let sql: Sql;
  let runtime: Runtime;

  beforeAll(async () => {
    runtime = loadRuntime();
    const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    sql = createPlaintextPlatformSql(platformUrl(runtime));
  });

  afterAll(async () => {
    await sql.end({ timeout: 1 });
  });

  async function liveOrg(
    communities: number,
    status = "active",
    initialPause: PauseBehavior | null = null,
    // What Stripe bills; by default it agrees with the communities.
    billed = communities,
  ) {
    const orgId = await createOrg(sql);
    const communityIds: string[] = [];
    for (let i = 0; i < communities; i += 1) {
      communityIds.push(await createCommunity(sql, orgId));
    }
    await setMode(sql, orgId, "self_serve");
    const subscriptionId = `sub_${newId().replaceAll("-", "")}`;
    await linkSubscription(
      sql,
      orgId,
      `cus_${newId().replaceAll("-", "")}`,
      subscriptionId,
      status,
    );
    const stripe = fakeStripe(subscriptionId, initialPause, status, billed);
    return { orgId, communityIds, subscriptionId, stripe };
  }

  it("pauses once when the only community is suspended, with the pause key and exact behaviour", async () => {
    const { orgId, communityIds, subscriptionId, stripe } = await liveOrg(1);
    await suspend(sql, communityIds[0]!);

    const first = await reconcileCollection({ sql, port: stripe.port }, orgId, {
      eventId: "evt-1",
    });
    expect(first).toBe("paused");
    expect(stripe.calls).toEqual([
      { subscriptionId, behavior: "keep_as_draft", key: `pause:${orgId}:evt-1` },
    ]);

    // Asking again changes nothing and makes no second call.
    const second = await reconcileCollection({ sql, port: stripe.port }, orgId, {
      eventId: "evt-2",
    });
    expect(second).toBe("unchanged");
    expect(stripe.calls).toHaveLength(1);
  });

  it("resumes when no community is suspended any more, with the resume key", async () => {
    const { orgId, communityIds, subscriptionId, stripe } = await liveOrg(
      1,
      "active",
      "keep_as_draft",
    );
    expect(communityIds).toHaveLength(1);

    const outcome = await reconcileCollection({ sql, port: stripe.port }, orgId, {
      eventId: "evt-3",
    });
    expect(outcome).toBe("resumed");
    expect(stripe.calls).toEqual([
      { subscriptionId, behavior: null, key: `resume:${orgId}:evt-3` },
    ]);
  });

  it("does not pause when only one of two communities is suspended", async () => {
    const { orgId, communityIds, stripe } = await liveOrg(2);
    await suspend(sql, communityIds[0]!);

    const outcome = await reconcileCollection({ sql, port: stripe.port }, orgId, {
      eventId: "evt-4",
    });
    expect(outcome).toBe("unchanged");
    expect(stripe.calls).toEqual([]);
  });

  it("does not pause an organisation with no communities", async () => {
    // Stripe still bills one.
    const { orgId, stripe } = await liveOrg(0, "active", null, 1);
    const outcome = await reconcileCollection({ sql, port: stripe.port }, orgId, {
      eventId: "evt-5",
    });
    expect(outcome).toBe("unchanged");
    expect(stripe.calls).toEqual([]);
    // Nor is its subscription ever set to none.
    expect(stripe.quantityCalls).toEqual([]);
  });

  it("acts only for a live self-serve subscription: invoiced, no account, no subscription, canceled and incomplete_expired answer unchanged without a call", async () => {
    // Invoiced.
    const invoicedOrg = await createOrg(sql);
    const invoicedCommunity = await createCommunity(sql, invoicedOrg);
    await suspend(sql, invoicedCommunity);
    await setMode(sql, invoicedOrg, "invoiced");
    const invoicedStripe = fakeStripe("sub_none");

    // No billing account at all.
    const bareOrg = await createOrg(sql);
    await suspend(sql, await createCommunity(sql, bareOrg));
    const bareStripe = fakeStripe("sub_none");

    // Self-serve without a subscription.
    const unlinkedOrg = await createOrg(sql);
    await suspend(sql, await createCommunity(sql, unlinkedOrg));
    await setMode(sql, unlinkedOrg, "self_serve");
    const unlinkedStripe = fakeStripe("sub_none");

    const cases = [
      { orgId: invoicedOrg, stripe: invoicedStripe },
      { orgId: bareOrg, stripe: bareStripe },
      { orgId: unlinkedOrg, stripe: unlinkedStripe },
    ];
    for (const status of ["canceled", "incomplete_expired"]) {
      const dead = await liveOrg(1, status);
      await suspend(sql, dead.communityIds[0]!);
      cases.push({ orgId: dead.orgId, stripe: dead.stripe });
    }
    for (const { orgId, stripe } of cases) {
      const outcome = await reconcileCollection({ sql, port: stripe.port }, orgId, {
        eventId: "evt-6",
      });
      expect(outcome).toBe("unchanged");
      expect(stripe.calls).toEqual([]);
      expect(stripe.retrieves.count).toBe(0);
      expect(stripe.quantityCalls).toEqual([]);
    }
  });

  it("answers failed when Stripe fails, changes no billing state, and a later reconcile fixes it", async () => {
    const { orgId, communityIds, stripe } = await liveOrg(1);
    await suspend(sql, communityIds[0]!);
    const before = await readAccount(sql, orgId);

    stripe.failNext.pause = true;
    expect(await reconcileCollection({ sql, port: stripe.port }, orgId, { eventId: "evt-7" })).toBe(
      "failed",
    );
    expect(stripe.state.pause).toBeNull();
    // The organisation page sees the difference.
    expect(await readCollectionState({ sql, port: stripe.port }, orgId)).toEqual({
      expected: "paused",
      actual: "active",
      scheduleDrift: "none",
    });

    stripe.failNext.retrieve = true;
    expect(await reconcileCollection({ sql, port: stripe.port }, orgId, { eventId: "evt-8" })).toBe(
      "failed",
    );
    expect(await readCollectionState({ sql, port: stripe.port }, orgId)).toEqual({
      expected: "paused",
      actual: "active",
      scheduleDrift: "none",
    });

    expect(await reconcileCollection({ sql, port: stripe.port }, orgId, { eventId: "evt-9" })).toBe(
      "paused",
    );
    expect(stripe.state.pause).toBe("keep_as_draft");
    expect(await readCollectionState({ sql, port: stripe.port }, orgId)).toEqual({
      expected: "paused",
      actual: "paused",
      scheduleDrift: "none",
    });
    // Neither the failures nor the pause touched the mirrored billing state (spec setting 12).
    expect(await readAccount(sql, orgId)).toEqual(before);
  });

  it("reads the collection state: not applicable without a live subscription, unknown when Stripe cannot be read", async () => {
    const bareOrg = await createOrg(sql);
    expect(
      await readCollectionState({ sql, port: fakeStripe("sub_none").port }, bareOrg),
    ).toBeNull();

    const { orgId, communityIds, stripe } = await liveOrg(2);
    await suspend(sql, communityIds[0]!);
    expect(await readCollectionState({ sql, port: stripe.port }, orgId)).toEqual({
      expected: "active",
      actual: "active",
      scheduleDrift: "none",
    });
    await suspend(sql, communityIds[1]!);
    stripe.failNext.retrieve = true;
    expect(await readCollectionState({ sql, port: stripe.port }, orgId)).toEqual({
      expected: "paused",
      actual: "unknown",
    });
  });

  describe("the number of communities billed (stripe-billing D1 and D2)", () => {
    it("sets Stripe to the organisation's community count with prorations, once", async () => {
      const { orgId, subscriptionId, stripe } = await liveOrg(2, "active", null, 1);

      const first = await reconcileCollection({ sql, port: stripe.port }, orgId, {
        eventId: "evt-q1",
      });
      expect(first).toBe("updated");
      expect(stripe.quantityCalls).toEqual([
        {
          subscriptionId,
          quantity: 2,
          scheduleId: null,
          prorationBehavior: "create_prorations",
          idempotencyKey: `qty:${subscriptionId}:2:evt-q1`,
        },
      ]);
      expect(stripe.calls).toEqual([]);

      const second = await reconcileCollection({ sql, port: stripe.port }, orgId, {
        eventId: "evt-q2",
      });
      expect(second).toBe("unchanged");
      expect(stripe.quantityCalls).toHaveLength(1);
    });

    it("counts a suspended community", async () => {
      const { orgId, communityIds, stripe } = await liveOrg(2, "active", null, 1);
      await suspend(sql, communityIds[1]!);

      await reconcileCollection({ sql, port: stripe.port }, orgId, { eventId: "evt-q3" });
      expect(stripe.state.quantity).toBe(2);
    });

    it("is not swallowed by an earlier key when the same count is written again", async () => {
      const { orgId, stripe } = await liveOrg(2, "active", null, 1);
      await reconcileCollection({ sql, port: stripe.port }, orgId, { eventId: "evt-q4" });
      // Someone moves the quantity back in Stripe.
      stripe.state.quantity = 1;

      expect(
        await reconcileCollection({ sql, port: stripe.port }, orgId, { eventId: "evt-q5" }),
      ).toBe("updated");
      expect(stripe.state.quantity).toBe(2);
    });

    it("pauses first and then corrects the quantity, and answers what happened to collection", async () => {
      const { orgId, communityIds, stripe } = await liveOrg(2, "active", null, 1);
      await suspend(sql, communityIds[0]!);
      await suspend(sql, communityIds[1]!);

      expect(
        await reconcileCollection({ sql, port: stripe.port }, orgId, { eventId: "evt-q6" }),
      ).toBe("paused");
      expect(stripe.order).toEqual(["pause", "quantity"]);
      expect(stripe.state.quantity).toBe(2);
    });

    it("answers failed when Stripe refuses the quantity, shows the difference, and a later reconcile fixes it", async () => {
      const { orgId, stripe } = await liveOrg(2, "active", null, 1);
      const before = await readAccount(sql, orgId);

      stripe.failNext.quantity = true;
      expect(
        await reconcileCollection({ sql, port: stripe.port }, orgId, { eventId: "evt-q7" }),
      ).toBe("failed");
      expect(await readCollectionState({ sql, port: stripe.port }, orgId)).toEqual({
        expected: "active",
        actual: "active",
        scheduleDrift: "none",
        quantityMismatch: { communities: 2, billed: 1 },
      });

      expect(
        await reconcileCollection({ sql, port: stripe.port }, orgId, { eventId: "evt-q8" }),
      ).toBe("updated");
      expect(await readCollectionState({ sql, port: stripe.port }, orgId)).toEqual({
        expected: "active",
        actual: "active",
        scheduleDrift: "none",
      });
      expect(await readAccount(sql, orgId)).toEqual(before);
    });

    it("keeps what it learned about a released schedule when the quantity write fails", async () => {
      const { orgId, stripe } = await liveOrg(2, "active", null, 1);
      await sql`
        update platform.billing_accounts set stripe_schedule_id = 'sub_sched_released'
        where organisation_id = ${orgId}::uuid
      `;

      stripe.failNext.quantity = true;
      expect(
        await reconcileCollection({ sql, port: stripe.port }, orgId, { eventId: "evt-q9" }),
      ).toBe("failed");
      expect((await readAccount(sql, orgId))?.stripeScheduleId).toBeNull();
    });

    it("has nothing to do before the subscription is linked, and corrects the count once it is", async () => {
      const orgId = await createOrg(sql);
      await createCommunity(sql, orgId);
      await setMode(sql, orgId, "self_serve");
      await createCommunity(sql, orgId);
      const subscriptionId = `sub_${newId().replaceAll("-", "")}`;
      // Checkout was opened while there was one community.
      const stripe = fakeStripe(subscriptionId, null, "active", 1);

      expect(
        await reconcileCollection({ sql, port: stripe.port }, orgId, { eventId: "evt-q10" }),
      ).toBe("unchanged");
      await linkSubscription(
        sql,
        orgId,
        `cus_${newId().replaceAll("-", "")}`,
        subscriptionId,
        "active",
      );
      expect(
        await reconcileCollection({ sql, port: stripe.port }, orgId, { eventId: "evt-q11" }),
      ).toBe("updated");
      expect(stripe.state.quantity).toBe(2);
    });
  });

  describe("the community count a schedule is written with", () => {
    it("is the number of communities, suspended ones included, whatever is stored", async () => {
      const { orgId, communityIds } = await liveOrg(2);
      await suspend(sql, communityIds[1]!);
      await sql`
        update platform.billing_accounts set quantity = 1 where organisation_id = ${orgId}::uuid
      `;

      expect(await communityCount(sql, orgId)).toBe(2);
      expect(await lockedCommunityCount(sql, orgId)).toBe(2);
    });

    it("is one for an organisation with no community", async () => {
      const { orgId } = await liveOrg(0);
      expect(await lockedCommunityCount(sql, orgId)).toBe(1);
    });

    it("is read only once the billing account lock is free", async () => {
      const { orgId } = await liveOrg(1);
      const bSql = postgres(platformUrl(runtime), {
        max: 1,
        prepare: true,
        onnotice: () => undefined,
      });
      try {
        const bPid = (await bSql<{ pid: number }[]>`select pg_backend_pid() as pid`)[0]!.pid;
        let counted: Promise<number> | undefined;
        await sql.begin(async (tx) => {
          await tx`
            select 1 from platform.billing_accounts
            where organisation_id = ${orgId}::uuid for update
          `;
          counted = lockedCommunityCount(bSql, orgId);
          let waiting = false;
          for (let i = 0; i < 5000 && !waiting; i += 1) {
            const rows = await tx<{ wait_event_type: string | null }[]>`
              select wait_event_type from pg_stat_activity where pid = ${bPid}
            `;
            waiting = rows[0]?.wait_event_type === "Lock";
          }
          expect(waiting).toBe(true);
          await createCommunity(sql, orgId);
        });
        expect(await counted).toBe(2);
      } finally {
        await bSql.end({ timeout: 1 });
      }
    });
  });

  describe("concurrency, with the afterLock hook", () => {
    // Holds the first reconcile after it has taken the lock, runs `between` while it is held, then
    // lets it finish. The second reconcile is proved to be waiting on the lock, not working, and
    // never reaches Stripe until the first is released.
    async function race(
      orgId: string,
      stripe: ReturnType<typeof fakeStripe>,
      between: () => Promise<void>,
    ): Promise<{ first: string; second: string; secondRetrievesWhileHeld: number }> {
      const bSql = postgres(platformUrl(runtime), {
        max: 1,
        prepare: true,
        onnotice: () => undefined,
      });
      try {
        const bPid = (await bSql<{ pid: number }[]>`select pg_backend_pid() as pid`)[0]!.pid;
        let resolveLocked!: () => void;
        const locked = new Promise<void>((resolve) => {
          resolveLocked = resolve;
        });
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        const secondStripe = fakeStripe("unused");
        // The second reconcile shares the first one's Stripe state but counts its own calls.
        const sharedPort: typeof stripe.port = {
          retrieveSubscription: async (id) => {
            secondStripe.retrieves.count += 1;
            return stripe.port.retrieveSubscription(id);
          },
          setPauseCollection: (id, behavior, key) =>
            stripe.port.setPauseCollection(id, behavior, key),
          updateQuantity: (input) => stripe.port.updateQuantity(input),
        };

        const first = reconcileCollection({ sql, port: stripe.port }, orgId, {
          eventId: "evt-first",
          afterLock: async () => {
            resolveLocked();
            await released;
          },
        });
        await locked;
        await between();

        const second = reconcileCollection({ sql: bSql, port: sharedPort }, orgId, {
          eventId: "evt-second",
        });

        let waiting = false;
        for (let i = 0; i < 5000; i += 1) {
          if (secondStripe.retrieves.count > 0) {
            break;
          }
          const rows = await sql<{ wait_event_type: string | null }[]>`
            select wait_event_type from pg_stat_activity where pid = ${bPid}
          `;
          if (rows[0]?.wait_event_type === "Lock") {
            waiting = true;
            break;
          }
        }
        const secondRetrievesWhileHeld = secondStripe.retrieves.count;
        expect(waiting).toBe(true);
        release();
        const [a, b] = await Promise.all([first, second]);
        return { first: a, second: b, secondRetrievesWhileHeld };
      } finally {
        await bSql.end({ timeout: 1 });
      }
    }

    it("two suspends of the last two active communities end paused with one Stripe call, and the second waits on the lock", async () => {
      const { orgId, communityIds, stripe } = await liveOrg(2);
      await suspend(sql, communityIds[0]!);
      // The first suspend's reconcile is held; the second community is suspended meanwhile.
      const result = await race(orgId, stripe, async () => {
        await suspend(sql, communityIds[1]!);
      });
      expect(result.secondRetrievesWhileHeld).toBe(0);
      expect(result.first).toBe("paused");
      expect(result.second).toBe("unchanged");
      expect(stripe.calls).toHaveLength(1);
      expect(stripe.calls[0]).toMatchObject({ behavior: "keep_as_draft" });
      expect(stripe.state.pause).toBe("keep_as_draft");
    });

    it("two communities added at nearly the same time end at the final count with one write", async () => {
      const { orgId, stripe } = await liveOrg(1);
      await createCommunity(sql, orgId);
      // The first create's reconcile is held; the second community is added meanwhile.
      const result = await race(orgId, stripe, async () => {
        await createCommunity(sql, orgId);
      });
      expect(result.secondRetrievesWhileHeld).toBe(0);
      expect(result.first).toBe("updated");
      expect(result.second).toBe("unchanged");
      expect(stripe.quantityCalls.map((call) => call.quantity)).toEqual([3]);
      expect(stripe.state.quantity).toBe(3);
    });

    it("a suspend racing an unsuspend ends in the state the database shows after both commit (active)", async () => {
      const { orgId, communityIds, stripe } = await liveOrg(2);
      await suspend(sql, communityIds[0]!);
      await suspend(sql, communityIds[1]!);
      // The suspend of the second community has committed and its reconcile is held; the first
      // community is unsuspended meanwhile.
      const result = await race(orgId, stripe, async () => {
        await unsuspend(sql, communityIds[0]!);
      });
      expect(result.first).toBe("unchanged");
      expect(result.second).toBe("unchanged");
      expect(stripe.calls).toEqual([]);
      expect(stripe.state.pause).toBeNull();
    });

    it("a suspend racing an unsuspend ends in the state the database shows after both commit (paused)", async () => {
      const { orgId, communityIds, stripe } = await liveOrg(2, "active", "keep_as_draft");
      await suspend(sql, communityIds[0]!);
      await suspend(sql, communityIds[1]!);
      // Unsuspended and suspended again while the reconcile is held: the database ends all
      // suspended, so the subscription stays paused.
      const result = await race(orgId, stripe, async () => {
        await unsuspend(sql, communityIds[0]!);
        await suspend(sql, communityIds[0]!);
      });
      expect(result.first).toBe("unchanged");
      expect(result.second).toBe("unchanged");
      expect(stripe.calls).toEqual([]);
      expect(stripe.state.pause).toBe("keep_as_draft");
    });
  });
});
