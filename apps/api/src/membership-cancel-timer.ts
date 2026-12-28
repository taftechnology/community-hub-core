import { newId, withAppTransaction } from "@community-hub/db";
import { withRequest } from "@community-hub/kernel";
import { markRepeatCancelledIn, uncancelledRepeatsIn } from "@community-hub/membership";
import type { PaymentProvider } from "@community-hub/payments";

import type { CommunityScope } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";

// The repeated cancel (spec 2026-12-27-membership): a repeating payment somebody asked to stop is
// asked of the provider until it confirms. It runs whatever the package, the emails and payments
// switches, read-only or suspension say: each only ever stops money being taken. Our own id keys
// the call, and nothing about a person goes with it.
//
// "Not found" is not a confirmation: a provider also says it for an account that isn't its own,
// and then the card is still charged. A repeat that is really gone is confirmed by its event.

const EVERY_MS = 60_000;
const RETRY_MS = 15 * 60_000;
// The most the database function gives in one call. A pass reads every page.
const COMMUNITIES_PER_PAGE = 500;

type AppSql = Parameters<typeof withAppTransaction>[0];

export type CancelProvider = Pick<PaymentProvider, "cancelRecurring">;

export interface MembershipCancelOptions {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  readonly provider: CancelProvider;
  readonly log: (message: "membership_cancel_failed", fields: { errorClass: string }) => void;
}

/**
 * When each repeat was last asked for, by its id. It is kept in memory: a restart, or a second
 * task, only asks sooner, which does no harm.
 */
export type CancelMemory = Map<string, number>;

export const createCancelMemory = (): CancelMemory => new Map();

export interface MembershipCancelTimer {
  // Starts nothing more, and resolves when the call in hand is done.
  stop(): Promise<void>;
}

function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

function inScope<T>(
  options: MembershipCancelOptions,
  scope: CommunityScope,
  work: (tx: Parameters<Parameters<typeof withAppTransaction>[2]>[0]) => Promise<T>,
): Promise<T> {
  return options.checkout("app", (sql) => withAppTransaction(sql as AppSql, scope, work));
}

async function workCommunity(
  options: MembershipCancelOptions,
  scope: CommunityScope,
  memory: CancelMemory,
  stopping: () => boolean,
): Promise<void> {
  const due = await inScope(options, scope, (tx) => uncancelledRepeatsIn(tx, { asked: true }));
  for (const repeat of due) {
    if (stopping()) {
      return;
    }
    const last = memory.get(repeat.id);
    const at = options.now().getTime();
    if (last !== undefined && at - last < RETRY_MS) {
      continue;
    }
    memory.set(repeat.id, at);
    try {
      // No transaction and no connection is held while the provider is asked.
      await options.provider.cancelRecurring(
        repeat.providerAccountId,
        repeat.subscriptionId,
        repeat.id,
      );
      await inScope(options, scope, (tx) =>
        markRepeatCancelledIn(tx, { id: repeat.id, actorUserId: null, now: options.now() }),
      );
      memory.delete(repeat.id);
    } catch (error) {
      options.log("membership_cancel_failed", { errorClass: errorClassOf(error) });
    }
  }
}

type DueSql = (
  strings: TemplateStringsArray,
  ...values: (number | string | null)[]
) => Promise<{ org_id: string; community_id: string }[]>;

/** One pass over every community with something due. One failing does not stop the others. */
export async function sendDueMembershipCancels(
  options: MembershipCancelOptions,
  memory: CancelMemory,
  stopping: () => boolean = () => false,
): Promise<void> {
  let after: string | null = null;
  for (;;) {
    const page: { org_id: string; community_id: string }[] = await options.checkout(
      "app",
      (sql) => {
        const query = sql as DueSql;
        return query`
        select org_id::text as org_id, community_id::text as community_id
        from app.due_membership_communities(${COMMUNITIES_PER_PAGE}, ${after})
      `;
      },
    );
    for (const row of page) {
      if (stopping()) {
        return;
      }
      const scope = { orgId: row.org_id, communityId: row.community_id };
      try {
        // The audit writer asks for a request id, and no request is behind this work.
        await withRequest({ requestId: newId() }, () =>
          workCommunity(options, scope, memory, stopping),
        );
      } catch (error) {
        options.log("membership_cancel_failed", { errorClass: errorClassOf(error) });
      }
    }
    const last = page.at(-1);
    if (page.length < COMMUNITIES_PER_PAGE || last === undefined) {
      return;
    }
    after = last.community_id;
  }
}

export function startMembershipCancelTimer(
  options: MembershipCancelOptions,
): MembershipCancelTimer {
  const memory = createCancelMemory();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inHand: Promise<void> = Promise.resolve();

  async function tick(): Promise<void> {
    try {
      await sendDueMembershipCancels(options, memory, () => stopped);
    } catch (error) {
      options.log("membership_cancel_failed", { errorClass: errorClassOf(error) });
    }
    schedule(EVERY_MS);
  }

  function schedule(ms: number): void {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      inHand = tick();
    }, ms);
    timer.unref();
  }

  schedule(0);
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      return inHand;
    },
  };
}
