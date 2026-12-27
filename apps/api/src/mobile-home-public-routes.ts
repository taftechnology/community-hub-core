import {
  mobileHomeQuery,
  mobileScreenQuery,
  type MobileHomePublicResponse,
  type MobileScreenPublicResponse,
} from "@community-hub/contracts/mobile-home";
import { type FormScope, type FormsRateLimiter } from "@community-hub/forms";
import { getRequestContext } from "@community-hub/kernel";
import {
  readPublicHomeIn,
  readPublicScreenIn,
  type ProjectionNote,
} from "@community-hub/mobile-home";

import type { Checkout } from "./checkout.js";
import { PUBLIC_RATE_LIMIT_KEY_MIN_BYTES } from "./env.js";
import type { EntitlementGuardDeps } from "./entitlement-guard.js";
import type { GateRoute } from "./gate.js";
import { PUBLIC_APP_HOME, PUBLIC_APP_HOME_SCREEN } from "./gate.js";
import {
  CLIENT_IP_HEADER,
  bare,
  jsonAnswer,
  limiterHash,
  notFound,
  onApiHostname,
  rateLimited,
  resolvePublicTarget,
  unavailable,
  type PublicConfig,
  type TargetTracer,
} from "./public-submit-kit.js";

export const MOBILE_ENTITLEMENT = "mobile.listing" as const;

/** The most the app may read from one address and one community in a minute. */
export const MOBILE_HOME_READ_LIMIT = {
  name: "mobile_home.read",
  windowSeconds: 60,
  limit: 120,
} as const;

/** How long the app and any cache may keep an answer. A saved change shows within a minute. */
const CACHE_CONTROL = "public, max-age=60";

export type MobileHomePublicDeps = {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  readonly apiHostname: string;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
  readonly guardLog?: EntitlementGuardDeps["guardLog"];
  /** Only the limiter key is read: a read needs no Turnstile. */
  readonly config: Pick<PublicConfig, "limiterKey">;
  /** The CDN base address of the public bucket, for the pictures' addresses. */
  readonly publicBaseUrl: string;
  /** Makes a due event's public copies (spec 2026-12-25-event-images). Absent without a files store. */
  readonly promoteEventPictures?: (
    scope: FormScope,
    options: { readonly timeZone: string },
  ) => Promise<number>;
  readonly limiter: (sql: unknown) => FormsRateLimiter;
  /** A stored tile or bar item that no longer parses: its class only, never a value. */
  readonly note?: (note: ProjectionNote) => void;
  readonly tracer?: TargetTracer;
};

export type PublicReadResult<T> =
  | { readonly kind: "ok"; readonly body: T }
  | { readonly kind: "not_found" }
  | { readonly kind: "rate_limited" }
  | { readonly kind: "unavailable" };

/**
 * The shared steps of every `mobile.listing` read, in read mode: the target, then the read limiter,
 * then the work inside the community's own transaction. An unknown, suspended or unentitled
 * community and a read that finds nothing are one `not_found`. The caller maps the result to the
 * answer it makes (A10c's bare answers, or the compatibility router's Laravel shapes).
 */
export async function servePublicRead<T>(
  deps: Pick<
    MobileHomePublicDeps,
    "checkout" | "now" | "guardLog" | "tracer" | "config" | "limiter"
  >,
  input: {
    readonly communityId: string;
    readonly address: string | undefined;
    readonly work: (
      tx: Parameters<typeof readPublicHomeIn>[0],
      scope: FormScope,
    ) => Promise<T | null>;
  },
): Promise<PublicReadResult<T>> {
  const targetDeps = {
    checkout: deps.checkout,
    now: deps.now,
    ...(deps.guardLog === undefined ? {} : { guardLog: deps.guardLog }),
    ...(deps.tracer === undefined ? {} : { tracer: deps.tracer }),
  };
  const key = deps.config.limiterKey;
  const address = input.address?.trim();
  if (
    key === undefined ||
    key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES ||
    address === undefined ||
    address.length === 0 ||
    address.length > 64
  ) {
    return { kind: "unavailable" };
  }
  try {
    const target = await resolvePublicTarget<T>(targetDeps, {
      communityId: input.communityId,
      origin: undefined,
      entitlement: MOBILE_ENTITLEMENT,
      mode: "read",
      find: (tx, scope) => input.work(tx, scope),
    });
    if (target.scope !== null) {
      const within = await deps.checkout("app", (sql) =>
        deps
          .limiter(sql)
          .hit(
            target.scope as FormScope,
            MOBILE_HOME_READ_LIMIT,
            limiterHash(key, input.communityId, address),
          ),
      );
      if (!within) {
        return { kind: "rate_limited" };
      }
    }
    return target.ok ? { kind: "ok", body: target.target } : { kind: "not_found" };
  } catch {
    // A failed read is never an empty home: the app keeps what it has and tries again.
    return { kind: "unavailable" };
  }
}

