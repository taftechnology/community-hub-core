import {
  givingCheckoutBody,
  givingCheckoutReadQuery,
  givingCheckoutSessionId,
  type GivingCheckoutReadResponse,
  type GivingCheckoutResponse,
} from "@community-hub/contracts/giving";
import type { CheckoutRefusalCode } from "@community-hub/giving";
import { getRequestContext } from "@community-hub/kernel";

import type { GateRoute } from "./gate.js";
import { readOrigin } from "./public-submit-kit.js";
import {
  resolveGivingCommunity,
  startGivingCheckout,
  type StartGivingCheckoutDeps,
  type StartGivingCheckoutResult,
} from "./giving-checkout.js";

export type { GivingCheckoutPorts } from "./giving-checkout.js";

export const CHECKOUT_CREATE = "/v1/public/giving/checkouts";
export const CHECKOUT_READ = "/v1/public/giving/checkouts/{session_id}";

export type GivingCheckoutDeps = StartGivingCheckoutDeps & {
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  /** `origin` of the site donors come back to, from the giving secret. Rejects when it cannot be read. */
  returnOrigin: () => Promise<string>;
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

const REFUSALS: Record<CheckoutRefusalCode, [number, string]> = {
  campaign_not_found: [404, "campaign_not_found"],
  campaign_closed: [409, "campaign_closed"],
  payments_not_ready: [409, "payments_not_ready"],
  amount_out_of_range: [400, "amount_out_of_range"],
  recurring_not_allowed: [400, "recurring_not_allowed"],
  splits_invalid: [400, "splits_invalid"],
};

function answerTo(result: StartGivingCheckoutResult): Response {
  switch (result.kind) {
    case "started": {
      const answer: GivingCheckoutResponse = { url: result.url };
      return json(201, answer);
    }
    case "turnstile_unavailable":
      return json(503, { error: "unavailable" });
    case "turnstile_failed":
      return json(403, { error: "turnstile_failed" });
    case "community_not_found":
      return bare(404);
    case "rate_limited":
      return json(429, { error: "rate_limited" }, { "retry-after": "60" });
    case "refused": {
      const [status, code] = REFUSALS[result.code];
      return json(status, { error: code });
    }
    case "recurring_not_available":
      return json(409, { error: "recurring_not_available" });
    case "payments_not_ready":
      return json(409, { error: "payments_not_ready" });
    case "provider_unavailable":
      return json(502, { error: "provider_unavailable" });
    case "unexpected":
      return bare(500);
  }
}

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
    const origin = readOrigin(request);
    if (origin.kind === "malformed") {
      return done(bare(404));
    }
    const result = await startGivingCheckout(deps, {
      turnstileToken: body.turnstile_token,
      communityId: body.community,
      origin: origin.kind === "present" ? origin.origin : undefined,
      campaign: body.campaign,
      amountCents: body.amount_cents,
      frequency: body.frequency,
      splits: body.splits,
      anonymous: body.anonymous,
      address: request.headers.get(CLIENT_IP_HEADER) ?? "unknown",
      returnUrls: async () => {
        const base = `${await deps.returnOrigin()}${body.return_path}`;
        return { successUrl: `${base}?session_id={CHECKOUT_SESSION_ID}`, cancelUrl: base };
      },
    });
    return done(answerTo(result));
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
      const found = await resolveGivingCommunity(deps, query.data.community);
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
