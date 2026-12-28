import { newId, type AppTransaction } from "@community-hub/db";
import { withRequest } from "@community-hub/kernel";

import type {
  AnnouncementItemType,
  AudienceChoice,
  BroadcastAudience,
} from "../domain/announcement.js";
import {
  pushMessage,
  type PushMessage,
  type PushOutcome,
  type PushProvider,
} from "../domain/push.js";
import type { PUSH_PLATFORMS } from "../db/schema.js";
import {
  pushAudienceQuery,
  resolveAudience,
  type AudienceMembers,
  type AudienceScope,
} from "./audience.js";
import {
  claimOne,
  endPushRecipients,
  postpone,
  refreshCounts,
  renew,
  scoped as scopedOn,
  settle as settleQueued,
  stopQueued,
  unscoped,
  type Claim,
  type Leased,
  type QueueApp,
} from "./lease.js";
import type { CommunityBlock, StopReason } from "./sender.js";

// The push sender (ADR 0048), with a loop of its own on the queue of ADR 0046. A pass marks up to
// 100 phones and commits before any request leaves, sends to them together with no transaction
// open, and records the answers under its lease. A phone whose answer was lost is never sent to
// again. Nothing here logs.

const TABLE = "push_recipients";
const BATCH = 100;
const MINUTE = 60_000;
const SEND_WINDOW_MS = 48 * 60 * MINUTE;
const START_WINDOW_MS = 15 * MINUTE;
const STARTS_PER_WINDOW = 4;
// Waits the answers don't name a time for.
const PHONE_WAIT_MS = 2 * MINUTE;
const KEY_WAIT_MS = 15 * MINUTE;
// A platform that answered nothing may be out of reach, as email waits after an unsure send.
const SILENT_WAIT_MS = 15 * MINUTE;
// Settings that are off, a request that wasn't sent and an item not yet public: look again soon.
const RETRY_MS = MINUTE;
const PURGE_SIZE = 10_000;

export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

// What an item is at this moment. "later": it now goes live then. "pending": it's due, and not
// public yet.
export type PushItemNow =
  | { state: "live"; title: string }
  | { state: "later"; at: Date }
  | { state: "pending" }
  | { state: "gone" };

export interface PushItems {
  // By the rule of the public lists. It must not lock the item.
  read(
    tx: AppTransaction,
    scope: AudienceScope,
    input: { type: AnnouncementItemType; id: string; now: Date },
  ): Promise<PushItemNow>;
}

// How to reach one phone now, or null when its app or platform isn't set up: it waits.
export type PushRoutes = (phone: {
  appKey: string;
  platform: PushPlatform;
}) => { provider: PushProvider; topic: string | null } | null;

export interface PushSenderDeps {
  app: QueueApp;
  items: PushItems;
  members: AudienceMembers;
  // Read for each batch. Null when push can't be sent for this community at all.
  routes: (scope: AudienceScope) => Promise<PushRoutes | null>;
  // Why the community can't send. It throws when it can't tell.
  blocked: (scope: AudienceScope) => Promise<CommunityBlock | null>;
  // The Site Title, read in the sender's transaction.
  siteTitle: (tx: AppTransaction, scope: AudienceScope) => Promise<string | null>;
  // Read with no app transaction open: the community's own name, and its app address.
  facts: (scope: AudienceScope) => Promise<{ name: string; siteUrl: string }>;
  // Apple or Google refused our key, which somebody has to put right.
  keyRefused?: (platform: PushPlatform) => void;
  now: () => Date;
}

export interface PushSender {
  // Sends one batch of one due notification. False when there was none, or when stopping.
  pass(stopping?: () => boolean): Promise<boolean>;
  // Removes phones unseen for a year and the recipient rows of long-finished notifications.
  purge(): Promise<number>;
}

interface Phone {
  deviceId: string;
  platform: PushPlatform;
  token: string;
  provider: PushProvider;
  topic: string | null;
}

interface Batch {
  message: PushMessage;
  scheduledAt: Date;
  phones: Phone[];
}

const deadline = (scheduledAt: Date) => new Date(scheduledAt.getTime() + SEND_WINDOW_MS);

const stopPush = (tx: AppTransaction, claim: Claim, now: Date, reason: StopReason) =>
  stopQueued(
    tx,
    TABLE,
    claim,
    now,
    reason,
    () => "communications.push_announcement.stopped",
    () => endPushRecipients(tx, claim.scope, claim.id),
  );

