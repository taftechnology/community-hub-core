import { isUuid, organisationSuspensionState } from "@community-hub/tenancy";
import type { Sql, TransactionSql } from "postgres";

import type { StripeBilling } from "../domain/port.js";
import { advanceChanges } from "./apply.js";

// Keeps the organisation's Stripe collection in step with its communities' suspension (spec
// "Billing reconcile"). One function for every caller: suspend, unsuspend, community create, the
// checkout webhook and the operator's Reconcile billing button.
//
// Desired: collection is paused exactly when the organisation has at least one community and every
// one of them is suspended. Actual: the subscription's pause_collection, read from Stripe. When
// they differ it sets pause_collection to keep_as_draft, or clears it. It never writes the billing
// columns: a paused collection leaves the status `active` and the billing state as it was.

export type ReconcileOutcome = "paused" | "resumed" | "unchanged" | "failed";

export type CollectionState = {
  readonly expected: "paused" | "active";
  readonly actual: "paused" | "active" | "unknown";
  // The Community Hub schedule id on the billing account against what Stripe shows: `none` when they
  // agree, `released_in_stripe` when we hold an id and Stripe has no schedule on the subscription,
  // `unrecorded` when Stripe has a schedule we hold no id for. Absent when Stripe could not be read.
  readonly scheduleDrift?: "none" | "released_in_stripe" | "unrecorded";
};

export interface ReconcileDeps {
  readonly sql: Sql;
  readonly port: Pick<StripeBilling, "retrieveSubscription" | "setPauseCollection">;
}

export interface ReconcileOptions {
  // Makes the Stripe idempotency key: the operator event for an operator action, the Stripe event
  // for the checkout webhook. A repeat of the same action carries the same key.
  readonly eventId: string;
  // Runs after the billing account row is locked. For tests, as in applySubscription.
  readonly afterLock?: () => Promise<void>;
  // The time the special price and price move states are judged at. Defaults to now.
  readonly now?: Date;
}

type LockedAccountRow = {
  mode: string;
  stripe_subscription_id: string | null;
  stripe_status: string | null;
  stripe_schedule_id: string | null;
};

// A subscription that has ended has no collection to pause.
const ENDED_STATUSES: ReadonlySet<string> = new Set(["canceled", "incomplete_expired"]);

function appliesTo(row: LockedAccountRow | undefined): row is LockedAccountRow & {
  stripe_subscription_id: string;
} {
  return (
    row !== undefined &&
    row.mode === "self_serve" &&
    row.stripe_subscription_id !== null &&
    !ENDED_STATUSES.has(row.stripe_status ?? "")
  );
}

export async function reconcileCollection(
  deps: ReconcileDeps,
  organisationId: string,
  options: ReconcileOptions,
): Promise<ReconcileOutcome> {
  if (!isUuid(organisationId)) {
    return "unchanged";
  }
  try {
    const runTx =
      typeof deps.sql.begin === "function"
        ? deps.sql.begin.bind(deps.sql)
        : (deps.sql as unknown as TransactionSql).savepoint.bind(deps.sql);
    return await runTx(async (tx): Promise<ReconcileOutcome> => {
      // The lock applySubscription takes while it calls Stripe. Two reconciles of one
      // organisation run one after the other, and each reads the communities after it holds it.
      const rows = await tx<LockedAccountRow[]>`
        select mode, stripe_subscription_id, stripe_status, stripe_schedule_id
        from platform.billing_accounts
        where organisation_id = ${organisationId}::uuid
        for update
      `;
      const account = rows[0];
      if (!appliesTo(account)) {
        return "unchanged";
      }

      await options.afterLock?.();

      const state = await organisationSuspensionState(tx, organisationId);
      const wantPaused = state.communities > 0 && state.suspended === state.communities;

      const subscription = await deps.port.retrieveSubscription(account.stripe_subscription_id);
      if (ENDED_STATUSES.has(subscription.status)) {
        return "unchanged";
      }
      // Moves a special price and a price move along from what Stripe reports, and clears a schedule
      // that Stripe released, completed or cancelled (it no longer manages the subscription).
      await advanceChanges(
        tx,
        organisationId,
        account.stripe_schedule_id,
        subscription,
        options.now ?? new Date(),
      );
      const isPaused = (subscription.pauseCollection ?? null) !== null;
      if (wantPaused === isPaused) {
        return "unchanged";
      }

      await deps.port.setPauseCollection(
        account.stripe_subscription_id,
        wantPaused ? "keep_as_draft" : null,
        `${wantPaused ? "pause" : "resume"}:${organisationId}:${options.eventId}`,
      );
      return wantPaused ? "paused" : "resumed";
    });
  } catch {
    // Stripe or the database failed. Nothing was changed here: the caller reports it, and the
    // organisation page shows expected and actual until a reconcile succeeds.
    return "failed";
  }
}

// What the organisation page shows on every load. Null when the organisation has no live
// self-serve subscription, so there is no collection to compare. A Stripe failure answers
// `unknown` for the actual state instead of failing the page.
export async function readCollectionState(
  deps: ReconcileDeps,
  organisationId: string,
): Promise<CollectionState | null> {
  if (!isUuid(organisationId)) {
    return null;
  }
  const rows = await deps.sql<LockedAccountRow[]>`
    select mode, stripe_subscription_id, stripe_status, stripe_schedule_id
    from platform.billing_accounts
    where organisation_id = ${organisationId}::uuid
  `;
  const account = rows[0];
  if (!appliesTo(account)) {
    return null;
  }
  const state = await organisationSuspensionState(deps.sql, organisationId);
  const expected =
    state.communities > 0 && state.suspended === state.communities ? "paused" : "active";
  try {
    const subscription = await deps.port.retrieveSubscription(account.stripe_subscription_id);
    if (ENDED_STATUSES.has(subscription.status)) {
      return null;
    }
    const inStripe = (subscription.scheduleId ?? null) !== null;
    const recorded = account.stripe_schedule_id !== null;
    return {
      expected,
      actual: (subscription.pauseCollection ?? null) !== null ? "paused" : "active",
      scheduleDrift:
        recorded && !inStripe
          ? "released_in_stripe"
          : !recorded && inStripe
            ? "unrecorded"
            : "none",
    };
  } catch {
    return { expected, actual: "unknown" };
  }
}
