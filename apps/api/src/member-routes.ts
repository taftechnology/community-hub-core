import { AccessError, enrolMember, memberAccess, selfDeleteMember } from "@community-hub/access";
import { readCommunityFacts } from "@community-hub/community-info";
import {
  MEMBER_TOKEN_SECONDS,
  appPasskeyConfirmBody,
  appPasskeySetUpBody,
  memberDeleteBody,
  memberRegisterBody,
  memberStartBody,
  memberVerifyBody,
} from "@community-hub/contracts/member";
import type { KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, withAppTransaction, type AppTransaction } from "@community-hub/db";
import {
  EventsError,
  RSVP_STATUSES,
  listMemberRsvpsIn,
  readMemberRsvpIn,
  readOpenEventIn,
  readPublishedEventIn,
  setMemberRsvpStatusIn,
  type MemberRsvpListRow,
  type RsvpStatus,
} from "@community-hub/engagement";
import {
  DEFAULT_TIME_ZONE,
  type FormScope,
  type FormsRateLimiter,
  type RateLimitRule,
} from "@community-hub/forms";
import {
  DONOR_EMAIL_PURPOSE,
  normaliseDonorEmail,
  readDonorHistoryIn,
  type DonorHistory,
} from "@community-hub/giving";
import {
  androidApkKeyHashOrigin,
  beginMemberPasskeyConfirm,
  beginMemberPasskeySetUp,
  closeAccount,
  createMemberSession,
  endMemberSessions,
  findUserByEmail,
  finishMemberPasskeyConfirm,
  finishMemberPasskeySetUp,
  isLiveOperator,
  isMemberStepOpen,
  isReviewAddress,
  memberStepState,
  readSession,
  readUserEmails,
  startMemberSignIn,
  startReviewSignIn,
  verifyMemberSignIn,
  type MemberAccountMail,
  type MemberPasskeyConfig,
  type MemberPasskeyConfirmOptions,
  type MemberPasskeyDeps,
  type OtpMail,
  type PasskeyRegistrationOptions,
} from "@community-hub/identity";
import type { FilesService } from "@community-hub/files";
import { getRequestContext } from "@community-hub/kernel";
import {
  cancelRequestIn,
  createRequestIn,
  listMemberRequestsIn,
  parseCertificateBody,
  type CertificateStatus,
  type FieldErrors,
  type RecordsSealer,
} from "@community-hub/records";
import {
  PeopleError,
  addFamilyMemberIn,
  adultAddressInUse,
  createPerson,
  findVisibleAdultByEmail,
  findVisibleAdultById,
  listFamilyIn,
  listOwnChildrenIn,
  openCommunityKeySession,
  removeFamilyMemberIn,
  removeOwnChildIn,
  type OwnChild,
} from "@community-hub/people";

import { bearer, bytesFrom } from "./auth-routes.js";
import { createEventRsvpPeoplePort } from "./event-rsvp-people.js";
import { displayName, fieldErrorFor, initialsOf, parseFamilyAddBody } from "./family-body.js";
import type { Checkout } from "./checkout.js";
import type { DeferredTracker } from "./deferred.js";
import type { AppPasskeyEnv } from "./env.js";
import { PUBLIC_RATE_LIMIT_KEY_MIN_BYTES } from "./env.js";
import type { EntitlementGuardDeps } from "./entitlement-guard.js";
import type { GateRoute } from "./gate.js";
import {
  MEMBER_ACCOUNT_DELETE,
  MEMBER_AUTH_START,
  MEMBER_AUTH_VERIFY,
  MEMBER_REGISTER,
} from "./gate.js";
import {
  CLIENT_IP_HEADER,
  bare,
  entitledIn,
  isJsonRequest,
  jsonAnswer,
  limiterHash,
  notFound,
  onApiHostname,
  rateLimited,
  readJsonBody,
  resolvePublicTarget,
  unavailable,
  type PublicConfig,
  type TargetTracer,
} from "./public-submit-kit.js";

export const MEMBER_ENTITLEMENT = "mobile.listing" as const;
/** RSVPs and My RSVPs also need the events module, as the website RSVP does. */
export const MEMBER_RSVP_ADDED = "engagement.event.rsvp_added";
const MEMBER_RSVP_ENTITLEMENT = "module.engagement" as const;
/** Donation history also needs the giving module. */
const MEMBER_GIVING_ENTITLEMENT = "module.giving" as const;
/** Certificate requests also need the household records, as the staff screen does. */
const MEMBER_CERTIFICATE_ENTITLEMENT = "people.households" as const;

/** Start, verify and delete: per source address and community, a minute. */
export const MEMBER_AUTH_LIMIT: RateLimitRule = {
  name: "member.auth",
  windowSeconds: 60,
  limit: 20,
};
/** Register: per source address and community, a minute. */
export const MEMBER_REGISTER_LIMIT: RateLimitRule = {
  name: "member.register",
  windowSeconds: 60,
  limit: 6,
};

/** RSVP: per member account and community, a minute (never by client address). */
export const MEMBER_RSVP_LIMIT: RateLimitRule = {
  name: "member.rsvp",
  windowSeconds: 60,
  limit: 20,
};
/** Certificate requests and cancels: per member account and community, a minute. */
export const MEMBER_CERTIFICATE_LIMIT: RateLimitRule = {
  name: "member.certificate",
  windowSeconds: 60,
  limit: 10,
};
/** Adding and removing a family member: per member account and community, a minute, together. */
export const MEMBER_FAMILY_LIMIT: RateLimitRule = {
  name: "member.family",
  windowSeconds: 60,
  limit: 10,
};
/** The app's second step: set-up and confirm calls, per member account and community, a minute. */
export const MEMBER_SECOND_STEP_LIMIT: RateLimitRule = {
  name: "app.second_step",
  windowSeconds: 60,
  limit: 10,
};
/** The children list and the second-step state read, per member account and community, a minute. */
export const MEMBER_CHILDREN_LIMIT: RateLimitRule = {
  name: "member.children",
  windowSeconds: 60,
  limit: 30,
};
/** Donation history reads: per member account and community, a minute. */
export const MEMBER_GIVING_HISTORY_LIMIT: RateLimitRule = {
  name: "member.giving_history",
  windowSeconds: 60,
  limit: 30,
};
/** The most gifts the history lists. The year totals are over every gift. */
const GIVING_HISTORY_MAX = 500;
/** The link to a certificate PDF lasts fifteen minutes. */
const CERTIFICATE_LINK_SECONDS = 900;
/** The RSVP count the website RSVP also uses as its ceiling per event. */
const MEMBER_RSVP_EVENT_LIMIT = 5_000;
/** My RSVPs lists at most this many, newest first. */
const MEMBER_RSVP_LIST_MAX = 200;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NIL_UUID = "00000000-0000-0000-0000-000000000000";
/** An index that matches no address, for a community that holds no key yet. */
const NO_ADDRESS = new Uint8Array(32);
const MISSING_KEY = new Set(["organisation key is missing", "community key is missing"]);

type IdentitySql = Parameters<typeof startMemberSignIn>[0];

export type MemberRouteDeps = {
  readonly checkout: Checkout<unknown>;
  readonly kms: () => KmsPort;
  readonly keyArn: string;
  readonly mail: OtpMail;
  /** The confirmation after a deletion. */
  readonly accountMail: MemberAccountMail;
  readonly now: () => Date;
  readonly apiHostname: string;
  /** The one request line: the route pattern, the status and the request id. */
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
  /** Named failures after an answer (a send, a close). The account id and the error class only. */
  readonly report: (message: string, fields: { accountId?: string; errorClass: string }) => void;
  readonly guardLog?: EntitlementGuardDeps["guardLog"];
  /** Only the limiter key is read: the app has no Turnstile. */
  readonly config: Pick<PublicConfig, "limiterKey">;
  readonly limiter: (sql: unknown) => FormsRateLimiter;
  readonly deferred: DeferredTracker;
  readonly tracer?: TargetTracer;
  /**
   * The app's passkey domain and origins (ADR 0045). Absent while the `APP_PASSKEY_*` settings are
   * unset, and the second-step and my-children calls answer not available.
   */
  readonly passkey?: MemberPasskeyConfig | undefined;
  /**
   * The certificate requests (A10d3c): the community key sealer and the files service for one
   * connection. Absent when no bucket is set up, and the calls answer unavailable.
   */
  readonly records?:
    | {
        readonly sealer: RecordsSealer;
        readonly files: (sql: unknown) => Pick<FilesService, "discard" | "sweepStale" | "openUrl">;
      }
    | undefined;
};

function errorClassOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "constructor" in error) {
    const name = (error as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof name === "string" && name.length > 0) {
      return name;
    }
  }
  return typeof error;
}

function memberError(status: number, code: string): Response {
  return jsonAnswer(status, { error: code });
}

/** Given and family names, split at the last space. One word is a given name with a dash. */
export function splitAtLastSpace(name: string): { given: string; family: string } {
  const trimmed = name.trim();
  const at = trimmed.lastIndexOf(" ");
  if (at <= 0) {
    return { given: trimmed, family: "-" };
  }
  return { given: trimmed.slice(0, at).trim(), family: trimmed.slice(at + 1).trim() };
}

