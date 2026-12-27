import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { acceptInvitation, bootstrapOwner, createInvitation } from "@community-hub/access";
import { MemoryInvitationAddresses } from "@community-hub/access/testing";
import { newId, withAppTransaction } from "@community-hub/db";
import { suspendCommunity } from "@community-hub/tenancy";
import { withRequest } from "@community-hub/kernel";
import { createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CLOCK,
  KEY_ARN,
  REQUEST_ID,
  createCompatHarness,
  type CompatWorld,
} from "../test-support/compat-harness.js";
import {
  DEACTIVATED_MESSAGE,
  DELETED_MESSAGE,
  INVALID_CODE_MESSAGE,
  SEND_OTP_MESSAGE,
  SESSION_EXPIRED_MESSAGE,
  SOLE_GUARDIAN_MESSAGE,
  STAFF_MESSAGE,
  compatAuthRoutes,
} from "./auth-routes.js";
import { NOT_AVAILABLE_MESSAGE, TOO_MANY_MESSAGE } from "./router.js";

// Task 4 of the mobile compatibility router plan: the legacy sign-in, register and delete calls
// through the real routes, over a real database and a local KMS. Everything is synthetic.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

describe("compat auth routes, real database", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    await h.start();
    h.setRoutes(compatAuthRoutes(h.compatDeps, h.handlers));
  });
  afterAll(async () => {
    await h.stop();
  });

  const json = (answer: { json: Record<string, unknown> | null }) => answer.json;

  // A role reaches an app member only through an invitation they accept.
  async function roleByInvitation(w: CompatWorld, inviter: string, userId: string) {
    const stub = new MemoryInvitationAddresses(() => CLOCK);
    const invitationId = newId();
    const address = `staff-${invitationId.slice(-12)}@example.test`;
    const inWorld = <T>(run: Parameters<typeof withAppTransaction<T>>[2]) =>
      withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(h.app, w, run));
    const created = await inWorld((tx) =>
      createInvitation(tx, stub, {
        invitationId,
        actorUserId: inviter,
        address,
        roleKey: "community_admin",
        now: CLOCK,
      }),
    );
    stub.userAddresses.set(userId, address);
    await inWorld((tx) =>
      acceptInvitation(tx, stub, {
        token: created.token,
        code: created.code,
        userId,
        now: CLOCK,
      }),
    );
  }

  describe("send-otp", () => {
    it("answers 200 with Laravel's message for a known and an unknown address alike, and sends one code", async () => {
      const w = await h.world("otp");
      const known = h.address();
      await h.contact(w, { email: known });
      h.sent.length = 0;
      const a = await h.call(w, "POST", "/api/mobile/auth/send-otp", { json: { email: known } });
      const b = await h.call(w, "POST", "/api/mobile/auth/send-otp", {
        json: { email: h.address() },
      });
      await h.drain();
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(json(a)).toEqual({ success: true, message: SEND_OTP_MESSAGE });
      expect(a.text).toBe(b.text);
      expect(a.headers.get("cache-control")).toBe("no-store");
      expect(h.sent.map((s) => s.to)).toEqual([known]);
    });

    it("answers 422 {success:false, message} for a bad, missing or non-JSON body", async () => {
      const w = await h.world("otp-bad");
      const missing = await h.call(w, "POST", "/api/mobile/auth/send-otp", { json: {} });
      const bad = await h.call(w, "POST", "/api/mobile/auth/send-otp", {
        json: { email: "not-an-address" },
      });
      const text = await h.call(w, "POST", "/api/mobile/auth/send-otp", { raw: "email=a@b.test" });
      const empty = await h.call(w, "POST", "/api/mobile/auth/send-otp");
      expect([missing.status, bad.status, text.status, empty.status]).toEqual([422, 422, 422, 422]);
      expect(json(missing)).toEqual({ success: false, message: "The email field is required." });
      expect(json(bad)).toEqual({
        success: false,
        message: "The email field must be a valid email address.",
      });
      expect(json(text)).toEqual(json(missing));
      expect(json(empty)).toEqual(json(missing));
    });

    it("needs no content type", async () => {
      const w = await h.world("otp-ct");
      const email = h.address();
      await h.contact(w, { email });
      const answer = await h.call(w, "POST", "/api/mobile/auth/send-otp", {
        raw: JSON.stringify({ email }),
        headers: { "content-type": "text/plain" },
      });
      expect(answer.status).toBe(200);
    });

    it("is the same at /api/v1/...", async () => {
      const w = await h.world("otp-v1");
      const email = h.address();
      await h.contact(w, { email });
      const a = await h.call(w, "POST", "/api/mobile/auth/send-otp", { json: { email } });
      const b = await h.call(w, "POST", "/api/v1/mobile/auth/send-otp", { json: { email } });
      await h.drain();
      expect(b.status).toBe(a.status);
      expect(b.text).toBe(a.text);
    });
  });

  describe("verify-otp", () => {
    it("signs a known parishioner in: Laravel's shape with a core token and a UUID id", async () => {
      const w = await h.world("verify");
      const email = h.address();
      await h.contact(w, { email, name: ["Ada", "Lovelace"] });
      const { json: body } = await h.signIn(w, email);
      expect(body).toMatchObject({
        success: true,
        message: "Login successful",
        user: { name: "Ada Lovelace", email, avatar: null },
      });
      expect(typeof body.token).toBe("string");
      expect((body.user as { id: string }).id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("answers 422 'Invalid or expired verification code.' for a wrong code, an unknown address, a locked-out code and a non-digit code", async () => {
      const w = await h.world("verify-bad");
      const email = h.address();
      await h.contact(w, { email });
      const code = await h.codeFor(w, email);
      const wrong = code === "000000" ? "111111" : "000000";
      const messages: unknown[] = [];
      const wrongAnswer = await h.call(w, "POST", "/api/mobile/auth/verify-otp", {
        json: { email, code: wrong },
      });
      expect(wrongAnswer.status).toBe(422);
      messages.push(wrongAnswer.text);
      const unknown = await h.call(w, "POST", "/api/mobile/auth/verify-otp", {
        json: { email: h.address(), code: "123456" },
      });
      expect(unknown.status).toBe(422);
      messages.push(unknown.text);
      // Locked out: a few more wrong tries, then even the right code is refused alike.
      for (let i = 0; i < 6; i += 1) {
        await h.call(w, "POST", "/api/mobile/auth/verify-otp", { json: { email, code: wrong } });
      }
      const locked = await h.call(w, "POST", "/api/mobile/auth/verify-otp", {
        json: { email, code },
      });
      expect(locked.status).toBe(422);
      messages.push(locked.text);
      const letters = await h.call(w, "POST", "/api/mobile/auth/verify-otp", {
        json: { email, code: "abcdef" },
      });
      expect(letters.status).toBe(422);
      messages.push(letters.text);
      for (const text of messages) {
        expect(JSON.parse(text as string)).toEqual({
          success: false,
          message: INVALID_CODE_MESSAGE,
        });
      }
    });

    it("answers 422 with Laravel's words for a missing or short code", async () => {
      const w = await h.world("verify-shape");
      const email = h.address();
      const none = await h.call(w, "POST", "/api/mobile/auth/verify-otp", { json: { email } });
      const short = await h.call(w, "POST", "/api/mobile/auth/verify-otp", {
        json: { email, code: "123" },
      });
      expect(none.status).toBe(422);
      expect(json(none)).toEqual({ success: false, message: "The code field is required." });
      expect(short.status).toBe(422);
      expect(json(short)).toEqual({
        success: false,
        message: "The code field must be 6 characters.",
      });
    });

    it("answers 403 'This account has been deactivated.' for a blocked account after a correct code", async () => {
      const w = await h.world("verify-block");
      const email = h.address();
      await h.contact(w, { email });
      const first = await h.signIn(w, email);
      await h.direct`
        update app.organisation_members set status = 'deactivated'
        where org_id = ${w.orgId}::uuid and user_id = ${first.userId}::uuid
      `;
      const code = await h.codeFor(w, email);
      const answer = await h.call(w, "POST", "/api/v1/mobile/auth/verify-otp", {
        json: { email, code },
      });
      expect(answer.status).toBe(403);
      expect(json(answer)).toEqual({ success: false, message: DEACTIVATED_MESSAGE });
    });
  });

  describe("register", () => {
    it("answers {status:'success', message} and makes the contact, from the host and not from community_slug", async () => {
      const w = await h.world("reg");
      const other = await h.world("reg-other");
      const email = h.address();
      const answer = await h.call(w, "POST", "/api/mobile-app/register", {
        json: { name: "Mary Ann Smith", email, community_slug: other.slug },
      });
      await h.drain();
      expect(answer.status).toBe(200);
      expect(json(answer)).toEqual({ status: "success", message: "Registration successful." });
      const here =
        await h.direct`select count(*)::int as n from app.persons where org_id = ${w.orgId}::uuid`;
      const there =
        await h.direct`select count(*)::int as n from app.persons where org_id = ${other.orgId}::uuid`;
      expect(here[0]?.n).toBe(1);
      expect(there[0]?.n).toBe(0);
      const row = await h.direct`
        select given_name, family_name, source from app.persons where org_id = ${w.orgId}::uuid
      `;
      expect(row[0]).toMatchObject({
        given_name: "Mary Ann",
        family_name: "Smith",
        source: "mobile_app",
      });
    });

    it("drops a phone over 30 characters and still makes the contact", async () => {
      const w = await h.world("reg-phone");
      const email = h.address();
      const answer = await h.call(w, "POST", "/api/v1/mobile-app/register", {
        json: { name: "Pat Long", email, phone: "0".repeat(31) },
      });
      await h.drain();
      expect(answer.status).toBe(200);
      const rows = await h.direct`
        select phone_bidx from app.persons where org_id = ${w.orgId}::uuid
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.phone_bidx).toBeNull();
    });

    it("answers the legacy 422 {message, errors} for a name over 120 characters, a missing name or email, and a bad or non-JSON body", async () => {
      const w = await h.world("reg-bad");
      const email = h.address();
      const long = await h.call(w, "POST", "/api/mobile-app/register", {
        json: { name: "x".repeat(121), email },
      });
      const noName = await h.call(w, "POST", "/api/mobile-app/register", { json: { email } });
      const noEmail = await h.call(w, "POST", "/api/mobile-app/register", {
        json: { name: "Pat" },
      });
      const badEmail = await h.call(w, "POST", "/api/mobile-app/register", {
        json: { name: "Pat", email: "nope" },
      });
      const notJson = await h.call(w, "POST", "/api/mobile-app/register", { raw: "name=Pat" });
      for (const answer of [long, noName, noEmail, badEmail, notJson]) {
        expect(answer.status).toBe(422);
        expect(typeof answer.json?.message).toBe("string");
        expect(answer.json?.errors).toBeTypeOf("object");
        expect(answer.json).not.toHaveProperty("success");
      }
      expect((long.json?.errors as Record<string, string[]>).name).toHaveLength(1);
      await h.drain();
      const rows =
        await h.direct`select count(*)::int as n from app.persons where org_id = ${w.orgId}::uuid`;
      expect(rows[0]?.n).toBe(0);
    });
  });

  describe("delete", () => {
    const remove = (w: { host: string }, token: string | undefined, path = "/api/mobile/account") =>
      h.call(w, "DELETE", path, {
        headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
      });

    it("deletes the account and answers Laravel's message, at both paths", async () => {
      const w = await h.world("del");
      const email = h.address();
      await h.contact(w, { email });
      const { token } = await h.signIn(w, email);
      h.deleted.length = 0;
      const answer = await remove(w, token, "/api/v1/mobile/account");
      await h.drain();
      expect(answer.status).toBe(200);
      expect(json(answer)).toEqual({ success: true, message: DELETED_MESSAGE });
      expect(h.deleted).toHaveLength(1);
      const again = await remove(w, token);
      expect(again.status).toBe(401);
    });

    it("answers 401 'Session expired.' for no token, a bad token and a token from another community", async () => {
      const a = await h.world("del-a");
      const b = await h.world("del-b");
      const email = h.address();
      await h.contact(a, { email });
      const { token } = await h.signIn(a, email);
      const none = await remove(b, undefined);
      const bad = await remove(b, "not-a-token");
      const foreign = await remove(b, token);
      for (const answer of [none, bad, foreign]) {
        expect(answer.status).toBe(401);
        expect(json(answer)).toEqual({ success: false, message: SESSION_EXPIRED_MESSAGE });
      }
      // The token still works where it was made.
      expect((await remove(a, token)).status).toBe(200);
    });

    it("refuses a token from community A on community B even when the same account is a member of both", async () => {
      const a = await h.world("del-both-a");
      const b = await h.world("del-both-b");
      const email = h.address();
      await h.contact(a, { email });
      await h.contact(b, { email });
      const inA = await h.signIn(a, email);
      const inB = await h.signIn(b, email);
      expect(inB.userId).toBe(inA.userId);
      const answer = await remove(b, inA.token);
      expect(answer.status).toBe(401);
      expect(json(answer)).toEqual({ success: false, message: SESSION_EXPIRED_MESSAGE });
      const rows =
        await h.direct`select count(*)::int as n from app.persons where org_id = ${b.orgId}::uuid`;
      expect(rows[0]?.n).toBe(1);
    });

    it("answers 403 with Laravel's staff text for a community admin, and deletes nothing", async () => {
      const w = await h.world("del-staff");
      const email = h.address();
      await h.contact(w, { email });
      const { token, userId } = await h.signIn(w, email);
      const owner = newId();
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(h.app, w, (tx) =>
          bootstrapOwner(tx, { now: CLOCK, userId: owner, actorUserId: owner }),
        ),
      );
      await roleByInvitation(w, owner, userId);
      const answer = await remove(w, token);
      expect(answer.status).toBe(403);
      expect(json(answer)).toEqual({ success: false, message: STAFF_MESSAGE });
    });

    it("answers 409 with Laravel's guardian text for a sole guardian", async () => {
      const w = await h.world("del-guard");
      const email = h.address();
      const made = await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(h.app, w, async (tx) => {
          const household = await createHousehold(tx, h.kms, KEY_ARN, {
            now: CLOCK,
            label: null,
            actorUserId: null,
          });
          const parent = await createPerson(tx, h.kms, KEY_ARN, {
            now: CLOCK,
            declaredAdult: true,
            householdId: household.householdId,
            dateOfBirth: null,
            givenName: "Pat",
            familyName: "Parent",
            email,
            phone: null,
            actorUserId: null,
            source: "manual",
          });
          const child = await createPerson(tx, h.kms, KEY_ARN, {
            now: CLOCK,
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: "2018-03-02",
            givenName: "Kid",
            familyName: "Parent",
            email: h.address(),
            phone: null,
            actorUserId: null,
            source: "manual",
          });
          await tx`
            insert into app.guardian_links (id, org_id, community_id, household_id, guardian_person_id, child_person_id, consent, pickup, view, manage)
            values (${newId()}, ${w.orgId}, ${w.communityId}, ${household.householdId}, ${parent.personId}, ${child.personId}, true, false, true, false)
          `;
          return parent.personId;
        }),
      );
      void made;
      const { token } = await h.signIn(w, email);
      const answer = await remove(w, token);
      expect(answer.status).toBe(409);
      expect(json(answer)).toEqual({ success: false, message: SOLE_GUARDIAN_MESSAGE });
    });
  });

  describe("the community", () => {
    it("answers the same 404 for an unknown slug, an unentitled community and a suspended one", async () => {
      const email = h.address();
      const unknown = await h.call(
        { host: `nosuch-${h.sfx}.example.test` },
        "POST",
        "/api/mobile/auth/send-otp",
        {
          json: { email },
        },
      );
      const unentitled = await h.world("noent", false);
      const noEntitlement = await h.call(unentitled, "POST", "/api/mobile/auth/send-otp", {
        json: { email },
      });
      const suspended = await h.world("susp");
      const suspension = await suspendCommunity(h.platform as never, {
        communityId: suspended.communityId,
        reason: "other",
        operatorUserId: newId(),
        now: CLOCK,
      });
      expect(suspension.ok).toBe(true);
      const isSuspended = await h.call(suspended, "POST", "/api/mobile/auth/send-otp", {
        json: { email },
      });
      for (const answer of [unknown, noEntitlement, isSuspended]) {
        expect(answer.status).toBe(404);
        expect(json(answer)).toEqual({ success: false, message: NOT_AVAILABLE_MESSAGE });
      }
      expect(noEntitlement.text).toBe(unknown.text);
      expect(isSuspended.text).toBe(unknown.text);
    });

    it("answers 429 with Laravel's words over the limit", async () => {
      const w = await h.world("limit");
      let last = 0;
      let text = "";
      for (let i = 0; i < 8; i += 1) {
        const answer = await h.call(w, "POST", "/api/mobile-app/register", {
          json: { name: "Pat Limit", email: h.address() },
        });
        last = answer.status;
        text = answer.text;
      }
      await h.drain();
      expect(last).toBe(429);
      expect(JSON.parse(text)).toEqual({ success: false, message: TOO_MANY_MESSAGE });
    });
  });

  it("logs the route pattern, the status and the request id only", async () => {
    const w = await h.world("log");
    const email = h.address();
    h.logs.length = 0;
    await h.call(w, "POST", "/api/mobile/auth/send-otp", { json: { email } });
    await h.drain();
    const lines = h.logs.filter((l) => l.message === "request");
    expect(lines.length).toBeGreaterThan(0);
    const text = JSON.stringify(h.logs);
    expect(text).toContain("/api/mobile/auth/send-otp");
    expect(text).not.toContain(email);
    expect(text).not.toContain(w.slug);
    expect(text).not.toContain(w.communityId);
  });
});
