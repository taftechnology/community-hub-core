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

import {
  broadcastText,
  type BulkMail,
  type BulkMailMessage,
  type BulkMailResult,
} from "../domain/bulk-mail.js";
import { audienceQuery, type AudienceScope, type ResolvedAudience } from "./audience.js";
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
// Every message is sent to everyone until the sender reads the audience of its row.
const TO_EVERYONE: ResolvedAudience = { newsletter: true, only: null };

// Why a community can't send, and why the sender stops a message ('deleted' is staff's own).
export type CommunityBlock = "suspended" | "read_only" | "no_plan";
export type StopReason = CommunityBlock | "expired";

export interface SenderCommunity {
  // The Site Title, or null before one is saved.
  name: string | null;
  postalAddress: string | null;
  replyTo: string | null;
}

export interface BroadcastSenderDeps {
  // Runs one piece of work on the app role's pool. It only ever holds one transaction.
  app: <T>(run: (sql: Sql) => Promise<T>) => Promise<T>;
  kms: KmsPort;
  keyArn: string;
  mail: BulkMail;
  // Suspension, billing and the plan live outside the app schema. It throws when it can't tell.
  blocked: (scope: AudienceScope) => Promise<CommunityBlock | null>;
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
  // Removes recipient rows more than a year old, in every community.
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
  subject: Uint8Array;
  body: Uint8Array;
}

// What one pass reads once, so that each email costs one key unwrap: the person's.
interface Content {
  scheduledAt: Date;
  subject: string;
  body: string;
  community: SenderCommunity & { name: string };
  people: string[];
}

type Prepared = Omit<Content, "community"> & { community: SenderCommunity };

export function hashUnsubscribeToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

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
    returning scheduled_at, started_at, subject, body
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
    returning id
  `;
  if (stopped.length > 0) {
    await appendAuditEvent(tx, {
      actorKind: "system",
      actorId: null,
      action: "communications.broadcast.stopped",
      purpose: "communications.broadcast.stopped",
      targetIds: [claim.scope.orgId, claim.scope.communityId, claim.id],
    });
  }
  await settle(tx, claim, now, null);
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

  // People an earlier lease had marked and never recorded may or may not have their email.
  // Answers when the message was due, or null when it is no longer this sender's.
  async function takeOver(claim: Claim): Promise<Date | null> {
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
      return held.scheduled_at;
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
      if (held.started_at === null) {
        await tx`
          insert into app.broadcast_recipients
            (org_id, community_id, broadcast_id, person_id, status)
          select ${orgId}::uuid, ${communityId}::uuid, ${claim.id}::uuid, a.person_id, 'pending'
          from (${audienceQuery(tx, claim.scope, TO_EVERYONE)}) a
          where not a.blocked
          on conflict do nothing
        `;
        await tx`
          update app.broadcasts set status = 'sending', started_at = ${deps.now()}
          where org_id = ${orgId}::uuid and id = ${claim.id}::uuid
        `;
        await refreshCounts(tx, claim);
      }
      const session = await openCommunityKeySession(tx, deps.kms, deps.keyArn, { create: false });
      const open = (label: string, bytes: Uint8Array) =>
        session.open({ label, rowId: claim.id, bytes: new Uint8Array(bytes) });
      const pending = await tx<{ person_id: string }[]>`
        select person_id::text as person_id from app.broadcast_recipients
        where org_id = ${orgId}::uuid and broadcast_id = ${claim.id}::uuid and status = 'pending'
        order by person_id
        limit ${PASS_SIZE}
      `;
      return {
        scheduledAt: held.scheduled_at,
        subject: await open(SUBJECT_LABEL, held.subject),
        body: await open(BODY_LABEL, held.body),
        community: await deps.community(tx, claim.scope),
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
  async function reasonToStop(claim: Claim, scheduledAt: Date): Promise<StopReason | null> {
    const blocked = await deps.blocked(claim.scope);
    if (blocked !== null) {
      return blocked;
    }
    return expired(scheduledAt) ? "expired" : null;
  }

  const stop = (claim: Claim, reason: StopReason) =>
    scoped(claim, (tx) => stopMessage(tx, claim, deps.now(), reason));

  // Checks the person again, and marks them and stores their link's hash in one transaction.
  async function mark(
    claim: Claim,
    content: Content,
    personId: string,
  ): Promise<BulkMailMessage | "lost" | "skipped"> {
    return scoped(claim, async (tx) => {
      if ((await renew(tx, claim, ["sending"])) === null) {
        return "lost";
      }
      const eligible = await tx`
        select 1 from (${audienceQuery(tx, claim.scope, TO_EVERYONE)}) a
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
      return {
        to,
        fromName: content.community.name,
        replyTo: content.community.replyTo,
        subject: content.subject,
        text: broadcastText({
          body: content.body,
          communityName: content.community.name,
          postalAddress: content.community.postalAddress,
          unsubscribeUrl: link.href,
        }),
        unsubscribeUrl: link.href,
      };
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
    const scheduledAt = await takeOver(claim);
    if (scheduledAt === null) {
      return;
    }
    const blocked = await deps.blocked(claim.scope);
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
      const reason = await reasonToStop(claim, content.scheduledAt);
      if (reason !== null) {
        await stop(claim, reason);
        return;
      }
      const message = await mark(claim, content, personId);
      if (message === "lost") {
        break;
      }
      if (message === "skipped") {
        continue;
      }
      lastSendAt = deps.now().getTime();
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
      if (stopping()) {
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
      for (;;) {
        const rows = await unscoped(
          deps.app,
          (tx) => tx<{ removed: number }[]>`
            select app.purge_broadcast_recipients(${PURGE_SIZE}) as removed
          `,
        );
        const removed = rows[0]?.removed ?? 0;
        total += removed;
        if (removed < PURGE_SIZE) {
          return total;
        }
      }
    },
  };
}