/** The passkey's domain and the app's own origins, or nothing while the settings are unset. */
export function memberPasskeyConfig(
  zone: string | undefined,
  settings: AppPasskeyEnv | undefined,
): MemberPasskeyConfig | undefined {
  if (zone === undefined || settings === undefined) {
    return undefined;
  }
  return {
    rpId: zone,
    origins: [`https://${zone}`, ...settings.androidCertSha256.map(androidApkKeyHashOrigin)],
  };
}

// ---- The handlers: one set of rules, two front doors -----------------------------------------

/** What every handler can answer before its own work: the target or the limiter said no. */
export type MemberRefusal =
  /** An unknown, suspended or unentitled community: one answer for every cause. */
  | { readonly kind: "not_available" }
  | { readonly kind: "rate_limited" }
  /** A secret or the client address is missing, or the work failed. */
  | { readonly kind: "unavailable" };

/** What a caller of a handler knows about the request: the source address only. */
export type MemberCaller = {
  /** The client address the gateway wrote (`x-community-hub-client-ip`), or nothing. */
  readonly address: string | undefined;
  /**
   * The registry key of the mobile app whose App Store review account applies (the compatibility
   * router passes `parish-hub-au`). The `/v1/member/*` routes pass none, so they have no review
   * account.
   */
  readonly reviewAppKey?: string | undefined;
};

export type MemberStartResult = MemberRefusal | { readonly kind: "started" };
export type MemberVerifyResult =
  | MemberRefusal
  /** A wrong, used or locked-out code, or a code with no contact behind it. */
  | { readonly kind: "code_invalid" }
  | { readonly kind: "blocked" }
  | {
      readonly kind: "signed_in";
      readonly token: string;
      readonly user: { readonly id: string; readonly name: string; readonly email: string };
    };
export type MemberRegisterResult = MemberRefusal | { readonly kind: "registered" };
export type MemberDeleteResult =
  | MemberRefusal
  /** No session, an expired one, one for another community, or no link left. */
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "staff_account" }
  | { readonly kind: "sole_guardian" }
  | { readonly kind: "deleted" };

/** A session that is not a live member session for this community, or a contact that is gone. */
export type MemberUnauthenticated = { readonly kind: "unauthenticated" };
export type MemberBlocked = { readonly kind: "blocked" };
export type MemberRsvpResult =
  | MemberRefusal
  | MemberUnauthenticated
  | MemberBlocked
  | { readonly kind: "not_found" }
  | { readonly kind: "invalid_status" }
  | { readonly kind: "full" }
  | { readonly kind: "done" };
export type MemberRsvpListResult =
  | MemberRefusal
  | MemberUnauthenticated
  | MemberBlocked
  | {
      readonly kind: "list";
      readonly items: readonly MemberRsvpListRow[];
      readonly timeZone: string;
    };
export type MemberRsvpStatusResult =
  | MemberRefusal
  | MemberUnauthenticated
  | MemberBlocked
  | { readonly kind: "not_found" }
  | { readonly kind: "status"; readonly rsvp: RsvpStatus | null };

/** A live session whose contact is blocked or gone: Laravel's `Unauthorized`. */
export type MemberUnauthorized = { readonly kind: "unauthorized" };
export type CertificateCreateResult =
  | MemberRefusal
  | MemberUnauthenticated
  | MemberUnauthorized
  | { readonly kind: "invalid"; readonly errors: FieldErrors }
  | {
      readonly kind: "created";
      readonly id: string;
      readonly referenceNo: string;
      readonly estimatedDays: number;
    };
export type CertificateHistoryItem = {
  readonly id: string;
  readonly type: string;
  readonly status: CertificateStatus;
  readonly person: string;
  readonly createdAt: Date;
  readonly referenceNo: string;
  readonly estimatedDays: number;
  readonly downloadUrl: string | null;
};
export type CertificateHistoryResult =
  | MemberRefusal
  | MemberUnauthenticated
  | MemberUnauthorized
  | {
      readonly kind: "list";
      readonly items: readonly CertificateHistoryItem[];
      readonly timeZone: string;
    };
export type CertificateCancelResult =
  | MemberRefusal
  | MemberUnauthenticated
  | MemberUnauthorized
  | { readonly kind: "not_found" }
  | { readonly kind: "not_cancellable" }
  | { readonly kind: "cancelled" };

/** One person of the family list. Only the caller's own row carries more than name and relationship. */
export type FamilyMemberAnswer = {
  readonly id: string;
  readonly name: string;
  readonly relationship: string;
  readonly email: string | null;
  readonly phone: string | null;
  /** Male, Female or Other, as the app offers them. */
  readonly gender: string | null;
  /** YYYY-MM-DD. */
  readonly dob: string | null;
  readonly address: string | null;
  readonly avatarInitials: string;
};
export type FamilyListResult =
  | MemberRefusal
  | MemberUnauthenticated
  | MemberUnauthorized
  | {
      readonly kind: "list";
      readonly familyId: string | null;
      readonly familyName: string;
      readonly members: readonly FamilyMemberAnswer[];
    };
export type FamilyAddResult =
  | MemberRefusal
  | MemberUnauthenticated
  | MemberUnauthorized
  | { readonly kind: "invalid"; readonly errors: FieldErrors }
  /** More than 20 people added by one parishioner in 24 hours. */
  | { readonly kind: "limit_reached" }
  | {
      readonly kind: "added";
      readonly id: string;
      readonly name: string;
      readonly relationship: string;
    };
export type FamilyRemoveResult =
  | MemberRefusal
  | MemberUnauthenticated
  | MemberUnauthorized
  /** An unknown or malformed id, another family, a hidden person and any child: one answer. */
  | { readonly kind: "not_found" }
  | { readonly kind: "family_not_found" }
  | { readonly kind: "self" }
  | { readonly kind: "guardian" }
  | { readonly kind: "removed" };

/** What every second-step and my-children call can answer before its own work. */
export type MemberStepRefusal = MemberRefusal | MemberUnauthenticated | MemberUnauthorized;
export type SecondStepStateResult =
  | MemberStepRefusal
  | {
      readonly kind: "state";
      readonly setUp: boolean;
      readonly openUntil: Date | null;
      readonly canSetUp: boolean;
    };
export type SecondStepSetUpRefusalKind =
  "sign_in_again" | "second_step_required" | "too_many_passkeys";
export type SecondStepSetUpOptionsResult =
  | MemberStepRefusal
  | { readonly kind: SecondStepSetUpRefusalKind }
  | { readonly kind: "options"; readonly options: PasskeyRegistrationOptions };
export type SecondStepSetUpResult =
  | MemberStepRefusal
  | { readonly kind: SecondStepSetUpRefusalKind | "not_confirmed" }
  | { readonly kind: "open"; readonly openUntil: Date };
export type SecondStepConfirmOptionsResult =
  | MemberStepRefusal
  | { readonly kind: "not_set_up" }
  | { readonly kind: "options"; readonly options: MemberPasskeyConfirmOptions };
export type SecondStepConfirmResult =
  | MemberStepRefusal
  | { readonly kind: "not_set_up" | "not_confirmed" }
  | { readonly kind: "open"; readonly openUntil: Date };
export type MyChildrenResult =
  | MemberStepRefusal
  | { readonly kind: "second_step_required" }
  | { readonly kind: "children"; readonly children: readonly OwnChild[] };
export type MyChildRemoveResult =
  | MemberStepRefusal
  | { readonly kind: "second_step_required" }
  /** An unknown or malformed id and every child the list would not show: one answer. */
  | { readonly kind: "not_found" }
  | { readonly kind: "removed" };

type SessionInput = { communityId: string; accessToken: string | undefined } & MemberCaller;

type MemberGivingHistoryResult =
  | { kind: "history"; history: DonorHistory }
  | { kind: "unauthenticated" | "blocked" | "not_available" | "rate_limited" | "unavailable" };

