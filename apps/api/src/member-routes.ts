import { AccessError, enrolMember, memberAccess, selfDeleteMember } from "@community-hub/access";
import { readCommunityFacts } from "@community-hub/community-info";
import {
  MEMBER_TOKEN_SECONDS,
  memberDeleteBody,
  memberRegisterBody,
  memberStartBody,
  memberVerifyBody,
} from "@community-hub/contracts/member";
import type { KmsPort } from "@community-hub/crypto";
import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import type { FormScope, FormsRateLimiter, RateLimitRule } from "@community-hub/forms";
import {
  closeAccount,
  createMemberSession,
  endMemberSessions,
  findUserByEmail,
  isLiveOperator,
  readSession,
  readUserEmails,
  startMemberSignIn,
  verifyMemberSignIn,
  type MemberAccountMail,
  type OtpMail,
} from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import {
  PeopleError,
  adultAddressInUse,
  createPerson,
  findVisibleAdultByEmail,
  findVisibleAdultById,
  openCommunityKeySession,
} from "@community-hub/people";

import { bearer } from "./auth-routes.js";
import type { Checkout } from "./checkout.js";
import type { DeferredTracker } from "./deferred.js";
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

/**
 * The parishioner's sign-in, register and delete routes (ADR 0039, ADR 0040). All are POST on the
 * API hostname, take the community's id in the body, and share the public target steps in read
 * mode: an unknown, suspended or unentitled community answers the same bare 404. Every answer is
 * `no-store`. Logs carry the route pattern, the status and the request id, and never a value.
 */
