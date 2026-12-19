import { memberStartBody } from "@community-hub/contracts/member";

import { bearer } from "../auth-routes.js";
import type { MemberHandlers } from "../member-routes.js";
import {
  compatRoutes,
  legacyError,
  legacyJson,
  readLegacyBody,
  refusalAnswer,
  type CompatDeps,
  type CompatSpec,
} from "./router.js";
import type { GateRoute } from "../gate.js";

// The legacy sign-in, register and delete calls (spec 2026-12-17-mobile-compat-router). Each one
// parses Laravel's body itself, calls A10d1's handler with the community from the host, and answers
// in Laravel's words. The rules (eligibility, limits, lockout, the block, delete's refusals) are the
// handler's and are not repeated here.

/** The registry key of the one app the router serves (ADR 0038); its review account is keyed by it. */
export const REVIEW_APP_KEY = "parish-hub-au";

export const SEND_OTP_MESSAGE = "If that email is registered, a verification code has been sent.";
export const INVALID_CODE_MESSAGE = "Invalid or expired verification code.";
export const DEACTIVATED_MESSAGE = "This account has been deactivated.";
export const STAFF_MESSAGE =
  "This is a parish staff account. Please ask your parish office to remove it.";
export const SOLE_GUARDIAN_MESSAGE =
  "You are the only guardian of a child in this parish. Please contact the parish office to delete your account.";
export const SESSION_EXPIRED_MESSAGE = "Session expired.";
export const DELETED_MESSAGE = "Your account has been deleted.";

/** Core holds a name up to 120 characters and a phone up to 30 (A10d1). */
const NAME_MAX = 120;
const PHONE_MAX = 30;

const PLACEHOLDER_COMMUNITY = "00000000-0000-4000-8000-000000000000";

/** The address as core holds it (trimmed, at most 254 characters, well formed), or nothing. */
function cleanEmail(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const parsed = memberStartBody.safeParse({ community: PLACEHOLDER_COMMUNITY, email: value });
  return parsed.success ? parsed.data.email : null;
}

/** Laravel's words for a missing or bad email. */
function emailProblem(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") {
    return "The email field is required.";
  }
  return cleanEmail(value) === null ? "The email field must be a valid email address." : null;
}

export function authSpecs(handlers: MemberHandlers): CompatSpec[] {
  const sendOtp: CompatSpec["run"] = async ({ request, community, address }) => {
    const body = await readLegacyBody(request);
    const problem = emailProblem(body?.email);
    if (body === undefined || problem !== null) {
      return legacyError(422, problem ?? "The email field is required.");
    }
    const result = await handlers.start({
      communityId: community.id,
      email: cleanEmail(body.email) ?? "",
      address,
      reviewAppKey: REVIEW_APP_KEY,
    });
    return result.kind === "started"
      ? legacyJson(200, { success: true, message: SEND_OTP_MESSAGE })
      : refusalAnswer(result.kind);
  };

  const verifyOtp: CompatSpec["run"] = async ({ request, community, address }) => {
    const body = await readLegacyBody(request);
    const problem = emailProblem(body?.email);
    if (body === undefined || problem !== null) {
      return legacyError(422, problem ?? "The email field is required.");
    }
    const code = body.code;
    if (typeof code !== "string" || code === "") {
      return legacyError(422, "The code field is required.");
    }
    if (code.length !== 6) {
      return legacyError(422, "The code field must be 6 characters.");
    }
    if (!/^\d{6}$/.test(code)) {
      // Six characters that are not digits cannot be a code. It never counts as a try.
      return legacyError(422, INVALID_CODE_MESSAGE);
    }
    const result = await handlers.verify({
      communityId: community.id,
      email: cleanEmail(body.email) ?? "",
      code,
      address,
    });
    switch (result.kind) {
      case "signed_in":
        return legacyJson(200, {
          success: true,
          message: "Login successful",
          token: result.token,
          user: { ...result.user, avatar: null },
        });
      // A wrong, used or locked-out code is one answer: core does not say which.
      case "code_invalid":
        return legacyError(422, INVALID_CODE_MESSAGE);
      case "blocked":
        return legacyError(403, DEACTIVATED_MESSAGE);
      default:
        return refusalAnswer(result.kind);
    }
  };

  const register: CompatSpec["run"] = async ({ request, community, address }) => {
    const body = await readLegacyBody(request);
    const errors: Record<string, string[]> = {};
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (name === "") {
      errors.name = ["The name field is required."];
    } else if (name.length > NAME_MAX) {
      errors.name = [`The name field must not be greater than ${NAME_MAX} characters.`];
    }
    const emailMessage = emailProblem(body?.email);
    if (emailMessage !== null) {
      errors.email = [emailMessage];
    }
    if (body === undefined || Object.keys(errors).length > 0) {
      const first = Object.values(errors)[0]?.[0] ?? "The name field is required.";
      return legacyJson(422, { message: first, errors });
    }
    // `community_slug` is never read: the host decides the community. A phone core cannot hold is
    // dropped, so the contact is still made without it.
    const rawPhone = typeof body.phone === "string" ? body.phone.trim() : "";
    const phone = rawPhone === "" || rawPhone.length > PHONE_MAX ? undefined : rawPhone;
    const result = await handlers.register({
      communityId: community.id,
      name,
      email: cleanEmail(body.email) ?? "",
      phone,
      address,
    });
    return result.kind === "registered"
      ? legacyJson(200, { status: "success", message: "Registration successful." })
      : refusalAnswer(result.kind);
  };

  const remove: CompatSpec["run"] = async ({ request, community, address }) => {
    const result = await handlers.remove({
      communityId: community.id,
      accessToken: bearer(request),
      address,
      reviewAppKey: REVIEW_APP_KEY,
    });
    switch (result.kind) {
      case "deleted":
        return legacyJson(200, { success: true, message: DELETED_MESSAGE });
      case "unauthenticated":
        return legacyError(401, SESSION_EXPIRED_MESSAGE);
      case "staff_account":
        return legacyError(403, STAFF_MESSAGE);
      case "sole_guardian":
        return legacyError(409, SOLE_GUARDIAN_MESSAGE);
      default:
        return refusalAnswer(result.kind);
    }
  };

  return [
    { method: "POST", path: "/mobile/auth/send-otp", run: sendOtp },
    { method: "POST", path: "/mobile/auth/verify-otp", run: verifyOtp },
    { method: "POST", path: "/mobile-app/register", run: register },
    { method: "DELETE", path: "/mobile/account", run: remove },
  ];
}

export function compatAuthRoutes(deps: CompatDeps, handlers: MemberHandlers): GateRoute[] {
  return compatRoutes(deps, authSpecs(handlers));
}