export type MemberHandlers = {
  /**
   * The contact of a live member session of this community, or null when signed out. A failed
   * read throws, so it is never taken for signed out.
   */
  signedInPerson(input: {
    readonly scope: { readonly orgId: string; readonly communityId: string };
    readonly accessToken: string | undefined;
  }): Promise<string | null>;
  /** The gifts made with the account's own address, newest first, and the year totals. */
  givingHistory(input: SessionInput): Promise<MemberGivingHistoryResult>;
  /** Whether a passkey is set up, how long the step is open, and whether one may be set up. */
  secondStepState(input: SessionInput): Promise<SecondStepStateResult>;
  secondStepSetUpOptions(input: SessionInput): Promise<SecondStepSetUpOptionsResult>;
  /** `body` is the parsed JSON, or undefined. */
  secondStepSetUp(input: SessionInput & { body: unknown }): Promise<SecondStepSetUpResult>;
  secondStepConfirmOptions(input: SessionInput): Promise<SecondStepConfirmOptionsResult>;
  secondStepConfirm(input: SessionInput & { body: unknown }): Promise<SecondStepConfirmResult>;
  /** The member's own children, only while the second step is open. */
  myChildren(input: SessionInput): Promise<MyChildrenResult>;
  /** Hides one of the member's own children, only while the second step is open. */
  myChildRemove(input: SessionInput & { childId: string }): Promise<MyChildRemoveResult>;
  start(input: { communityId: string; email: string } & MemberCaller): Promise<MemberStartResult>;
  verify(
    input: { communityId: string; email: string; code: string } & MemberCaller,
  ): Promise<MemberVerifyResult>;
  register(
    input: {
      communityId: string;
      name: string;
      email: string;
      phone?: string | undefined;
    } & MemberCaller,
  ): Promise<MemberRegisterResult>;
  remove(
    input: { communityId: string; accessToken: string | undefined } & MemberCaller,
  ): Promise<MemberDeleteResult>;
  /** Sets the signed-in member's own RSVP (core's lowercase status) to an open event. */
  rsvp(
    input: {
      communityId: string;
      accessToken: string | undefined;
      eventId: string;
      status: string;
    } & MemberCaller,
  ): Promise<MemberRsvpResult>;
  /** The member's own RSVPs to published events, newest first. */
  myRsvps(
    input: { communityId: string; accessToken: string | undefined } & MemberCaller,
  ): Promise<MemberRsvpListResult>;
  /** The member's own RSVP to one published event, or none. */
  rsvpStatus(
    input: { communityId: string; accessToken: string | undefined; eventId: string } & MemberCaller,
  ): Promise<MemberRsvpStatusResult>;
  /** The member's own certificate request (A10d3c). `body` is the parsed JSON, or undefined. */
  certificateRequest(
    input: {
      communityId: string;
      accessToken: string | undefined;
      body: unknown;
    } & MemberCaller,
  ): Promise<CertificateCreateResult>;
  /** The member's own certificate requests, newest first, each with a 15-minute PDF link. */
  certificateHistory(
    input: { communityId: string; accessToken: string | undefined } & MemberCaller,
  ): Promise<CertificateHistoryResult>;
  /** Cancels one of the member's own PENDING or PROCESSING requests. */
  certificateCancel(
    input: {
      communityId: string;
      accessToken: string | undefined;
      requestId: string;
    } & MemberCaller,
  ): Promise<CertificateCancelResult>;
  /** The member's own family: themselves in full, the other adults by name and relationship. */
  familyList(
    input: { communityId: string; accessToken: string | undefined } & MemberCaller,
  ): Promise<FamilyListResult>;
  /** Adds one family member (ADR 0044). `body` is the parsed JSON, or undefined. */
  familyAdd(
    input: {
      communityId: string;
      accessToken: string | undefined;
      body: unknown;
    } & MemberCaller,
  ): Promise<FamilyAddResult>;
  /** Takes an adult out of the member's family. `memberId` is the id in the path. */
  familyRemove(
    input: {
      communityId: string;
      accessToken: string | undefined;
      memberId: string;
    } & MemberCaller,
  ): Promise<FamilyRemoveResult>;
};

/**
 * The sign-in, register and delete rules (ADR 0039, ADR 0040), taking the community's id and typed
 * input and answering a core result. The `/v1/member/*` routes and the compatibility router both
 * call them, so the rules exist once: eligibility, limits, lockout, the deferred work, the block
 * after a correct code, self-enrolment, the re-check and delete's refusals. The target steps
 * (entitlement, suspension, billing mode) run in here, in read mode.
 */
