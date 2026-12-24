import {
  NEVER_SET,
  readAnnouncements,
  type AnnouncementChannelState,
} from "@community-hub/communications";
import type {
  AnnouncementAudienceState,
  AnnouncementItemType,
  AnnouncementListSwitch,
  AnnouncementProgress,
  AnnouncementPushProgress,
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

// What the bulletin, notice and event routes do about an item's email and notification (specs
// docs/specs/2026-12-23-announcement-email.md and 2026-12-24-push-and-inbox.md): what a write may
// ask for, and what a read says.

const PEOPLE_VIEW = "people.view";
const EMAIL_ENTITLEMENT: EntitlementKey = "communications.email";
const PUSH_ENTITLEMENT: EntitlementKey = "communications.push";

type Scope = { orgId: string; communityId: string };
type ItemSql = Parameters<typeof withAppTransaction>[0];

// ---- Writes ------------------------------------------------------------------------------------

/**
 * For a write that takes no setting: who is writing, so an operator can't cause or move an email or
 * a notification.
 */
export function writtenBy(caller: Caller): AnnouncementRequest {
  return { confirmed: false, actorKind: caller.kind };
}

type ChosenAudience = {
  audience?: AnnouncementSetting["audience"] | undefined;
  ids?: string[] | undefined;
};

// What a channel has stored. A new item has nothing.
type StoredChoice = Pick<AnnouncementChannelState, "on" | "audience" | "ids">;

// Whether the choice differs from what the channel has stored.
function audienceChanges(chosen: ChosenAudience, stored: StoredChoice): boolean {
  if (chosen.audience === undefined) {
    return false;
  }
  const kept = new Set(stored.ids ?? []);
  const ids = chosen.ids ?? [];
  return (
    chosen.audience !== stored.audience ||
    ids.length !== kept.size ||
    ids.some((id) => !kept.has(id.toLowerCase()))
  );
}

/**
 * Whether the plan is needed: to switch a channel on, or to change who it goes to, except to narrow
 * to everyone with the switch off. What a save leaves as it was needs none.
 */
function needsPlan(on: boolean, chosen: ChosenAudience, stored: StoredChoice): boolean {
  const changed = audienceChanges(chosen, stored);
  const wider = chosen.audience !== undefined && chosen.audience !== "everyone";
  return (on && (!stored.on || changed)) || (wider && changed);
}

async function idsUsable(
  tx: AppTransaction,
  chosen: ChosenAudience,
  stored: StoredChoice,
): Promise<boolean> {
  const { audience } = chosen;
  if (audience !== "contacts" && audience !== "groups") {
    return true;
  }
  // An id already stored is let through, so a contact who has since gone doesn't block an edit.
  const kept = new Set(stored.audience === audience ? stored.ids : []);
  const fresh = (chosen.ids ?? []).map((id) => id.toLowerCase()).filter((id) => !kept.has(id));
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

async function storedChoices(
  tx: AppTransaction,
  scope: Scope,
  item: { type: AnnouncementItemType; id?: string | undefined },
): Promise<{ email: StoredChoice; push: StoredChoice }> {
  const id = item.id?.toLowerCase();
  const stored =
    (id === undefined
      ? undefined
      : (await readAnnouncements(tx, scope, { type: item.type, itemIds: [id], withIds: true })).get(
          id,
        )) ?? NEVER_SET;
  return {
    email: { on: stored.email, audience: stored.audience, ids: stored.ids ?? [] },
    push: stored.push,
  };
}

const wider = (chosen: ChosenAudience | undefined) =>
  chosen?.audience !== undefined && chosen.audience !== "everyone";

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
  body: {
    announcement?: AnnouncementSetting | undefined;
    emailConfirmed?: boolean | undefined;
    pushConfirmed?: boolean | undefined;
  },
  denied: { action: string; purpose: string },
): Promise<AnnouncementRequest | Response> {
  const request = {
    confirmed: body.emailConfirmed === true,
    pushConfirmed: body.pushConfirmed === true,
    actorKind: caller.kind,
  };
  let setting = body.announcement;
  if (setting === undefined || caller.kind === "support") {
    return setting === undefined ? request : { ...request, setting };
  }
  const choosingWider = wider(setting) || wider(setting.push);
  const choosing = await withAppTransaction(sql, scope, async (tx) => {
    if (await holds(tx, caller, PEOPLE_VIEW)) {
      return true;
    }
    if (choosingWider) {
      await auditDenied(tx, caller, scope, denied);
      return null;
    }
    return false;
  });
  if (choosing === null) {
    return refusal(caller);
  }
  // Without people.view the stored audiences stay, even when the body says "everyone".
  if (!choosing) {
    setting = {
      email: setting.email,
      ...(setting.push === undefined ? {} : { push: { on: setting.push.on } }),
    };
  }
  const chosen = setting;
  const stored = await withAppTransaction(sql, scope, (tx) => storedChoices(tx, scope, item));
  // Each channel has its own plan key: a community may have either without the other.
  const keys: EntitlementKey[] = [];
  if (needsPlan(chosen.email, chosen, stored.email)) {
    keys.push(EMAIL_ENTITLEMENT);
  }
  if (chosen.push !== undefined && needsPlan(chosen.push.on, chosen.push, stored.push)) {
    keys.push(PUSH_ENTITLEMENT);
  }
  for (const key of keys) {
    const blocked = await guardEntitlement(deps, scope, key);
    if (blocked !== null) {
      return blocked;
    }
  }
  const usable = await withAppTransaction(
    sql,
    scope,
    async (tx) =>
      (await idsUsable(tx, chosen, stored.email)) &&
      (chosen.push === undefined || (await idsUsable(tx, chosen.push, stored.push))),
  );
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

// One channel's row, as both sections of a read need it.
type ChannelRow = Omit<AnnouncementChannelState, "audience" | "ids">;

function isSettled(stored: Pick<ChannelRow, "outcome" | "message">, item: ItemStanding): boolean {
  return (
    stored.outcome !== null ||
    item.live ||
    (stored.message !== null && stored.message.status !== "scheduled")
  );
}

function progressOf(
  stored: ChannelRow,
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
  if (!stored.on) {
    return { state: "off" };
  }
  return item.dueAt === null
    ? { state: "on" }
    : { state: "waiting", at: item.dueAt.toISOString(), timeZone };
}

// A notification to chosen people is never counted, for any caller: one contact's count would say
// whether that person uses the app. The row's audience is the sent message's too: a message that has
// started fixes the setting.
function uncounted(progress: AnnouncementProgress): AnnouncementPushProgress {
  switch (progress.state) {
    case "sending":
      return { state: "sending_uncounted" };
    case "finished":
      return { state: "finished_uncounted" };
    case "stopped":
      return { state: "stopped_uncounted", reason: progress.reason };
    default:
      return progress;
  }
}

async function audienceOf(
  tx: AppTransaction,
  deps: { kms: KmsPort; keyArn: string },
  caller: Caller,
  stored: Pick<AnnouncementChannelState, "audience" | "ids">,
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

/** The email section of one item, with the notification section beside it. */
export async function itemAnnouncementState(
  deps: {
    kms: KmsPort;
    keyArn: string;
    sendingEnabled: () => boolean;
    pushSendingEnabled: (scope: { communityId: string }) => Promise<boolean>;
  },
  sql: ItemSql,
  caller: Caller,
  scope: Scope,
  type: AnnouncementItemType,
  standing: (zone: string) => ItemStanding,
): Promise<AnnouncementStateJson> {
  // Asked first: it reads the app registry on another connection.
  const pushSending = await deps.pushSendingEnabled(scope);
  return withAppTransaction(sql, scope, async (tx) => {
    const zone = usableZone(await savedZoneIn(tx, scope));
    const item = standing(zone);
    const stored =
      (await readAnnouncements(tx, scope, { type, itemIds: [item.id], withIds: true })).get(
        item.id,
      ) ?? NEVER_SET;
    const section = async (row: ChannelRow & Pick<StoredChoice, "audience" | "ids">) => ({
      canChange: caller.kind !== "support" && !isSettled(row, item),
      audience: await audienceOf(tx, deps, caller, row),
      progress: progressOf(row, item, zone),
    });
    const email = await section({ ...stored, on: stored.email });
    const counted = await section(stored.push);
    const push =
      stored.push.audience === "everyone"
        ? counted
        : { ...counted, progress: uncounted(counted.progress) };
    return {
      email: stored.email,
      sendingEnabled: deps.sendingEnabled(),
      ...email,
      push: { on: stored.push.on, sendingEnabled: pushSending, ...push },
    };
  });
}

/** Each list row's two switches, by item id, read for the whole page at once. */
export async function listSwitches<T extends { id: string }>(
  sql: ItemSql,
  scope: Scope,
  type: AnnouncementItemType,
  rows: readonly T[],
  standing: (row: T, zone: string) => ItemStanding,
): Promise<
  (row: T) => { emailSwitch: AnnouncementListSwitch; pushSwitch: AnnouncementListSwitch }
> {
  const { zone, stored } = await withAppTransaction(sql, scope, async (tx) => ({
    zone: usableZone(await savedZoneIn(tx, scope)),
    stored: await readAnnouncements(tx, scope, { type, itemIds: rows.map((row) => row.id) }),
  }));
  return (row) => {
    const found = stored.get(row.id) ?? NEVER_SET;
    const item = standing(row, zone);
    return {
      emailSwitch: { on: found.email, settled: isSettled(found, item) },
      pushSwitch: { on: found.push.on, settled: isSettled(found.push, item) },
    };
  };
}
