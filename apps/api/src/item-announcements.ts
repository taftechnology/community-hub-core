import {
  NEVER_SET,
  readAnnouncements,
  type AnnouncementState,
} from "@community-hub/communications";
import type {
  AnnouncementAudienceState,
  AnnouncementItemType,
  AnnouncementListSwitch,
  AnnouncementProgress,
  AnnouncementSetting,
  AnnouncementState as AnnouncementStateJson,
  AnnouncementStopReason,
} from "@community-hub/contracts/announcements";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import type { KmsPort } from "@community-hub/crypto";
import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import {
  noticeLiveAt,
  usableZone,
  type BulletinRecord,
  type EventDetail,
  type NoticeDetail,
  type NoticeListRow,
} from "@community-hub/engagement";
import { listGroups } from "@community-hub/groups";
import { readRosterNames, visiblePersonIds } from "@community-hub/people";

import { guardEntitlement } from "./entitlement-guard.js";
import { savedZoneIn, type AnnouncementRequest } from "./item-announcer.js";
import { auditDenied, holds, refusal, type Caller } from "./support-actor.js";

// What the bulletin, notice and event routes do about an item's email (spec
// docs/specs/2026-12-23-announcement-email.md): what a write may ask for, and what a read says.

const PEOPLE_VIEW = "people.view";
const EMAIL_ENTITLEMENT: EntitlementKey = "communications.email";

type Scope = { orgId: string; communityId: string };
type ItemSql = Parameters<typeof withAppTransaction>[0];

// ---- Writes ------------------------------------------------------------------------------------

/** For a write that takes no setting: who is writing, so an operator can't cause or move an email. */
export function writtenBy(caller: Caller): AnnouncementRequest {
  return { confirmed: false, actorKind: caller.kind };
}

async function idsUsable(
  tx: AppTransaction,
  scope: Scope,
  item: { type: AnnouncementItemType; id?: string | undefined },
  setting: AnnouncementSetting,
): Promise<boolean> {
  const { audience } = setting;
  if (audience !== "contacts" && audience !== "groups") {
    return true;
  }
  // An id already stored is let through, so a contact who has since gone doesn't block an edit.
  const stored =
    item.id === undefined
      ? undefined
      : (
          await readAnnouncements(tx, scope, {
            type: item.type,
            itemIds: [item.id],
            withIds: true,
          })
        ).get(item.id);
  const kept = new Set(stored?.audience === audience ? stored.ids : []);
  const fresh = (setting.ids ?? []).map((id) => id.toLowerCase()).filter((id) => !kept.has(id));
  if (fresh.length === 0) {
    return true;
  }
  if (audience === "contacts") {
    // "presence": an adult who isn't deleted.
    const adults = await visiblePersonIds(tx, fresh, { childView: "presence" });
    return adults.length === fresh.length;
  }
  const active = new Set((await listGroups(tx)).map((group) => group.id));
  return fresh.every((id) => active.has(id));
}

/**
 * The adapter's request for a write that carries a setting, or the answer that refuses it. An
 * operator's setting is passed on unchecked: the adapter refuses it (409) inside the write.
 */
export async function announcementRequest(
  deps: Parameters<typeof guardEntitlement>[0],
  sql: ItemSql,
  caller: Caller,
  scope: Scope,
  item: { type: AnnouncementItemType; id?: string | undefined },
  body: { announcement?: AnnouncementSetting | undefined; emailConfirmed?: boolean | undefined },
  denied: { action: string; purpose: string },
): Promise<AnnouncementRequest | Response> {
  const request = { confirmed: body.emailConfirmed === true, actorKind: caller.kind };
  let setting = body.announcement;
  if (setting === undefined || caller.kind === "support") {
    return setting === undefined ? request : { ...request, setting };
  }
  const wider = setting.audience !== undefined && setting.audience !== "everyone";
  const choosing = await withAppTransaction(sql, scope, async (tx) => {
    if (await holds(tx, caller, PEOPLE_VIEW)) {
      return true;
    }
    if (wider) {
      await auditDenied(tx, caller, scope, denied);
      return null;
    }
    return false;
  });
  if (choosing === null) {
    return refusal(caller);
  }
  // Without people.view the stored audience stays, even when the body says "everyone".
  if (!choosing) {
    setting = { email: setting.email };
  }
  // Turning the switch off, and saves that leave it alone, need no plan.
  if (setting.email || wider) {
    const blocked = await guardEntitlement(deps, scope, EMAIL_ENTITLEMENT);
    if (blocked !== null) {
      return blocked;
    }
  }
  const chosen = setting;
  const usable = await withAppTransaction(sql, scope, (tx) => idsUsable(tx, scope, item, chosen));
  if (!usable) {
    return Response.json({ error: "audience_unknown" }, { status: 409 });
  }
  return { ...request, setting };
}

// ---- Reads. Nothing here writes. ---------------------------------------------------------------

/** What an item is now, which its stored row can't say: nothing is written when a time arrives. */
export interface ItemStanding {
  id: string;
  /** It is, or its time has made it, live. */
  live: boolean;
  /** A scheduled bulletin's time: it has no queued email until it is published. */
  dueAt: Date | null;
}

