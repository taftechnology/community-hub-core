import { createHmac } from "node:crypto";

import {
  givingCheckoutBody,
  givingCheckoutReadQuery,
  givingCheckoutSessionId,
  type GivingCheckoutReadResponse,
  type GivingCheckoutResponse,
} from "@community-hub/contracts/giving";
import { CheckoutRefusal, type PaymentsRepository, type RateLimiter } from "@community-hub/giving";
import { getRequestContext } from "@community-hub/kernel";
import { PaymentError, type PaymentProvider } from "@community-hub/payments";
import { findCommunityOrganisationId, findGivingAccountByCommunity } from "@community-hub/tenancy";

import type { Checkout } from "./checkout.js";
import { checkEntitlement } from "./entitlement-guard.js";
import type { GateRoute } from "./gate.js";
import { GIVING_ENTITLEMENT, type GivingSql } from "./giving-route-kit.js";
import type { BillingLogFields } from "./index.js";
import type { TurnstileVerifier } from "./turnstile.js";

export const CHECKOUT_CREATE = "/v1/public/giving/checkouts";
export const CHECKOUT_READ = "/v1/public/giving/checkouts/{session_id}";

export type GivingCheckoutPorts = {
  readonly payments: PaymentsRepository;
  readonly limiter: RateLimiter;
};

export type GivingCheckoutDeps = {
  checkout: Checkout<GivingSql>;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  ports: (sql: GivingSql) => GivingCheckoutPorts;
  provider: PaymentProvider;
  verifyTurnstile: TurnstileVerifier;
  /** The key the address is hashed under. Rejects when the giving secret cannot be read. */
  rateLimitKey: () => Promise<Uint8Array>;
  /** `origin` of the site donors come back to. Undefined means the deployment has none yet. */
  returnOrigin: string | undefined;
};

const CLIENT_IP_HEADER = "x-community-hub-client-ip";

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store", ...headers },
  });
}

function bare(status: number): Response {
  return new Response(null, { status, headers: { "cache-control": "no-store" } });
}

function presentedHostname(request: Request): string | undefined {
  const raw = request.headers.get("x-community-hub-hostname");
  return raw === null || raw === "" ? undefined : raw.toLowerCase();
}

/**
 * The keyed hash the limiter stores. The address goes into the HMAC and nowhere else: it is not
 * logged, not stored and not returned.
 */
export function limiterHash(key: Uint8Array, communityId: string, address: string): Uint8Array {
  return createHmac("sha256", key).update(`${communityId}\0${address}`).digest();
}

const REFUSALS: Record<string, [number, string]> = {
  campaign_not_found: [404, "campaign_not_found"],
  campaign_closed: [409, "campaign_closed"],
  payments_not_ready: [409, "payments_not_ready"],
  amount_out_of_range: [400, "amount_out_of_range"],
  recurring_not_allowed: [400, "recurring_not_allowed"],
  splits_invalid: [400, "splits_invalid"],
};

