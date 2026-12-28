import { givingCheckoutSessionId } from "@community-hub/contracts/giving";
import {
  publicMembershipJoinBody,
  publicMembershipQuery,
  type PublicMembershipJoinReadResponse,
  type PublicMembershipPlansResponse,
} from "@community-hub/contracts/memberships";
import type { AppTransaction } from "@community-hub/db";
import { isAllowedOriginIn } from "@community-hub/forms";
import { readMembershipPaymentBySessionIn } from "@community-hub/giving";
import { getRequestContext } from "@community-hub/kernel";
import { MembershipError, publishedPlansIn, requestPlanNameIn } from "@community-hub/membership";

import type { Checkout } from "./checkout.js";
import {
  PUBLIC_MEMBERSHIPS_JOIN,
  PUBLIC_MEMBERSHIPS_JOIN_READ,
  PUBLIC_MEMBERSHIPS_PLANS,
  type GateRoute,
} from "./gate.js";
import {
  joinParish,
  judgeJoinDetails,
  MEMBERSHIP_LIMITS,
  type JoinDeps,
  type JoinResult,
} from "./membership-join.js";
import { PUBLIC_RATE_LIMIT_KEY_MIN_BYTES } from "./env.js";
import {
  bare,
  checkConfig,
  CLIENT_IP_HEADER,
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
  unavailable,
  type PublicConfig,
  type PublicScope,
  type TargetTracer,
} from "./public-submit-kit.js";
import type { TurnstileVerifier } from "./turnstile.js";

const MEMBERSHIP_ENTITLEMENT = "module.membership" as const;

export type MembershipsPublicDeps = JoinDeps & {
  readonly apiHostname: string;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
  readonly tracer?: TargetTracer;
  readonly config: PublicConfig;
  readonly verifyTurnstile: TurnstileVerifier;
};

function invalidFields(fields: readonly string[], origin: string): Response {
  return jsonAnswer(422, { error: "invalid_answers", fields: [...fields] }, publicCors(origin));
}

function answerTo(result: JoinResult, origin: string): Response {
  const cors = publicCors(origin);
  switch (result.kind) {
    case "pay":
      return jsonAnswer(201, { url: result.url }, cors);
    case "saved":
      return jsonAnswer(201, { saved: true }, cors);
    case "recurring_not_available":
    case "payments_not_ready":
      return jsonAnswer(409, { error: result.kind }, cors);
    case "provider_unavailable":
      return jsonAnswer(502, { error: result.kind }, cors);
  }
}

/**
 * Joining a parish on its website: the published plans, the join, and the return page's read. They
 * share the public form's target steps and limiter. Only Stripe's signed event makes a member.
 */