export function bulletinStanding(
  record: Pick<BulletinRecord, "id" | "status" | "publishAt">,
): ItemStanding {
  return {
    id: record.id,
    live: record.status === "published",
    dueAt: record.status === "scheduled" ? record.publishAt : null,
  };
}

export function noticeStanding(
  record: Pick<NoticeDetail | NoticeListRow, "id" | "approval" | "isActive" | "publishDate">,
  zone: string,
  now: Date,
): ItemStanding {
  return {
    id: record.id,
    live:
      record.approval === "approved" &&
      record.isActive &&
      noticeLiveAt(record.publishDate, zone) <= now,
    dueAt: null,
  };
}

export function eventStanding(
  record: Pick<EventDetail, "id" | "status" | "publishAt">,
  now: Date,
): ItemStanding {
  return {
    id: record.id,
    live: record.status !== "draft" && record.publishAt !== null && record.publishAt <= now,
    dueAt: null,
  };
}

function isSettled(stored: AnnouncementState, item: ItemStanding): boolean {
  return (
    stored.outcome !== null ||
    item.live ||
    (stored.message !== null && stored.message.status !== "scheduled")
  );
}

function progressOf(
  stored: AnnouncementState,
  item: ItemStanding,
  timeZone: string,
): AnnouncementProgress {
  const { message } = stored;
  if (message !== null) {
    const { sent, people, failed, unsure, notSent } = message.counts;
    switch (message.status) {
      case "scheduled":
        return { state: "waiting", at: message.scheduledAt.toISOString(), timeZone };
      case "sending":
        return { state: "sending", sent, people };
      case "sent":
        return { state: "finished", sent, failed, unsure, notSent };
      case "stopped":
        return {
          state: "stopped",
          // An announcement is never stopped for the reasons only a staff message has.
          reason: message.stopReason as AnnouncementStopReason,
          sent,
          people,
        };
    }
  }
  if (isSettled(stored, item)) {
    return { state: "never" };
  }
  if (!stored.email) {
    return { state: "off" };
  }
  return item.dueAt === null
    ? { state: "on" }
    : { state: "waiting", at: item.dueAt.toISOString(), timeZone };
}

async function audienceOf(
  tx: AppTransaction,
  deps: { kms: KmsPort; keyArn: string },
  caller: Caller,
  stored: AnnouncementState,
): Promise<AnnouncementAudienceState> {
  if (stored.audience === "everyone") {
    return { audience: "everyone" };
  }
  // An operator never holds people.view, so never sees who was chosen.
  if (!(await holds(tx, caller, PEOPLE_VIEW))) {
    return { audience: "hidden" };
  }
  if (stored.audience === "all_groups") {
    return { audience: "all_groups" };
  }
  const ids = stored.ids ?? [];
  if (stored.audience === "groups") {
    const names = new Map(
      (await listGroups(tx, { includeArchived: true })).map((group) => [group.id, group.name]),
    );
    return { audience: "groups", groups: ids.map((id) => ({ id, label: names.get(id) ?? null })) };
  }
  // "presence": a child or a deleted contact has no label.
  const { adults } = await readRosterNames(tx, deps.kms, deps.keyArn, {
    personIds: ids,
    childView: "presence",
    actorUserId: caller.userId,
  });
  const labels = new Map(
    adults.map((adult) => [adult.personId, `${adult.givenName} ${adult.familyName}`.trim()]),
  );
  return {
    audience: "contacts",
    contacts: ids.map((id) => ({ id, label: labels.get(id) ?? null })),
  };
}

/** The email section of one item. */
export async function itemAnnouncementState(
  deps: {
    kms: KmsPort;
    keyArn: string;
    sendingEnabled: () => boolean;
  },
  sql: ItemSql,
  caller: Caller,
  scope: Scope,
  type: AnnouncementItemType,
  standing: (zone: string) => ItemStanding,
): Promise<AnnouncementStateJson> {
  return withAppTransaction(sql, scope, async (tx) => {
    const zone = usableZone(await savedZoneIn(tx, scope));
    const item = standing(zone);
    const stored =
      (await readAnnouncements(tx, scope, { type, itemIds: [item.id], withIds: true })).get(
        item.id,
      ) ?? NEVER_SET;
    return {
      email: stored.email,
      canChange: caller.kind !== "support" && !isSettled(stored, item),
      sendingEnabled: deps.sendingEnabled(),
      audience: await audienceOf(tx, deps, caller, stored),
      progress: progressOf(stored, item, zone),
    };
  });
}

/** Each list row's switch, by item id, read for the whole page at once. */
export async function listSwitches<T extends { id: string }>(
  sql: ItemSql,
  scope: Scope,
  type: AnnouncementItemType,
  rows: readonly T[],
  standing: (row: T, zone: string) => ItemStanding,
): Promise<(row: T) => AnnouncementListSwitch> {
  const { zone, stored } = await withAppTransaction(sql, scope, async (tx) => ({
    zone: usableZone(await savedZoneIn(tx, scope)),
    stored: await readAnnouncements(tx, scope, { type, itemIds: rows.map((row) => row.id) }),
  }));
  return (row) => {
    const found = stored.get(row.id) ?? NEVER_SET;
    return { on: found.email, settled: isSettled(found, standing(row, zone)) };
  };
}