export function givingCheckoutRoutes(deps: GivingCheckoutDeps): GateRoute[] {
  const host = deps.apiHostname.toLowerCase();

  function finish(pattern: string, response: Response): Response {
    // The pattern, never the path or the query: a session id and a community id stay out of logs.
    deps.log("request", {
      path: pattern,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  async function resolveCommunity(communityId: string) {
    const found = await deps.checkout("platform", async (sql) => {
      const orgId = await findCommunityOrganisationId(sql as never, communityId);
      if (orgId === null) {
        return null;
      }
      return { orgId, account: await findGivingAccountByCommunity(sql as never, communityId) };
    });
    if (found === null) {
      return null;
    }
    const { account } = found;
    const scope = { orgId: found.orgId, communityId };
    const entitled = await checkEntitlement(
      { checkout: deps.checkout as Checkout<unknown>, now: deps.now, guardLog: deps.guardLog },
      scope,
      GIVING_ENTITLEMENT,
    );
    return entitled ? { scope, account } : null;
  }

  const create: GateRoute["handle"] = async (request) => {
    const done = (response: Response) => finish(CHECKOUT_CREATE, response);
    if (presentedHostname(request) !== host) {
      return done(bare(404));
    }
    if (
      request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
      "application/json"
    ) {
      return done(bare(415));
    }
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return done(bare(400));
    }
    const parsed = givingCheckoutBody.safeParse(raw);
    if (!parsed.success) {
      return done(bare(400));
    }
    const body = parsed.data;
    try {
      // 1. Turnstile. A missing secret or an unreachable Cloudflare takes no gift.
      const verdict = await deps.verifyTurnstile(body.turnstile_token);
      if (verdict === "unavailable") {
        return done(json(503, { error: "unavailable" }));
      }
      if (verdict === "failed") {
        return done(json(403, { error: "turnstile_failed" }));
      }
      const found = await resolveCommunity(body.community);
      if (found === null) {
        return done(bare(404));
      }
      const { scope, account } = found;
      // 2. Rate limit, per address and community, counted in the database.
      const address = request.headers.get(CLIENT_IP_HEADER) ?? "unknown";
      const key = await deps.rateLimitKey();
      const within = await deps.checkout("app", (sql) =>
        deps.ports(sql).limiter.hit(scope, limiterHash(key, scope.communityId, address)),
      );
      if (!within) {
        return done(json(429, { error: "rate_limited" }, { "retry-after": "60" }));
      }
      if (deps.returnOrigin === undefined) {
        return done(json(503, { error: "unavailable" }));
      }
      // 3 to 7. Campaign, payments, amount, frequency and splits; then the pending rows.
      const pending = await deps.checkout("app", (sql) =>
        deps.ports(sql).payments.openCheckout(scope, {
          campaign: body.campaign,
          amountCents: body.amount_cents,
          frequency: body.frequency,
          splits: body.splits,
          anonymous: body.anonymous,
          stripeEmailsOff: account?.stripeEmailsOffConfirmedAt != null,
        }),
      );
      const base = `${deps.returnOrigin}${body.return_path}`;
      try {
        const session = await deps.provider.createCheckout(pending.providerAccountId, {
          reference: pending.reference,
          amountMinor: body.amount_cents,
          frequency: body.frequency,
          description: pending.campaignTitle,
          successUrl: `${base}?session_id={CHECKOUT_SESSION_ID}`,
          cancelUrl: base,
          collectBillingAddress: false,
        });
        await deps.checkout("app", (sql) =>
          deps.ports(sql).payments.attachSession(scope, pending.paymentId, session.providerRef),
        );
        const answer: GivingCheckoutResponse = { url: session.url };
        return done(json(201, answer));
      } catch (error) {
        await deps.checkout("app", (sql) =>
          deps.ports(sql).payments.markFailed(scope, pending.paymentId),
        );
        throw error;
      }
    } catch (error) {
      if (error instanceof CheckoutRefusal) {
        const [status, code] = REFUSALS[error.code] ?? [400, error.code];
        return done(json(status, { error: code }));
      }
      if (error instanceof PaymentError) {
        if (error.code === "fee_not_supported") {
          return done(json(409, { error: "recurring_not_available" }));
        }
        if (error.code === "account_not_ready") {
          return done(json(409, { error: "payments_not_ready" }));
        }
        return done(json(502, { error: "provider_unavailable" }));
      }
      return done(bare(500));
    }
  };

  const read: GateRoute["handle"] = async (request) => {
    const done = (response: Response) => finish(CHECKOUT_READ, response);
    if (presentedHostname(request) !== host) {
      return done(bare(404));
    }
    const url = new URL(request.url);
    let sessionId = "";
    try {
      sessionId = decodeURIComponent(url.pathname.slice(CHECKOUT_CREATE.length + 1));
    } catch {
      return done(bare(404));
    }
    const query = givingCheckoutReadQuery.safeParse(Object.fromEntries(url.searchParams));
    const session = givingCheckoutSessionId.safeParse(sessionId);
    if (!query.success || !session.success) {
      return done(bare(404));
    }
    try {
      const found = await resolveCommunity(query.data.community);
      if (found === null) {
        return done(bare(404));
      }
      // The ledger's own copy, found by session id inside this community's scope. No provider call.
      const gift = await deps.checkout("app", (sql) =>
        deps.ports(sql).payments.readBySession(found.scope, session.data),
      );
      if (gift === null) {
        return done(bare(404));
      }
      const answer: GivingCheckoutReadResponse = {
        status: gift.status,
        amount_cents: gift.amountCents,
        campaign_title: gift.campaignTitle,
        frequency: gift.frequency,
      };
      return done(json(200, answer));
    } catch {
      return done(bare(500));
    }
  };

  return [
    {
      method: "POST",
      pattern: CHECKOUT_CREATE,
      surface: "tenant",
      billing: "exempt",
      handle: create,
    },
    {
      method: "GET",
      pattern: CHECKOUT_READ,
      surface: "tenant",
      billing: "exempt",
      handle: read,
    },
  ];
}
