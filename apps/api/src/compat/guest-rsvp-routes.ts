import { randomBytes } from "node:crypto";

import {
  APP_GUEST_RSVP_FIELD_NAMES,
  appGuestRsvpRequest,
  type AppGuestRsvpFieldName,
  type AppGuestRsvpStatus,
} from "@community-hub/contracts/events-public";
import { readOpenEventIn, type OpenEvent } from "@community-hub/engagement";
import { DEFAULT_TIME_ZONE, FormsError, type RateLimitRule } from "@community-hub/forms";

import { checkEntitlement } from "../entitlement-guard.js";
import { PUBLIC_RATE_LIMIT_KEY_MIN_BYTES } from "../env.js";
import {
  EVENTS_PUBLIC_ENTITLEMENT,
  EVENTS_PUBLIC_FORMS_ENTITLEMENT,
  RSVP_RATE_RULE,
  errorClassOf,
  invalidFieldsOf,
  type PublicRsvpInput,
  type PublicRsvpOutcome,
} from "../events-public-routes.js";
import { DIRECTORY_ENTITLEMENT } from "../forms-contact-port.js";
import type { GateRoute } from "../gate.js";
import { KmsUnavailable } from "../kms/aws-kms-adapter.js";
import { servePublicRead, type MobileHomePublicDeps } from "../mobile-home-public-routes.js";
import { entitledIn, limiterHash, resolvePublicTarget } from "../public-submit-kit.js";
import type { TurnstileVerifier } from "../turnstile.js";
import { guestCheckHeaders, guestCheckPage } from "./guest-check-page.js";
import { readRefusal } from "./home-routes.js";
import { FULL_MESSAGE, NOT_FOUND_MESSAGE, RSVP_DONE_MESSAGE } from "./rsvp-routes.js";
import {
  compatRoutes,
  legacyError,
  legacyJson,
  serviceUnavailable,
  tooMany,
  type CompatDeps,
  type CompatSpec,
} from "./router.js";

// The guest RSVP in the app (spec 2026-12-22-mobile-guest-rsvp): the check page the app opens in a
// web view, and the guest RSVP itself. The community comes from the host only (ADR 0041). Nothing
// personal is in a path, a query or a log line: a request line holds the route pattern, the status
// and the request id (the router writes it).

export type GuestRsvpDeps = {
  /** For `servePublicRead`: the community's listing and the app's read limit. */
  readonly home: Pick<
    MobileHomePublicDeps,
    "checkout" | "now" | "guardLog" | "tracer" | "config" | "limiter"
  >;
  /** Turnstile's site key, a public value. Without it the page and the route answer 503. */
  readonly siteKey: string | undefined;
  /** Checks the token the check page handed the app. */
  readonly verifyTurnstile: TurnstileVerifier;
  /** The shared RSVP write (the website's own), called with the source `app_guest`. */
  readonly writer: (input: PublicRsvpInput) => Promise<PublicRsvpOutcome>;
  /** Failures only, with a class name: never a name, address, token or id. */
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
};

export const CHECK_ANSWERS_MESSAGE = "Please check your answers.";
export const GUEST_CHECK_FAILED_MESSAGE = "Please complete the check and try again.";

/** Six a minute per address and community, on top of the website's ten (shared with it). */
export const APP_GUEST_RSVP_RATE_RULE: RateLimitRule = {
  name: "engagement.app_guest_rsvp",
  windowSeconds: 60,
  limit: 6,
};

/** The app's labels, as the RSVP rows hold them. Only these four are accepted. */
const STATUS_OF: Record<AppGuestRsvpStatus, PublicRsvpInput["status"]> = {
  Attending: "attending",
  Maybe: "maybe",
  Pending: "pending",
  Declined: "declined",
};

const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A fresh nonce on every request: 128 random bits, as base64. */
function freshNonce(): string {
  return randomBytes(16).toString("base64");
}