export function memberRoutes(deps: MemberRouteDeps): GateRoute[] {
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

  /** What every route does first: the hostname, the JSON body and the limiter's inputs. */
  async function open<B>(
    request: Request,
    parse: (value: unknown) => B | null,
    /** Runs after the body parses and before the limiter's inputs: a session route refuses here. */
    authenticate?: (body: B) => Promise<Response | null>,
  ): Promise<
    | { readonly ok: false; readonly response: Response }
    | {
        readonly ok: true;
        readonly body: B;
        readonly key: Uint8Array;
        readonly address: string;
      }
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
    const refused = authenticate === undefined ? null : await authenticate(body);
    if (refused !== null) {
      return { ok: false, response: refused };
    }
    const key = deps.config.limiterKey;
    const address = request.headers.get(CLIENT_IP_HEADER)?.trim();
    if (
      key === undefined ||
      key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES ||
      address === undefined ||
      address.length === 0 ||
      address.length > 64
    ) {
      return { ok: false, response: unavailable() };
    }
    return { ok: true, body, key, address };
  }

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
      const { body, key, address } = opened;
      const target = await resolvePublicTarget(targetDeps, {
        communityId: body.community,
        origin: undefined,
        entitlement: MEMBER_ENTITLEMENT,
        mode: "read",
        find: async (tx, scope) => {
          const emailBidx = await addressIndex(tx, body.email);
          const contact =
            emailBidx === null ? null : await findVisibleAdultByEmail(tx, { emailBidx });
          const facts = await readCommunityFacts(tx, scope);
          return { siteTitle: facts.siteTitle ?? "your parish", contact: contact !== null };
        },
      });
      if (target.scope !== null) {
        if (!(await within(target.scope, MEMBER_AUTH_LIMIT, key, body.community, address))) {
          return done(rateLimited());
        }
      }
      if (!target.ok) {
        return done(notFound());
      }
      // Everything that depends on the address belongs to the account or the contact (the account
      // lookup, the link check, the code and the send) runs after the answer, so the time to
      // answer does not tell a contact from anyone else. The answer is 204 for every address.
      const scope = target.scope;
      const siteTitle = target.target.siteTitle;
      const isContact = target.target.contact;
      deps.deferred.run(async () => {
        try {
          const user = await identity((sql) =>
            findUserByEmail(sql, deps.kms(), deps.keyArn, { email: body.email }).catch(() => null),
          );
          const access = await inCommunity(scope, (tx) =>
            memberAccess(tx, user?.userId ?? NIL_UUID),
          );
          const eligible = isContact || access.kind !== "none";
          const started = await identity((sql) =>
            startMemberSignIn(sql, deps.kms(), deps.keyArn, deps.mail, {
              email: body.email,
              communityId: body.community,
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
      return done(bare(204));
    } catch {
      return done(unavailable());
    }
  };

  // ---- verify --------------------------------------------------------------------------------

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
      const { body, key, address } = opened;
      const target = await resolvePublicTarget(targetDeps, {
        communityId: body.community,
        origin: undefined,
        entitlement: MEMBER_ENTITLEMENT,
        mode: "read",
        find: async (tx) => ({ emailBidx: await addressIndex(tx, body.email) }),
      });
      if (target.scope !== null) {
        if (!(await within(target.scope, MEMBER_AUTH_LIMIT, key, body.community, address))) {
          return done(rateLimited());
        }
      }
      if (!target.ok) {
        return done(notFound());
      }
      const now = deps.now();
      // 1. The code. A wrong code never reaches the block check, so the block is not revealed.
      const verified = await identity((sql) =>
        verifyMemberSignIn(sql, deps.kms(), deps.keyArn, {
          email: body.email,
          code: body.code,
          communityId: body.community,
          now,
        }),
      );
      if (verified === null) {
        return done(memberError(422, "code_invalid"));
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
        return done(memberError(403, "account_blocked"));
      }
      if (enrolled.kind === "no_contact") {
        return done(memberError(422, "code_invalid"));
      }
      // 3. The session.
      const session = await identity((sql) =>
        createMemberSession(sql, deps.kms(), deps.keyArn, {
          userId: verified.userId,
          orgId: target.scope.orgId,
          communityId: body.community,
          now,
        }),
      );
      return done(
        jsonAnswer(200, {
          token: session.accessToken,
          expiresIn: MEMBER_TOKEN_SECONDS,
          user: {
            id: verified.userId,
            name: `${enrolled.contact.givenName} ${enrolled.contact.familyName}`.trim(),
            email: verified.email,
          },
        }),
      );
    } catch {
      return done(unavailable());
    }
  };

  // ---- register ------------------------------------------------------------------------------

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
      const { body, key, address } = opened;
      const target = await resolvePublicTarget(targetDeps, {
        communityId: body.community,
        origin: undefined,
        entitlement: MEMBER_ENTITLEMENT,
        mode: "read",
        find: () => Promise.resolve(true),
      });
      if (target.scope !== null) {
        if (!(await within(target.scope, MEMBER_REGISTER_LIMIT, key, body.community, address))) {
          return done(rateLimited());
        }
      }
      if (!target.ok) {
        return done(notFound());
      }
      // The save runs after the answer, so the time to answer does not tell a new address from one
      // a contact already holds.
      const scope = target.scope;
      deps.deferred.run(async () => {
        try {
          await inCommunity(scope, (tx) => registerContact(tx, body));
        } catch (error) {
          deps.report("member_register_failed", { errorClass: errorClassOf(error) });
        }
      });
      return done(bare(204));
    } catch {
      return done(unavailable());
    }
  };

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

  const remove: GateRoute["handle"] = async (request) => {
    const done = finish(MEMBER_ACCOUNT_DELETE);
    try {
      let userId = "";
      const opened = await open(
        request,
        (value) => {
          const parsed = memberDeleteBody.safeParse(value);
          return parsed.success ? parsed.data : null;
        },
        async (body) => {
          const token = bearer(request);
          const session =
            token === undefined
              ? null
              : await identity((sql) =>
                  readSession(sql, deps.kms(), deps.keyArn, {
                    accessToken: token,
                    now: deps.now(),
                    kinds: ["member"],
                  }),
                );
          if (
            session === null ||
            session.member === undefined ||
            session.member.communityId.toLowerCase() !== body.community.toLowerCase()
          ) {
            return bare(401);
          }
          userId = session.userId;
          return null;
        },
      );
      if (!opened.ok) {
        return done(opened.response);
      }
      const { body, key, address } = opened;
      const target = await resolvePublicTarget(targetDeps, {
        communityId: body.community,
        origin: undefined,
        entitlement: MEMBER_ENTITLEMENT,
        mode: "read",
        find: () => Promise.resolve(true),
      });
      if (target.scope !== null) {
        if (!(await within(target.scope, MEMBER_AUTH_LIMIT, key, body.community, address))) {
          return done(rateLimited());
        }
      }
      if (!target.ok) {
        return done(notFound());
      }
      const scope = target.scope;
      // 1. The per-call re-check, in the community.
      const access = await inCommunity(scope, (tx) => memberAccess(tx, userId));
      if (access.kind !== "ok") {
        return done(bare(401));
      }
      // 2. The address the account has now, for the confirmation. 3. An operator is refused.
      const held = await identity(async (sql) => ({
        email: (await readUserEmails(sql, deps.kms(), deps.keyArn, [userId])).get(userId),
        operator: await isLiveOperator(sql, { userId }),
      }));
      if (held.operator) {
        return done(memberError(403, "staff_account"));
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
            return done(memberError(403, "staff_account"));
          }
          if (error.code === "sole_guardian") {
            return done(memberError(409, "sole_guardian"));
          }
          if (error.code === "not_linked") {
            return done(bare(401));
          }
        }
        throw error;
      }
      // 5. After the commit: close an account nothing else uses, or end this community's sessions.
      // A failure is logged with the account id and never undoes the deletion.
      try {
        if (outcome.stillUsed) {
          await identity((sql) =>
            endMemberSessions(sql, { userId, communityId: body.community, now: deps.now() }),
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
        deps.deferred.run(async () => {
          try {
            await deps.accountMail.sendDeleted({ to, siteTitle });
          } catch (error) {
            deps.report("member_account_mail_failed", { errorClass: errorClassOf(error) });
          }
        });
      }
      return done(jsonAnswer(200, { deleted: true }));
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
