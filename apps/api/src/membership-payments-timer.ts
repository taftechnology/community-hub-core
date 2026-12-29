import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { withRequest } from "@community-hub/kernel";
import {
  DEFAULT_MEMBERSHIP_ZONE,
  claimReceiptIn,
  eraseUnpaidRequestsIn,
  failReceiptIn,
  finishReceiptIn,
  markRepeatCancelledIn,
  prepareReceiptIn,
  uncancelledRepeatsIn,
  type MembershipSealer,
} from "@community-hub/membership";
import type { PaymentProvider } from "@community-hub/payments";

import type { CommunityScope } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { storedZone } from "./community-zone.js";
import { canReplyTo, type MembershipMail } from "./mail/ses-membership.js";
import { readMembershipFrom, type MembershipFrom } from "./membership-email-timer.js";

// What is owed to people who paid, or began to (spec 2026-12-27-membership), one community at a
// time: the cancels of repeating payments, then the receipts, then erasing the payers of requests
// never paid. Each part runs whatever the package, the emails and payments switches, read-only or
// suspension say: the money was taken or must stop, or the details must go. A part without what it
// needs is skipped, and one part, community or row failing does not stop the others.
//
// A cancel is asked of the provider until it confirms. Our own id keys the call, and nothing about
// a person goes with it. "Not found" is not a confirmation: a provider also says it for an account
// that isn't its own, and then the card is still charged. A repeat that is really gone is
// confirmed by its event.

const EVERY_MS = 60_000;
const RETRY_MS = 15 * 60_000;
// The most the database function gives in one call. A pass reads every page.
const COMMUNITIES_PER_PAGE = 500;
// The most receipts one community is sent in one pass, so that the others are not kept waiting.
const RECEIPTS_PER_COMMUNITY = 25;

type AppSql = Parameters<typeof withAppTransaction>[0];

export type CancelProvider = Pick<PaymentProvider, "cancelRecurring">;

type Failure = "membership_cancel_failed" | "membership_receipt_failed" | "membership_erase_failed";

export interface MembershipPaymentsTimerOptions {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  /** Absent where there is no payment provider to ask. */
  readonly provider: CancelProvider | undefined;
  /** Absent where the service can send no email: a receipt then waits. */
  readonly mail: MembershipMail | undefined;
  /** Opens the payer's name and email. */
  readonly sealer: MembershipSealer;
  readonly log: (message: Failure, fields: { errorClass: string }) => void;
  readonly perCommunity?: number;
}

/**
 * When each repeat was last asked for, by its id. It is kept in memory: a restart, or a second
 * task, only asks sooner, which does no harm.
 */
export type CancelMemory = Map<string, number>;

export const createCancelMemory = (): CancelMemory => new Map();

export interface MembershipPaymentsTimer {
  // Starts nothing more, and resolves when the call in hand is done.
  stop(): Promise<void>;
}

function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

function inScope<T>(
  options: MembershipPaymentsTimerOptions,
  scope: CommunityScope,
  work: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  return options.checkout("app", (sql) => withAppTransaction(sql as AppSql, scope, work));
}

async function cancelRepeats(
  options: MembershipPaymentsTimerOptions,
  scope: CommunityScope,
  memory: CancelMemory,
  stopping: () => boolean,
): Promise<void> {
  const { provider } = options;
  if (provider === undefined) {
    return;
  }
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
      await provider.cancelRecurring(repeat.providerAccountId, repeat.subscriptionId, repeat.id);
      await inScope(options, scope, (tx) =>
        markRepeatCancelledIn(tx, { id: repeat.id, actorUserId: null, now: options.now() }),
      );
      memory.delete(repeat.id);
    } catch (error) {
      options.log("membership_cancel_failed", { errorClass: errorClassOf(error) });
    }
  }
}

