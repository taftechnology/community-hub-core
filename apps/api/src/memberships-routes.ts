import { createHash } from "node:crypto";

import { holdsPermission } from "@community-hub/access";
import type { SendBrake } from "@community-hub/communications";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import {
  membershipsAttentionListBody,
  membershipsAttentionRemoveBody,
  membershipsAttentionResolveBody,
  membershipsCreateBody,
  membershipsPaymentsCancelRepeatBody,
  membershipsPaymentsRefundBody,
  membershipsPaymentsResendReceiptBody,
  membershipsSettingsSaveBody,
  type MembershipsPaymentsResendReceiptResponse,
  type MembershipsSettingsSaveResponse,
  type MembershipsAttentionListResponse,
  type MembershipsAttentionRemoveResponse,
  type MembershipsAttentionResolveResponse,
  type MembershipsPaymentsCancelRepeatResponse,
  type MembershipsPaymentsRefundResponse,
  membershipsDeleteBody,
  membershipsEmailsListBody,
  membershipsEmailsRemoveBody,
  membershipsListBody,
  membershipsPlansCreateBody,
  membershipsPlansDeleteBody,
  membershipsPlansListBody,
  membershipsPlansUpdateBody,
  membershipsQuoteBody,
  membershipsReadBody,
  membershipsRenewBody,
  membershipsStatusBody,
  membershipsTemplatesListBody,
  membershipsTemplatesSaveBody,
  membershipsTemplatesTestBody,
  membershipsUpdateBody,
  type MembershipsCreateResponse,
  type MembershipsDeleteResponse,
  type MembershipsEmailsListResponse,
  type MembershipsEmailsRemoveResponse,
  type MembershipsTemplatesListResponse,
  type MembershipsTemplatesSaveResponse,
  type MembershipsTemplatesTestResponse,
  type MembershipsListResponse,
  type MembershipsPlansCreateResponse,
  type MembershipsPlansDeleteResponse,
  type MembershipsPlansListResponse,
  type MembershipsPlansUpdateResponse,
  type MembershipsQuoteResponse,
  type MembershipsReadResponse,
  type MembershipsRenewResponse,
  type MembershipsUpdateResponse,
} from "@community-hub/contracts/memberships";
import { appendAuditEvent, withAppTransaction, type AppTransaction } from "@community-hub/db";
import type { FormsRateLimiter, RateLimitRule } from "@community-hub/forms";
import { GivingError, refundMembershipPayment } from "@community-hub/giving";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import {
  DEFAULT_MEMBERSHIP_ZONE,
  MEMBERSHIP_AUDIT,
  MembershipError,
  UnknownFillInsError,
  auditTestEmailIn,
  composeEmail,
  createMembershipIn,
  createPlanIn,
  deleteMembershipIn,
  deletePlanIn,
  formatInvoiceNumber,
  formatMembershipNumber,
  listEmailsIn,
  listMembershipsIn,
  listPlansIn,
  listTemplatesIn,
  membershipCardsIn,
  readMembershipSettingsIn,
  resendReceiptIn,
  savePricesIncludeGstIn,
  parsePlan,
  quoteMembershipIn,
  readMembershipIn,
  readTemplateIn,
  removeEmailsIn,
  renewMembershipIn,
  sampleValues,
  saveTemplateIn,
  setMembershipStatusIn,
  todayIn,
  updateMembershipIn,
  updatePlanIn,
  type MembershipRow,
  type MembershipSealer,
  listAttentionIn,
  markRepeatCancelledIn,
  onlinePaymentsIn,
  prepareEndIn,
  refundedRequestIn,
  removeRequestIn,
  repeatsToCancelIn,
  requestPaymentIn,
  resolveRequestIn,
  type CancellableRepeat,
  type MembershipEnd,
} from "@community-hub/membership";
import { PaymentError, type PaymentProvider } from "@community-hub/payments";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { bearer, empty, presentedHostname } from "./auth-routes.js";
import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { storedZone } from "./community-zone.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import { failure, spendFreshFactor } from "./giving-route-kit.js";
import type { BillingLogFields } from "./index.js";
import { canReplyTo, type MembershipMail } from "./mail/ses-membership.js";
import { readMembershipFrom } from "./membership-email-timer.js";
import { providerLogFields } from "./provider-log.js";

