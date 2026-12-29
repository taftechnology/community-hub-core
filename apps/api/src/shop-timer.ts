import { listMembersHoldingPermission } from "@community-hub/access";
import {
  DEFAULT_SHOP_ZONE,
  claimShopEmailIn,
  composeOrderAlert,
  composeShopReceipt,
  composeStatusEmail,
  dropShopEmailIn,
  eraseOldOrderDetailsIn,
  eraseUnpaidOrdersIn,
  ERASE_LIMIT,
  failShopEmailIn,
  finishShopEmailIn,
  listOrderAlertUsersIn,
  prepareShopEmailIn,
  type PreparedShopEmail,
  type ShopEmail,
  type ShopEmailClaim,
  type ShopSealer,
} from "@community-hub/commerce";
import type { SendBrake } from "@community-hub/communications";
import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { withRequest } from "@community-hub/kernel";

import type { CommunityScope } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { blockedReason } from "./community-gate.js";
import { storedZone } from "./community-zone.js";
import { canReplyTo, type MembershipMail } from "./mail/ses-membership.js";
import type { ShopAlertMail } from "./mail/ses-shop-alert.js";
import { readMembershipFrom, type MembershipFrom } from "./membership-email-timer.js";

// The parish shop's timer (spec 2026-12-28-commerce). It erases what an order no longer needs,
// whether or not emails are on, and sends the shop's emails when they are:
//
// - the receipt waits for no brake, block, suspension or package: money was taken for it;
// - the status emails and the staff alert wait for the daily brake, and for a community that is
//   read-only, suspended or without the shop.
//
// Without a `mail`, because SHOP_EMAILS_ENABLED is off, nothing is claimed, marked or dropped.

const EVERY_MS = 60_000;
// The most the database function gives in one call. A pass reads every page.
const COMMUNITIES_PER_PAGE = 500;
// The most of one sort of email one community is sent in one pass.
const EMAILS_PER_COMMUNITY = 25;
const PERMISSION = "commerce.manage";

type AppSql = Parameters<typeof withAppTransaction>[0];

export interface ShopMail {
  /** The receipt and the status emails, from the community's own name. */
  readonly buyer: MembershipMail;
  readonly staff: ShopAlertMail;
}

export type ShopFailure =
  | "shop_receipt_failed"
  | "shop_email_failed"
  | "shop_alert_failed"
  | "shop_erase_failed"
  | "shop_timer_failed";

