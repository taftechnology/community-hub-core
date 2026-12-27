import { listMembersHoldingPermission } from "@community-hub/access";
import { withAppTransaction } from "@community-hub/db";
import { claimReminderIn, finishReminderIn, hourIn, todayIn } from "@community-hub/records";

import { canWrite, type CommunityScope } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { storedZone } from "./community-zone.js";
import { checkEntitlement } from "./entitlement-guard.js";
import type { RecordReminderMail } from "./mail/ses-record-reminder.js";
import { DEFAULT_RECORDS_ZONE } from "./records-routes.js";

// One email to a community's staff before a parish record is due (spec 2026-12-27-records). It runs
// only when RECORD_REMINDERS_ENABLED is on.

const EVERY_MS = 60_000;
// The most the database function gives in one call. A pass reads every page.
const COMMUNITIES_PER_PAGE = 500;
/** No reminder goes before this hour of the community's own day. */
const FROM_HOUR = 8;
const PERMISSION = "records.manage";

type AppSql = Parameters<typeof withAppTransaction>[0];

export interface RecordReminderOptions {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  /** The sign-in addresses for these user ids. Identity-side; ids with no row are left out. */
  readonly readEmails: (userIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  readonly mail: RecordReminderMail;
  readonly log: (message: "record_reminder_failed", fields: { errorClass: string }) => void;
  readonly pageSize?: number;
}

export interface RecordReminderTimer {
  // Starts nothing more, and resolves when the record in hand is done.
  stop(): Promise<void>;
}

function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

function inScope<T>(
  options: RecordReminderOptions,
  scope: CommunityScope,
  work: Parameters<typeof withAppTransaction<T>>[2],
): Promise<T> {
  return options.checkout("app", (sql) => withAppTransaction(sql as AppSql, scope, work));
}

/** Every staff member who holds `records.manage` here, the organisation's owners and admins included. */
async function addressesOf(
  options: RecordReminderOptions,
  scope: CommunityScope,
): Promise<string[]> {
  const userIds = await inScope(options, scope, (tx) =>
    listMembersHoldingPermission(tx, PERMISSION),
  );
  if (userIds.length === 0) {
    return [];
  }
  const addresses = await options.readEmails(userIds);
  return [...new Set(userIds.flatMap((id) => addresses.get(id) ?? []))];
}

async function remindCommunity(
  options: RecordReminderOptions,
  scope: CommunityScope,
  stopping: () => boolean,
): Promise<void> {
  // A suspended or read-only community, or one without Records, waits: nothing is claimed.
  if (
    !(await canWrite(options, scope)) ||
    !(await checkEntitlement(options, scope, "module.records"))
  ) {
    return;
  }
  const timeZone = await options.checkout("app", (sql) => storedZone(sql as AppSql, scope));
  const zone = timeZone ?? DEFAULT_RECORDS_ZONE;
  let addresses: string[] | undefined;
  while (!stopping()) {
    // Read for each claim: a long pass must not eat into the next claim's 15 minutes.
    const now = options.now();
    if (hourIn(now, zone) < FROM_HOUR) {
      return;
    }
    const today = todayIn(now, zone);
    const claim = await inScope(options, scope, (tx) => claimReminderIn(tx, { now, today }));
    if (claim === null) {
      return;
    }
    addresses ??= await addressesOf(options, scope);
    let accepted = 0;
    for (const to of addresses) {
      try {
        await options.mail.send({
          to,
          title: claim.title,
          dueDate: claim.dueDate,
          autoRenewal: claim.autoRenewal,
        });
        accepted += 1;
      } catch (error) {
        options.log("record_reminder_failed", { errorClass: errorClassOf(error) });
      }
    }
    // With nothing accepted the claim stands, and the record is taken again in 15 minutes.
    if (accepted > 0) {
      await inScope(options, scope, (tx) => finishReminderIn(tx, { claim, now: options.now() }));
    }
  }
}

type DueSql = (
  strings: TemplateStringsArray,
  ...values: (number | string | null)[]
) => Promise<{ org_id: string; community_id: string }[]>;

/** One pass over every community with a reminder that may be due. One failing does not stop the others. */
export async function sendDueRecordReminders(
  options: RecordReminderOptions,
  stopping: () => boolean = () => false,
): Promise<void> {
  const limit = options.pageSize ?? COMMUNITIES_PER_PAGE;
  let after: string | null = null;
  for (;;) {
    const page: { org_id: string; community_id: string }[] = await options.checkout(
      "app",
      (sql) => {
        const query = sql as DueSql;
        return query`
        select org_id::text as org_id, community_id::text as community_id
        from app.due_record_communities(${limit}, ${after})
      `;
      },
    );
    for (const row of page) {
      if (stopping()) {
        return;
      }
      try {
        await remindCommunity(
          options,
          { orgId: row.org_id, communityId: row.community_id },
          stopping,
        );
      } catch (error) {
        options.log("record_reminder_failed", { errorClass: errorClassOf(error) });
      }
    }
    const last = page.at(-1);
    if (page.length < limit || last === undefined) {
      return;
    }
    after = last.community_id;
  }
}

// One pass at a time, a minute after the last one ended.
export function startRecordReminderTimer(options: RecordReminderOptions): RecordReminderTimer {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inHand: Promise<void> = Promise.resolve();

  async function tick(): Promise<void> {
    try {
      await sendDueRecordReminders(options, () => stopped);
    } catch (error) {
      options.log("record_reminder_failed", { errorClass: errorClassOf(error) });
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
