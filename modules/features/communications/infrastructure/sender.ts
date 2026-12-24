import { createHash, randomBytes } from "node:crypto";

import type { KmsPort } from "@community-hub/crypto";
import {
  appendAuditEvent,
  newId,
  withAppTransaction,
  withUnscopedAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import { withRequest } from "@community-hub/kernel";
import { openCommunityKeySession, readMailableAddress } from "@community-hub/people";
import type { Sql } from "postgres";

import type {
  AnnouncementItemType,
  AudienceChoice,
  BroadcastAudience,
} from "../domain/announcement.js";
import {
  announcementSubject,
  announcementText,
  broadcastText,
  type BulkMail,
  type BulkMailMessage,
  type BulkMailResult,
  type SendBrake,
} from "../domain/bulk-mail.js";
import {
  audienceQuery,
  resolveAudience,
  type AudienceMembers,
  type AudienceScope,
} from "./audience.js";
import { BODY_LABEL, SUBJECT_LABEL } from "./broadcasts.js";

// The send queue (ADR 0046). A message is leased, its people are taken one at a time, and each is
// marked before their email is handed over, so nobody is emailed twice. No transaction is open
// while the mail port is called. Nothing here logs.

export const UNSUBSCRIBE_PATH = "/v1/public/unsubscribe";

const PASS_SIZE = 25;
// After an answer that says, or may mean, that the mail service can't take mail.
const PAUSE_MS = 15 * 60_000;
const SEND_WINDOW_MS = 48 * 60 * 60_000;
const PURGE_SIZE = 10_000;

// Why a community can't send, and why the sender stops a message ('deleted' is staff's own).
export type CommunityBlock = "suspended" | "read_only" | "no_plan";
export type StopReason = CommunityBlock | "expired" | "withdrawn" | "event_deleted";

// What an item is at this moment, for its email. "text" is the finished body.
export type AnnouncementItemNow =
  { state: "live"; title: string; text: string } | { state: "later"; at: Date } | { state: "gone" };

export interface AnnouncementItems {
  // Asked before the list is made and again before each person. It must not lock the item: the
  // sender holds its message's lock, and a write holds the item's before it takes that one.
  read(
    tx: AppTransaction,
    scope: AudienceScope,
    input: { type: AnnouncementItemType; id: string; website: string | null; now: Date },
  ): Promise<AnnouncementItemNow>;
}

export interface SenderCommunity {
  // The Site Title, or null before one is saved.
  name: string | null;
  postalAddress: string | null;
  replyTo: string | null;
  // Named in an announcement's "Read the rest" line.
  website: string | null;
}

export interface BroadcastSenderDeps {
  // Runs one piece of work on the app role's pool. It only ever holds one transaction.
  app: <T>(run: (sql: Sql) => Promise<T>) => Promise<T>;
  kms: KmsPort;
  keyArn: string;
  mail: BulkMail;
  items: AnnouncementItems;
  members: AudienceMembers;
  brake: SendBrake;
  // Suspension, billing and the plan live outside the app schema. It throws when it can't tell.
  // "engagement": the message is about an item or an event, so the plan needs that module too.
  blocked: (scope: AudienceScope, needs: { engagement: boolean }) => Promise<CommunityBlock | null>;
  community: (tx: AppTransaction, scope: AudienceScope) => Promise<SenderCommunity>;
  // The community's own name, for one with no Site Title. It lives outside the app schema, so it
  // is read with no app transaction open.
  communityName: (scope: AudienceScope) => Promise<string>;
  // The API origin the unsubscribe links point at.
  unsubscribeBaseUrl: string;
  mailPerSecond: number;
  now: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export interface BroadcastSender {
  // Sends for one due message. False when there was none, or when stopping.
  pass(stopping?: () => boolean): Promise<boolean>;
  // Removes recipient rows more than a year old and newsletter sign-ups past their time, in
  // every community.
  purge(): Promise<number>;
}

interface Claim {
  scope: AudienceScope;
  id: string;
  lease: string;
}

interface Leased {
  scheduled_at: Date;
  started_at: Date | null;
  // Null for an announcement: its text is the item's.
  subject: Uint8Array | null;
  body: Uint8Array | null;
  kind: "message" | "announcement";
  item_type: AnnouncementItemType | null;
  item_id: string | null;
  audience: BroadcastAudience;
  audience_ids: string[];
}

// Where the words come from. An announcement's are read again for each person.
type Source =
  | { kind: "message"; subject: string; body: string }
  | { kind: "announcement"; type: AnnouncementItemType; id: string };

// What one pass reads once, so that each email costs one key unwrap: the person's.
interface Content {
  scheduledAt: Date;
  source: Source;
  audience: AudienceChoice;
  community: SenderCommunity & { name: string };
  people: string[];
}

type Prepared = Omit<Content, "community"> & { community: SenderCommunity };

export function hashUnsubscribeToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

type Unscoped = Parameters<Parameters<typeof withUnscopedAppTransaction>[1]>[0];

// For the definer functions alone: each works across communities, refuses a scope, and answers
// with ids or a count.
function unscoped<T>(
  app: BroadcastSenderDeps["app"],
  run: Parameters<typeof withUnscopedAppTransaction<T>>[1],
) {
  return app((sql) => withUnscopedAppTransaction(sql, run));
}

export interface UnsubscribeLink {
  scope: AudienceScope;
  broadcastId: string;
}

// Whose community and message a link's token belongs to, or null for an unknown or expired one.
export async function resolveUnsubscribe(
  app: BroadcastSenderDeps["app"],
  token: string,
): Promise<UnsubscribeLink | null> {
  const rows = await unscoped(
    app,
    (tx) => tx<{ org_id: string; community_id: string; broadcast_id: string }[]>`
      select org_id::text as org_id, community_id::text as community_id,
        broadcast_id::text as broadcast_id
      from app.resolve_unsubscribe(${hashUnsubscribeToken(token)})
    `,
  );
  const row = rows[0];
  return row === undefined
    ? null
    : {
        scope: { orgId: row.org_id, communityId: row.community_id },
        broadcastId: row.broadcast_id,
      };
}

// Takes the broadcast's row lock and extends the lease, or answers null when this sender no longer
// holds the message or it was deleted. The lock makes a staff delete and a send take turns. The
// lease is on the database's clock, as claim_due_broadcasts writes it.
async function renew(tx: AppTransaction, claim: Claim, statuses: string[]): Promise<Leased | null> {
  const rows = await tx<Leased[]>`
    update app.broadcasts
    set lease_until = now() + interval '2 minutes'
    where org_id = ${claim.scope.orgId}::uuid
      and community_id = ${claim.scope.communityId}::uuid
      and id = ${claim.id}::uuid
      and lease_token = ${claim.lease}::uuid
      and lease_until > now()
      and deleted_at is null
      and status in ${tx(statuses)}
    returning scheduled_at, started_at, subject, body, kind, item_type, item_id::text as item_id,
      audience, audience_ids::text[] as audience_ids
  `;
  return rows[0] ?? null;
}

async function refreshCounts(tx: AppTransaction, claim: Claim): Promise<void> {
  await tx`
    update app.broadcasts b
    set (people_count, sent_count, failed_count, unsure_count, not_sent_count) = (
      select count(*),
        count(*) filter (where r.status = 'sent'),
        count(*) filter (where r.status = 'failed'),
        count(*) filter (where r.status = 'unsure'),
        count(*) filter (where r.status in ('pending', 'skipped'))
      from app.broadcast_recipients r
      where r.org_id = b.org_id and r.broadcast_id = b.id
    )
    where b.org_id = ${claim.scope.orgId}::uuid
      and b.id = ${claim.id}::uuid
      and b.lease_token = ${claim.lease}::uuid
  `;
}

// Lets the message go: the counts, then 'sent' when nobody is left. `again` moves it to the back of
// the line; null leaves its time alone.
async function settle(tx: AppTransaction, claim: Claim, now: Date, again: Date | null) {
  await refreshCounts(tx, claim);
  await tx`
    update app.broadcasts b
    set status = case when b.status = 'sending' and left_over.none then 'sent' else b.status end,
      finished_at = case
        when b.status = 'sending' and left_over.none then ${now}::timestamptz
        else b.finished_at
      end,
      next_attempt_at = coalesce(${again}::timestamptz, b.next_attempt_at),
      lease_token = null,
      lease_until = null
    from (
      select not exists (
        select 1 from app.broadcast_recipients r
        where r.org_id = ${claim.scope.orgId}::uuid
          and r.broadcast_id = ${claim.id}::uuid
          and r.status in ('pending', 'sending')
      ) as none
    ) left_over
    where b.org_id = ${claim.scope.orgId}::uuid
      and b.id = ${claim.id}::uuid
      and b.lease_token = ${claim.lease}::uuid
  `;
}

async function stopMessage(tx: AppTransaction, claim: Claim, now: Date, reason: StopReason) {
  const stopped = await tx`
    update app.broadcasts
    set status = 'stopped', stop_reason = ${reason}, finished_at = ${now}
    where org_id = ${claim.scope.orgId}::uuid
      and id = ${claim.id}::uuid
      and lease_token = ${claim.lease}::uuid
      and status in ('scheduled', 'sending')
      and deleted_at is null
    returning item_id::text as item_id
  `;
  const row = stopped[0];
  if (row !== undefined) {
    const itemId = row.item_id as string | null;
    const action =
      itemId === null ? "communications.broadcast.stopped" : "communications.announcement.stopped";
    await appendAuditEvent(tx, {
      actorKind: "system",
      actorId: null,
      action,
      purpose: action,
      targetIds: [
        claim.scope.orgId,
        claim.scope.communityId,
        ...(itemId === null ? [] : [itemId]),
        claim.id,
      ],
    });
  }
  await settle(tx, claim, now, null);
}

// Moves the message to the time its item now goes live, and lets it go. The queue waits for both
// times.
async function postpone(tx: AppTransaction, claim: Claim, now: Date, at: Date) {
  await tx`
    update app.broadcasts set scheduled_at = ${at}
    where org_id = ${claim.scope.orgId}::uuid
      and id = ${claim.id}::uuid
      and lease_token = ${claim.lease}::uuid
      and status in ('scheduled', 'sending')
  `;
  await settle(tx, claim, now, at);
}

export function createBroadcastSender(deps: BroadcastSenderDeps): BroadcastSender {
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const gapMs = 1000 / deps.mailPerSecond;
  let lastSendAt = Number.NEGATIVE_INFINITY;

  const scoped = <T>(claim: Claim, run: (tx: AppTransaction) => Promise<T>) =>
    deps.app((sql) => withAppTransaction(sql, claim.scope, run));

  async function claimOne(): Promise<Claim | null> {
    const rows = await unscoped(
      deps.app,
      (tx) => tx<{ org_id: string; community_id: string; id: string; lease: string }[]>`
        select org_id::text as org_id, community_id::text as community_id,
          broadcast_id::text as id, lease_token::text as lease
        from app.claim_due_broadcasts(1)
      `,
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          scope: { orgId: row.org_id, communityId: row.community_id },
          id: row.id,
          lease: row.lease,
        };
  }

  // The item and event rules, inside the caller's transaction. Answers the announcement as it is
  // now, or null for a message; "halted" when the message was stopped or moved here.
  async function checkSubject(
    tx: AppTransaction,
    claim: Claim,
    held: { source: Source; audience: AudienceChoice; website: string | null },
  ): Promise<{ title: string; text: string } | null | "halted"> {
    const { source, audience } = held;
    if (source.kind === "announcement") {
      const item = await deps.items.read(tx, claim.scope, {
        type: source.type,
        id: source.id,
        website: held.website,
        now: deps.now(),
      });
      if (item.state === "live") {
        return item;
      }
      if (item.state === "later") {
        await postpone(tx, claim, deps.now(), item.at);
      } else {
        await stopMessage(tx, claim, deps.now(), "withdrawn");
      }
      return "halted";
    }
    if (audience.audience === "event_rsvps") {
      const eventId = audience.ids[0]!;
      if (!(await deps.members.eventExists(tx, claim.scope, { eventId }))) {
        await stopMessage(tx, claim, deps.now(), "event_deleted");
        return "halted";
      }
    }
    return null;
  }

  // People an earlier lease had marked and never recorded may or may not have their email.
  // Answers what the message is, or null when it is no longer this sender's.
  async function takeOver(claim: Claim): Promise<Leased | null> {
    return scoped(claim, async (tx) => {
      const held = await renew(tx, claim, ["scheduled", "sending"]);
      if (held === null) {
        await settle(tx, claim, deps.now(), null);
        return null;
      }
      await tx`
        update app.broadcast_recipients set status = 'unsure'
        where org_id = ${claim.scope.orgId}::uuid
          and broadcast_id = ${claim.id}::uuid
          and status = 'sending'
      `;
      return held;
    });
  }

  // Writes the list the first time, and reads what the pass needs.
  async function prepare(claim: Claim): Promise<Prepared | null> {
    return scoped(claim, async (tx) => {
      const held = await renew(tx, claim, ["scheduled", "sending"]);
      if (held === null) {
        await settle(tx, claim, deps.now(), null);
        return null;
      }
      const { orgId, communityId } = claim.scope;
      const community = await deps.community(tx, claim.scope);
      const audience: AudienceChoice = { audience: held.audience, ids: held.audience_ids };
      let source: Source;
      if (held.kind === "announcement") {
        source = { kind: "announcement", type: held.item_type!, id: held.item_id! };
      } else {
        const session = await openCommunityKeySession(tx, deps.kms, deps.keyArn, {
          create: false,
        });
        const open = (label: string, bytes: Uint8Array) =>
          session.open({ label, rowId: claim.id, bytes: new Uint8Array(bytes) });
        source = {
          kind: "message",
          subject: await open(SUBJECT_LABEL, held.subject!),
          body: await open(BODY_LABEL, held.body!),
        };
      }
      const now = await checkSubject(tx, claim, { source, audience, website: community.website });
      if (now === "halted") {
        return null;
      }
      if (held.started_at === null) {
        const resolved = await resolveAudience(tx, claim.scope, audience, deps.members);
        await tx`
          insert into app.broadcast_recipients
            (org_id, community_id, broadcast_id, person_id, status)
          select ${orgId}::uuid, ${communityId}::uuid, ${claim.id}::uuid, a.person_id, 'pending'
          from (${audienceQuery(tx, claim.scope, resolved)}) a
          where not a.blocked
          on conflict do nothing
        `;
        await tx`
          update app.broadcasts set status = 'sending', started_at = ${deps.now()}
          where org_id = ${orgId}::uuid and id = ${claim.id}::uuid
        `;
        await refreshCounts(tx, claim);
      }
      const pending = await tx<{ person_id: string }[]>`
        select person_id::text as person_id from app.broadcast_recipients
        where org_id = ${orgId}::uuid and broadcast_id = ${claim.id}::uuid and status = 'pending'
        order by person_id
        limit ${PASS_SIZE}
      `;
      return {
        scheduledAt: held.scheduled_at,
        source,
        audience,
        community,
        people: pending.map((row) => row.person_id),
      };
    });
  }

  async function named(claim: Claim, prepared: Prepared): Promise<Content> {
    const { community } = prepared;
    const name = community.name ?? (await deps.communityName(claim.scope));
    return { ...prepared, community: { ...community, name } };
  }

  const expired = (scheduledAt: Date) =>
    deps.now().getTime() - scheduledAt.getTime() > SEND_WINDOW_MS;

  // Why the message must not go on, asked before each person.
  async function reasonToStop(
    claim: Claim,
    scheduledAt: Date,
    needs: { engagement: boolean },
  ): Promise<StopReason | null> {
    const blocked = await deps.blocked(claim.scope, needs);
    if (blocked !== null) {
      return blocked;
    }
    return expired(scheduledAt) ? "expired" : null;
  }

  const stop = (claim: Claim, reason: StopReason) =>
    scoped(claim, (tx) => stopMessage(tx, claim, deps.now(), reason));

  // Checks the item and the person again, and marks them and stores their link's hash in one
  // transaction.
  async function mark(
    claim: Claim,
    content: Content,
    personId: string,
  ): Promise<BulkMailMessage | "lost" | "skipped" | "halted"> {
    return scoped(claim, async (tx) => {
      if ((await renew(tx, claim, ["sending"])) === null) {
        return "lost";
      }
      const item = await checkSubject(tx, claim, {
        source: content.source,
        audience: content.audience,
        website: content.community.website,
      });
      if (item === "halted") {
        return "halted";
      }
      const resolved = await resolveAudience(
        tx,
        claim.scope,
        content.audience,
        deps.members,
        personId,
      );
      const eligible = await tx`
        select 1 from (${audienceQuery(tx, claim.scope, resolved)}) a
        where a.person_id = ${personId}::uuid and not a.blocked
      `;
      const to =
        eligible.length === 0
          ? null
          : await readMailableAddress(tx, deps.kms, deps.keyArn, { personId });
      if (to === null) {
        await tx`
          update app.broadcast_recipients set status = 'skipped'
          where org_id = ${claim.scope.orgId}::uuid
            and broadcast_id = ${claim.id}::uuid
            and person_id = ${personId}::uuid
            and status = 'pending'
        `;
        return "skipped";
      }
      const token = randomBytes(32).toString("base64url");
      const marked = await tx`
        update app.broadcast_recipients
        set status = 'sending', attempted_at = ${deps.now()},
          token_hash = ${hashUnsubscribeToken(token)}
        where org_id = ${claim.scope.orgId}::uuid
          and broadcast_id = ${claim.id}::uuid
          and person_id = ${personId}::uuid
          and status = 'pending'
        returning person_id
      `;
      if (marked.length === 0) {
        return "skipped";
      }
      const link = new URL(UNSUBSCRIBE_PATH, deps.unsubscribeBaseUrl);
      link.searchParams.set("t", token);
      const { name, postalAddress, replyTo } = content.community;
      const closing = { communityName: name, postalAddress, unsubscribeUrl: link.href };
      const words =
        content.source.kind === "message"
          ? {
              subject: content.source.subject,
              text: broadcastText({ body: content.source.body, ...closing }),
            }
          : {
              subject: announcementSubject(name, item!.title),
              text: announcementText({ text: item!.text, ...closing }),
            };
      return { to, fromName: name, replyTo, ...words, unsubscribeUrl: link.href };
    });
  }

  // Changes the person only while they are still marked under this lease.
  async function record(claim: Claim, personId: string, result: BulkMailResult): Promise<void> {
    const throttled = result === "throttled";
    // An unsure person is never tried again, and in an outage the next would be unsure too.
    const pause = throttled || result === "unsure";
    const status = throttled ? "pending" : result === "refused" ? "failed" : result;
    await scoped(claim, async (tx) => {
      await tx`
        update app.broadcast_recipients r
        set status = ${status},
          attempted_at = case when ${throttled} then null else r.attempted_at end,
          token_hash = case when ${throttled} then null else r.token_hash end
        where r.org_id = ${claim.scope.orgId}::uuid
          and r.broadcast_id = ${claim.id}::uuid
          and r.person_id = ${personId}::uuid
          and r.status = 'sending'
          and exists (
            select 1 from app.broadcasts b
            where b.org_id = r.org_id and b.id = r.broadcast_id
              and b.lease_token = ${claim.lease}::uuid
          )
      `;
      if (pause) {
        await tx`
          update app.broadcasts
          set next_attempt_at = ${new Date(deps.now().getTime() + PAUSE_MS)}
          where org_id = ${claim.scope.orgId}::uuid
            and id = ${claim.id}::uuid
            and lease_token = ${claim.lease}::uuid
        `;
      }
    });
  }

  async function work(claim: Claim, stopping: () => boolean): Promise<void> {
    const taken = await takeOver(claim);
    if (taken === null) {
      return;
    }
    const scheduledAt = taken.scheduled_at;
    const needs = {
      engagement: taken.kind === "announcement" || taken.audience === "event_rsvps",
    };
    const blocked = await deps.blocked(claim.scope, needs);
    if (blocked !== null) {
      await stop(claim, blocked);
      return;
    }
    let prepared: Prepared | null;
    try {
      prepared = await prepare(claim);
    } catch (error) {
      // A message that can never be prepared would otherwise be tried for ever.
      if (!expired(scheduledAt)) {
        throw error;
      }
      await stop(claim, "expired");
      return;
    }
    if (prepared === null) {
      return;
    }
    const content = await named(claim, prepared);
    let paused = false;
    for (const personId of content.people) {
      if (stopping()) {
        break;
      }
      const wait = lastSendAt + gapMs - deps.now().getTime();
      if (wait > 0) {
        await sleep(wait);
        if (stopping()) {
          break;
        }
      }
      const reason = await reasonToStop(claim, content.scheduledAt, needs);
      if (reason !== null) {
        await stop(claim, reason);
        return;
      }
      // Held: the message keeps its place in the line.
      if (await deps.brake.holds()) {
        paused = true;
        break;
      }
      const message = await mark(claim, content, personId);
      if (message === "halted") {
        return;
      }
      if (message === "lost") {
        break;
      }
      if (message === "skipped") {
        continue;
      }
      lastSendAt = deps.now().getTime();
      deps.brake.sent();
      let result: BulkMailResult;
      try {
        result = await deps.mail.send(message);
      } catch {
        result = "unsure";
      }
      await record(claim, personId, result);
      if (result === "throttled" || result === "unsure") {
        paused = true;
        break;
      }
    }
    await scoped(claim, (tx) => settle(tx, claim, deps.now(), paused ? null : deps.now()));
  }

  return {
    async pass(stopping = () => false) {
      if (stopping() || (await deps.brake.holds())) {
        return false;
      }
      const claim = await claimOne();
      if (claim === null) {
        return false;
      }
      // The audit event needs a request id, and no request is behind this work.
      await withRequest({ requestId: newId() }, () => work(claim, stopping));
      return true;
    },
    async purge() {
      let total = 0;
      let failure: { error: unknown } | undefined;
      // One failing doesn't stop the other.
      for (const purgeOne of [
        (tx: Unscoped) => tx<{ removed: number }[]>`
          select app.purge_broadcast_recipients(${PURGE_SIZE}) as removed
        `,
        (tx: Unscoped) => tx<{ removed: number }[]>`
          select app.purge_newsletter_sign_ups(${PURGE_SIZE}) as removed
        `,
      ]) {
        try {
          let removed: number;
          do {
            const rows = await unscoped(deps.app, purgeOne);
            removed = rows[0]?.removed ?? 0;
            total += removed;
          } while (removed >= PURGE_SIZE);
        } catch (error) {
          failure ??= { error };
        }
      }
      if (failure !== undefined) {
        throw failure.error;
      }
      return total;
    },
  };
}