export interface ShopTimerOptions {
  readonly checkout: Checkout<unknown>;
  readonly sealer: ShopSealer;
  readonly now: () => Date;
  /** Absent when emails are off. */
  readonly mail: ShopMail | undefined;
  /** The daily limit on list email (ADR 0047), shared with Broadcast Messages. */
  readonly brake: SendBrake;
  readonly mailPerSecond: number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** The sign-in addresses for these user ids. Identity-side; ids with no row are left out. */
  readonly readEmails: (userIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  readonly adminOrigin: string | undefined;
  readonly log: (message: ShopFailure, fields: { errorClass: string }) => void;
  readonly pageSize?: number;
  readonly perCommunity?: number;
}

export interface ShopTimer {
  // Starts nothing more, and resolves when the email in hand is done.
  stop(): Promise<void>;
}

const FAILURE: Record<ShopEmail, ShopFailure> = {
  receipt: "shop_receipt_failed",
  status: "shop_email_failed",
  alert: "shop_alert_failed",
};

function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

function inScope<T>(
  options: ShopTimerOptions,
  scope: CommunityScope,
  work: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  return options.checkout("app", (sql) => withAppTransaction(sql as AppSql, scope, work));
}

interface Pace {
  wait(): Promise<void>;
  sent(): void;
}

function pace(options: ShopTimerOptions): Pace {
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

/** Each part on its own, so that one failing does not stop the other. */
async function erase(options: ShopTimerOptions, scope: CommunityScope): Promise<boolean> {
  let more = false;
  try {
    const erased = await inScope(options, scope, (tx) =>
      eraseUnpaidOrdersIn(tx, scope, options.now()),
    );
    more = erased === ERASE_LIMIT;
  } catch (error) {
    options.log("shop_erase_failed", { errorClass: errorClassOf(error) });
  }
  try {
    await inScope(options, scope, (tx) => eraseOldOrderDetailsIn(tx, scope, options.now()));
  } catch (error) {
    options.log("shop_erase_failed", { errorClass: errorClassOf(error) });
  }
  return more;
}

interface Community {
  readonly scope: CommunityScope;
  readonly options: ShopTimerOptions;
  readonly mail: ShopMail;
  readonly paced: Pace;
  readonly from: () => Promise<MembershipFrom>;
  readonly zone: () => Promise<string>;
}

/** Sends one claimed email to the buyer, and records how it went. */
async function sendToBuyer(
  community: Community,
  claim: ShopEmailClaim,
  prepared: Exclude<PreparedShopEmail, { email: "alert" }>,
): Promise<void> {
  const { options, scope, mail } = community;
  const from = await community.from();
  const words =
    prepared.email === "receipt"
      ? composeShopReceipt({
          ...prepared,
          communityName: from.communityName,
          timeZone: await community.zone(),
        })
      : composeStatusEmail({
          ...prepared,
          communityName: from.communityName,
          canReply: canReplyTo(from.replyTo),
        });
  if (claim.email === "status") {
    community.paced.sent();
    options.brake.sent();
  }
  await mail.buyer.send({
    to: prepared.to,
    fromName: from.communityName,
    replyTo: from.replyTo,
    ...words,
  });
  await inScope(options, scope, (tx) => finishShopEmailIn(tx, scope, claim, options.now()));
}

/**
 * The alert goes to each user who asked for it and still holds the permission now, one email each.
 * One accepted finishes it; with nobody to tell it is dropped; when every send fails the claim
 * stands, and all are tried again.
 */
async function sendAlert(
  community: Community,
  claim: ShopEmailClaim,
  prepared: Extract<PreparedShopEmail, { email: "alert" }>,
): Promise<void> {
  const { options, scope, mail, paced } = community;
  const userIds = await inScope(options, scope, async (tx) => {
    const asked = new Set(await listOrderAlertUsersIn(tx, scope));
    return asked.size === 0
      ? []
      : (await listMembersHoldingPermission(tx, PERMISSION)).filter((id) => asked.has(id));
  });
  const emails =
    userIds.length === 0 ? new Map<string, string>() : await options.readEmails(userIds);
  if (emails.size === 0) {
    await inScope(options, scope, (tx) => dropShopEmailIn(tx, scope, claim));
    return;
  }
  const words = composeOrderAlert({
    number: prepared.number,
    held: prepared.held,
    communityName: (await community.from()).communityName,
    link:
      options.adminOrigin === undefined ? null : `${options.adminOrigin}/shop/orders/${claim.id}`,
  });
  let accepted = 0;
  for (const to of emails.values()) {
    await paced.wait();
    paced.sent();
    options.brake.sent();
    try {
      await mail.staff.send({ to, ...words });
      accepted += 1;
    } catch (error) {
      options.log("shop_alert_failed", { errorClass: errorClassOf(error) });
    }
  }
  await inScope(options, scope, (tx) =>
    accepted > 0
      ? finishShopEmailIn(tx, scope, claim, options.now())
      : failShopEmailIn(tx, scope, claim),
  );
}

/** Answers true when the community was left with more that could go at once. */
async function sendKind(
  community: Community,
  email: ShopEmail,
  mayGo: () => Promise<boolean>,
  stopping: () => boolean,
): Promise<boolean> {
  const { options, scope } = community;
  for (let taken = 0; taken < (options.perCommunity ?? EMAILS_PER_COMMUNITY); taken += 1) {
    // Asked before the claim, so that nothing held has a try counted.
    if (stopping() || !(await mayGo()) || stopping()) {
      return false;
    }
    const claim = await inScope(options, scope, (tx) =>
      claimShopEmailIn(tx, scope, { email, now: options.now() }),
    );
    if (claim === null) {
      return false;
    }
    try {
      const prepared = await inScope(options, scope, (tx) =>
        prepareShopEmailIn(tx, options.sealer, scope, claim),
      );
      if (prepared === null) {
        continue;
      }
      if (prepared.email === "alert") {
        await sendAlert(community, claim, prepared);
      } else {
        await sendToBuyer(community, claim, prepared);
      }
    } catch (error) {
      // One email that can't be put together or sent does not hold up the next.
      options.log(FAILURE[email], { errorClass: errorClassOf(error) });
      await inScope(options, scope, (tx) => failShopEmailIn(tx, scope, claim));
    }
  }
  return true;
}

async function workCommunity(
  options: ShopTimerOptions,
  scope: CommunityScope,
  paced: Pace,
  stopping: () => boolean,
): Promise<boolean> {
  let more = await erase(options, scope);
  const { mail } = options;
  if (mail === undefined) {
    return more;
  }
  let from: MembershipFrom | undefined;
  let zone: string | undefined;
  const community: Community = {
    scope,
    options,
    mail,
    paced,
    from: async () => (from ??= await readMembershipFrom(options.checkout, scope)),
    zone: async () =>
      (zone ??=
        (await options.checkout("app", (sql) => storedZone(sql as AppSql, scope))) ??
        DEFAULT_SHOP_ZONE),
  };
  // Receipts first, and past every hold.
  more = (await sendKind(community, "receipt", async () => true, stopping)) || more;
  const mayGo = async () => {
    await paced.wait();
    return (
      !(await options.brake.holds()) &&
      (await blockedReason(options.checkout, options.now, scope, ["module.commerce"])) === null
    );
  };
  for (const email of ["status", "alert"] as const) {
    try {
      more = (await sendKind(community, email, mayGo, stopping)) || more;
    } catch (error) {
      options.log(FAILURE[email], { errorClass: errorClassOf(error) });
    }
  }
  return more;
}

type DueSql = (
  strings: TemplateStringsArray,
  ...values: (number | string | null)[]
) => Promise<{ org_id: string; community_id: string }[]>;

/**
 * One pass over every community with something that may be due. One failing does not stop the
 * others. Answers true when a community has more that could be done at once.
 */
export async function runDueShop(
  options: ShopTimerOptions,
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
        from app.due_shop_communities(${limit}, ${after})
      `;
      },
    );
    for (const row of page) {
      if (stopping()) {
        return false;
      }
      const scope = { orgId: row.org_id, communityId: row.community_id };
      try {
        // The audit writer asks for a request id, and no request is behind this work.
        const left = await withRequest({ requestId: newId() }, () =>
          workCommunity(options, scope, paced, stopping),
        );
        more ||= left;
      } catch (error) {
        options.log("shop_timer_failed", { errorClass: errorClassOf(error) });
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
export function startShopTimer(options: ShopTimerOptions): ShopTimer {
  const paced = pace(options);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inHand: Promise<void> = Promise.resolve();

  async function tick(): Promise<void> {
    let more = false;
    try {
      more = await runDueShop(options, () => stopped, paced);
    } catch (error) {
      options.log("shop_timer_failed", { errorClass: errorClassOf(error) });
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
