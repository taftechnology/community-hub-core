// The website newsletter's routes (spec 2026-12-23-announcement-email, "The newsletter", ADR 0047):
// the public sign-up, the confirmation page its email links to, and the staff read behind Contact
// Details. Nothing here logs a typed value, an address or a token.

import { holdsPermission } from "@community-hub/access";
import {
  confirmSignUp,
  isSignUpConfirmed,
  NEWSLETTER_CONFIRM_PATH,
  newsletterConfirmation,
  readContactNewsletter,
  requestSignUp,
  resolveConfirmation,
  type BroadcastSenderDeps,
  type ConfirmationLink,
  type NewsletterMail,
  type SendBrake,
  type SignUpResult,
} from "@community-hub/communications";
import { getProfile } from "@community-hub/community-info";
import {
  contactNewsletterBody,
  NEWSLETTER_SIGN_UP_FIELD_NAMES,
  newsletterSignUpRequest,
  type NewsletterSignUpFieldName,
} from "@community-hub/contracts/newsletter";
import type { KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, withAppTransaction } from "@community-hub/db";
import { isAllowedOriginIn, type FormsRateLimiter, type RateLimitRule } from "@community-hub/forms";
import { getRequestContext } from "@community-hub/kernel";
import { PeopleError, recordPersonActivity } from "@community-hub/people";
import { readSession } from "@community-hub/identity";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { recordedCommunityName } from "./broadcast-sender.js";
import type { Checkout } from "./checkout.js";
import type { DeferredTracker } from "./deferred.js";
import { checkEntitlement, guardEntitlement } from "./entitlement-guard.js";
import { DIRECTORY_ENTITLEMENT, resolveContactIn } from "./forms-contact-port.js";
import { presentedHostname, PUBLIC_NEWSLETTER_SIGN_UP, type GateRoute } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { KmsUnavailable } from "./kms/aws-kms-adapter.js";
import { newsletterResponse, type NewsletterPage } from "./newsletter-page.js";
import {
  bare,
  checkConfig,
  entitledIn,
  isJsonRequest,
  jsonAnswer,
  limiterHash,
  notFound,
  onApiHostname,
  publicCors,
  rateLimited,
  readJsonBody,
  readOrigin,
  resolvePublicTarget,
  turnstileRefusal,
  type PublicConfig,
} from "./public-submit-kit.js";
import type { TurnstileVerifier } from "./turnstile.js";

export const NEWSLETTER_CONTACT_STATUS = "/v1/newsletter/contact-status";
const EMAIL_ENTITLEMENT = "communications.email" as const;
const VIEW = "people.view";
const DENIED = "people.permission.denied";
const VIEW_PURPOSE = "people.person.view";

/** Ten requests a minute per address and community, counted whenever a community was found. */
export const NEWSLETTER_RATE_RULE: RateLimitRule = {
  name: "communications.newsletter",
  windowSeconds: 60,
  limit: 10,
};

type Sql = Parameters<typeof readSession>[0];
type AppSql = Parameters<Parameters<BroadcastSenderDeps["app"]>[0]>[0];
type Scope = { orgId: string; communityId: string };

export type NewsletterRouteDeps = {
  readonly checkout: Checkout<unknown>;
  readonly kms: () => KmsPort;
  readonly keyArn: string;
  readonly now: () => Date;
  readonly apiHostname: string;
  readonly config: PublicConfig;
  readonly verifyTurnstile: TurnstileVerifier;
  /** The operator's switch for bulk email: false takes no sign-up. */
  readonly enabled: () => boolean;
  /** The daily brake (ADR 0047 point 6), shared with the sender. */
  readonly brake: SendBrake;
  readonly mail: NewsletterMail;
  readonly deferred: DeferredTracker;
  readonly limiter: (sql: unknown) => FormsRateLimiter;
  readonly log: (message: string, fields: BillingLogFields) => void;
  readonly guardLog: (message: string, fields: BillingLogFields) => void;
  /** A test hook between the contact lookup and the create, to run two confirmations together. */
  readonly beforeContactCreate?: (signUpId: string) => Promise<void>;
};