/**
 * The two reads the Parish Hub app makes: the home and one custom screen. Both are GET, need no
 * session, and answer for one community by its id. They share the target steps of the public form
 * routes in read mode: a community whose billing is read-only still serves its app, because
 * reading never changes data. An unknown, suspended or unentitled community, another hostname and
 * a screen that is not served all answer the same bare 404.
 */
export function mobileHomePublicRoutes(deps: MobileHomePublicDeps): GateRoute[] {
  function finish(pattern: string, response: Response): Response {
    // The pattern, never the path or the query: a community id and a screen key stay out of logs.
    deps.log("request", {
      path: pattern,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  /** The shared shape of both reads; `work` runs inside the community's own transaction. */
  async function serve<T>(
    request: Request,
    pattern: string,
    parse: (params: Record<string, string>) => { communityId: string } | null,
    work: (tx: Parameters<typeof readPublicHomeIn>[0], scope: FormScope) => Promise<T | null>,
  ): Promise<Response> {
    const done = (response: Response) => finish(pattern, response);
    if (!onApiHostname(request, deps.apiHostname)) {
      return done(bare(404));
    }
    const parsed = parse(Object.fromEntries(new URL(request.url).searchParams));
    if (parsed === null) {
      return done(bare(400));
    }
    // Fail closed: with no https base address a picture would be sent as a relative address.
    if (!deps.publicBaseUrl.startsWith("https://")) {
      return done(unavailable());
    }
    const result = await servePublicRead<T>(deps, {
      communityId: parsed.communityId,
      address: request.headers.get(CLIENT_IP_HEADER)?.trim(),
      work,
    });
    switch (result.kind) {
      case "ok":
        return done(jsonAnswer(200, result.body, { "cache-control": CACHE_CONTROL }));
      case "not_found":
        return done(notFound());
      case "rate_limited":
        return done(rateLimited());
      default:
        return done(unavailable());
    }
  }

  const home: GateRoute["handle"] = (request) =>
    serve<MobileHomePublicResponse>(
      request,
      PUBLIC_APP_HOME,
      (params) => {
        const query = mobileHomeQuery.safeParse(params);
        return query.success ? { communityId: query.data.community } : null;
      },
      (tx, scope) =>
        readPublicHomeIn(tx, scope, {
          publicBaseUrl: deps.publicBaseUrl,
          ...(deps.note === undefined ? {} : { note: deps.note }),
        }),
    );

  const screen: GateRoute["handle"] = (request) => {
    let screenKey = "";
    return serve<MobileScreenPublicResponse>(
      request,
      PUBLIC_APP_HOME_SCREEN,
      (params) => {
        const query = mobileScreenQuery.safeParse(params);
        if (!query.success) {
          return null;
        }
        screenKey = query.data.screen;
        return { communityId: query.data.community };
      },
      (tx, scope) =>
        readPublicScreenIn(
          tx,
          scope,
          screenKey,
          deps.note === undefined ? {} : { note: deps.note },
        ),
    );
  };

  return [
    { method: "GET", pattern: PUBLIC_APP_HOME, surface: "tenant", billing: "exempt", handle: home },
    {
      method: "GET",
      pattern: PUBLIC_APP_HOME_SCREEN,
      surface: "tenant",
      billing: "exempt",
      handle: screen,
    },
  ];
}