/** 422 with the names of the fields that failed, in the contract's order, and a fixed sentence each. */
function checkAnswers(fields: readonly AppGuestRsvpFieldName[]): Response {
  return legacyJson(422, {
    message: CHECK_ANSWERS_MESSAGE,
    errors: Object.fromEntries(fields.map((field) => [field, [CHECK_ANSWERS_MESSAGE]])),
  });
}

function failedFields(
  issues: readonly { readonly path: readonly PropertyKey[] }[],
): AppGuestRsvpFieldName[] {
  const failed = new Set<PropertyKey | undefined>(issues.map((issue) => issue.path[0]));
  return APP_GUEST_RSVP_FIELD_NAMES.filter((name) => failed.has(name));
}

export function guestCheckSpecs(deps: GuestRsvpDeps): CompatSpec[] {
  const check: CompatSpec["run"] = async ({ community, address }) => {
    const siteKey = deps.siteKey;
    if (siteKey === undefined || siteKey.length === 0) {
      return serviceUnavailable();
    }
    // The community's listing and the app's read limit, and nothing else is read.
    const result = await servePublicRead<Record<string, never>>(deps.home, {
      communityId: community.id,
      address,
      work: () => Promise.resolve({}),
    });
    if (result.kind !== "ok") {
      return readRefusal(result);
    }
    const nonce = freshNonce();
    let html: string;
    try {
      html = guestCheckPage(siteKey, nonce);
    } catch {
      // A site key outside the allowed shape is a setting that is wrong: the feature is off.
      return serviceUnavailable();
    }
    return new Response(html, { status: 200, headers: guestCheckHeaders(nonce) });
  };
  return [{ method: "GET", path: "/mobile-app/guest-check", run: check }];
}

/** Reads and checks the body: the media type, the JSON, then the contract. Never echoes a value. */
async function readBody(request: Request) {
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!/^application\/json\s*(;|$)/.test(type)) {
    return { ok: false as const, response: checkAnswers([]) };
  }
  let value: unknown;
  try {
    value = JSON.parse(await request.text());
  } catch {
    return { ok: false as const, response: checkAnswers([]) };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false as const, response: checkAnswers([]) };
  }
  const parsed = appGuestRsvpRequest.safeParse(value);
  return parsed.success
    ? { ok: true as const, body: parsed.data }
    : { ok: false as const, response: checkAnswers(failedFields(parsed.error.issues)) };
}