export function memberHandlers(deps: MemberRouteDeps): MemberHandlers {
  const targetDeps = {
    checkout: deps.checkout,
    now: deps.now,
    ...(deps.guardLog === undefined ? {} : { guardLog: deps.guardLog }),
    ...(deps.tracer === undefined ? {} : { tracer: deps.tracer }),
  };

  const identity = <T>(run: (sql: IdentitySql) => Promise<T>): Promise<T> =>
    deps.checkout("identity", (sql) => run(sql as IdentitySql));

  const inCommunity = <T>(scope: FormScope, run: (tx: AppTransaction) => Promise<T>): Promise<T> =>
    deps.checkout("app", (sql) =>
      withAppTransaction(sql as Parameters<typeof withAppTransaction>[0], scope, run),
    );

  /** The community's address index, or null when the community holds no key yet. */
  async function addressIndex(tx: AppTransaction, email: string): Promise<Uint8Array | null> {
    try {
      const keys = await openCommunityKeySession(tx, deps.kms(), deps.keyArn, { create: false });
      return (await keys.contactIndexes({ email, phone: null })).emailBidx;
    } catch (error) {
      if (error instanceof Error && MISSING_KEY.has(error.message)) {
        return null;
      }
      throw error;
    }
  }

  /** The limiter's inputs: the key and a usable client address, or nothing. */
  function limiterInputs(
    caller: MemberCaller,
  ): { readonly key: Uint8Array; readonly address: string } | null {
    const key = deps.config.limiterKey;
    const address = caller.address?.trim();
    if (
      key === undefined ||
      key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES ||
      address === undefined ||
      address.length === 0 ||
      address.length > 64
    ) {
      return null;
    }
    return { key, address };
  }

  async function within(
    scope: FormScope,
    rule: RateLimitRule,
    key: Uint8Array,
    communityId: string,
    address: string,
  ): Promise<boolean> {
    return deps.checkout("app", (sql) =>
      deps.limiter(sql).hit(scope, rule, limiterHash(key, communityId, address)),
    );
  }

  // ---- start ---------------------------------------------------------------------------------

  const start: MemberHandlers["start"] = async (input) => {
    try {
      const inputs = limiterInputs(input);
      if (inputs === null) {
        return { kind: "unavailable" };
      }
      const { key, address } = inputs;
      const target = await resolvePublicTarget(targetDeps, {
        communityId: input.communityId,
        origin: undefined,
        entitlement: MEMBER_ENTITLEMENT,
        mode: "read",
        find: async (tx, scope) => {
          const emailBidx = await addressIndex(tx, input.email);
          const contact =
            emailBidx === null ? null : await findVisibleAdultByEmail(tx, { emailBidx });
          const facts = await readCommunityFacts(tx, scope);
          return { siteTitle: facts.siteTitle ?? "your parish", contact: contact !== null };
        },
      });
      if (target.scope !== null) {
        if (!(await within(target.scope, MEMBER_AUTH_LIMIT, key, input.communityId, address))) {
          return { kind: "rate_limited" };
        }
      }
      if (!target.ok) {
        return { kind: "not_available" };
      }
      // Everything that depends on the address belongs to the account or the contact (the account
      // lookup, the link check, the code and the send) runs after the answer, so the time to
      // answer does not tell a contact from anyone else. The answer is the same for every address.
      const scope = target.scope;
      const siteTitle = target.target.siteTitle;
      const isContact = target.target.contact;
      const reviewAppKey = input.reviewAppKey;
      deps.deferred.run(async () => {
        try {
          if (reviewAppKey !== undefined) {
            // The review address of this app in this community: the fixed code, no email. It is
            // in the same deferred step, so the answer's timing is the same for every address.
            const fixed = await identity((sql) =>
              isReviewAddress(sql, deps.kms(), deps.keyArn, {
                appKey: reviewAppKey,
                communityId: input.communityId,
                email: input.email,
              }),
            );
            if (fixed !== null) {
              await inCommunity(scope, (tx) => ensureReviewContact(tx, scope, input.email));
              await identity((sql) =>
                startReviewSignIn(sql, deps.kms(), deps.keyArn, {
                  email: input.email,
                  communityId: input.communityId,
                  siteTitle,
                  now: deps.now(),
                  fixedCodeHash: fixed,
                }),
              );
              return;
            }
          }
          const user = await identity((sql) =>
            findUserByEmail(sql, deps.kms(), deps.keyArn, { email: input.email }).catch(() => null),
          );
          const access = await inCommunity(scope, (tx) =>
            memberAccess(tx, user?.userId ?? NIL_UUID),
          );
          const eligible = isContact || access.kind !== "none";
          const started = await identity((sql) =>
            startMemberSignIn(sql, deps.kms(), deps.keyArn, deps.mail, {
              email: input.email,
              communityId: input.communityId,
              eligible,
              siteTitle,
              now: deps.now(),
            }),
          );
          const send = started.send;
          if (send !== null) {
            try {
              await send();
            } catch (error) {
              deps.report("member_send_failed", { errorClass: errorClassOf(error) });
            }
          }
        } catch (error) {
          deps.report("member_start_failed", { errorClass: errorClassOf(error) });
        }
      });
      return { kind: "started" };
    } catch {
      return { kind: "unavailable" };
    }
  };

  // ---- verify --------------------------------------------------------------------------------

  const verify: MemberHandlers["verify"] = async (input) => {
    try {
      const inputs = limiterInputs(input);
      if (inputs === null) {
        return { kind: "unavailable" };
      }
      const { key, address } = inputs;
      const target = await resolvePublicTarget(targetDeps, {
        communityId: input.communityId,
        origin: undefined,
        entitlement: MEMBER_ENTITLEMENT,
        mode: "read",
        find: async (tx) => ({ emailBidx: await addressIndex(tx, input.email) }),
      });
      if (target.scope !== null) {
        if (!(await within(target.scope, MEMBER_AUTH_LIMIT, key, input.communityId, address))) {
          return { kind: "rate_limited" };
        }
      }
      if (!target.ok) {
        return { kind: "not_available" };
      }
      const now = deps.now();
      // 1. The code. A wrong code never reaches the block check, so the block is not revealed.
      const verified = await identity((sql) =>
        verifyMemberSignIn(sql, deps.kms(), deps.keyArn, {
          email: input.email,
          code: input.code,
          communityId: input.communityId,
          now,
        }),
      );
      if (verified === null) {
        return { kind: "code_invalid" };
      }
      // 2. Enrolment, in one transaction in the community.
      const enrolled = await inCommunity(target.scope, async (tx) => {
        const result = await enrolMember(tx, {
          userId: verified.userId,
          emailBidx: target.target.emailBidx ?? NO_ADDRESS,
          now,
        });
        if (result.kind !== "enrolled") {
          return result;
        }
        const contact = await findVisibleAdultById(tx, result.personId);
        return contact === null ? ({ kind: "no_contact" } as const) : { ...result, contact };
      });
      if (enrolled.kind === "blocked") {
        return { kind: "blocked" };
      }
      if (enrolled.kind === "no_contact") {
        return { kind: "code_invalid" };
      }
      // 3. The session.
      const session = await identity((sql) =>
        createMemberSession(sql, deps.kms(), deps.keyArn, {
          userId: verified.userId,
          orgId: target.scope.orgId,
          communityId: input.communityId,
          now,
        }),
      );
      return {
        kind: "signed_in",
        token: session.accessToken,
        user: {
          id: verified.userId,
          name: `${enrolled.contact.givenName} ${enrolled.contact.familyName}`.trim(),
          email: verified.email,
        },
      };
    } catch {
      return { kind: "unavailable" };
    }
  };

  // ---- register ------------------------------------------------------------------------------

  const register: MemberHandlers["register"] = async (input) => {
    try {
      const inputs = limiterInputs(input);
      if (inputs === null) {
        return { kind: "unavailable" };
      }
      const { key, address } = inputs;
      const target = await resolvePublicTarget(targetDeps, {
        communityId: input.communityId,
        origin: undefined,
        entitlement: MEMBER_ENTITLEMENT,
        mode: "read",
        find: () => Promise.resolve(true),
      });
      if (target.scope !== null) {
        if (!(await within(target.scope, MEMBER_REGISTER_LIMIT, key, input.communityId, address))) {
          return { kind: "rate_limited" };
        }
      }
      if (!target.ok) {
        return { kind: "not_available" };
      }
      // The save runs after the answer, so the time to answer does not tell a new address from one
      // a contact already holds.
      const scope = target.scope;
      deps.deferred.run(async () => {
        try {
          await inCommunity(scope, (tx) => registerContact(tx, input));
        } catch (error) {
          deps.report("member_register_failed", { errorClass: errorClassOf(error) });
        }
      });
      return { kind: "registered" };
    } catch {
      return { kind: "unavailable" };
    }
  };

  /**
   * The review account's contact: a visible adult named "App Reviewer" holding the address. It is
   * made again when a deletion removed it, so the review account comes back. It writes
   * `identity.review_account.used` in the community's own log, with ids only.
   */
  async function ensureReviewContact(
    tx: AppTransaction,
    scope: FormScope,
    email: string,
  ): Promise<void> {
    const keys = await openCommunityKeySession(tx, deps.kms(), deps.keyArn, { create: true });
    const { emailBidx } = await keys.contactIndexes({ email, phone: null });
    let personId: string | null = null;
    if (emailBidx !== null) {
      const found = await findVisibleAdultByEmail(tx, { emailBidx });
      personId = found?.personId ?? null;
      if (found === null && !(await adultAddressInUse(tx, { emailBidx }))) {
        try {
          const made = await tx.savepoint("review_contact", (inner) =>
            createPerson(inner as unknown as AppTransaction, deps.kms(), deps.keyArn, {
              now: deps.now(),
              declaredAdult: true,
              householdId: null,
              dateOfBirth: null,
              givenName: "App",
              familyName: "Reviewer",
              email,
              phone: null,
              address: null,
              actorUserId: null,
              source: "mobile_app",
            }),
          );
          personId = made.personId;
        } catch (error) {
          if (!(error instanceof PeopleError)) {
            throw error;
          }
        }
      }
    }
    await appendAuditEvent(tx, {
      actorKind: "system",
      actorId: null,
      action: "identity.review_account.used",
      purpose: "identity.review_account.used",
      targetIds: personId === null ? [scope.communityId] : [scope.communityId, personId],
    });
  }

  /**
   * Makes the contact when no contact, visible or hidden, holds the address. Matches the address
   * only and never changes an existing contact. A phone that is refused or that another contact
   * holds is left off, and the contact is still made.
   */
  async function registerContact(
    tx: AppTransaction,
    body: { name: string; email: string; phone?: string | undefined },
  ): Promise<void> {
    const keys = await openCommunityKeySession(tx, deps.kms(), deps.keyArn, { create: true });
    const { emailBidx } = await keys.contactIndexes({ email: body.email, phone: null });
    if (emailBidx === null) {
      return;
    }
    if (await adultAddressInUse(tx, { emailBidx })) {
      return;
    }
    const names = splitAtLastSpace(body.name);
    const make = (name: string, phone: string | null) =>
      tx.savepoint(name, (inner) =>
        createPerson(inner as unknown as AppTransaction, deps.kms(), deps.keyArn, {
          now: deps.now(),
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: names.given,
          familyName: names.family,
          email: body.email,
          phone,
          address: null,
          actorUserId: null,
          source: "mobile_app",
        }),
      );
    const phone = body.phone === undefined || body.phone === "" ? null : body.phone;
    try {
      await make("member_register", phone);
    } catch (error) {
      if (!(error instanceof PeopleError)) {
        throw error;
      }
      if (phone !== null && (error.code === "invalid_phone" || error.code === "duplicate_phone")) {
        try {
          await make("member_register_bare", null);
        } catch (second) {
          if (!(second instanceof PeopleError)) {
            throw second;
          }
        }
      }
      // A refused name, or the address taken in a race, makes no contact. The answer stays 204.
    }
  }

  // ---- delete my account (ADR 0040) ----------------------------------------------------------

  const remove: MemberHandlers["remove"] = async (input) => {
    try {
      // The session first: a token for another community, or none, is refused before anything else.
      const session =
        input.accessToken === undefined
          ? null
          : await identity((sql) =>
              readSession(sql, deps.kms(), deps.keyArn, {
                accessToken: input.accessToken as string,
                now: deps.now(),
                kinds: ["member"],
              }),
            );
      if (
        session === null ||
        session.member === undefined ||
        session.member.communityId.toLowerCase() !== input.communityId.toLowerCase()
      ) {
        return { kind: "unauthenticated" };
      }
      const userId = session.userId;
      const inputs = limiterInputs(input);
      if (inputs === null) {
        return { kind: "unavailable" };
      }
      const { key, address } = inputs;
      const target = await resolvePublicTarget(targetDeps, {
        communityId: input.communityId,
        origin: undefined,
        entitlement: MEMBER_ENTITLEMENT,
        mode: "read",
        find: () => Promise.resolve(true),
      });
      if (target.scope !== null) {
        if (!(await within(target.scope, MEMBER_AUTH_LIMIT, key, input.communityId, address))) {
          return { kind: "rate_limited" };
        }
      }
      if (!target.ok) {
        return { kind: "not_available" };
      }
      const scope = target.scope;
      // 1. The per-call re-check, in the community.
      const access = await inCommunity(scope, (tx) => memberAccess(tx, userId));
      if (access.kind !== "ok") {
        return { kind: "unauthenticated" };
      }
      // 2. The address the account has now, for the confirmation. 3. An operator is refused.
      const held = await identity(async (sql) => ({
        email: (await readUserEmails(sql, deps.kms(), deps.keyArn, [userId])).get(userId),
        operator: await isLiveOperator(sql, { userId }),
      }));
      if (held.operator) {
        return { kind: "staff_account" };
      }
      // 4. The deletion, in the community's own transaction. A refusal rolls everything back.
      let siteTitle = "your parish";
      let outcome: { stillUsed: boolean };
      try {
        outcome = await inCommunity(scope, async (tx) => {
          const facts = await readCommunityFacts(tx, scope);
          siteTitle = facts.siteTitle ?? siteTitle;
          const result = await selfDeleteMember(tx, { userId });
          return { stillUsed: result.accountStillUsed };
        });
      } catch (error) {
        if (error instanceof AccessError) {
          if (error.code === "staff_account") {
            return { kind: "staff_account" };
          }
          if (error.code === "sole_guardian") {
            return { kind: "sole_guardian" };
          }
          if (error.code === "not_linked") {
            return { kind: "unauthenticated" };
          }
        }
        throw error;
      }
      // The deleted contact's certificate PDFs were marked discarded in that transaction; the sweep
      // deletes the objects. A failure is logged and the next sweep in the community retries.
      await sweepCertificateFiles(scope);
      // 5. After the commit: close an account nothing else uses, or end this community's sessions.
      // A failure is logged with the account id and never undoes the deletion.
      try {
        if (outcome.stillUsed) {
          await identity((sql) =>
            endMemberSessions(sql, { userId, communityId: input.communityId, now: deps.now() }),
          );
        } else {
          await identity((sql) =>
            closeAccount(sql, deps.kms(), deps.keyArn, { userId, now: deps.now() }),
          );
        }
      } catch (error) {
        deps.report(outcome.stillUsed ? "member_sessions_end_failed" : "member_close_failed", {
          accountId: userId,
          errorClass: errorClassOf(error),
        });
      }
      // 6. The confirmation, after the answer. A failed email is logged by class only.
      const to = held.email;
      if (to !== undefined) {
        const reviewAppKey = input.reviewAppKey;
        deps.deferred.run(async () => {
          try {
            // The review account's address is the owner's, not a parishioner's: no confirmation.
            if (
              reviewAppKey !== undefined &&
              (await identity((sql) =>
                isReviewAddress(sql, deps.kms(), deps.keyArn, {
                  appKey: reviewAppKey,
                  communityId: input.communityId,
                  email: to,
                }),
              )) !== null
            ) {
              return;
            }
            await deps.accountMail.sendDeleted({ to, siteTitle });
          } catch (error) {
            deps.report("member_account_mail_failed", { errorClass: errorClassOf(error) });
          }
        });
      }
      return { kind: "deleted" };
    } catch {
      return { kind: "unavailable" };
    }
  };

  // ---- RSVPs (A10d3a) ------------------------------------------------------------------------

  /** The account of a live member session bound to this community, or null. */
  async function memberUserOf(
    communityId: string,
    accessToken: string | undefined,
  ): Promise<string | null> {
    if (accessToken === undefined) {
      return null;
    }
    const session = await identity((sql) =>
      readSession(sql, deps.kms(), deps.keyArn, {
        accessToken,
        now: deps.now(),
        kinds: ["member"],
      }),
    );
    if (
      session === null ||
      session.member === undefined ||
      session.member.communityId.toLowerCase() !== communityId.toLowerCase()
    ) {
      return null;
    }
    return session.userId;
  }

  const signedInPerson: MemberHandlers["signedInPerson"] = async (input) => {
    const userId = await memberUserOf(input.scope.communityId, input.accessToken);
    if (userId === null) {
      return null;
    }
    const access = await inCommunity(input.scope, (tx) => memberAccess(tx, userId));
    return access.kind === "ok" ? access.personId : null;
  };

  /** The community, entitled to mobile listing and the events module; its time zone. */
  function rsvpTarget(communityId: string, mode: "read" | "write") {
    return resolvePublicTarget(targetDeps, {
      communityId,
      origin: undefined,
      entitlement: MEMBER_ENTITLEMENT,
      mode,
      find: async (tx, scope) => {
        const at = deps.now();
        if (!(await entitledIn(tx, scope, MEMBER_RSVP_ENTITLEMENT, at, deps.guardLog))) {
          return null;
        }
        const facts = await readCommunityFacts(tx, scope);
        return { timeZone: facts.timeZone ?? DEFAULT_TIME_ZONE };
      },
    });
  }

  const rsvp: MemberHandlers["rsvp"] = async (input) => {
    try {
      if (!UUID_PATTERN.test(input.eventId)) {
        return { kind: "not_found" };
      }
      const userId = await memberUserOf(input.communityId, input.accessToken);
      if (userId === null) {
        return { kind: "unauthenticated" };
      }
      const key = deps.config.limiterKey;
      if (key === undefined || key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES) {
        return { kind: "unavailable" };
      }
      const target = await rsvpTarget(input.communityId, "write");
      if (target.scope !== null) {
        // Keyed by the account, not the client address, so it works with no address.
        if (!(await within(target.scope, MEMBER_RSVP_LIMIT, key, input.communityId, userId))) {
          return { kind: "rate_limited" };
        }
      }
      if (!target.ok) {
        return { kind: "not_available" };
      }
      const scope = target.scope;
      const access = await inCommunity(scope, (tx) => memberAccess(tx, userId));
      if (access.kind === "blocked") {
        return { kind: "blocked" };
      }
      if (access.kind !== "ok") {
        return { kind: "unauthenticated" };
      }
      if (!(RSVP_STATUSES as readonly string[]).includes(input.status)) {
        return { kind: "invalid_status" };
      }
      const status = input.status as RsvpStatus;
      const timeZone = target.target.timeZone;
      const people = createEventRsvpPeoplePort({ kms: deps.kms(), keyArn: deps.keyArn });
      // One transaction: the event row lock is held until the RSVP commits.
      const outcome = await inCommunity(scope, async (tx) => {
        const at = deps.now();
        const event = await readOpenEventIn(tx, scope, {
          eventId: input.eventId,
          now: at,
          timeZone,
          forUpdate: true,
        });
        if (event === null) {
          return "not_found" as const;
        }
        let set;
        try {
          set = await setMemberRsvpStatusIn(tx, scope, {
            event,
            personId: access.personId,
            status,
            rsvpLimit: MEMBER_RSVP_EVENT_LIMIT,
            now: at,
            people,
            contact: async () => ({ kind: "person", personId: access.personId }),
          });
        } catch (error) {
          // The contact stopped being a visible adult after the access check above. Nothing has
          // been written yet, so this answers as a signed-out caller, not as a fault.
          if (error instanceof EventsError && error.code === "not_found") {
            return "unauthenticated" as const;
          }
          throw error;
        }
        if (set.kind === "added") {
          // The same row the website RSVP writes: ids only, no personal data.
          await appendAuditEvent(tx, {
            actorKind: "system",
            actorId: null,
            action: MEMBER_RSVP_ADDED,
            purpose: MEMBER_RSVP_ADDED,
            targetIds: [event.id, set.rsvpId],
          });
        }
        return set.kind === "full" ? ("full" as const) : ("done" as const);
      });
      return { kind: outcome };
    } catch {
      return { kind: "unavailable" };
    }
  };

  const myRsvps: MemberHandlers["myRsvps"] = async (input) => {
    try {
      const userId = await memberUserOf(input.communityId, input.accessToken);
      if (userId === null) {
        return { kind: "unauthenticated" };
      }
      const target = await rsvpTarget(input.communityId, "read");
      if (!target.ok) {
        return { kind: "not_available" };
      }
      const scope = target.scope;
      const timeZone = target.target.timeZone;
      return await inCommunity(scope, async (tx): Promise<MemberRsvpListResult> => {
        const access = await memberAccess(tx, userId);
        if (access.kind === "blocked") {
          return { kind: "blocked" };
        }
        if (access.kind !== "ok") {
          return { kind: "unauthenticated" };
        }
        const items = await listMemberRsvpsIn(tx, scope, {
          personId: access.personId,
          now: deps.now(),
          limit: MEMBER_RSVP_LIST_MAX,
        });
        return { kind: "list", items, timeZone };
      });
    } catch {
      return { kind: "unavailable" };
    }
  };

  const rsvpStatus: MemberHandlers["rsvpStatus"] = async (input) => {
    try {
      if (!UUID_PATTERN.test(input.eventId)) {
        return { kind: "not_found" };
      }
      const userId = await memberUserOf(input.communityId, input.accessToken);
      if (userId === null) {
        return { kind: "unauthenticated" };
      }
      const target = await rsvpTarget(input.communityId, "read");
      if (!target.ok) {
        return { kind: "not_available" };
      }
      const scope = target.scope;
      return await inCommunity(scope, async (tx): Promise<MemberRsvpStatusResult> => {
        const access = await memberAccess(tx, userId);
        if (access.kind === "blocked") {
          return { kind: "blocked" };
        }
        if (access.kind !== "ok") {
          return { kind: "unauthenticated" };
        }
        const published = await readPublishedEventIn(tx, scope, {
          eventId: input.eventId,
          now: deps.now(),
        });
        if (published === null) {
          return { kind: "not_found" };
        }
        const held = await readMemberRsvpIn(tx, scope, {
          personId: access.personId,
          eventId: published,
        });
        return { kind: "status", rsvp: held?.status ?? null };
      });
    } catch {
      return { kind: "unavailable" };
    }
  };

  // ---- Donation history (A10e) ---------------------------------------------------------------

  /** The community, entitled to mobile listing and giving; its time zone. */
  function givingTarget(communityId: string) {
    return resolvePublicTarget(targetDeps, {
      communityId,
      origin: undefined,
      entitlement: MEMBER_ENTITLEMENT,
      mode: "read",
      find: async (tx, scope) => {
        const at = deps.now();
        if (!(await entitledIn(tx, scope, MEMBER_GIVING_ENTITLEMENT, at, deps.guardLog))) {
          return null;
        }
        const facts = await readCommunityFacts(tx, scope);
        return { timeZone: facts.timeZone ?? DEFAULT_TIME_ZONE };
      },
    });
  }

  const givingHistory: MemberHandlers["givingHistory"] = async (input) => {
    try {
      const userId = await memberUserOf(input.communityId, input.accessToken);
      if (userId === null) {
        return { kind: "unauthenticated" };
      }
      const key = deps.config.limiterKey;
      if (key === undefined || key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES) {
        return { kind: "unavailable" };
      }
      const target = await givingTarget(input.communityId);
      if (target.scope !== null) {
        // Keyed by the account, not the client address.
        const rule = MEMBER_GIVING_HISTORY_LIMIT;
        if (!(await within(target.scope, rule, key, input.communityId, userId))) {
          return { kind: "rate_limited" };
        }
      }
      if (!target.ok) {
        return { kind: "not_available" };
      }
      const scope = target.scope;
      const access = await inCommunity(scope, (tx) => memberAccess(tx, userId));
      if (access.kind === "blocked") {
        return { kind: "blocked" };
      }
      if (access.kind !== "ok") {
        return { kind: "unauthenticated" };
      }
      // Always the account's own address, never one the request or the contact holds.
      const held = await identity(async (sql) =>
        (await readUserEmails(sql, deps.kms(), deps.keyArn, [userId])).get(userId),
      );
      const email = normaliseDonorEmail(held ?? null);
      return await inCommunity(scope, async (tx): Promise<MemberGivingHistoryResult> => {
        const none = { gifts: [], currentYearCents: 0, lastYearCents: 0 };
        if (email === null) {
          return { kind: "history", history: none };
        }
        let emailBidx: Uint8Array;
        try {
          // A read: a community with no key yet has no gift to find, and none is created.
          const keys = await openCommunityKeySession(tx, deps.kms(), deps.keyArn, {
            create: false,
          });
          emailBidx = await keys.blind({ purpose: DONOR_EMAIL_PURPOSE, value: email });
        } catch (error) {
          if (error instanceof Error && MISSING_KEY.has(error.message)) {
            return { kind: "history", history: none };
          }
          throw error;
        }
        const history = await readDonorHistoryIn(tx, scope, {
          emailBidx,
          // A gift staff linked to another contact isn't this member's to see (ADR 0055).
          personId: access.personId,
          timeZone: target.target.timeZone,
          now: deps.now(),
          limit: GIVING_HISTORY_MAX,
        });
        return { kind: "history", history };
      });
    } catch {
      return { kind: "unavailable" };
    }
  };

  // ---- Certificate requests (A10d3c) ---------------------------------------------------------

  /** The community, entitled to mobile listing and the household records; its time zone. */
  function certificateTarget(communityId: string, mode: "read" | "write") {
    return resolvePublicTarget(targetDeps, {
      communityId,
      origin: undefined,
      entitlement: MEMBER_ENTITLEMENT,
      mode,
      find: async (tx, scope) => {
        const at = deps.now();
        if (!(await entitledIn(tx, scope, MEMBER_CERTIFICATE_ENTITLEMENT, at, deps.guardLog))) {
          return null;
        }
        const facts = await readCommunityFacts(tx, scope);
        return { timeZone: facts.timeZone ?? DEFAULT_TIME_ZONE };
      },
    });
  }

  /** Deletes the objects of files a cancel marked discarded. Best effort; the next sweep retries. */
  async function sweepCertificateFiles(scope: FormScope): Promise<void> {
    const records = deps.records;
    if (records === undefined) {
      return;
    }
    try {
      await deps.checkout("app", (sql) => records.files(sql).sweepStale(scope));
    } catch (error) {
      deps.guardLog?.("certificate_files_sweep_failed", { errorClass: errorClassOf(error) });
    }
  }

  const certificateRequest: MemberHandlers["certificateRequest"] = async (input) => {
    try {
      const records = deps.records;
      if (records === undefined) {
        return { kind: "unavailable" };
      }
      const userId = await memberUserOf(input.communityId, input.accessToken);
      if (userId === null) {
        return { kind: "unauthenticated" };
      }
      const key = deps.config.limiterKey;
      if (key === undefined || key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES) {
        return { kind: "unavailable" };
      }
      const target = await certificateTarget(input.communityId, "write");
      if (target.scope !== null) {
        if (
          !(await within(target.scope, MEMBER_CERTIFICATE_LIMIT, key, input.communityId, userId))
        ) {
          return { kind: "rate_limited" };
        }
      }
      if (!target.ok) {
        return { kind: "not_available" };
      }
      const scope = target.scope;
      const parsed = parseCertificateBody(input.body);
      if (!parsed.ok) {
        return { kind: "invalid", errors: parsed.errors };
      }
      const outcome = await inCommunity(scope, async (tx) => {
        const access = await memberAccess(tx, userId);
        if (access.kind !== "ok") {
          return { kind: "unauthorized" } as const;
        }
        const made = await createRequestIn(
          tx,
          { sealer: records.sealer, now: deps.now },
          { ...parsed.value, contactId: access.personId, userId },
        );
        return { kind: "created", made } as const;
      });
      if (outcome.kind === "unauthorized") {
        return outcome;
      }
      return {
        kind: "created",
        id: outcome.made.id,
        referenceNo: outcome.made.referenceNo,
        estimatedDays: outcome.made.estimatedDays,
      };
    } catch {
      return { kind: "unavailable" };
    }
  };

  const certificateHistory: MemberHandlers["certificateHistory"] = async (input) => {
    try {
      const records = deps.records;
      if (records === undefined) {
        return { kind: "unavailable" };
      }
      const userId = await memberUserOf(input.communityId, input.accessToken);
      if (userId === null) {
        return { kind: "unauthenticated" };
      }
      const target = await certificateTarget(input.communityId, "read");
      if (!target.ok) {
        return { kind: "not_available" };
      }
      const scope = target.scope;
      const timeZone = target.target.timeZone;
      const held = await inCommunity(scope, async (tx) => {
        const access = await memberAccess(tx, userId);
        if (access.kind !== "ok") {
          return null;
        }
        return listMemberRequestsIn(tx, { sealer: records.sealer }, access.personId);
      });
      if (held === null) {
        return { kind: "unauthorized" };
      }
      const items: CertificateHistoryItem[] = [];
      for (const row of held) {
        let downloadUrl: string | null = null;
        if (row.fileId !== null) {
          const fileId = row.fileId;
          try {
            downloadUrl = await deps.checkout("app", (sql) =>
              records.files(sql).openUrl(scope, fileId, "attachment", {
                expiresSeconds: CERTIFICATE_LINK_SECONDS,
              }),
            );
          } catch (error) {
            // A file that is not ready yet answers as having no link.
            deps.guardLog?.("certificate_link_failed", { errorClass: errorClassOf(error) });
          }
        }
        items.push({
          id: row.id,
          type: row.documentType,
          status: row.status,
          person: row.person,
          createdAt: row.createdAt,
          referenceNo: row.referenceNo,
          estimatedDays: row.estimatedDays,
          downloadUrl,
        });
      }
      return { kind: "list", items, timeZone };
    } catch {
      return { kind: "unavailable" };
    }
  };

  const certificateCancel: MemberHandlers["certificateCancel"] = async (input) => {
    try {
      // A malformed id answers before anything is read, the session included.
      if (!UUID_PATTERN.test(input.requestId)) {
        return { kind: "not_found" };
      }
      const records = deps.records;
      if (records === undefined) {
        return { kind: "unavailable" };
      }
      const userId = await memberUserOf(input.communityId, input.accessToken);
      if (userId === null) {
        return { kind: "unauthenticated" };
      }
      const key = deps.config.limiterKey;
      if (key === undefined || key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES) {
        return { kind: "unavailable" };
      }
      const target = await certificateTarget(input.communityId, "write");
      if (target.scope !== null) {
        if (
          !(await within(target.scope, MEMBER_CERTIFICATE_LIMIT, key, input.communityId, userId))
        ) {
          return { kind: "rate_limited" };
        }
      }
      if (!target.ok) {
        return { kind: "not_available" };
      }
      const scope = target.scope;
      const outcome = await deps.checkout("app", (sql) =>
        withAppTransaction(sql as Parameters<typeof withAppTransaction>[0], scope, async (tx) => {
          const access = await memberAccess(tx, userId);
          if (access.kind !== "ok") {
            return "unauthorized" as const;
          }
          return cancelRequestIn(tx, records.files(sql), scope, {
            contactId: access.personId,
            userId,
            requestId: input.requestId.toLowerCase(),
          });
        }),
      );
      if (outcome === "unauthorized") {
        return { kind: "unauthorized" };
      }
      if (outcome === "cancelled") {
        await sweepCertificateFiles(scope);
      }
      return { kind: outcome };
    } catch {
      return { kind: "unavailable" };
    }
  };

  // ---- Family members (A10d3b, ADR 0044) -----------------------------------------------------

  // Order of checks, every call: a malformed id (remove only), the member session and its
  // community, the limit (add and remove), the community (mobile listing and household records),
  // then memberAccess, then the people module. A refusal of a remove is a returned value, so its
  // transaction commits and the denial row stays; a refusal of an add throws, so it rolls back.

  const familyList: MemberHandlers["familyList"] = async (input) => {
    try {
      const userId = await memberUserOf(input.communityId, input.accessToken);
      if (userId === null) {
        return { kind: "unauthenticated" };
      }
      const target = await certificateTarget(input.communityId, "read");
      if (!target.ok) {
        return { kind: "not_available" };
      }
      const held = await inCommunity(target.scope, async (tx) => {
        const access = await memberAccess(tx, userId);
        if (access.kind !== "ok") {
          return null;
        }
        return listFamilyIn(tx, deps.kms(), deps.keyArn, { callerPersonId: access.personId });
      });
      if (held === null) {
        return { kind: "unauthorized" };
      }
      return {
        kind: "list",
        familyId: held.familyId,
        familyName: held.familyName,
        members: held.members.map((person) => ({
          id: person.personId,
          name: displayName(person.givenName, person.familyName),
          relationship: person.relationship,
          email: person.email,
          phone: person.phone,
          gender:
            person.gender === null
              ? null
              : `${person.gender.slice(0, 1).toUpperCase()}${person.gender.slice(1)}`,
          dob: person.dateOfBirth,
          address: person.address,
          avatarInitials: initialsOf(person.givenName, person.familyName),
        })),
      };
    } catch {
      return { kind: "unavailable" };
    }
  };

  const familyAdd: MemberHandlers["familyAdd"] = async (input) => {
    try {
      const userId = await memberUserOf(input.communityId, input.accessToken);
      if (userId === null) {
        return { kind: "unauthenticated" };
      }
      const key = deps.config.limiterKey;
      if (key === undefined || key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES) {
        return { kind: "unavailable" };
      }
      const target = await certificateTarget(input.communityId, "write");
      if (target.scope !== null) {
        if (!(await within(target.scope, MEMBER_FAMILY_LIMIT, key, input.communityId, userId))) {
          return { kind: "rate_limited" };
        }
      }
      if (!target.ok) {
        return { kind: "not_available" };
      }
      const scope = target.scope;
      let namesFromParts = false;
      try {
        const outcome = await inCommunity(scope, async (tx) => {
          const access = await memberAccess(tx, userId);
          if (access.kind !== "ok") {
            return { kind: "unauthorized" } as const;
          }
          const parsed = parseFamilyAddBody(input.body, deps.now(), splitAtLastSpace);
          if (!parsed.ok) {
            return { kind: "invalid", errors: parsed.errors } as const;
          }
          namesFromParts = parsed.value.namesFromParts;
          const fields = parsed.value;
          const added = await addFamilyMemberIn(tx, deps.kms(), deps.keyArn, {
            now: deps.now(),
            actorUserId: userId,
            callerPersonId: access.personId,
            relationship: fields.relationship,
            givenName: fields.givenName,
            familyName: fields.familyName,
            dateOfBirth: fields.dateOfBirth,
            birthYear: fields.birthYear,
            isChild: fields.isChild,
            gender: fields.gender,
            email: fields.email,
            phone: fields.phone,
            address: fields.address,
          });
          return { kind: "added", added } as const;
        });
        if (outcome.kind === "added") {
          return {
            kind: "added",
            id: outcome.added.personId,
            name: displayName(outcome.added.givenName, outcome.added.familyName),
            relationship: outcome.added.relationship,
          };
        }
        return outcome;
      } catch (error) {
        // The people module's refusals carry a code and nothing else; the transaction rolled back.
        if (error instanceof PeopleError) {
          if (error.code === "add_limit_reached") {
            return { kind: "limit_reached" };
          }
          const errors = fieldErrorFor(error.code, namesFromParts);
          if (errors !== null) {
            return { kind: "invalid", errors };
          }
        }
        throw error;
      }
    } catch {
      return { kind: "unavailable" };
    }
  };

  const familyRemove: MemberHandlers["familyRemove"] = async (input) => {
    try {
      // A malformed id answers before anything is read, the session included.
      if (!UUID_PATTERN.test(input.memberId)) {
        return { kind: "not_found" };
      }
      const userId = await memberUserOf(input.communityId, input.accessToken);
      if (userId === null) {
        return { kind: "unauthenticated" };
      }
      const key = deps.config.limiterKey;
      if (key === undefined || key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES) {
        return { kind: "unavailable" };
      }
      const target = await certificateTarget(input.communityId, "write");
      if (target.scope !== null) {
        if (!(await within(target.scope, MEMBER_FAMILY_LIMIT, key, input.communityId, userId))) {
          return { kind: "rate_limited" };
        }
      }
      if (!target.ok) {
        return { kind: "not_available" };
      }
      const outcome = await inCommunity(target.scope, async (tx) => {
        const access = await memberAccess(tx, userId);
        if (access.kind !== "ok") {
          return { kind: "unauthorized" } as const;
        }
        // A refusal is a value: this transaction commits, and its denial row with it.
        return removeFamilyMemberIn(tx, {
          now: deps.now(),
          actorUserId: userId,
          callerPersonId: access.personId,
          targetPersonId: input.memberId.toLowerCase(),
        });
      });
      if (outcome.kind === "unauthorized") {
        return outcome;
      }
      if (outcome.kind === "removed") {
        return { kind: "removed" };
      }
      return { kind: outcome.code };
    } catch {
      return { kind: "unavailable" };
    }
  };

  // ---- The second step and the member's own children (A10d3e, ADR 0045) ----------------------

  // Order of checks, every call: a malformed id (remove only), the member session and its
  // community, the limit, the community (mobile listing, household records and the passkey
  // settings), an active member linked to a visible adult contact, the second step, then the work.
  // Nothing here reads a child before the second step has passed.

  type StepCaller = {
    readonly kind: "go";
    readonly userId: string;
    readonly accessToken: string;
    readonly scope: FormScope;
    readonly config: MemberPasskeyConfig;
  };

  /** The checks up to the active member. */
  async function stepCaller(
    input: SessionInput,
    mode: "read" | "write",
    rule: RateLimitRule,
  ): Promise<StepCaller | MemberStepRefusal> {
    const userId = await memberUserOf(input.communityId, input.accessToken);
    if (userId === null || input.accessToken === undefined) {
      return { kind: "unauthenticated" };
    }
    const key = deps.config.limiterKey;
    if (key === undefined || key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES) {
      return { kind: "unavailable" };
    }
    const target = await certificateTarget(input.communityId, mode);
    if (target.scope !== null) {
      if (!(await within(target.scope, rule, key, input.communityId, userId))) {
        return { kind: "rate_limited" };
      }
    }
    const config = deps.passkey;
    if (!target.ok || config === undefined) {
      return { kind: "not_available" };
    }
    const access = await inCommunity(target.scope, (tx) => memberAccess(tx, userId));
    if (access.kind !== "ok") {
      return { kind: "unauthorized" };
    }
    return { kind: "go", userId, accessToken: input.accessToken, scope: target.scope, config };
  }

  const stepInput = (caller: StepCaller, communityId: string) => ({
    accessToken: caller.accessToken,
    communityId,
    now: deps.now(),
  });

  const stepOpen = (caller: StepCaller, communityId: string): Promise<boolean> =>
    identity((sql) =>
      isMemberStepOpen(sql, deps.kms(), deps.keyArn, stepInput(caller, communityId)),
    );

  const passkeyDeps: MemberPasskeyDeps = {
    mail: deps.accountMail,
    // A failed notice is logged by its kind only.
    log: (fields) => {
      deps.report(fields.event, { errorClass: fields.kind });
    },
  };

  const secondStepState: MemberHandlers["secondStepState"] = async (input) => {
    try {
      const caller = await stepCaller(input, "read", MEMBER_CHILDREN_LIMIT);
      if (caller.kind !== "go") {
        return caller;
      }
      const state = await identity((sql) =>
        memberStepState(sql, deps.kms(), deps.keyArn, stepInput(caller, input.communityId)),
      );
      if (state.outcome === "refused") {
        return { kind: "unauthenticated" };
      }
      return {
        kind: "state",
        setUp: state.setUp,
        openUntil: state.openUntil,
        canSetUp: state.canSetUp,
      };
    } catch {
      return { kind: "unavailable" };
    }
  };

  const secondStepSetUpOptions: MemberHandlers["secondStepSetUpOptions"] = async (input) => {
    try {
      const caller = await stepCaller(input, "read", MEMBER_SECOND_STEP_LIMIT);
      if (caller.kind !== "go") {
        return caller;
      }
      const begun = await identity((sql) =>
        beginMemberPasskeySetUp(sql, deps.kms(), deps.keyArn, {
          ...stepInput(caller, input.communityId),
          config: caller.config,
        }),
      );
      if (begun.outcome === "started") {
        return { kind: "options", options: begun.options };
      }
      return { kind: begun.outcome === "refused" ? "unauthenticated" : begun.outcome };
    } catch {
      return { kind: "unavailable" };
    }
  };

  const secondStepSetUp: MemberHandlers["secondStepSetUp"] = async (input) => {
    try {
      const caller = await stepCaller(input, "read", MEMBER_SECOND_STEP_LIMIT);
      if (caller.kind !== "go") {
        return caller;
      }
      // A field that is missing, too long or not base64url is sent on as no bytes: the module's
      // own order of refusals holds, and no bytes are never confirmed.
      const parsed = appPasskeySetUpBody.safeParse(input.body);
      const bytes = (value: string | undefined) => bytesFrom(value ?? "");
      const finished = await identity((sql) =>
        finishMemberPasskeySetUp(
          sql,
          deps.kms(),
          deps.keyArn,
          {
            ...stepInput(caller, input.communityId),
            config: caller.config,
            clientDataJSON: bytes(parsed.data?.clientDataJSON),
            attestationObject: bytes(parsed.data?.attestationObject),
          },
          passkeyDeps,
        ),
      );
      if (finished.outcome === "set_up") {
        return { kind: "open", openUntil: finished.openUntil };
      }
      return { kind: finished.outcome === "refused" ? "unauthenticated" : finished.outcome };
    } catch {
      return { kind: "unavailable" };
    }
  };

  const secondStepConfirmOptions: MemberHandlers["secondStepConfirmOptions"] = async (input) => {
    try {
      const caller = await stepCaller(input, "read", MEMBER_SECOND_STEP_LIMIT);
      if (caller.kind !== "go") {
        return caller;
      }
      const begun = await identity((sql) =>
        beginMemberPasskeyConfirm(sql, deps.kms(), deps.keyArn, {
          ...stepInput(caller, input.communityId),
          config: caller.config,
        }),
      );
      if (begun.outcome === "started") {
        return { kind: "options", options: begun.options };
      }
      return { kind: begun.outcome === "refused" ? "unauthenticated" : begun.outcome };
    } catch {
      return { kind: "unavailable" };
    }
  };

  const secondStepConfirm: MemberHandlers["secondStepConfirm"] = async (input) => {
    try {
      const caller = await stepCaller(input, "read", MEMBER_SECOND_STEP_LIMIT);
      if (caller.kind !== "go") {
        return caller;
      }
      const parsed = appPasskeyConfirmBody.safeParse(input.body);
      const bytes = (value: string | undefined) => bytesFrom(value ?? "");
      const finished = await identity((sql) =>
        finishMemberPasskeyConfirm(sql, deps.kms(), deps.keyArn, {
          ...stepInput(caller, input.communityId),
          config: caller.config,
          credentialId: bytes(parsed.data?.credentialId),
          clientDataJSON: bytes(parsed.data?.clientDataJSON),
          authenticatorData: bytes(parsed.data?.authenticatorData),
          signature: bytes(parsed.data?.signature),
        }),
      );
      if (finished.outcome === "confirmed") {
        return { kind: "open", openUntil: finished.openUntil };
      }
      return { kind: finished.outcome === "refused" ? "unauthenticated" : finished.outcome };
    } catch {
      return { kind: "unavailable" };
    }
  };

  const myChildren: MemberHandlers["myChildren"] = async (input) => {
    try {
      const caller = await stepCaller(input, "read", MEMBER_CHILDREN_LIMIT);
      if (caller.kind !== "go") {
        return caller;
      }
      if (!(await stepOpen(caller, input.communityId))) {
        return { kind: "second_step_required" };
      }
      // The audit row is written in this transaction: without it no child is returned.
      return await inCommunity(caller.scope, async (tx): Promise<MyChildrenResult> => {
        const access = await memberAccess(tx, caller.userId);
        if (access.kind !== "ok") {
          return { kind: "unauthorized" };
        }
        const held = await listOwnChildrenIn(tx, deps.kms(), deps.keyArn, {
          now: deps.now(),
          actorUserId: caller.userId,
          callerPersonId: access.personId,
        });
        return { kind: "children", children: held.children };
      });
    } catch {
      return { kind: "unavailable" };
    }
  };

  const myChildRemove: MemberHandlers["myChildRemove"] = async (input) => {
    try {
      // A malformed id answers before anything is read, the session included.
      if (!UUID_PATTERN.test(input.childId)) {
        return { kind: "not_found" };
      }
      const caller = await stepCaller(input, "write", MEMBER_FAMILY_LIMIT);
      if (caller.kind !== "go") {
        return caller;
      }
      if (!(await stepOpen(caller, input.communityId))) {
        return { kind: "second_step_required" };
      }
      return await inCommunity(caller.scope, async (tx): Promise<MyChildRemoveResult> => {
        const access = await memberAccess(tx, caller.userId);
        if (access.kind !== "ok") {
          return { kind: "unauthorized" };
        }
        // A refusal is a value: this transaction commits, and its denial row with it.
        const outcome = await removeOwnChildIn(tx, deps.kms(), deps.keyArn, {
          now: deps.now(),
          actorUserId: caller.userId,
          callerPersonId: access.personId,
          childPersonId: input.childId.toLowerCase(),
        });
        return { kind: outcome.kind === "removed" ? "removed" : "not_found" };
      });
    } catch {
      return { kind: "unavailable" };
    }
  };

  return {
    signedInPerson,
    givingHistory,
    secondStepState,
    secondStepSetUpOptions,
    secondStepSetUp,
    secondStepConfirmOptions,
    secondStepConfirm,
    myChildren,
    myChildRemove,
    start,
    verify,
    register,
    remove,
    rsvp,
    myRsvps,
    rsvpStatus,
    certificateRequest,
    certificateHistory,
    certificateCancel,
    familyList,
    familyAdd,
    familyRemove,
  };
}