export function membershipsPublicRoutes(deps: MembershipsPublicDeps): GateRoute[] {
  const targetDeps = {
    checkout: deps.checkout as Checkout<unknown>,
    now: deps.now,
    guardLog: deps.guardLog,
    ...(deps.tracer === undefined ? {} : { tracer: deps.tracer }),
  };

  function finish(pattern: string, response: Response): Response {
    // The pattern, never the path or the query: a community id and a session id stay out of logs.
    deps.log("request", {
      path: pattern,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  const within = (
    scope: PublicScope,
    rule: (typeof MEMBERSHIP_LIMITS)[keyof typeof MEMBERSHIP_LIMITS],
    hash: Uint8Array,
  ) => deps.checkout("app", (sql) => deps.limiter(sql).hit(scope, rule, hash));

  /**
   * A read for the parish's website, with the access rules of the public campaign list: a read-only
   * community still answers, a suspended one does not. A browser names its page's origin, which
   * must be one of the parish's websites.
   */
  async function read<T>(
    request: Request,
    communityId: string,
    work: (tx: AppTransaction, scope: PublicScope) => Promise<T | null>,
  ): Promise<Response> {
    const key = deps.config.limiterKey;
    const address = request.headers.get(CLIENT_IP_HEADER)?.trim();
    if (
      key === undefined ||
      key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES ||
      address === undefined ||
      address.length === 0 ||
      address.length > 64
    ) {
      return unavailable();
    }
    const header = readOrigin(request);
    if (header.kind === "malformed") {
      return notFound();
    }
    const origin = header.kind === "present" ? header.origin : undefined;
    try {
      const target = await resolvePublicTarget<T>(targetDeps, {
        communityId,
        origin: undefined,
        entitlement: MEMBERSHIP_ENTITLEMENT,
        mode: "read",
        find: async (tx, scope) =>
          origin !== undefined && !(await isAllowedOriginIn(tx, origin)) ? null : work(tx, scope),
      });
      if (
        target.scope !== null &&
        !(await within(
          target.scope,
          MEMBERSHIP_LIMITS.read,
          limiterHash(key, communityId, address),
        ))
      ) {
        return rateLimited();
      }
      return target.ok ? jsonAnswer(200, target.target, publicCors(origin)) : notFound();
    } catch {
      return bare(500);
    }
  }

  const plans: GateRoute["handle"] = async (request) => {
    const done = (response: Response) => finish(PUBLIC_MEMBERSHIPS_PLANS, response);
    if (!onApiHostname(request, deps.apiHostname)) {
      return done(bare(404));
    }
    const query = publicMembershipQuery.safeParse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    if (!query.success) {
      return done(bare(400));
    }
    return done(
      await read<PublicMembershipPlansResponse>(request, query.data.community, async (tx) => ({
        plans: (await publishedPlansIn(tx)).map((plan) => ({
          id: plan.id,
          name: plan.name,
          type: plan.type,
          priceCents: plan.priceCents,
          termStartMonth: plan.termStartMonth,
          partYearPrice: plan.partYearPrice,
          description: plan.description,
          features: [...plan.features],
        })),
      })),
    );
  };

  const joinRead: GateRoute["handle"] = async (request) => {
    const done = (response: Response) => finish(PUBLIC_MEMBERSHIPS_JOIN_READ, response);
    if (!onApiHostname(request, deps.apiHostname)) {
      return done(bare(404));
    }
    const url = new URL(request.url);
    let decoded = "";
    try {
      decoded = decodeURIComponent(url.pathname.slice(PUBLIC_MEMBERSHIPS_JOIN.length + 1));
    } catch {
      return done(notFound());
    }
    const query = publicMembershipQuery.safeParse(Object.fromEntries(url.searchParams));
    const session = givingCheckoutSessionId.safeParse(decoded);
    if (!query.success || !session.success) {
      return done(notFound());
    }
    return done(
      await read<PublicMembershipJoinReadResponse>(
        request,
        query.data.community,
        async (tx, scope) => {
          // The ledger's own copy, found by session id inside this community. No provider call.
          const payment = await readMembershipPaymentBySessionIn(tx, scope, session.data);
          if (payment === null) {
            return null;
          }
          const planName = await requestPlanNameIn(tx, payment.requestId);
          return planName === null
            ? null
            : { status: payment.status, amountCents: payment.amountCents, planName };
        },
      ),
    );
  };

  const join: GateRoute["handle"] = async (request) => {
    const done = (response: Response) => finish(PUBLIC_MEMBERSHIPS_JOIN, response);
    // The public form's submit, in its order: hostname, media type, body.
    if (!onApiHostname(request, deps.apiHostname)) {
      return done(bare(404));
    }
    if (!isJsonRequest(request)) {
      return done(bare(415));
    }
    const raw = await readJsonBody(request);
    if (!raw.ok) {
      return done(bare(400));
    }
    const parsed = publicMembershipJoinBody.safeParse(raw.value);
    if (!parsed.success) {
      return done(bare(400));
    }
    const body = parsed.data;
    const config = checkConfig(deps.config, request);
    if (!config.ok) {
      return done(config.response);
    }
    const header = readOrigin(request);
    if (header.kind === "malformed") {
      return done(notFound());
    }
    const origin = header.kind === "present" ? header.origin : undefined;
    try {
      const refusal = turnstileRefusal(await deps.verifyTurnstile(body.turnstile_token));
      if (refusal !== null) {
        return done(refusal);
      }
      const target = await resolvePublicTarget<true>(targetDeps, {
        communityId: body.community,
        origin,
        entitlement: MEMBERSHIP_ENTITLEMENT,
        find: async (tx) =>
          (await publishedPlansIn(tx)).some((plan) => plan.id === body.plan_id.toLowerCase())
            ? true
            : null,
      });
      if (
        target.scope !== null &&
        !(await within(
          target.scope,
          MEMBERSHIP_LIMITS.join,
          limiterHash(config.key, body.community, config.address),
        ))
      ) {
        return done(rateLimited());
      }
      // The app has no such form, so a request without an Origin is refused like an unlisted one.
      if (!target.ok || origin === undefined) {
        return done(notFound());
      }
      const judged = judgeJoinDetails(body);
      if (!judged.ok) {
        return done(invalidFields(judged.fields, origin));
      }
      try {
        const result = await joinParish(deps, target.scope, {
          planId: body.plan_id.toLowerCase(),
          startsOn: body.starts_on,
          details: judged.details,
          returnPath: body.return_path,
        });
        return done(answerTo(result, origin));
      } catch (error) {
        if (!(error instanceof MembershipError)) {
          throw error;
        }
        if (error.code === "invalid_input") {
          return done(invalidFields(["starts_on"], origin));
        }
        // The plan was unpublished or deleted since it was found.
        return done(
          error.code === "plan_unavailable" || error.code === "not_found" ? notFound() : bare(500),
        );
      }
    } catch {
      return done(bare(500));
    }
  };

  const route = { surface: "tenant", billing: "exempt" } as const;
  return [
    { ...route, method: "GET", pattern: PUBLIC_MEMBERSHIPS_PLANS, handle: plans },
    {
      ...route,
      method: "POST",
      pattern: PUBLIC_MEMBERSHIPS_JOIN,
      largeBody: "forms",
      handle: join,
    },
    { ...route, method: "GET", pattern: PUBLIC_MEMBERSHIPS_JOIN_READ, handle: joinRead },
  ];
}
