import { listMembersHoldingPermission } from "@community-hub/access";
import { withAppTransaction } from "@community-hub/db";
import {
  DEFAULT_VOLUNTEERS_ZONE,
  claimRemindersIn,
  finishRemindersIn,
  hourIn,
  todayIn,
} from "@community-hub/volunteers";

import { canWrite, type CommunityScope } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { storedZone } from "./community-zone.js";
import { checkEntitlement } from "./entitlement-guard.js";
import type { VolunteerReminderMail } from "./mail/ses-volunteer-reminder.js";

// One email to a community's staff about the volunteer checks that need attention (spec
// 2026-12-27-volunteers). It runs only when VOLUNTEER_REMINDERS_ENABLED is on.

const EVERY_MS = 60_000;
// The most the database function gives in one call. A pass reads every page.
const COMMUNITIES_PER_PAGE = 500;
/** No reminder goes before this hour of the community's own day. */
const FROM_HOUR = 8;
const PERMISSION = "volunteers.manage";

type AppSql = Parameters<typeof withAppTransaction>[0];

export interface VolunteerReminderOptions {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  /** The sign-in addresses for these user ids. Identity-side; ids with no row are left out. */
  readonly readEmails: (userIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  readonly mail: VolunteerReminderMail;
  readonly log: (message: "volunteer_reminder_failed", fields: { errorClass: string }) => void;
  readonly pageSize?: number;
}

export interface VolunteerReminderTimer {
  // Starts nothing more, and resolves when the community in hand is done.
  stop(): Promise<void>;
}

function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

function inScope<T>(
  options: VolunteerReminderOptions,
  scope: CommunityScope,
  work: Parameters<typeof withAppTransaction<T>>[2],
): Promise<T> {
  return options.checkout("app", (sql) => withAppTransaction(sql as AppSql, scope, work));
}

/** Every staff member who holds `volunteers.manage` here, the organisation's owners and admins included. */
async function addressesOf(
  options: VolunteerReminderOptions,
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
  options: VolunteerReminderOptions,
  scope: CommunityScope,
): Promise<void> {
  // A suspended or read-only community, or one without Volunteers, waits: nothing is claimed.
  if (
    !(await canWrite(options, scope)) ||
    !(await checkEntitlement(options, scope, "module.volunteers"))
  ) {
    return;
  }
  const timeZone = await options.checkout("app", (sql) => storedZone(sql as AppSql, scope));
  const zone = timeZone ?? DEFAULT_VOLUNTEERS_ZONE;
  // Read for this community's claim: a long pass must not eat into its 15 minutes.
  const now = options.now();
  if (hourIn(now, zone) < FROM_HOUR) {
    return;
  }
  const claims = await inScope(options, scope, (tx) =>
    claimRemindersIn(tx, { now, today: todayIn(now, zone), timeZone: zone }),
  );
  if (claims.length === 0) {
    return;
  }
  let accepted = 0;
  for (const to of await addressesOf(options, scope)) {
    try {
      await options.mail.send({ to, count: claims.length });
      accepted += 1;
    } catch (error) {
      options.log("volunteer_reminder_failed", { errorClass: errorClassOf(error) });
    }
  }
  // With nothing accepted the claim stands, and the checks are taken again in 15 minutes.
  if (accepted > 0) {
    await inScope(options, scope, (tx) => finishRemindersIn(tx, { claims, now: options.now() }));
  }
}

type DueSql = (
  strings: TemplateStringsArray,
  ...values: (number | string | null)[]
) => Promise<{ org_id: string; community_id: string }[]>;

/** One pass over every community with a reminder that may be due. One failing does not stop the others. */
export async function sendDueVolunteerReminders(
  options: VolunteerReminderOptions,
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
        from app.due_volunteer_communities(${limit}, ${after})
      `;
      },
    );
    for (const row of page) {
      if (stopping()) {
        return;
      }
      try {
        await remindCommunity(options, { orgId: row.org_id, communityId: row.community_id });
      } catch (error) {
        options.log("volunteer_reminder_failed", { errorClass: errorClassOf(error) });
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
export function startVolunteerReminderTimer(
  options: VolunteerReminderOptions,
): VolunteerReminderTimer {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inHand: Promise<void> = Promise.resolve();

  async function tick(): Promise<void> {
    try {
      await sendDueVolunteerReminders(options, () => stopped);
    } catch (error) {
      options.log("volunteer_reminder_failed", { errorClass: errorClassOf(error) });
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
