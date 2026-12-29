import { getProfile } from "@community-hub/community-info";
import type { SendBrake } from "@community-hub/communications";
import type { KmsPort } from "@community-hub/crypto";
import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { withRequest } from "@community-hub/kernel";
import {
  DEFAULT_MEMBERSHIP_ZONE,
  EMAILS_FROM_HOUR,
  claimEmailIn,
  composeEmail,
  failEmailIn,
  findDueEmailsIn,
  finishEmailIn,
  hourIn,
  prepareEmailIn,
  skipEmailIn,
  todayIn,
  type EmailClaim,
} from "@community-hub/membership";
import { readMailableAddress } from "@community-hub/people";

import type { CommunityScope } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { blockedReason, recordedCommunityName } from "./community-gate.js";
import { storedZone } from "./community-zone.js";
import { canReplyTo, type MembershipMail, type MembershipMessage } from "./mail/ses-membership.js";

// The emails to members (spec 2026-12-27-membership): welcome, renewal and expired. A pass also
// notes each membership that has expired, which happens whether or not an email goes: without a
// `mail`, because MEMBERSHIP_EMAILS_ENABLED is off, that is all it does.

const EVERY_MS = 60_000;
// The most the database function gives in one call. A pass reads every page.
const COMMUNITIES_PER_PAGE = 500;
// The most one community is sent in one pass, so that the others are not kept waiting.
const EMAILS_PER_COMMUNITY = 25;

type AppSql = Parameters<typeof withAppTransaction>[0];

export interface MembershipEmailOptions {
  readonly checkout: Checkout<unknown>;
  readonly kms: KmsPort;
  readonly keyArn: string;
  readonly now: () => Date;
  /** Absent when emails are off. */
  readonly mail: MembershipMail | undefined;
  /** The daily limit on list email (ADR 0047), shared with Broadcast Messages. */
  readonly brake: SendBrake;
  readonly mailPerSecond: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log: (message: "membership_email_failed", fields: { errorClass: string }) => void;
  readonly pageSize?: number;
  readonly perCommunity?: number;
}

export interface MembershipEmailTimer {
  // Starts nothing more, and resolves when the email in hand is done.
  stop(): Promise<void>;
}

/** Who an email from this community is from, and how a reply reaches it. */
export interface MembershipFrom {
  readonly communityName: string;
  readonly postalAddress: string | null;
  readonly replyTo: string | null;
}

export async function readMembershipFrom(
  checkout: Checkout<unknown>,
  scope: CommunityScope,
): Promise<MembershipFrom> {
  const profile = await checkout("app", (sql) =>
    withAppTransaction(sql as AppSql, scope, (tx) => getProfile(tx, scope)),
  );
  return {
    // The community's own name lives outside the app schema, for one with no Site Title.
    communityName: profile?.siteTitle || (await recordedCommunityName(checkout, scope)),
    postalAddress: profile?.mailingAddress ?? null,
    replyTo: profile?.generalEmail ?? null,
  };
}

function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

function inScope<T>(
  options: MembershipEmailOptions,
  scope: CommunityScope,
  work: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  return options.checkout("app", (sql) => withAppTransaction(sql as AppSql, scope, work));
}

const mayWrite = async (options: MembershipEmailOptions, scope: CommunityScope) =>
  (await blockedReason(options.checkout, options.now, scope, ["module.membership"])) === null;

interface Pace {
  wait(): Promise<void>;
  sent(): void;
}

function pace(options: MembershipEmailOptions): Pace {
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const gapMs = 1000 / options.mailPerSecond;
  let lastSendAt = Number.NEGATIVE_INFINITY;
  return {
    async wait() {
      const wait = lastSendAt + gapMs - options.now().getTime();
      if (wait > 0) {
        await sleep(wait);
      }
    },
    sent() {
      lastSendAt = options.now().getTime();
    },
  };
}

/** The email for a claimed row, or null when it does not go. The address is read here, just before. */
function messageFor(
  options: MembershipEmailOptions,
  scope: CommunityScope,
  from: MembershipFrom,
  claim: EmailClaim,
  today: string,
): Promise<MembershipMessage | null> {
  return inScope(options, scope, async (tx) => {
    const prepared = await prepareEmailIn(tx, { claim, now: options.now(), today });
    if (prepared === null) {
      return null;
    }
    const to = await readMailableAddress(tx, options.kms, options.keyArn, {
      personId: prepared.personId,
    });
    if (to === null) {
      await skipEmailIn(tx, { claim, reason: "no_address" });
      return null;
    }
    const words = composeEmail({
      words: prepared.words,
      values: prepared.values,
      communityName: from.communityName,
      postalAddress: from.postalAddress,
      canReply: canReplyTo(from.replyTo),
    });
    return { to, fromName: from.communityName, replyTo: from.replyTo, ...words };
  });
}

