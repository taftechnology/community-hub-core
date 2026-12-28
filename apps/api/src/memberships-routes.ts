import { createHash } from "node:crypto";

import { holdsPermission } from "@community-hub/access";
import type { SendBrake } from "@community-hub/communications";
import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import {
  membershipsCreateBody,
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
import { appendAuditEvent, withAppTransaction } from "@community-hub/db";
import type { FormsRateLimiter, RateLimitRule } from "@community-hub/forms";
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
} from "@community-hub/membership";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { bearer, empty, presentedHostname } from "./auth-routes.js";
import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { storedZone } from "./community-zone.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { canReplyTo, type MembershipMail } from "./mail/ses-membership.js";
import { readMembershipFrom } from "./membership-email-timer.js";

type MembershipsSql = Parameters<typeof readSession>[0];
type Scope = { orgId: string; communityId: string };

const MANAGE = "membership.manage";
/** Adding a member also chooses a contact. */
const CHOOSE_CONTACT = "people.view";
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
  function finish(request: Request, response: Response): Response {
    response.headers.set("cache-control", "private, no-store");
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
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
    return finish(request, empty(500));
  }

  async function zoneOf(sql: MembershipsSql, scope: Scope): Promise<string> {
    return (await storedZone(sql, scope)) ?? DEFAULT_MEMBERSHIP_ZONE;
  }

  async function todayOf(sql: MembershipsSql, scope: Scope): Promise<string> {
    return todayIn(deps.now(), await zoneOf(sql, scope));
  }

  type Work<T> = (input: {
    body: T;
    userId: string;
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
          return work({ body, userId, scope, sql });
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
      const found = await withAppTransaction(sql, scope, (tx) =>
        readMembershipIn(tx, { sealer: deps.sealer }, { id: body.id, today }),
      );
      if (found === null) {
        return empty(404);
      }
      const response: MembershipsReadResponse = {
        membership: {
          ...rowBody(found),
          phone: found.phone,
          notes: found.notes,
          terms: found.terms.map((term) => ({
            ...term,
            invoiceNumber: formatInvoiceNumber(term.invoiceNumber),
            createdAt: term.createdAt.toISOString(),
          })),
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
      await withAppTransaction(sql, scope, (tx) =>
        setMembershipStatusIn(tx, {
          actorUserId: userId,
          now: deps.now(),
          today,
          id: body.id,
          status: body.status,
          sendWelcome: body.sendWelcome,
        }),
      );
      const response: MembershipsUpdateResponse = { updated: true };
      return answer(response);
    }),

    route("/delete", "write", membershipsDeleteBody, async ({ body, userId, scope, sql }) => {
      await withAppTransaction(sql, scope, (tx) =>
        deleteMembershipIn(tx, { actorUserId: userId, id: body.id }),
      );
      const response: MembershipsDeleteResponse = { deleted: true };
      return answer(response);
    }),

    route("/plans/list", "read", membershipsPlansListBody, async ({ scope, sql }) => {
      const today = await todayOf(sql, scope);
      const plans = await withAppTransaction(sql, scope, (tx) => listPlansIn(tx, { today }));
      const response: MembershipsPlansListResponse = {
        plans: plans.map((plan) => ({ ...plan, features: [...plan.features] })),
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
  ];
}
