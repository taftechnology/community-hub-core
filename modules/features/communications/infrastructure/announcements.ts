import { appendAuditEvent, newId, type AppTransaction } from "@community-hub/db";

import type { ANNOUNCEMENT_CHANNELS } from "../db/schema.js";
import {
  parseAnnouncementAudience,
  planAnnouncement,
  sameAudience,
  settledOutcome,
  type AnnouncementAudience,
  type AnnouncementEffect,
  type AnnouncementItemType,
  type AnnouncementMessage,
  type AnnouncementOutcome,
  type AudienceChoice,
  type ItemState,
} from "../domain/announcement.js";
import { BroadcastsError } from "../domain/error.js";
import type { AudienceScope } from "./audience.js";
import { endPushRecipients, refreshCounts } from "./lease.js";

// The switches on a bulletin, notice or event, and the one email and one push notification they
// can cause. Each channel has its own row and is decided on its own. Audit rows and results hold
// ids and counts only.

type Channel = (typeof ANNOUNCEMENT_CHANNELS)[number];

// "audience" and "ids" go together. Left out, the chosen audience stays as it is.
export interface AnnouncementSettingInput {
  email: unknown;
  audience?: unknown;
  ids?: unknown;
  // Left out, the push setting stays as it is.
  push?: { on: unknown; audience?: unknown; ids?: unknown } | undefined;
}

export interface ItemChange extends ItemState {
  id: string;
  // The staff member's user id; null for the timer, which can't change the setting.
  actorUserId: string | null;
  // "support" for an operator's session, as the audit rows record it. Ignored for the timer.
  actorKind?: "user" | "support";
  setting?: AnnouncementSettingInput;
  // Whether push can be sent now. False settles an item going live as never sent.
  pushEnabled: boolean;
  now: Date;
}

export interface ItemChangeResult {
  // Unless "none", the caller needs that channel's confirmation and refuses a support operator, by
  // throwing in the same transaction.
  email: AnnouncementEffect;
  push: AnnouncementEffect;
}

// One channel's setting, checked.
interface ChannelInput {
  on: boolean;
  audience?: AudienceChoice;
}

interface Row {
  enabled: boolean;
  audience: AnnouncementAudience;
  audience_ids: string[];
  outcome: AnnouncementOutcome | null;
  broadcast_id: string | null;
  set_by: string;
}

interface StoredMessage {
  status: AnnouncementMessage["status"];
  stop_reason: string | null;
  started_at: Date | null;
  scheduled_at: Date;
  audience: AnnouncementAudience;
  audience_ids: string[];
  created_by: string;
}

type Action = "enabled" | "audience_changed" | "queued" | "stopped";

const AUDIT_PREFIX: Record<Channel, string> = {
  email: "communications.announcement",
  push: "communications.push_announcement",
};

async function audit(
  tx: AppTransaction,
  scope: AudienceScope,
  { actorUserId, actorKind = "user" }: Pick<ItemChange, "actorUserId" | "actorKind">,
  channel: Channel,
  action: Action,
  ids: readonly string[],
): Promise<void> {
  const name = `${AUDIT_PREFIX[channel]}.${action}`;
  await appendAuditEvent(tx, {
    actorKind: actorUserId === null ? "system" : actorKind,
    actorId: actorUserId,
    action: name,
    purpose: name,
    targetIds: [scope.orgId, scope.communityId, ...ids],
  });
}

async function lockRow(
  tx: AppTransaction,
  scope: AudienceScope,
  channel: Channel,
  type: AnnouncementItemType,
  id: string,
): Promise<Row | null> {
  const rows = await tx<Row[]>`
    select enabled, audience, audience_ids::text[] as audience_ids, outcome,
      broadcast_id::text as broadcast_id, set_by::text as set_by
    from app.announcements
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and item_type = ${type}
      and item_id = ${id}::uuid
      and channel = ${channel}
    for update
  `;
  return rows[0] ?? null;
}