// Lets the message go until `at`, and no later than its end, so that it ends on time.
type Due = Pick<Leased, "scheduled_at">;

const hold = (tx: AppTransaction, claim: Claim, now: Date, held: Due, at: Date) => {
  const last = deadline(held.scheduled_at);
  return settleQueued(tx, TABLE, claim, now, at < last ? at : last);
};

// Lets the message go after a batch: at once while a phone is due, otherwise at the earliest time
// a waiting one may be tried.
async function release(tx: AppTransaction, claim: Claim, now: Date, held: Due): Promise<void> {
  const [row] = await tx<{ due: number; next: Date | null }[]>`
    select count(*) filter (where retry_at is null or retry_at <= ${now}::timestamptz)::int as due,
      min(retry_at) as next
    from app.push_recipients
    where org_id = ${claim.scope.orgId}::uuid
      and broadcast_id = ${claim.id}::uuid
      and status = 'pending'
  `;
  await hold(tx, claim, now, held, row!.due > 0 || row!.next === null ? now : row!.next);
}

// One community's notifications start in turn, so two senders can't both be the fourth. The lock
// ends with the transaction that writes the list, before anything is sent. Answers when the next
// may start, or null for now.
async function startsAt(tx: AppTransaction, claim: Claim, now: Date): Promise<Date | null> {
  const { orgId, communityId } = claim.scope;
  await tx`select pg_advisory_xact_lock(hashtextextended(${`push-start:${communityId}`}, 0))`;
  const recent = await tx<{ started_at: Date }[]>`
    select started_at from app.broadcasts
    where org_id = ${orgId}::uuid
      and community_id = ${communityId}::uuid
      and channel = 'push'
      and id <> ${claim.id}::uuid
      and started_at > ${new Date(now.getTime() - START_WINDOW_MS)}
    order by started_at desc
    limit ${STARTS_PER_WINDOW}
  `;
  const oldest = recent[STARTS_PER_WINDOW - 1];
  return oldest === undefined ? null : new Date(oldest.started_at.getTime() + START_WINDOW_MS);
}