/** Answers true when the community was left with more that could go at once. */
async function workCommunity(
  options: MembershipEmailOptions,
  scope: CommunityScope,
  paced: Pace,
  stopping: () => boolean,
): Promise<boolean> {
  // A suspended or read-only community, or one without Membership, waits: nothing is written.
  if (!(await mayWrite(options, scope))) {
    return false;
  }
  const zone =
    (await options.checkout("app", (sql) => storedZone(sql as AppSql, scope))) ??
    DEFAULT_MEMBERSHIP_ZONE;
  const now = options.now();
  const morning = hourIn(now, zone) >= EMAILS_FROM_HOUR;
  const today = todayIn(now, zone);
  const { mail } = options;
  // An expiry is noted, and Renewal and Expired are queued, from 8:00 only.
  if (morning) {
    await inScope(options, scope, (tx) =>
      findDueEmailsIn(tx, { now, today, queue: mail !== undefined }),
    );
  }
  if (mail === undefined) {
    return false;
  }
  let from: MembershipFrom | undefined;
  for (let taken = 0; taken < (options.perCommunity ?? EMAILS_PER_COMMUNITY); taken += 1) {
    if (stopping()) {
      return false;
    }
    await paced.wait();
    // Held: nothing is claimed, so no try is counted.
    if (stopping() || (await options.brake.holds()) || !(await mayWrite(options, scope))) {
      return false;
    }
    const claim = await inScope(options, scope, (tx) =>
      claimEmailIn(tx, { now: options.now(), welcomeOnly: !morning }),
    );
    if (claim === null) {
      return false;
    }
    try {
      from ??= await readMembershipFrom(options.checkout, scope);
      const message = await messageFor(options, scope, from, claim, today);
      if (message === null) {
        continue;
      }
      paced.sent();
      options.brake.sent();
      let accepted = true;
      try {
        await mail.send(message);
      } catch (error) {
        accepted = false;
        options.log("membership_email_failed", { errorClass: errorClassOf(error) });
      }
      await inScope(options, scope, (tx) =>
        accepted ? finishEmailIn(tx, { claim, now: options.now() }) : failEmailIn(tx, { claim }),
      );
    } catch (error) {
      // One email that can't be put together does not hold up the next.
      options.log("membership_email_failed", { errorClass: errorClassOf(error) });
      await inScope(options, scope, (tx) => failEmailIn(tx, { claim }));
    }
  }
  return true;
}

type DueSql = (
  strings: TemplateStringsArray,
  ...values: (number | string | null)[]
) => Promise<{ org_id: string; community_id: string }[]>;

/**
 * One pass over every community with something that may be due. One failing does not stop the
 * others. Answers true when a community has more that could go at once.
 */
export async function sendDueMembershipEmails(
  options: MembershipEmailOptions,
  stopping: () => boolean = () => false,
  paced: Pace = pace(options),
): Promise<boolean> {
  const limit = options.pageSize ?? COMMUNITIES_PER_PAGE;
  let after: string | null = null;
  let more = false;
  for (;;) {
    const page: { org_id: string; community_id: string }[] = await options.checkout(
      "app",
      (sql) => {
        const query = sql as DueSql;
        return query`
        select org_id::text as org_id, community_id::text as community_id
        from app.due_membership_communities(${limit}, ${after})
      `;
      },
    );
    for (const row of page) {
      if (stopping()) {
        return false;
      }
      const scope = { orgId: row.org_id, communityId: row.community_id };
      try {
        // The activity line's writer asks for a request id, and no request is behind this work.
        const left = await withRequest({ requestId: newId() }, () =>
          workCommunity(options, scope, paced, stopping),
        );
        more ||= left;
      } catch (error) {
        options.log("membership_email_failed", { errorClass: errorClassOf(error) });
      }
    }
    const last = page.at(-1);
    if (page.length < limit || last === undefined) {
      return more;
    }
    after = last.community_id;
  }
}

// One pass at a time: the next at once while a community has more, otherwise a minute later.
export function startMembershipEmailTimer(options: MembershipEmailOptions): MembershipEmailTimer {
  const paced = pace(options);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inHand: Promise<void> = Promise.resolve();

  async function tick(): Promise<void> {
    let more = false;
    try {
      more = await sendDueMembershipEmails(options, () => stopped, paced);
    } catch (error) {
      options.log("membership_email_failed", { errorClass: errorClassOf(error) });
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