// The item's row for one channel, locked until the transaction ends, so two calls take turns. It
// is made when there is something to remember: a setting, or an item that is or was live. Null
// otherwise.
async function claimRow(
  tx: AppTransaction,
  scope: AudienceScope,
  channel: Channel,
  change: ItemChange,
  hasSetting: boolean,
): Promise<Row | null> {
  const found = await lockRow(tx, scope, channel, change.type, change.id);
  if (found !== null) {
    return found;
  }
  const live = change.liveAt !== null && change.liveAt.getTime() <= change.now.getTime();
  // The timer alone has nobody to name on a new row: a later write settles the item instead.
  if (change.actorUserId === null || (!hasSetting && !change.wasLive && !live)) {
    return null;
  }
  // A second caller waits here for the first, then reads its row.
  await tx`
    insert into app.announcements
      (org_id, community_id, item_type, item_id, channel, enabled, audience, set_by, updated_at)
    values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${change.type}, ${change.id}::uuid,
      ${channel}, false, 'everyone', ${change.actorUserId}::uuid, ${change.now})
    on conflict (org_id, item_type, item_id, channel) do nothing
  `;
  return lockRow(tx, scope, channel, change.type, change.id);
}

async function lockMessage(
  tx: AppTransaction,
  scope: AudienceScope,
  id: string,
): Promise<AnnouncementMessage | null> {
  const rows = await tx<StoredMessage[]>`
    select status, stop_reason, started_at, scheduled_at, audience,
      audience_ids::text[] as audience_ids, created_by::text as created_by
    from app.broadcasts
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${id}::uuid
    for update
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : {
        status: row.status,
        stopReason: row.stop_reason,
        started: row.started_at !== null,
        scheduledAt: row.scheduled_at,
        audience: { audience: row.audience, ids: row.audience_ids },
        createdBy: row.created_by,
      };
}

async function withdraw(
  tx: AppTransaction,
  scope: AudienceScope,
  change: ItemChange,
  channel: Channel,
  broadcastId: string,
): Promise<void> {
  const stopped = await tx`
    update app.broadcasts
    set status = 'stopped', stop_reason = 'withdrawn', finished_at = ${change.now}
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${broadcastId}::uuid
      and status in ('scheduled', 'sending')
    returning id
  `;
  if (stopped.length > 0) {
    // No sender claims a stopped message again, so its phones are closed here.
    if (channel === "push") {
      await endPushRecipients(tx, scope, broadcastId);
      await refreshCounts(tx, "push_recipients", scope, broadcastId);
    }
    await audit(tx, scope, change, channel, "stopped", [change.id, broadcastId]);
  }
}

// An announcement holds no text: the sender reads it from the item.
async function queue(
  tx: AppTransaction,
  scope: AudienceScope,
  change: ItemChange,
  channel: Channel,
  setting: { audience: AudienceChoice; setBy: string },
  at: Date,
): Promise<string> {
  const id = newId();
  await tx`
    insert into app.broadcasts
      (org_id, community_id, id, client_key, created_by, status, scheduled_at, next_attempt_at,
       kind, item_type, item_id, audience, audience_ids, channel)
    values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid, ${newId()}::uuid,
      ${setting.setBy}::uuid, 'scheduled', ${at}, ${at}, 'announcement', ${change.type},
      ${change.id}::uuid, ${setting.audience.audience}, ${[...setting.audience.ids]}::uuid[],
      ${channel})
  `;
  await audit(tx, scope, change, channel, "queued", [change.id, id]);
  return id;
}

// What a change does to one channel. publishedBefore: the item is already known to have been
// published, whatever its row says.
async function channelChanged(
  tx: AppTransaction,
  scope: AudienceScope,
  change: ItemChange,
  channel: Channel,
  input: ChannelInput | undefined,
  { canSend, publishedBefore }: { canSend: boolean; publishedBefore: boolean },
): Promise<{ effect: AnnouncementEffect; before: AnnouncementOutcome | null }> {
  const row = await claimRow(tx, scope, channel, change, input !== undefined);
  if (row === null) {
    return { effect: "none", before: null };
  }
  const message = row.broadcast_id === null ? null : await lockMessage(tx, scope, row.broadcast_id);
  const outcome = settledOutcome(row.outcome, change.wasLive || publishedBefore, message);

  let setting = {
    enabled: row.enabled,
    audience: { audience: row.audience, ids: row.audience_ids } as AudienceChoice,
    setBy: row.set_by,
  };
  let settingChanged = false;
  // Once the item has been live, its setting is fixed: nothing more can be sent.
  if (outcome === null && input !== undefined && change.actorUserId !== null) {
    const chosen = input.audience ?? setting.audience;
    const switchedOn = input.on && !setting.enabled;
    const audienceChanged = !sameAudience(chosen, setting.audience);
    settingChanged = input.on !== setting.enabled || audienceChanged;
    if (settingChanged) {
      setting = { enabled: input.on, audience: chosen, setBy: change.actorUserId };
      if (switchedOn) {
        await audit(tx, scope, change, channel, "enabled", [change.id]);
      }
      if (audienceChanged) {
        await audit(tx, scope, change, channel, "audience_changed", [change.id]);
      }
    }
  }

  const plan = planAnnouncement({
    item: change,
    outcome,
    setting,
    settingChanged,
    message,
    canSend,
    now: change.now,
  });
  let broadcastId = row.broadcast_id;
  const { step } = plan;
  if (broadcastId !== null && (step.kind === "withdraw" || step.kind === "requeue")) {
    await withdraw(tx, scope, change, channel, broadcastId);
  }
  if (step.kind === "queue" || step.kind === "requeue") {
    broadcastId = await queue(tx, scope, change, channel, setting, step.at);
  }
  if (step.kind === "move") {
    // The queue waits for both times.
    await tx`
      update app.broadcasts set scheduled_at = ${step.at}, next_attempt_at = ${step.at}
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = ${broadcastId}::uuid
        and status in ('scheduled', 'sending')
    `;
  }
  await tx`
    update app.announcements set
      enabled = ${setting.enabled},
      audience = ${setting.audience.audience},
      audience_ids = ${[...setting.audience.ids]}::uuid[],
      outcome = ${plan.outcome},
      broadcast_id = ${broadcastId}::uuid,
      set_by = ${setting.setBy}::uuid,
      updated_at = ${change.now}
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and item_type = ${change.type}
      and item_id = ${change.id}::uuid
      and channel = ${channel}
  `;
  return { effect: plan.effect, before: outcome };
}

function channelInput(on: unknown, audience: unknown, ids: unknown): ChannelInput {
  if (typeof on !== "boolean") {
    throw new BroadcastsError("invalid_input");
  }
  return audience === undefined && ids === undefined
    ? { on }
    : { on, audience: parseAnnouncementAudience({ audience, ids }) };
}

// Called inside every transaction that can change whether an item is live, after the item's own
// lock. For each channel it writes the setting, then queues, moves, withdraws or skips the item's
// message. Email is always first, so two calls lock the rows in one order.
export async function itemChanged(
  tx: AppTransaction,
  scope: AudienceScope,
  change: ItemChange,
): Promise<ItemChangeResult> {
  const { setting } = change;
  if (setting !== undefined && change.actorUserId === null) {
    throw new BroadcastsError("invalid_input");
  }
  // Refused before anything is written.
  const emailInput =
    setting === undefined ? undefined : channelInput(setting.email, setting.audience, setting.ids);
  let pushInput: ChannelInput | undefined;
  if (setting?.push !== undefined) {
    const push: unknown = setting.push;
    if (typeof push !== "object" || push === null) {
      throw new BroadcastsError("invalid_input");
    }
    const { on, audience, ids } = push as { on?: unknown; audience?: unknown; ids?: unknown };
    pushInput = channelInput(on, audience, ids);
    // Nobody is asked about a notification that can't be sent, so a switch saved then is stored
    // off. Left on, it would send once notifications are switched on, with nobody asked.
    if (!change.pushEnabled) {
      pushInput = { ...pushInput, on: false };
    }
  }

  const email = await channelChanged(tx, scope, change, "email", emailInput, {
    canSend: true,
    publishedBefore: false,
  });
  const push = await channelChanged(tx, scope, change, "push", pushInput, {
    canSend: change.pushEnabled,
    // An item email knows was published, from before push had a row, is never pushed.
    publishedBefore: email.before !== null,
  });
  return { email: email.effect, push: push.effect };
}

export interface AnnouncementChannelState {
  on: boolean;
  audience: AnnouncementAudience;
  // Only when asked for: a support operator must not see who was chosen.
  ids?: string[];
  outcome: AnnouncementOutcome | null;
  // The item's message. Null when there is none, or it was cancelled before the item went live.
  // For push the counts are of phones.
  message: {
    status: AnnouncementMessage["status"];
    stopReason: string | null;
    scheduledAt: Date;
    counts: { people: number; sent: number; failed: number; unsure: number; notSent: number };
  } | null;
}

// The email's setting and state, with push beside them.
export interface AnnouncementState extends Omit<AnnouncementChannelState, "on"> {
  email: boolean;
  push: AnnouncementChannelState;
}

const PUSH_NEVER_SET: AnnouncementChannelState = {
  on: false,
  audience: "everyone",
  outcome: null,
  message: null,
};

export const NEVER_SET: AnnouncementState = {
  email: false,
  audience: "everyone",
  outcome: null,
  message: null,
  push: PUSH_NEVER_SET,
};

// The settings of these items, by item id. An item with no setting has no entry (NEVER_SET).
export async function readAnnouncements(
  tx: AppTransaction,
  scope: AudienceScope,
  input: { type: AnnouncementItemType; itemIds: readonly string[]; withIds?: boolean },
): Promise<Map<string, AnnouncementState>> {
  const rows = await tx<
    {
      item_id: string;
      channel: Channel;
      enabled: boolean;
      audience: AnnouncementAudience;
      audience_ids: string[];
      outcome: AnnouncementOutcome | null;
      status: AnnouncementMessage["status"] | null;
      stop_reason: string | null;
      started_at: Date | null;
      scheduled_at: Date | null;
      people_count: number;
      sent_count: number;
      failed_count: number;
      unsure_count: number;
      not_sent_count: number;
    }[]
  >`
    select a.item_id::text as item_id, a.channel, a.enabled, a.audience,
      a.audience_ids::text[] as audience_ids, a.outcome, b.status, b.stop_reason, b.started_at,
      b.scheduled_at, b.people_count, b.sent_count, b.failed_count, b.unsure_count,
      b.not_sent_count
    from app.announcements a
    left join app.broadcasts b
      on b.org_id = a.org_id and b.community_id = a.community_id and b.id = a.broadcast_id
    where a.org_id = ${scope.orgId}::uuid
      and a.community_id = ${scope.communityId}::uuid
      and a.item_type = ${input.type}
      and a.item_id = any(${[...input.itemIds]}::uuid[])
  `;
  const found = new Map<string, Partial<Record<Channel, AnnouncementChannelState>>>();
  for (const row of rows) {
    const cancelled =
      row.outcome === null && row.stop_reason === "withdrawn" && row.started_at === null;
    const message =
      row.status === null || cancelled
        ? null
        : {
            status: row.status,
            stopReason: row.stop_reason,
            scheduledAt: row.scheduled_at!,
            counts: {
              people: row.people_count,
              sent: row.sent_count,
              failed: row.failed_count,
              unsure: row.unsure_count,
              notSent: row.not_sent_count,
            },
          };
    const channels = found.get(row.item_id) ?? {};
    channels[row.channel] = {
      on: row.enabled,
      audience: row.audience,
      ...(input.withIds === true ? { ids: row.audience_ids } : {}),
      outcome: row.outcome,
      message,
    };
    found.set(row.item_id, channels);
  }
  return new Map(
    [...found].map(([itemId, channels]) => {
      const { on, ...email } = channels.email ?? PUSH_NEVER_SET;
      // As itemChanged decides it: an item email knows was published is never pushed.
      const push =
        channels.push ??
        (email.outcome === null
          ? PUSH_NEVER_SET
          : { ...PUSH_NEVER_SET, outcome: "skipped" as const });
      return [itemId, { ...email, email: on, push }];
    }),
  );
}