/** Answers true when the community was left with more that could go at once. */
async function sendReceipts(
  options: MembershipPaymentsTimerOptions,
  scope: CommunityScope,
  stopping: () => boolean,
): Promise<boolean> {
  const { mail } = options;
  if (mail === undefined) {
    return false;
  }
  let from: { words: MembershipFrom; timeZone: string } | undefined;
  for (let taken = 0; taken < (options.perCommunity ?? RECEIPTS_PER_COMMUNITY); taken += 1) {
    if (stopping()) {
      return false;
    }
    const claim = await inScope(options, scope, (tx) => claimReceiptIn(tx, { now: options.now() }));
    if (claim === null) {
      return false;
    }
    try {
      from ??= {
        words: await readMembershipFrom(options.checkout, scope),
        timeZone:
          (await options.checkout("app", (sql) => storedZone(sql as AppSql, scope))) ??
          DEFAULT_MEMBERSHIP_ZONE,
      };
      const { words, timeZone } = from;
      const message = await inScope(options, scope, (tx) =>
        prepareReceiptIn(tx, { sealer: options.sealer }, scope, {
          claim,
          timeZone,
          communityName: words.communityName,
          canReply: canReplyTo(words.replyTo),
        }),
      );
      // No transaction and no connection is held while the mail is sent.
      await mail.send({ ...message, fromName: words.communityName, replyTo: words.replyTo });
      await inScope(options, scope, (tx) => finishReceiptIn(tx, { claim, now: options.now() }));
    } catch (error) {
      options.log("membership_receipt_failed", { errorClass: errorClassOf(error) });
      await inScope(options, scope, (tx) => failReceiptIn(tx, { claim }));
    }
  }
  return true;
}

async function workCommunity(
  options: MembershipPaymentsTimerOptions,
  scope: CommunityScope,
  memory: CancelMemory,
  stopping: () => boolean,
): Promise<boolean> {
  let more = false;
  const parts: readonly (readonly [Failure, () => Promise<unknown>])[] = [
    ["membership_cancel_failed", () => cancelRepeats(options, scope, memory, stopping)],
    [
      "membership_receipt_failed",
      async () => {
        more = await sendReceipts(options, scope, stopping);
      },
    ],
    [
      "membership_erase_failed",
      () => inScope(options, scope, (tx) => eraseUnpaidRequestsIn(tx, scope, options.now())),
    ],
  ];
  for (const [failure, part] of parts) {
    if (stopping()) {
      return false;
    }
    try {
      await part();
    } catch (error) {
      options.log(failure, { errorClass: errorClassOf(error) });
    }
  }
  return more;
}

type DueSql = (
  strings: TemplateStringsArray,
  ...values: (number | string | null)[]
) => Promise<{ org_id: string; community_id: string }[]>;

/**
 * One pass over every community with something due. Answers true when a community has more that
 * could go at once.
 */
export async function runDueMembershipPayments(
  options: MembershipPaymentsTimerOptions,
  memory: CancelMemory,
  stopping: () => boolean = () => false,
): Promise<boolean> {
  let after: string | null = null;
  let more = false;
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
        return false;
      }
      const scope = { orgId: row.org_id, communityId: row.community_id };
      // The audit writer asks for a request id, and no request is behind this work.
      const left = await withRequest({ requestId: newId() }, () =>
        workCommunity(options, scope, memory, stopping),
      );
      more ||= left;
    }
    const last = page.at(-1);
    if (page.length < COMMUNITIES_PER_PAGE || last === undefined) {
      return more;
    }
    after = last.community_id;
  }
}

export function startMembershipPaymentsTimer(
  options: MembershipPaymentsTimerOptions,
): MembershipPaymentsTimer {
  const memory = createCancelMemory();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inHand: Promise<void> = Promise.resolve();

  async function tick(): Promise<void> {
    let more = false;
    try {
      more = await runDueMembershipPayments(options, memory, () => stopped);
    } catch (error) {
      // The list of communities could not be read, so nothing was done.
      options.log("membership_cancel_failed", { errorClass: errorClassOf(error) });
    }
    schedule(more ? 0 : EVERY_MS);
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