/** The refusals every route answers the same way. */
function refusalAnswer(result: MemberRefusal): Response {
  if (result.kind === "not_available") {
    return notFound();
  }
  return result.kind === "rate_limited" ? rateLimited() : unavailable();
}

/**
 * The parishioner's sign-in, register and delete routes (ADR 0039, ADR 0040). All are POST on the
 * API hostname, take the community's id in the body, and share the public target steps in read
 * mode: an unknown, suspended or unentitled community answers the same bare 404. Every answer is
 * `no-store`. Logs carry the route pattern, the status and the request id, and never a value.
 * The rules are in `memberHandlers`; this layer parses the request and shapes the answer.
 */
export function memberRoutes(deps: MemberRouteDeps): GateRoute[] {
  const handlers = memberHandlers(deps);

  /** What every route does first: the hostname and the JSON body. */
  async function open<B>(
    request: Request,
    parse: (value: unknown) => B | null,
  ): Promise<
    { readonly ok: false; readonly response: Response } | { readonly ok: true; readonly body: B }
  > {
    if (!onApiHostname(request, deps.apiHostname)) {
      await request.body?.cancel().catch(() => undefined);
      return { ok: false, response: bare(404) };
    }
    if (!isJsonRequest(request)) {
      return { ok: false, response: bare(415) };
    }
    const read = await readJsonBody(request);
    const body = read.ok ? parse(read.value) : null;
    if (body === null) {
      return { ok: false, response: bare(400) };
    }
    return { ok: true, body };
  }

  const callerOf = (request: Request): MemberCaller => ({
    address: request.headers.get(CLIENT_IP_HEADER)?.trim(),
  });

  const finish =
    (pattern: string) =>
    (response: Response): Response => {
      // The pattern, never the path or the body: no address, code, token or community id.
      deps.log("request", {
        path: pattern,
        status: response.status,
        requestId: getRequestContext().requestId,
      });
      return response;
    };

  const start: GateRoute["handle"] = async (request) => {
    const done = finish(MEMBER_AUTH_START);
    try {
      const opened = await open(request, (value) => {
        const parsed = memberStartBody.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!opened.ok) {
        return done(opened.response);
      }
      const { body } = opened;
      const result = await handlers.start({
        communityId: body.community,
        email: body.email,
        ...callerOf(request),
      });
      return done(result.kind === "started" ? bare(204) : refusalAnswer(result));
    } catch {
      return done(unavailable());
    }
  };

  const verify: GateRoute["handle"] = async (request) => {
    const done = finish(MEMBER_AUTH_VERIFY);
    try {
      const opened = await open(request, (value) => {
        const parsed = memberVerifyBody.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!opened.ok) {
        return done(opened.response);
      }
      const { body } = opened;
      const result = await handlers.verify({
        communityId: body.community,
        email: body.email,
        code: body.code,
        ...callerOf(request),
      });
      switch (result.kind) {
        case "signed_in":
          return done(
            jsonAnswer(200, {
              token: result.token,
              expiresIn: MEMBER_TOKEN_SECONDS,
              user: result.user,
            }),
          );
        case "code_invalid":
          return done(memberError(422, "code_invalid"));
        case "blocked":
          return done(memberError(403, "account_blocked"));
        default:
          return done(refusalAnswer(result));
      }
    } catch {
      return done(unavailable());
    }
  };

  const register: GateRoute["handle"] = async (request) => {
    const done = finish(MEMBER_REGISTER);
    try {
      const opened = await open(request, (value) => {
        const parsed = memberRegisterBody.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!opened.ok) {
        return done(opened.response);
      }
      const { body } = opened;
      const result = await handlers.register({
        communityId: body.community,
        name: body.name,
        email: body.email,
        phone: body.phone,
        ...callerOf(request),
      });
      return done(result.kind === "registered" ? bare(204) : refusalAnswer(result));
    } catch {
      return done(unavailable());
    }
  };

  const remove: GateRoute["handle"] = async (request) => {
    const done = finish(MEMBER_ACCOUNT_DELETE);
    try {
      const opened = await open(request, (value) => {
        const parsed = memberDeleteBody.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!opened.ok) {
        return done(opened.response);
      }
      const { body } = opened;
      const result = await handlers.remove({
        communityId: body.community,
        accessToken: bearer(request),
        ...callerOf(request),
      });
      switch (result.kind) {
        case "deleted":
          return done(jsonAnswer(200, { deleted: true }));
        case "unauthenticated":
          return done(bare(401));
        case "staff_account":
          return done(memberError(403, "staff_account"));
        case "sole_guardian":
          return done(memberError(409, "sole_guardian"));
        default:
          return done(refusalAnswer(result));
      }
    } catch {
      return done(unavailable());
    }
  };

  const route = (pattern: string, handle: GateRoute["handle"]): GateRoute => ({
    method: "POST",
    pattern,
    surface: "tenant",
    billing: "exempt",
    apiOnly: true,
    handle,
  });

  return [
    route(MEMBER_AUTH_START, start),
    route(MEMBER_AUTH_VERIFY, verify),
    route(MEMBER_REGISTER, register),
    route(MEMBER_ACCOUNT_DELETE, remove),
  ];
}