export function guestRsvpSpecs(deps: GuestRsvpDeps): CompatSpec[] {
  const submit: CompatSpec["run"] = async ({ request, community, address, params }) => {
    // 1: the body. Nothing is called or read for one that is not a valid guest RSVP.
    const read = await readBody(request);
    if (!read.ok) {
      return read.response;
    }
    const body = read.body;
    // 2: the secrets and the client address, before anything is counted or called.
    const key = deps.home.config.limiterKey;
    const siteKey = deps.siteKey;
    if (
      key === undefined ||
      key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES ||
      address === undefined ||
      address.length === 0 ||
      address.length > 64 ||
      siteKey === undefined ||
      siteKey.length === 0
    ) {
      return serviceUnavailable();
    }
    // 3: Turnstile. Nothing is read from the database for a caller who has not solved it.
    const checked = await deps.verifyTurnstile(body.turnstile_token);
    if (checked === "failed") {
      return legacyError(403, GUEST_CHECK_FAILED_MESSAGE);
    }
    if (checked !== "passed") {
      return serviceUnavailable();
    }
    // 4: the community's listing and the app's read limit (the 404 for an unknown, suspended or
    // unlisted community).
    const listing = await servePublicRead<Record<string, never>>(deps.home, {
      communityId: community.id,
      address,
      work: () => Promise.resolve({}),
    });
    if (listing.kind !== "ok") {
      return readRefusal(listing);
    }
    // 5: the target, with the same steps whatever is wrong. A write, so billing read-only refuses it.
    const eventId = UUID.test(params["id"] ?? "") ? (params["id"] ?? NIL_UUID) : NIL_UUID;
    const at = deps.home.now();
    const target = await resolvePublicTarget<OpenEvent>(
      {
        checkout: deps.home.checkout,
        now: () => at,
        ...(deps.home.guardLog === undefined ? {} : { guardLog: deps.home.guardLog }),
        ...(deps.home.tracer === undefined ? {} : { tracer: deps.home.tracer }),
      },
      {
        communityId: community.id,
        origin: undefined,
        entitlement: EVENTS_PUBLIC_ENTITLEMENT,
        mode: "write",
        find: async (tx, scope) => {
          const forms = await entitledIn(
            tx,
            scope,
            EVENTS_PUBLIC_FORMS_ENTITLEMENT,
            at,
            deps.home.guardLog,
          );
          const event = await readOpenEventIn(tx, scope, {
            eventId,
            now: at,
            timeZone: DEFAULT_TIME_ZONE,
            forUpdate: false,
          });
          return forms ? event : null;
        },
      },
    );
    // 6: the limits, both counted whenever a community was found, whatever else was wrong.
    if (target.scope !== null) {
      const scope = target.scope;
      const hash = limiterHash(key, community.id, address);
      const within = await deps.home.checkout("app", async (sql) => {
        const limiter = deps.home.limiter(sql);
        const website = await limiter.hit(scope, RSVP_RATE_RULE, hash);
        const app = await limiter.hit(scope, APP_GUEST_RSVP_RATE_RULE, hash);
        return website && app;
      });
      if (!within) {
        return tooMany();
      }
    }
    // 7: the uniform 404.
    if (!target.ok) {
      return legacyError(404, NOT_FOUND_MESSAGE);
    }
    // 8: the write. A bearer token, if the app sent one, was never read.
    try {
      const directory = await checkEntitlement(
        {
          checkout: deps.home.checkout,
          now: () => at,
          ...(deps.home.guardLog === undefined ? {} : { guardLog: deps.home.guardLog }),
        },
        target.scope,
        DIRECTORY_ENTITLEMENT,
      );
      const outcome = await deps.writer({
        scope: target.scope,
        eventId,
        name: body.name,
        email: body.email,
        phone: body.phone,
        status: STATUS_OF[body.status],
        under18: body.under_18,
        source: "app_guest",
        at,
        directory,
      });
      switch (outcome.kind) {
        case "not_found":
          return legacyError(404, NOT_FOUND_MESSAGE);
        case "full":
          return legacyError(422, FULL_MESSAGE);
        case "ceiling":
          return serviceUnavailable();
        default:
          // One constant body: a new RSVP, a repeat, a child's enquiry and a visitor with no link.
          return legacyJson(200, { success: true, message: RSVP_DONE_MESSAGE });
      }
    } catch (error) {
      if (error instanceof FormsError && error.code === "invalid_answers") {
        const named = new Set<string>(invalidFieldsOf(error));
        return checkAnswers(APP_GUEST_RSVP_FIELD_NAMES.filter((name) => named.has(name)));
      }
      if (
        !(error instanceof KmsUnavailable) &&
        !(error instanceof FormsError && error.code === "unavailable")
      ) {
        deps.log("engagement.app_guest_rsvp.failed", { errorClass: errorClassOf(error) });
      }
      return serviceUnavailable();
    }
  };
  return [
    {
      method: "POST",
      path: "/mobile-app/events/{id}/guest-rsvp",
      bodyMaxBytes: 8_192,
      run: submit,
    },
  ];
}

export function compatGuestRsvpRoutes(compat: CompatDeps, deps: GuestRsvpDeps): GateRoute[] {
  return compatRoutes(compat, [...guestCheckSpecs(deps), ...guestRsvpSpecs(deps)]);
}
