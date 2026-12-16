import {
  PUBLIC_RSVP_FIELD_NAMES,
  publicEventRsvpRequest,
} from "@community-hub/contracts/events-public";
import { readOpenEventIn, type OpenEvent } from "@community-hub/engagement";
import {
  DEFAULT_TIME_ZONE,
  FormsError,
  type FormsRateLimiter,
  type RateLimitRule,
} from "@community-hub/forms";
import { getRequestContext } from "@community-hub/kernel";

import type { Checkout } from "./checkout.js";
import type { EntitlementGuardDeps } from "./entitlement-guard.js";
import type { GateRoute } from "./gate.js";
import { PUBLIC_EVENT_RSVP } from "./gate.js";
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
  unavailable,
  type PublicConfig,
  type TargetTracer,
} from "./public-submit-kit.js";
import type { TurnstileVerifier } from "./turnstile.js";

export const EVENTS_PUBLIC_ENTITLEMENT = "module.engagement" as const;
/** The route also needs Forms: the enquiry and the website addresses live there. */
export const EVENTS_PUBLIC_FORMS_ENTITLEMENT = "module.forms" as const;

/** Ten requests a minute per address and community, counted whenever a community was found. */
export const RSVP_RATE_RULE: RateLimitRule = {
  name: "engagement.rsvp",
  windowSeconds: 60,
  limit: 10,
};

export type EventsPublicPorts = {
  readonly limiter: FormsRateLimiter;
};

export type EventsPublicDeps = {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  readonly apiHostname: string;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
  readonly guardLog?: EntitlementGuardDeps["guardLog"];
  readonly config: PublicConfig;
  readonly verifyTurnstile: TurnstileVerifier;
  readonly ports: (sql: unknown) => EventsPublicPorts;
  readonly tracer?: TargetTracer;
};

/**
 * The names of the fields a body failed on, in the contract's order. Only names the contract knows
 * are ever returned: what a caller typed, as a key or as a value, is never echoed.
 */
function failedFields(issues: readonly { readonly path: readonly PropertyKey[] }[]): string[] {
  const failed = new Set<PropertyKey>();
  for (const issue of issues) {
    const first = issue.path[0];
    if (first !== undefined) {
      failed.add(first);
    }
  }
  return PUBLIC_RSVP_FIELD_NAMES.filter((name) => failed.has(name));
}

export function eventsPublicRoutes(deps: EventsPublicDeps): GateRoute[] {
  /** One clock read per request: the whole target step, `find` included, judges one instant. */
  const targetDepsAt = (at: Date) => ({
    checkout: deps.checkout,
    now: () => at,
    ...(deps.guardLog === undefined ? {} : { guardLog: deps.guardLog }),
    ...(deps.tracer === undefined ? {} : { tracer: deps.tracer }),
  });

  function finish(response: Response): Response {
    // The pattern, never the path or the body: no id, name, address or token reaches a log.
    deps.log("request", {
      path: PUBLIC_EVENT_RSVP,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  const submit: GateRoute["handle"] = async (request) => {
    const done = finish;
    // 1 to 3: hostname, media type, body.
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
    const parsed = publicEventRsvpRequest.safeParse(raw.value);
    if (!parsed.success) {
      return done(jsonAnswer(400, { error: "invalid", fields: failedFields(parsed.error.issues) }));
    }
    const body = parsed.data;
    // 4: the secrets and the client address, before anything is counted or called.
    const config = checkConfig(deps.config, request);
    if (!config.ok) {
      return done(config.response);
    }
    // 5: the origin's syntax.
    const origin = readOrigin(request);
    if (origin.kind === "malformed") {
      return done(notFound());
    }
    const originValue = origin.kind === "present" ? origin.origin : undefined;
    try {
      // 6: Turnstile. Nothing is read from the database for a caller who has not solved it.
      const refusal = turnstileRefusal(await deps.verifyTurnstile(body.turnstile_token));
      if (refusal !== null) {
        return done(refusal);
      }
      // 7: the target, with the same steps whatever is wrong. `module.forms` is checked inside the
      // target read, and the event is read even when it is missing, so a community without Forms
      // does the same work as an unknown event.
      const at = deps.now();
      const target = await resolvePublicTarget<OpenEvent>(targetDepsAt(at), {
        communityId: body.community,
        origin: originValue,
        entitlement: EVENTS_PUBLIC_ENTITLEMENT,
        find: async (tx, scope) => {
          const forms = await entitledIn(
            tx,
            scope,
            EVENTS_PUBLIC_FORMS_ENTITLEMENT,
            at,
            deps.guardLog,
          );
          const event = await readOpenEventIn(tx, scope, {
            eventId: body.event,
            now: at,
            timeZone: DEFAULT_TIME_ZONE,
            forUpdate: false,
          });
          return forms ? event : null;
        },
      });
      // 8: the limiter, only when a community was found, whatever else was wrong.
      if (target.scope !== null) {
        const scope = target.scope;
        const within = await deps.checkout("app", (sql) =>
          deps
            .ports(sql)
            .limiter.hit(
              scope,
              RSVP_RATE_RULE,
              limiterHash(config.key, body.community, config.address),
            ),
        );
        if (!within) {
          return done(rateLimited());
        }
      }
      // 9: the uniform 404.
      if (!target.ok) {
        return done(notFound());
      }
      // 10: the write. It is not built yet (Task 6): every check passed, and the answer is the
      // fixed 503 body, so a test can tell "all checks passed" from a refusal.
      return done(jsonAnswer(503, { error: "unavailable" }, publicCors(originValue)));
    } catch (error) {
      if (error instanceof FormsError && error.code === "unavailable") {
        return done(unavailable());
      }
      return done(bare(500));
    }
  };

  return [
    {
      method: "POST",
      pattern: PUBLIC_EVENT_RSVP,
      surface: "tenant",
      billing: "exempt",
      handle: submit,
    },
  ];
}