export function createPushSender(deps: PushSenderDeps): PushSender {
  const scoped = <T>(claim: Claim, run: (tx: AppTransaction) => Promise<T>) =>
    scopedOn(deps.app, claim, run);
  const later = (ms: number) => new Date(deps.now().getTime() + ms);

  // Phones an earlier lease had marked and never recorded may or may not have it.
  async function takeOver(claim: Claim): Promise<Leased | null> {
    return scoped(claim, async (tx) => {
      const held = await renew(tx, claim, ["scheduled", "sending"]);
      if (held === null) {
        await settleQueued(tx, TABLE, claim, deps.now(), null);
        return null;
      }
      await tx`
        update app.push_recipients set status = 'unsure'
        where org_id = ${claim.scope.orgId}::uuid
          and broadcast_id = ${claim.id}::uuid
          and status = 'sending'
      `;
      return held;
    });
  }

  // Makes the list the first time, and marks the next batch. Everything is checked again here.
  async function mark(
    claim: Claim,
    routes: PushRoutes | null,
    facts: { name: string; siteUrl: string },
  ): Promise<Batch | null> {
    return scoped(claim, async (tx) => {
      const held = await renew(tx, claim, ["scheduled", "sending"]);
      const now = deps.now();
      if (held === null) {
        await settleQueued(tx, TABLE, claim, now, null);
        return null;
      }
      const type = held.item_type!;
      const id = held.item_id!;
      const item = await deps.items.read(tx, claim.scope, { type, id, now });
      if (item.state === "gone") {
        await stopPush(tx, claim, now, "withdrawn");
        return null;
      }
      if (item.state === "later") {
        await postpone(tx, TABLE, claim, now, item.at);
        return null;
      }
      if (item.state === "pending" || routes === null) {
        await hold(tx, claim, now, held, later(RETRY_MS));
        return null;
      }
      const { orgId, communityId } = claim.scope;
      const choice: AudienceChoice = {
        audience: held.audience as Exclude<BroadcastAudience, "event_rsvps" | "members">,
        ids: held.audience_ids,
      };
      const resolved = await resolveAudience(tx, claim.scope, choice, deps.members);
      if (held.started_at === null) {
        const at = await startsAt(tx, claim, now);
        if (at !== null) {
          await hold(tx, claim, now, held, at);
          return null;
        }
        await tx`
          insert into app.push_recipients
            (org_id, community_id, broadcast_id, device_id, status)
          select ${orgId}::uuid, ${communityId}::uuid, ${claim.id}::uuid, a.device_id::uuid,
            'pending'
          from (${pushAudienceQuery(tx, claim.scope, resolved)}) a
          on conflict do nothing
        `;
        await tx`
          update app.broadcasts set status = 'sending', started_at = ${now}
          where org_id = ${orgId}::uuid and id = ${claim.id}::uuid
        `;
        await refreshCounts(tx, TABLE, claim.scope, claim.id, claim.lease);
      }
      const waiting = (
        await tx<{ device_id: string }[]>`
          select device_id::text as device_id from app.push_recipients
          where org_id = ${orgId}::uuid and broadcast_id = ${claim.id}::uuid
            and status = 'pending' and (retry_at is null or retry_at <= ${now}::timestamptz)
          order by device_id
          limit ${BATCH}
        `
      ).map((row) => row.device_id);
      // Those that still say yes, and for chosen people still belong.
      const found = await tx<
        { device_id: string; app_key: string; platform: PushPlatform; token: string }[]
      >`
        select * from (${pushAudienceQuery(tx, claim.scope, resolved)}) a
        where a.device_id = any(${waiting}::text[])
      `;
      const still = new Set(found.map((row) => row.device_id));
      const reachable = found.flatMap((row): Phone[] => {
        const route = routes({ appKey: row.app_key, platform: row.platform });
        return route === null
          ? []
          : [{ deviceId: row.device_id, platform: row.platform, token: row.token, ...route }];
      });
      const reached = new Set(reachable.map((phone) => phone.deviceId));
      const gone = waiting.filter((device) => !still.has(device));
      const unreachable = [...still].filter((device) => !reached.has(device));
      if (gone.length > 0) {
        await tx`
          update app.push_recipients set status = 'skipped', retry_at = null
          where org_id = ${orgId}::uuid and broadcast_id = ${claim.id}::uuid
            and device_id = any(${gone}::uuid[]) and status = 'pending'
        `;
      }
      if (unreachable.length > 0) {
        await tx`
          update app.push_recipients set retry_at = ${later(RETRY_MS)}
          where org_id = ${orgId}::uuid and broadcast_id = ${claim.id}::uuid
            and device_id = any(${unreachable}::uuid[]) and status = 'pending'
        `;
      }
      if (reachable.length === 0) {
        await release(tx, claim, now, held);
        return null;
      }
      await tx`
        update app.push_recipients set status = 'sending', retry_at = null
        where org_id = ${orgId}::uuid and broadcast_id = ${claim.id}::uuid
          and device_id = any(${[...reached]}::uuid[]) and status = 'pending'
      `;
      const communityName = (await deps.siteTitle(tx, claim.scope)) || facts.name;
      return {
        message: pushMessage({
          communityName,
          siteUrl: facts.siteUrl,
          type,
          id,
          title: item.title,
        }),
        scheduledAt: held.scheduled_at,
        phones: reachable,
      };
    });
  }

  // Writes what each request was told. A sender that lost its lease writes nothing.
  async function record(claim: Claim, batch: Batch, answers: PushOutcome[]): Promise<void> {
    const { orgId, communityId } = claim.scope;
    await scoped(claim, async (tx) => {
      // The message's row lock, so a staff change and these writes take turns. It may have been
      // stopped meanwhile: then its phones are closed already.
      const [held] = await tx<{ scheduled_at: Date }[]>`
        select scheduled_at from app.broadcasts
        where org_id = ${orgId}::uuid and id = ${claim.id}::uuid
          and lease_token = ${claim.lease}::uuid
        for update
      `;
      if (held === undefined) {
        return;
      }
      const platforms = new Map<PushPlatform, number>();
      const results = new Map<string, { status: string; wait: number | null; ids: string[] }>();
      for (const [index, answer] of answers.entries()) {
        const phone = batch.phones[index]!;
        let status = "pending";
        let wait: number | null = null;
        let platformWait: number | null = null;
        switch (answer.kind) {
          case "sent":
          case "unsure":
            status = answer.kind;
            break;
          case "bad_token":
          case "rejected":
            status = "failed";
            break;
          case "gone":
            status = "failed";
            // Not when the phone has a newer token, or said yes after it ended.
            await tx`
              delete from app.push_devices
              where org_id = ${orgId}::uuid and community_id = ${communityId}::uuid
                and id = ${phone.deviceId}::uuid and token = ${phone.token}
                ${answer.at === null ? tx`` : tx`and last_seen_at <= ${answer.at}`}
            `;
            break;
          case "phone_wait":
            wait = PHONE_WAIT_MS;
            break;
          case "platform_wait":
            wait = platformWait = answer.ms;
            break;
          case "key_refused":
            wait = platformWait = KEY_WAIT_MS;
            break;
          case "not_sent":
            wait = platformWait = RETRY_MS;
            break;
        }
        if (platformWait !== null) {
          platforms.set(phone.platform, Math.max(platformWait, platforms.get(phone.platform) ?? 0));
        }
        const key = `${status} ${String(wait)}`;
        const result = results.get(key) ?? { status, wait, ids: [] };
        result.ids.push(phone.deviceId);
        results.set(key, result);
      }
      for (const { status, wait, ids } of results.values()) {
        await tx`
          update app.push_recipients
          set status = ${status}, retry_at = ${wait === null ? null : later(wait)}
          where org_id = ${orgId}::uuid and broadcast_id = ${claim.id}::uuid
            and device_id = any(${ids}::uuid[]) and status = 'sending'
        `;
      }
      // Requests left and nothing came back from that platform: don't lose the next batch too.
      const answered = new Set<PushPlatform>();
      const unsure = new Set<PushPlatform>();
      for (const [index, { kind }] of answers.entries()) {
        const { platform } = batch.phones[index]!;
        if (kind === "unsure") {
          unsure.add(platform);
        } else if (kind !== "not_sent") {
          answered.add(platform);
        }
      }
      for (const platform of unsure) {
        if (!answered.has(platform)) {
          platforms.set(platform, Math.max(SILENT_WAIT_MS, platforms.get(platform) ?? 0));
        }
      }
      for (const [platform, ms] of platforms) {
        await tx`
          update app.push_recipients r
          set retry_at = greatest(r.retry_at, ${later(ms)}::timestamptz)
          from app.push_devices d
          where r.org_id = ${orgId}::uuid and r.broadcast_id = ${claim.id}::uuid
            and r.status = 'pending'
            and d.org_id = r.org_id and d.id = r.device_id and d.platform = ${platform}
        `;
      }
      await release(tx, claim, deps.now(), held);
    });
    for (const platform of new Set(
      answers.flatMap((answer, index) =>
        answer.kind === "key_refused" ? [batch.phones[index]!.platform] : [],
      ),
    )) {
      deps.keyRefused?.(platform);
    }
  }

  async function work(claim: Claim): Promise<void> {
    const taken = await takeOver(claim);
    if (taken === null) {
      return;
    }
    // Before anything that could fail, so that every notification ends.
    const reason: StopReason | null =
      deps.now() >= deadline(taken.scheduled_at) ? "expired" : await deps.blocked(claim.scope);
    if (reason !== null) {
      await scoped(claim, (tx) => stopPush(tx, claim, deps.now(), reason));
      return;
    }
    const routes = await deps.routes(claim.scope);
    const facts = await deps.facts(claim.scope);
    const batch = await mark(claim, routes, facts);
    if (batch === null) {
      return;
    }
    const answers = await Promise.all(
      batch.phones.map(async (phone): Promise<PushOutcome> => {
        try {
          return await phone.provider.send({
            ...batch.message,
            token: phone.token,
            topic: phone.topic,
            collapseId: claim.id,
            expiresAt: deadline(batch.scheduledAt),
          });
        } catch {
          return { kind: "unsure" };
        }
      }),
    );
    await record(claim, batch, answers);
  }

  return {
    async pass(stopping = () => false) {
      if (stopping()) {
        return false;
      }
      const claim = await claimOne(deps.app, "claim_due_pushes");
      if (claim === null) {
        return false;
      }
      // The audit event needs a request id, and no request is behind this work.
      await withRequest({ requestId: newId() }, () => work(claim));
      return true;
    },
    async purge() {
      let total = 0;
      let removed: number;
      do {
        const rows = await unscoped(
          deps.app,
          (tx) => tx<{ removed: number }[]>`select app.purge_push(${PURGE_SIZE}) as removed`,
        );
        removed = rows[0]?.removed ?? 0;
        total += removed;
      } while (removed >= PURGE_SIZE);
      return total;
    },
  };
}