type MembershipsSql = Parameters<typeof readSession>[0];
type Scope = { orgId: string; communityId: string };

const MANAGE = "membership.manage";
/** Adding a member also chooses a contact. */
const CHOOSE_CONTACT = "people.view";
/** Giving money back, as for a gift. */
const REFUND = "giving.refund";
const MEMBERSHIP_ENTITLEMENT: EntitlementKey = "module.membership";
const BASE = "/v1/memberships";

/** How often one staff member can send themselves a test email. */
export const MEMBERSHIP_TEST_EMAIL_LIMIT: RateLimitRule = {
  name: "membership.test_email",
  windowSeconds: 3600,
  limit: 10,
};

type Schema<T> = { safeParse(data: unknown): { success: true; data: T } | { success: false } };

export type MembershipsRouteDeps = {
  checkout: Checkout<MembershipsSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  sealer: MembershipSealer;
  /** Refunds and cancels of what was paid online. */
  provider: Pick<PaymentProvider, "refund" | "getPayment" | "cancelRecurring">;
  /** For "Send me a test". `mail` is absent while emails to members are off. */
  testEmail: {
    mail: MembershipMail | undefined;
    brake: SendBrake;
    /** The sign-in addresses of these user ids, identity-side. */
    readEmails: (userIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
    limiter: (sql: unknown) => FormsRateLimiter;
  };
};

function jsonMediaType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  return raw !== null && raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function answer(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

/** A row as the screen reads it: the numbers as shown, the time as text. */
function rowBody(row: MembershipRow) {
  return {
    ...row,
    number: formatMembershipNumber(row.number),
    invoiceNumber: formatInvoiceNumber(row.invoiceNumber),
    createdAt: row.createdAt.toISOString(),
  };
}

// The staff routes of members, plans and emails (spec 2026-12-27-membership). The order is the volunteers
// routes': hostname, JSON, session, strict body, community, the `module.membership` entitlement,
// the `membership.manage` permission (a refusal writes the module's denial row), the billing guard
// on writes, then the work. Which day it is comes from the community's zone, never from the
// browser, and every price and end date from the plan.
export function membershipsRoutes(deps: MembershipsRouteDeps): GateRoute[] {
  // Every answer leaves through here, the empty refusals and the guards' too.
  function finish(request: Request, response: Response, error?: unknown): Response {
    response.headers.set("cache-control", "private, no-store");
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
      ...providerLogFields(error),
    });
    return response;
  }

  function mapError(request: Request, error: unknown): Response {
    if (error instanceof UnknownFillInsError) {
      return finish(request, answer({ code: error.code, fillIns: error.fillIns }, 422));
    }
    if (error instanceof MembershipError) {
      switch (error.code) {
        case "invalid_input":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "unavailable":
          return finish(request, empty(500));
        default:
          // `contact_gone` is one answer for a child, a deleted, an unknown and another
          // community's contact.
          return finish(request, answer({ code: error.code }, 409));
      }
    }
    // A refund's and a cancel's refusals, answered as a gift's are.
    if (error instanceof GivingError) {
      switch (error.code) {
        case "invalid_input":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "amount_too_large":
        case "already_refunded":
        case "refund_pending":
        case "not_refundable":
          return finish(request, failure(409, error.code));
        case "provider_unavailable":
          return finish(request, failure(502, error.code), error);
        default:
          return finish(request, empty(500));
      }
    }
    if (error instanceof PaymentError) {
      // The provider's own words are never passed on. A code and a status only.
      return finish(
        request,
        error.code === "account_not_ready"
          ? failure(409, "payments_not_ready")
          : failure(502, "provider_unavailable"),
        error,
      );
    }
    return finish(request, empty(500));
  }

  async function zoneOf(sql: MembershipsSql, scope: Scope): Promise<string> {
    return (await storedZone(sql, scope)) ?? DEFAULT_MEMBERSHIP_ZONE;
  }

  async function todayOf(sql: MembershipsSql, scope: Scope): Promise<string> {
    return todayIn(deps.now(), await zoneOf(sql, scope));
  }

  /** Asks the provider, with no transaction open, and then writes what it confirmed. */
  async function cancelRepeat(
    sql: MembershipsSql,
    scope: Scope,
    userId: string,
    repeat: CancellableRepeat,
  ): Promise<void> {
    await deps.provider.cancelRecurring(repeat.providerAccountId, repeat.subscriptionId, repeat.id);
    await withAppTransaction(sql, scope, (tx) =>
      markRepeatCancelledIn(tx, { id: repeat.id, actorUserId: userId, now: deps.now() }),
    );
  }

  /**
   * Make inactive and Delete. A repeat still taking money is cancelled first, once the change is
   * known to be allowed; if the provider fails, nothing has changed.
   */
  async function endMembership(
    input: { sql: MembershipsSql; scope: Scope; userId: string; id: string },
    end: MembershipEnd,
    change: (tx: AppTransaction) => Promise<void>,
  ): Promise<void> {
    const { sql, scope, userId, id } = input;
    const today = await todayOf(sql, scope);
    const prepare = (tx: AppTransaction) => prepareEndIn(tx, { id, today, end });
    const live = await withAppTransaction(sql, scope, async (tx) => {
      const repeat = await prepare(tx);
      if (repeat === null) {
        await change(tx);
      }
      return repeat;
    });
    if (live === null) {
      return;
    }
    await cancelRepeat(sql, scope, userId, live);
    await withAppTransaction(sql, scope, async (tx) => {
      // Another appeared while the provider was asked: staff try again.
      if ((await prepare(tx)) !== null) {
        throw new MembershipError("conflict");
      }
      await change(tx);
    });
  }

  type Work<T> = (input: {
    body: T;
    userId: string;
    token: string;
    scope: Scope;
    sql: MembershipsSql;
  }) => Promise<Response>;

  function route<T extends { communitySlug: string }>(
    path: string,
    billing: "read" | "write",
    schema: Schema<T>,
    work: Work<T>,
    alsoNeeds: readonly string[] = [],
  ): GateRoute {
    async function handle(request: Request, context: RouteContext): Promise<Response> {
      if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
        return finish(request, empty(404));
      }
      if (!jsonMediaType(request)) {
        return finish(request, empty(415));
      }
      let raw: unknown;
      try {
        raw = await request.json();
      } catch {
        return finish(request, empty(400));
      }
      const token = bearer(request);
      if (token === undefined) {
        return finish(request, empty(401));
      }
      const session = await deps.checkout("identity", (sql) =>
        readSession(sql, deps.kms, deps.keyArn, { accessToken: token, now: deps.now() }),
      );
      if (session === null) {
        return finish(request, empty(401));
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        return finish(request, empty(400));
      }
      const body = parsed.data;
      const userId = session.userId;
      try {
        const found = await deps.checkout("platform", (sql) =>
          findCommunityBySlug(sql, body.communitySlug),
        );
        if (found === null) {
          return finish(request, empty(403));
        }
        const scope: Scope = { orgId: found.organisationId, communityId: found.id };
        const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };
        const blockedEntitlement = await guardEntitlement(guardDeps, scope, MEMBERSHIP_ENTITLEMENT);
        if (blockedEntitlement !== null) {
          return finish(request, blockedEntitlement);
        }
        const response = await deps.checkout("app", async (sql) => {
          const allowed = await withAppTransaction(sql, scope, async (tx) => {
            let held = true;
            for (const permission of [MANAGE, ...alsoNeeds]) {
              held &&= await holdsPermission(tx, userId, permission);
            }
            if (held) {
              return true;
            }
            // A refusal is audited in its own transaction, ids only.
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: userId,
              action: MEMBERSHIP_AUDIT.denied,
              purpose: MEMBERSHIP_AUDIT.denied,
              targetIds: [scope.orgId, scope.communityId],
            });
            return false;
          });
          if (!allowed) {
            return empty(403);
          }
          const blockedBilling = await guardWrite(guardDeps, scope, userId, context);
          if (blockedBilling !== null) {
            return blockedBilling;
          }
          return work({ body, userId, token, scope, sql });
        });
        return finish(request, response);
      } catch (error) {
        return mapError(request, error);
      }
    }
    return { method: "POST", pattern: `${BASE}${path}`, surface: "tenant", billing, handle };
  }

  return [
    route("/list", "read", membershipsListBody, async ({ body, scope, sql }) => {
      const timeZone = await zoneOf(sql, scope);
      const today = todayIn(deps.now(), timeZone);
      const { listed, cards } = await withAppTransaction(sql, scope, async (tx) => ({
        listed: await listMembershipsIn(
          tx,
          { sealer: deps.sealer },
          { today, search: body.search, status: body.status, cursor: body.cursor },
        ),
        cards: await membershipCardsIn(tx, { today, timeZone }),
      }));
      const response: MembershipsListResponse = {
        memberships: listed.items.map(rowBody),
        nextCursor: listed.nextCursor,
        cards,
        timeZone,
      };
      return answer(response);
    }),

    route("/read", "read", membershipsReadBody, async ({ body, scope, sql }) => {
      const timeZone = await zoneOf(sql, scope);
      const today = todayIn(deps.now(), timeZone);
      const { found, online } = await withAppTransaction(sql, scope, async (tx) => {
        const read = await readMembershipIn(tx, { sealer: deps.sealer }, { id: body.id, today });
        return {
          found: read,
          online: read === null ? null : await onlinePaymentsIn(tx, scope, read.id),
        };
      });
      if (found === null || online === null) {
        return empty(404);
      }
      const response: MembershipsReadResponse = {
        membership: {
          ...rowBody(found),
          phone: found.phone,
          notes: found.notes,
          terms: found.terms.map((term) => {
            const payment = online.terms.get(term.id);
            return {
              ...term,
              invoiceNumber: formatInvoiceNumber(term.invoiceNumber),
              createdAt: term.createdAt.toISOString(),
              payment:
                payment === undefined
                  ? null
                  : { ...payment, paidAt: payment.paidAt?.toISOString() ?? null },
            };
          }),
          repeat:
            online.repeat === null
              ? null
              : {
                  ...online.repeat,
                  nextPaymentAt: online.repeat.nextPaymentAt?.toISOString() ?? null,
                },
        },
        timeZone,
      };
      return answer(response);
    }),

    route("/quote", "read", membershipsQuoteBody, async ({ body, scope, sql }) => {
      const today = await todayOf(sql, scope);
      const response: MembershipsQuoteResponse = await withAppTransaction(sql, scope, (tx) => {
        switch (body.kind) {
          case "join":
            return quoteMembershipIn(tx, {
              kind: "join",
              today,
              planId: body.planId,
              startsOn: body.startsOn,
            });
          case "renew":
            return quoteMembershipIn(tx, {
              kind: "renew",
              today,
              membershipId: body.membershipId,
              planId: body.planId,
              ...(body.startsOn === undefined ? {} : { startsOn: body.startsOn }),
            });
          case "edit":
            return quoteMembershipIn(tx, {
              kind: "edit",
              today,
              membershipId: body.membershipId,
              planId: body.planId,
              startsOn: body.startsOn,
            });
        }
      });
      return answer(response);
    }),

    route(
      "/create",
      "write",
      membershipsCreateBody,
      async ({ body, userId, scope, sql }) => {
        const today = await todayOf(sql, scope);
        const made = await withAppTransaction(sql, scope, (tx) =>
          createMembershipIn(
            tx,
            { sealer: deps.sealer },
            {
              actorUserId: userId,
              now: deps.now(),
              today,
              personId: body.personId,
              planId: body.planId,
              startsOn: body.startsOn,
              status: body.status,
              notes: body.notes ?? null,
              sendWelcome: body.sendWelcome,
            },
          ),
        );
        const response: MembershipsCreateResponse = { id: made.id };
        return answer(response);
      },
      [CHOOSE_CONTACT],
    ),

    route("/update", "write", membershipsUpdateBody, async ({ body, userId, scope, sql }) => {
      const today = await todayOf(sql, scope);
      await withAppTransaction(sql, scope, (tx) =>
        updateMembershipIn(
          tx,
          { sealer: deps.sealer },
          {
            actorUserId: userId,
            now: deps.now(),
            today,
            id: body.id,
            version: body.version,
            planId: body.planId,
            startsOn: body.startsOn,
            notes: body.notes,
            emailsEnabled: body.emailsEnabled,
          },
        ),
      );
      const response: MembershipsUpdateResponse = { updated: true };
      return answer(response);
    }),

    route("/renew", "write", membershipsRenewBody, async ({ body, userId, scope, sql }) => {
      const today = await todayOf(sql, scope);
      await withAppTransaction(sql, scope, (tx) =>
        renewMembershipIn(tx, {
          actorUserId: userId,
          now: deps.now(),
          today,
          id: body.id,
          version: body.version,
          planId: body.planId,
          startsOn: body.startsOn,
        }),
      );
      const response: MembershipsRenewResponse = { renewed: true };
      return answer(response);
    }),

    route("/status", "write", membershipsStatusBody, async ({ body, userId, scope, sql }) => {
      const today = await todayOf(sql, scope);
      const change = (tx: AppTransaction) =>
        setMembershipStatusIn(tx, {
          actorUserId: userId,
          now: deps.now(),
          today,
          id: body.id,
          status: body.status,
          sendWelcome: body.sendWelcome,
        });
      if (body.status === "inactive") {
        await endMembership({ sql, scope, userId, id: body.id }, "inactive", change);
      } else {
        await withAppTransaction(sql, scope, change);
      }
      const response: MembershipsUpdateResponse = { updated: true };
      return answer(response);
    }),

    route("/delete", "write", membershipsDeleteBody, async ({ body, userId, scope, sql }) => {
      await endMembership({ sql, scope, userId, id: body.id }, "delete", (tx) =>
        deleteMembershipIn(tx, { actorUserId: userId, id: body.id }),
      );
      const response: MembershipsDeleteResponse = { deleted: true };
      return answer(response);
    }),

    route("/plans/list", "read", membershipsPlansListBody, async ({ scope, sql }) => {
      const today = await todayOf(sql, scope);
      const { plans, settings } = await withAppTransaction(sql, scope, async (tx) => ({
        plans: await listPlansIn(tx, { today }),
        settings: await readMembershipSettingsIn(tx, scope),
      }));
      const response: MembershipsPlansListResponse = {
        plans: plans.map((plan) => ({ ...plan, features: [...plan.features] })),
        settings,
      };
      return answer(response);
    }),

    route("/plans/create", "write", membershipsPlansCreateBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const fields = parsePlan(body);
      const response: MembershipsPlansCreateResponse = await withAppTransaction(sql, scope, (tx) =>
        createPlanIn(tx, { actorUserId: userId, now: deps.now(), fields }),
      );
      return answer(response);
    }),

    route("/plans/update", "write", membershipsPlansUpdateBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const fields = parsePlan(body);
      await withAppTransaction(sql, scope, (tx) =>
        updatePlanIn(tx, {
          actorUserId: userId,
          now: deps.now(),
          id: body.id,
          version: body.version,
          fields,
        }),
      );
      const response: MembershipsPlansUpdateResponse = { updated: true };
      return answer(response);
    }),

    route("/plans/delete", "write", membershipsPlansDeleteBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await withAppTransaction(sql, scope, (tx) =>
        deletePlanIn(tx, { actorUserId: userId, now: deps.now(), id: body.id }),
      );
      const response: MembershipsPlansDeleteResponse = { deleted: true };
      return answer(response);
    }),

    route("/emails/list", "read", membershipsEmailsListBody, async ({ body, scope, sql }) => {
      const listed = await withAppTransaction(sql, scope, (tx) =>
        listEmailsIn(tx, { sealer: deps.sealer }, { cursor: body.cursor }),
      );
      const response: MembershipsEmailsListResponse = {
        emails: listed.items.map((line) => ({ ...line, date: line.date.toISOString() })),
        nextCursor: listed.nextCursor,
        sent: listed.sent,
      };
      return answer(response);
    }),

    route("/emails/remove", "write", membershipsEmailsRemoveBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const removed = await withAppTransaction(sql, scope, (tx) =>
        removeEmailsIn(tx, { actorUserId: userId, now: deps.now(), ids: body.ids }),
      );
      const response: MembershipsEmailsRemoveResponse = { removed };
      return answer(response);
    }),

    route("/templates/list", "read", membershipsTemplatesListBody, async ({ scope, sql }) => {
      const templates = await withAppTransaction(sql, scope, (tx) => listTemplatesIn(tx));
      const response: MembershipsTemplatesListResponse = { templates };
      return answer(response);
    }),

    route("/templates/save", "write", membershipsTemplatesSaveBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await withAppTransaction(sql, scope, (tx) =>
        saveTemplateIn(tx, {
          actorUserId: userId,
          communityId: scope.communityId,
          kind: body.kind,
          enabled: body.enabled,
          subject: body.subject,
          body: body.body,
        }),
      );
      const response: MembershipsTemplatesSaveResponse = { updated: true };
      return answer(response);
    }),

    // To the caller's own sign-in address only, with made-up details. A write: it sends email.
    route("/templates/test", "write", membershipsTemplatesTestBody, async (input) => {
      const { body, userId, scope, sql } = input;
      const { mail, brake, readEmails, limiter } = deps.testEmail;
      if (mail === undefined || (await brake.holds())) {
        return empty(503);
      }
      const within = await limiter(sql).hit(
        scope,
        MEMBERSHIP_TEST_EMAIL_LIMIT,
        createHash("sha256").update(userId).digest(),
      );
      if (!within) {
        return empty(429);
      }
      const to = (await readEmails([userId])).get(userId);
      if (to === undefined) {
        return empty(500);
      }
      const today = await todayOf(sql, scope);
      const template = await withAppTransaction(sql, scope, (tx) => readTemplateIn(tx, body.kind));
      const from = await readMembershipFrom(deps.checkout as Checkout<unknown>, scope);
      const words = composeEmail({
        words: template,
        values: sampleValues(today),
        communityName: from.communityName,
        postalAddress: from.postalAddress,
        canReply: canReplyTo(from.replyTo),
      });
      brake.sent();
      try {
        await mail.send({ to, fromName: from.communityName, replyTo: from.replyTo, ...words });
      } catch {
        return empty(503);
      }
      await withAppTransaction(sql, scope, (tx) =>
        auditTestEmailIn(tx, { actorUserId: userId, communityId: scope.communityId }),
      );
      const response: MembershipsTemplatesTestResponse = { sent: true };
      return answer(response);
    }),

    route("/attention/list", "read", membershipsAttentionListBody, async ({ body, scope, sql }) => {
      const listed = await withAppTransaction(sql, scope, (tx) =>
        listAttentionIn(tx, { sealer: deps.sealer }, scope, { cursor: body.cursor }),
      );
      const response: MembershipsAttentionListResponse = {
        requests: listed.requests.map((request) => ({
          ...request,
          paidAt: request.paidAt?.toISOString() ?? null,
        })),
        nextCursor: listed.nextCursor,
        total: listed.total,
      };
      return answer(response);
    }),

    route(
      "/attention/resolve",
      "write",
      membershipsAttentionResolveBody,
      async ({ body, userId, scope, sql }) => {
        const timeZone = await zoneOf(sql, scope);
        const now = deps.now();
        await withAppTransaction(sql, scope, (tx) =>
          resolveRequestIn(tx, { sealer: deps.sealer }, scope, {
            actorUserId: userId,
            now,
            today: todayIn(now, timeZone),
            timeZone,
            id: body.id,
            personId: body.personId,
          }),
        );
        const response: MembershipsAttentionResolveResponse = { finished: true };
        return answer(response);
      },
      [CHOOSE_CONTACT],
    ),

    route("/attention/remove", "write", membershipsAttentionRemoveBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await withAppTransaction(sql, scope, (tx) =>
        removeRequestIn(tx, scope, { actorUserId: userId, now: deps.now(), id: body.id }),
      );
      const response: MembershipsAttentionRemoveResponse = { removed: true };
      return answer(response);
    }),

    // A fresh second factor is spent before anything is done, as for a gift's refund.
    route(
      "/payments/refund",
      "write",
      membershipsPaymentsRefundBody,
      async ({ body, userId, token, scope, sql }) => {
        const blocked = await spendFreshFactor(deps, token);
        if (blocked !== null) {
          return blocked;
        }
        const { paymentId } = await withAppTransaction(sql, scope, (tx) =>
          requestPaymentIn(tx, body.id),
        );
        if (paymentId === null) {
          return failure(409, "not_refundable");
        }
        const refunded = await refundMembershipPayment(
          { sql, now: deps.now, provider: deps.provider },
          scope,
          {
            paymentId,
            requestedBy: userId,
            ...(body.amountCents === undefined ? {} : { amountCents: body.amountCents }),
          },
          (tx, done) =>
            refundedRequestIn(tx, {
              actorUserId: userId,
              now: deps.now(),
              id: body.id,
              refundId: done.refundId,
              whole: done.refundedCents >= done.takenCents,
            }),
        );
        const response: MembershipsPaymentsRefundResponse = {
          refundedCents: refunded.refundedCents,
          status: refunded.status,
        };
        return answer(response);
      },
      [REFUND],
    ),

    route(
      "/payments/cancel-repeat",
      "write",
      membershipsPaymentsCancelRepeatBody,
      async ({ body, userId, token, scope, sql }) => {
        const blocked = await spendFreshFactor(deps, token);
        if (blocked !== null) {
          return blocked;
        }
        const repeats = await withAppTransaction(sql, scope, (tx) =>
          repeatsToCancelIn(tx, body.id),
        );
        for (const repeat of repeats) {
          await cancelRepeat(sql, scope, userId, repeat);
        }
        const response: MembershipsPaymentsCancelRepeatResponse = { cancelled: true };
        return answer(response);
      },
    ),

    route("/settings/save", "write", membershipsSettingsSaveBody, async (input) => {
      const { body, userId, scope, sql } = input;
      await withAppTransaction(sql, scope, (tx) =>
        savePricesIncludeGstIn(tx, scope, {
          actorUserId: userId,
          pricesIncludeGst: body.pricesIncludeGst,
        }),
      );
      const response: MembershipsSettingsSaveResponse = { saved: true };
      return answer(response);
    }),

    route(
      "/payments/resend-receipt",
      "write",
      membershipsPaymentsResendReceiptBody,
      async (input) => {
        const { body, userId, scope, sql } = input;
        await withAppTransaction(sql, scope, (tx) =>
          resendReceiptIn(tx, { actorUserId: userId, now: deps.now(), id: body.id }),
        );
        const response: MembershipsPaymentsResendReceiptResponse = { queued: true };
        return answer(response);
      },
    ),
  ];
}
