import {
  removePushDevice,
  savePushDevice,
  type SavePushDeviceResult,
} from "@community-hub/communications";
import { withAppTransaction } from "@community-hub/db";
import type { RateLimitRule } from "@community-hub/forms";
import { findCommunityOrganisationId } from "@community-hub/tenancy";

import { PUBLIC_RATE_LIMIT_KEY_MIN_BYTES } from "../env.js";
import type { GateRoute } from "../gate.js";
import type { MemberHandlers } from "../member-routes.js";
import { MOBILE_ENTITLEMENT, type MobileHomePublicDeps } from "../mobile-home-public-routes.js";
import { limiterHash, resolvePublicTarget } from "../public-submit-kit.js";
import { bearer } from "../auth-routes.js";
import type { TurnstileVerifier } from "../turnstile.js";
import { REVIEW_APP_KEY } from "./auth-routes.js";
import { GUEST_CHECK_FAILED_MESSAGE } from "./guest-rsvp-routes.js";
import {
  compatRoutes,
  legacyError,
  legacyJson,
  notAvailable,
  readLegacyBody,
  serviceUnavailable,
  tooMany,
  type CompatDeps,
  type CompatSpec,
} from "./router.js";

// The app's notification switch for one community (spec 2026-12-24-push-and-inbox). No sign-in is
// needed. A yes saves the phone and a no deletes it. The phone's token is never logged and never
// sent back, and nothing here logs: the router writes the route pattern, status and request id.

export type NotificationDeps = {
  readonly home: Pick<
    MobileHomePublicDeps,
    "checkout" | "now" | "guardLog" | "tracer" | "config" | "limiter"
  >;
  readonly signedInPerson: MemberHandlers["signedInPerson"];
  /** Checks the token the check page handed the app. */
  readonly verifyTurnstile: TurnstileVerifier;
};

/** For each address and community. A whole parish may share the church's wifi. */
export const PHONE_NOTIFICATIONS_RATE_RULE: RateLimitRule = {
  name: "communications.phone_notifications",
  windowSeconds: 60,
  limit: 60,
};

export const PERSON_LIMIT_MESSAGE = "You have notifications on for too many phones.";
const CHECK_ANSWERS_MESSAGE = "Please check your answers.";

// Printable, with no spaces.
const TOKEN = /^[\x21-\x7e]{1,1024}$/;
const TURNSTILE_MAX = 2048;

function parseBody(body: Record<string, unknown> | undefined) {
  if (body === undefined) {
    return null;
  }
  const { token, platform, enabled } = body;
  const previous = body.previous_token ?? undefined;
  const check = body.turnstile_token ?? undefined;
  const isToken = (value: unknown): value is string =>
    typeof value === "string" && TOKEN.test(value);
  if (
    !isToken(token) ||
    (platform !== "ios" && platform !== "android") ||
    typeof enabled !== "boolean" ||
    (previous !== undefined && !isToken(previous)) ||
    (check !== undefined &&
      (typeof check !== "string" || check.length === 0 || check.length > TURNSTILE_MAX))
  ) {
    return null;
  }
  return {
    enabled,
    check: check as string | undefined,
    phone: {
      // The registry's own key: the sender matches on it.
      appKey: REVIEW_APP_KEY,
      platform,
      token,
      ...(previous === undefined ? {} : { previousToken: previous as string }),
    },
  };
}

export function notificationSpecs(deps: NotificationDeps): CompatSpec[] {
  const { home } = deps;
  const run: CompatSpec["run"] = async ({ request, community, address }) => {
    // 1: the shape, then the limit. Nothing is read for a body that is wrong.
    const body = parseBody(await readLegacyBody(request));
    if (body === null) {
      return legacyError(422, CHECK_ANSWERS_MESSAGE);
    }
    const key = home.config.limiterKey;
    if (
      key === undefined ||
      key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES ||
      address === undefined ||
      address.length === 0 ||
      address.length > 64
    ) {
      return serviceUnavailable();
    }
    const orgId = await home.checkout("platform", (sql) =>
      findCommunityOrganisationId(
        sql as Parameters<typeof findCommunityOrganisationId>[0],
        community.id,
      ),
    );
    if (orgId === null) {
      return notAvailable();
    }
    const scope = { orgId, communityId: community.id };
    const within = await home.checkout("app", (sql) =>
      home
        .limiter(sql)
        .hit(scope, PHONE_NOTIFICATIONS_RATE_RULE, limiterHash(key, community.id, address)),
    );
    if (!within) {
      return tooMany();
    }
    const inCommunity = <T>(work: Parameters<typeof withAppTransaction<T>>[2]) =>
      home.checkout("app", (sql) =>
        withAppTransaction(sql as Parameters<typeof withAppTransaction>[0], scope, work),
      ) as Promise<T>;
    const done = () => legacyJson(200, { success: true, enabled: body.enabled });

    // 2: a no, before anything about the community is asked, so nobody is stuck with them on.
    if (!body.enabled) {
      await inCommunity((tx) => removePushDevice(tx, scope, body.phone));
      return done();
    }

    // 3: a yes needs a community that is listed and not suspended.
    const target = await resolvePublicTarget(
      {
        checkout: home.checkout,
        now: home.now,
        ...(home.guardLog === undefined ? {} : { guardLog: home.guardLog }),
        ...(home.tracer === undefined ? {} : { tracer: home.tracer }),
      },
      {
        communityId: community.id,
        origin: undefined,
        entitlement: MOBILE_ENTITLEMENT,
        mode: "read",
        find: () => Promise.resolve(true),
      },
    );
    if (!target.ok) {
      return notAvailable();
    }

    // 4: who is signed in. A failed read throws, so it can't unlink the phone.
    const personId = await deps.signedInPerson({ scope, accessToken: bearer(request) });
    const save = (mayAdd: boolean): Promise<SavePushDeviceResult> =>
      inCommunity((tx) =>
        savePushDevice(tx, scope, { ...body.phone, personId, mayAdd, now: home.now() }),
      );

    // 5: save, and only for a phone that isn't saved yet ask for the check, with no transaction
    // open while Turnstile is asked.
    let saved = await save(personId !== null);
    if (saved === "check_required" && body.check !== undefined) {
      const checked = await deps.verifyTurnstile(body.check);
      if (checked === "unavailable") {
        return serviceUnavailable();
      }
      if (checked === "passed") {
        saved = await save(true);
      }
    }
    switch (saved) {
      case "saved":
        return done();
      case "check_required":
        return legacyJson(403, {
          success: false,
          code: "check_required",
          message: GUEST_CHECK_FAILED_MESSAGE,
        });
      case "person_limit":
        return legacyJson(409, {
          success: false,
          code: "person_limit",
          message: PERSON_LIMIT_MESSAGE,
        });
      default:
        return serviceUnavailable();
    }
  };
  return [
    {
      method: "POST",
      path: "/mobile-app/phone-notifications",
      // Two tokens of 1,024 and a check of 2,048.
      bodyMaxBytes: 8_192,
      run,
    },
  ];
}

export function compatNotificationRoutes(compat: CompatDeps, deps: NotificationDeps): GateRoute[] {
  return compatRoutes(compat, notificationSpecs(deps));
}
