import { base64url, bearer } from "../auth-routes.js";
import type { GateRoute } from "../gate.js";
import type { MemberHandlers, MemberStepRefusal } from "../member-routes.js";
import {
  compatRoutes,
  legacyError,
  legacyJson,
  readLegacyBody,
  refusalAnswer,
  type CompatDeps,
  type CompatSpec,
} from "./router.js";

// The app's second step (ADR 0045, spec 2026-12-22-my-children-in-the-app): a parishioner's passkey
// opens this session for 5 minutes. Each call reads the bearer token and the body and calls the
// member handler with the community from the host. The rules are the handler's and the identity
// module's, and are not repeated here. Every answer carries `no-store`.

/** A set-up or confirm answer can be larger than the 4 KiB default. */
export const PASSKEY_BODY_MAX_BYTES = 16_384;

export const SECOND_STEP_ANSWERS = {
  sign_in_again: {
    status: 403,
    message: "Please sign in again with a new email code, then set up your passkey.",
  },
  second_step_required: { status: 403, message: "Confirm with your passkey to continue." },
  not_set_up: { status: 409, message: "No passkey is set up for this account yet." },
  too_many_passkeys: {
    status: 409,
    message: "You have too many passkeys. Please contact your parish to reset them.",
  },
  not_confirmed: { status: 422, message: "We could not confirm your passkey. Please try again." },
} as const;

/** A refusal the app reads by its code. One answer for each code, whoever asks. */
export function secondStepRefusal(code: keyof typeof SECOND_STEP_ANSWERS): Response {
  const { status, message } = SECOND_STEP_ANSWERS[code];
  return legacyJson(status, { success: false, code, message });
}

/** The refusals every second-step and my-children call shares, in the family calls' words. */
export function stepCallerRefusal(kind: MemberStepRefusal["kind"]): Response {
  if (kind === "unauthenticated") {
    return legacyJson(401, { message: "Unauthenticated." });
  }
  return kind === "unauthorized" ? legacyError(401, "Unauthorized") : refusalAnswer(kind);
}

function answer(data: unknown): Response {
  return legacyJson(200, { success: true, data });
}

const opened = (openUntil: Date): Response => answer({ open_until: openUntil.toISOString() });

export function secondStepSpecs(handlers: MemberHandlers): CompatSpec[] {
  const state: CompatSpec["run"] = async ({ request, community, address }) => {
    const result = await handlers.secondStepState({
      communityId: community.id,
      accessToken: bearer(request),
      address,
    });
    if (result.kind !== "state") {
      return stepCallerRefusal(result.kind);
    }
    return answer({
      set_up: result.setUp,
      open_until: result.openUntil?.toISOString() ?? null,
      can_set_up: result.canSetUp,
    });
  };

  const setUpOptions: CompatSpec["run"] = async ({ request, community, address }) => {
    const result = await handlers.secondStepSetUpOptions({
      communityId: community.id,
      accessToken: bearer(request),
      address,
    });
    switch (result.kind) {
      case "options": {
        const { options } = result;
        return answer({
          challenge: base64url(options.challenge),
          rp: { id: options.rp.id, name: "Community Hub" },
          user: {
            id: base64url(options.user.id),
            name: options.user.name,
            displayName: options.user.displayName,
          },
          pubKeyCredParams: options.pubKeyCredParams,
          attestation: options.attestation,
          authenticatorSelection: options.authenticatorSelection,
          excludeCredentials: (options.excludeCredentials ?? []).map((held) => ({
            type: held.type,
            id: base64url(held.id),
          })),
        });
      }
      case "sign_in_again":
      case "second_step_required":
      case "too_many_passkeys":
        return secondStepRefusal(result.kind);
      default:
        return stepCallerRefusal(result.kind);
    }
  };

  const setUp: CompatSpec["run"] = async ({ request, community, address }) => {
    const body = await readLegacyBody(request);
    const result = await handlers.secondStepSetUp({
      communityId: community.id,
      accessToken: bearer(request),
      body,
      address,
    });
    switch (result.kind) {
      case "open":
        return opened(result.openUntil);
      case "sign_in_again":
      case "second_step_required":
      case "too_many_passkeys":
      case "not_confirmed":
        return secondStepRefusal(result.kind);
      default:
        return stepCallerRefusal(result.kind);
    }
  };

  const confirmOptions: CompatSpec["run"] = async ({ request, community, address }) => {
    const result = await handlers.secondStepConfirmOptions({
      communityId: community.id,
      accessToken: bearer(request),
      address,
    });
    switch (result.kind) {
      case "options": {
        const { options } = result;
        return answer({
          challenge: base64url(options.challenge),
          rpId: options.rpId,
          userVerification: "required",
          allowCredentials: options.allowCredentials.map((held) => ({
            type: held.type,
            id: base64url(held.id),
          })),
        });
      }
      case "not_set_up":
        return secondStepRefusal(result.kind);
      default:
        return stepCallerRefusal(result.kind);
    }
  };

  const confirm: CompatSpec["run"] = async ({ request, community, address }) => {
    const body = await readLegacyBody(request);
    const result = await handlers.secondStepConfirm({
      communityId: community.id,
      accessToken: bearer(request),
      body,
      address,
    });
    switch (result.kind) {
      case "open":
        return opened(result.openUntil);
      case "not_set_up":
      case "not_confirmed":
        return secondStepRefusal(result.kind);
      default:
        return stepCallerRefusal(result.kind);
    }
  };

  const base = "/mobile-app/second-step";
  return [
    { method: "GET", path: base, run: state },
    { method: "POST", path: `${base}/set-up/options`, run: setUpOptions },
    { method: "POST", path: `${base}/set-up`, bodyMaxBytes: PASSKEY_BODY_MAX_BYTES, run: setUp },
    { method: "POST", path: `${base}/confirm/options`, run: confirmOptions },
    { method: "POST", path: `${base}/confirm`, bodyMaxBytes: PASSKEY_BODY_MAX_BYTES, run: confirm },
  ];
}

export function compatSecondStepRoutes(deps: CompatDeps, handlers: MemberHandlers): GateRoute[] {
  return compatRoutes(deps, secondStepSpecs(handlers));
}