function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

function failedFields(
  issues: readonly { readonly path: readonly PropertyKey[] }[],
): NewsletterSignUpFieldName[] {
  const failed = new Set<PropertyKey | undefined>(issues.map((issue) => issue.path[0]));
  return NEWSLETTER_SIGN_UP_FIELD_NAMES.filter((name) => failed.has(name));
}

export function newsletterRoutes(deps: NewsletterRouteDeps): GateRoute[] {
  const { checkout } = deps;
  const guardDeps = { checkout, now: deps.now, guardLog: deps.guardLog };
  const app: BroadcastSenderDeps["app"] = (run) => checkout("app", (sql) => run(sql as AppSql));
  const inScope = <T>(scope: Scope, run: Parameters<typeof withAppTransaction<T>>[2]) =>
    app((sql) => withAppTransaction(sql, scope, run));

  // The pattern, never the path, the query or the body.
  function finish(path: string, response: Response): Response {
    deps.log("request", {
      path,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  async function communityOf(scope: Scope): Promise<{ name: string; replyTo: string | null }> {
    const profile = await inScope(scope, (tx) => getProfile(tx, scope));
    return {
      name: profile?.siteTitle || (await recordedCommunityName(checkout, scope)),
      replyTo: profile?.generalEmail ?? null,
    };
  }

  // After the answer, so that how long the mail service takes says nothing about the address.
  function sendConfirmation(scope: Scope, to: string, token: string): void {
    deps.deferred.run(async () => {
      const community = await communityOf(scope);
      const link = new URL(NEWSLETTER_CONFIRM_PATH, `https://${deps.apiHostname}`);
      link.searchParams.set("t", token);
      deps.brake.sent();
      await deps.mail.send({
        to,
        fromName: community.name,
        replyTo: community.replyTo,
        ...newsletterConfirmation({ community: community.name, url: link.href }),
      });
    });
  }

  const signUp: GateRoute["handle"] = async (request) => {
    const done = (response: Response) => finish(PUBLIC_NEWSLETTER_SIGN_UP, response);
    // The steps and refusals of the event RSVP route, in its order.
    if (!onApiHostname(request, deps.apiHostname)) {
      return done(bare(404));
    }
    if (!isJsonRequest(request)) {
      return done(bare(415));
    }
    const raw = await readJsonBody(request);
    if (!raw.ok) {
      return done(jsonAnswer(400, { error: "invalid", fields: [] }));
    }
    const parsed = newsletterSignUpRequest.safeParse(raw.value);
    if (!parsed.success) {
      return done(jsonAnswer(400, { error: "invalid", fields: failedFields(parsed.error.issues) }));
    }
    const body = parsed.data;
    const config = checkConfig(deps.config, request);
    if (!config.ok) {
      return done(config.response);
    }
    const origin = readOrigin(request);
    if (origin.kind === "malformed") {
      return done(notFound());
    }
    const originValue = origin.kind === "present" ? origin.origin : undefined;
    let cors: Record<string, string> = {};
    try {
      const refusal = turnstileRefusal(await deps.verifyTurnstile(body.turnstile_token));
      if (refusal !== null) {
        return done(refusal);
      }
      const at = deps.now();
      const target = await resolvePublicTarget<true>(
        { checkout, now: () => at, guardLog: deps.guardLog },
        {
          communityId: body.community,
          origin: originValue,
          entitlement: EMAIL_ENTITLEMENT,
          // Confirming may create a contact, so the plan needs the directory too.
          find: async (tx, scope) =>
            (await entitledIn(tx, scope, DIRECTORY_ENTITLEMENT, at, deps.guardLog)) ? true : null,
        },
      );
      const { scope } = target;
      if (scope !== null) {
        const within = await app((sql) =>
          deps
            .limiter(sql)
            .hit(
              scope,
              NEWSLETTER_RATE_RULE,
              limiterHash(config.key, body.community, config.address),
            ),
        );
        if (!within) {
          return done(rateLimited());
        }
      }
      // An unknown community and an unlisted origin are the uniform 404.
      if (
        scope === null ||
        (!target.ok &&
          originValue !== undefined &&
          !(await inScope(scope, (tx) => isAllowedOriginIn(tx, originValue))))
      ) {
        return done(notFound());
      }
      cors = publicCors(originValue);
      // A community that can't send, sending switched off and the brake all answer alike, for
      // every address.
      if (!target.ok || !deps.enabled() || (await deps.brake.holds())) {
        return done(jsonAnswer(503, { error: "unavailable" }, cors));
      }
      if (body.under_18) {
        return done(jsonAnswer(422, { error: "adults_only" }, cors));
      }
      const result: SignUpResult = await inScope(scope, (tx) =>
        requestSignUp(tx, scope, {
          kms: deps.kms(),
          keyArn: deps.keyArn,
          now: at,
          givenName: body.first_name,
          familyName: body.last_name,
          email: body.email,
        }),
      );
      if (result.kind === "invalid_email") {
        return done(jsonAnswer(400, { error: "invalid", fields: ["email"] }, cors));
      }
      if (result.kind === "full") {
        deps.log("communications.newsletter.ceiling_reached", { organisationId: scope.orgId });
        return done(jsonAnswer(503, { error: "unavailable" }, cors));
      }
      if (result.kind === "send") {
        sendConfirmation(scope, body.email, result.token);
      }
      // One constant answer: sent or limited, whoever the address belongs to.
      return done(jsonAnswer(200, { ok: true }, cors));
    } catch (error) {
      if (error instanceof KmsUnavailable) {
        return done(jsonAnswer(503, { error: "unavailable" }, cors));
      }
      deps.log("communications.newsletter.failed", { errorClass: errorClassOf(error) });
      return done(jsonAnswer(500, { error: "server_error" }, cors));
    }
  };

  async function confirm(
    { scope, signUpId }: ConfirmationLink,
    community: string,
  ): Promise<NewsletterPage> {
    // Read on its own: the app role can't read the plan inside the community's transaction.
    const directory = await checkEntitlement(guardDeps, scope, DIRECTORY_ENTITLEMENT);
    const now = deps.now();
    const result = await inScope(scope, async (tx) => {
      let linked: string | null = null;
      const outcome = await confirmSignUp(tx, scope, {
        signUpId,
        kms: deps.kms(),
        keyArn: deps.keyArn,
        now,
        async linkContact(contact) {
          if (!directory) {
            return null;
          }
          try {
            // By address only. An existing contact isn't changed, and a new one is made with the
            // source "newsletter".
            const resolved = await resolveContactIn(
              {
                kms: deps.kms,
                keyArn: deps.keyArn,
                now: () => now,
                ...(deps.beforeContactCreate === undefined
                  ? {}
                  : { beforeCreate: deps.beforeContactCreate }),
              },
              tx,
              {
                names: { given: contact.givenName, family: contact.familyName },
                email: contact.email,
                phone: null,
                address: null,
                emailBidx: contact.emailBidx,
                phoneBidx: null,
                source: "newsletter",
                submissionId: contact.signUpId,
              },
            );
            linked = resolved.kind === "person" ? resolved.personId : null;
            return linked;
          } catch (error) {
            // Made and hidden since the lookup, or a name the people rules refuse.
            if (
              error instanceof PeopleError &&
              (error.code === "duplicate_deleted" || error.code === "invalid_name")
            ) {
              return null;
            }
            throw error;
          }
        },
      });
      // One line for the confirmed contact, committed with the confirmation. Timed after the
      // contact is made, so that a new contact's "Contact created" line comes first.
      if (outcome === "confirmed" && linked !== null) {
        await recordPersonActivity(tx, {
          personId: linked,
          kind: "newsletter_signed_up",
          actorUserId: null,
          now: deps.now(),
          detail: { signUpId },
        });
      }
      return outcome;
    });
    switch (result) {
      case "confirmed":
        return { kind: "done", community };
      case "already":
      case "unlinked":
        return { kind: result, community };
      case "gone":
        return { kind: "expired" };
    }
  }

  // It works whether or not the community can send or write: the person has already asked.
  async function pageFor(method: "GET" | "POST", token: string): Promise<NewsletterPage> {
    const link = await resolveConfirmation(app, token);
    if (link === null) {
      return { kind: "expired" };
    }
    const { name } = await communityOf(link.scope);
    if (method === "POST") {
      return confirm(link, name);
    }
    // Opening the link writes nothing, because mail scanners open links.
    const confirmed = await inScope(link.scope, (tx) =>
      isSignUpConfirmed(tx, link.scope, link.signUpId),
    );
    if (confirmed === null) {
      return { kind: "expired" };
    }
    return { kind: confirmed ? "already" : "live", community: name };
  }

  const page = (method: "GET" | "POST"): GateRoute => ({
    method,
    pattern: NEWSLETTER_CONFIRM_PATH,
    surface: "tenant",
    billing: "exempt",
    handle: async (request) => {
      if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
        return bare(404);
      }
      let shown: NewsletterPage;
      try {
        shown = await pageFor(method, new URL(request.url).searchParams.get("t") ?? "");
      } catch (error) {
        deps.log("communications.newsletter.failed", { errorClass: errorClassOf(error) });
        shown = { kind: "failed" };
      }
      return finish(NEWSLETTER_CONFIRM_PATH, newsletterResponse(shown));
    },
  });

  // Staff only: a support token is refused here, because readSession reads tenant sessions alone.
  const contactStatus: GateRoute["handle"] = async (request) => {
    const done = (response: Response) => {
      response.headers.set("cache-control", "no-store");
      return finish(NEWSLETTER_CONTACT_STATUS, response);
    };
    if (!onApiHostname(request, deps.apiHostname)) {
      return done(bare(404));
    }
    if (!isJsonRequest(request)) {
      return done(bare(415));
    }
    const raw = await readJsonBody(request);
    const parsed = raw.ok ? contactNewsletterBody.safeParse(raw.value) : undefined;
    if (parsed === undefined || !parsed.success) {
      return done(bare(400));
    }
    const token = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    const session =
      token === undefined
        ? null
        : await checkout("identity", (sql) =>
            readSession(sql as Sql, deps.kms(), deps.keyArn, {
              accessToken: token,
              now: deps.now(),
            }),
          );
    if (session === null) {
      return done(bare(401));
    }
    const found = await checkout("platform", (sql) =>
      findCommunityBySlug(
        sql as Parameters<typeof findCommunityBySlug>[0],
        parsed.data.communitySlug,
      ),
    );
    if (found === null) {
      return done(bare(403));
    }
    const scope = { orgId: found.organisationId, communityId: found.id };
    const blocked = await guardEntitlement(guardDeps, scope, DIRECTORY_ENTITLEMENT);
    if (blocked !== null) {
      return done(blocked);
    }
    return inScope(scope, async (tx) => {
      if (!(await holdsPermission(tx, session.userId, VIEW))) {
        await appendAuditEvent(tx, {
          actorKind: "user",
          actorId: session.userId,
          action: DENIED,
          purpose: VIEW_PURPOSE,
          targetIds: [scope.orgId, scope.communityId],
        });
        return done(bare(403));
      }
      const status = await readContactNewsletter(tx, scope, parsed.data.personId);
      return done(
        status === null
          ? bare(404)
          : Response.json({
              newsletterConfirmedAt: status.confirmedAt?.toISOString() ?? null,
              unsubscribed: status.unsubscribed,
            }),
      );
    });
  };

  return [
    {
      method: "POST",
      pattern: PUBLIC_NEWSLETTER_SIGN_UP,
      surface: "tenant",
      billing: "exempt",
      handle: signUp,
    },
    page("GET"),
    page("POST"),
    {
      method: "POST",
      pattern: NEWSLETTER_CONTACT_STATUS,
      surface: "tenant",
      billing: "read",
      handle: contactStatus,
    },
  ];
}
