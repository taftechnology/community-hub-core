import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decrypt } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import type { Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { IdentityError } from "../domain/error.js";
import { rejectingOtpMail, type OtpMail, type OtpMailPurpose } from "../domain/otp-mail.js";
import {
  rejectingSecondFactorNotice,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
} from "../domain/second-factor-notice.js";
import {
  cancelEmailChange,
  confirmEmailChange,
  createInvitationEmail,
  proveInvitationCode,
  findUserByEmail,
  grantOperator,
  openInvitationEmails,
  readOwnProfile,
  readSession,
  readSessionFreshness,
  readSessionWithKind,
  refreshSession,
  revokeOperator,
  startEmailChange,
  startEmailOtp,
  updateOwnName,
  verifyEmailOtp,
  type EmailChangeMailLogFields,
  type SecondFactorNoticeLogFields,
} from "../public/index.js";
import { waitForAdvisoryLockWaiter } from "./advisory-lock-waiter.js";
import { confirmEmailChangeWithHooks } from "./email-change.js";
import { deriveIdentityEmailKeys, uuidToBytes } from "./email-lookup.js";
import { hmac } from "./hmac.js";
import { insertIdentityUser } from "./identity-user.js";
import { newOperatorEnrolmentCode } from "./operator.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import { createSession, createSessionWithoutRecord, sessionAccessHash } from "./session.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

type Runtime = {
  productOnlyUrl: string;
  passwords: { identity: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function identityUrl(runtime: Runtime): string {
  const password = encodeURIComponent(runtime.passwords.identity);
  return `postgres://identity:${password}@127.0.0.1:5432/hub_product_only`;
}

class MemoryMail implements OtpMail {
  calls: { to: string; code: string; purpose: OtpMailPurpose }[] = [];
  last: { to: string; code: string; purpose: OtpMailPurpose } | undefined;

  get sends(): number {
    return this.calls.length;
  }

  send(input: { to: string; code: string; purpose: OtpMailPurpose }): Promise<void> {
    this.calls.push(input);
    this.last = input;
    return Promise.resolve();
  }
}

class MemoryNotice implements SecondFactorNotice {
  calls: { to: string; kind: SecondFactorNoticeKind }[] = [];

  send(input: { to: string; kind: SecondFactorNoticeKind }): Promise<void> {
    this.calls.push(input);
    return Promise.resolve();
  }
}

async function clearIdentity(direct: Sql, sql: Sql): Promise<void> {
  await direct`delete from identity.email_changes`;
  await direct`delete from identity.invitation_emails`;
  await direct`delete from identity.session_events`;
  await direct`delete from identity.second_factor_events`;
  await direct`delete from identity.operator_events`;
  await direct`delete from identity.operator_grants`;
  await sql`delete from identity.setup_codes`;
  await sql`delete from identity.backup_codes`;
  await sql`delete from identity.totp_credentials`;
  await sql`delete from identity.sessions`;
  await sql`delete from identity.passkey_credentials`;
  await sql`delete from identity.passkey_challenges`;
  await sql`delete from identity.otp_challenges`;
  await sql`delete from identity.users`;
  await sql`delete from identity.identity_keys`;
}

async function withSql<T>(run: (sql: Sql, direct: Sql) => Promise<T>): Promise<T> {
  const runtime = loadRuntime();
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const sql = createPlaintextIdentitySql(identityUrl(runtime));
  try {
    await clearIdentity(direct, sql);
    return await run(sql, direct);
  } finally {
    await clearIdentity(direct, sql);
    await sql.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }
}

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

afterAll(async () => {
  const runtime = loadRuntime();
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const sql = createPlaintextIdentitySql(identityUrl(runtime));
  try {
    await clearIdentity(direct, sql);
  } finally {
    await sql.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }
});

describe("identity email change", () => {
  const kms = createLocalKmsPort();

  async function sessionIdForAccessToken(sql: Sql, accessToken: string): Promise<string> {
    const hash = await sessionAccessHash(sql, kms, KEY_ARN, accessToken);
    const [row] = await sql<{ id: string }[]>`
      select id from identity.sessions where access_hash = ${hash}
    `;
    return row!.id;
  }

  async function createTenantSession(
    sql: Sql,
    userId: string,
    now: Date,
    options?: {
      freshFactorAt?: Date | null;
      factor?: "otp_totp" | "passkey_uv" | "otp_backup_code";
      recoveryUntil?: Date | null;
    },
  ) {
    const tokens = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
      userId,
      now,
      kind: "tenant",
      factor: options?.factor ?? "otp_totp",
      freshFactorAt: options?.freshFactorAt === undefined ? now : options.freshFactorAt,
      recoveryUntil: options?.recoveryUntil ?? null,
    });
    const sessionId = await sessionIdForAccessToken(sql, tokens.accessToken);
    return { tokens, sessionId };
  }

  async function refreshFreshness(sql: Sql, sessionId: string, now: Date): Promise<void> {
    await sql`
      update identity.sessions
      set fresh_factor_at = ${now.toISOString()}::timestamptz
      where id = ${sessionId}
    `;
  }

  it("validates userId, sessionId, keepSessionId, and newEmail format before touching the database", async () => {
    const t0 = new Date("2026-12-09T10:00:00.000Z");
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "validate-ec@example.test",
      });
      const { sessionId } = await createTenantSession(sql, userId, t0);

      for (const badEmail of ["", "   ", "not-an-email", "a@b", "a@@b.test"]) {
        await expect(
          startEmailChange(sql, kms, KEY_ARN, mail, {
            userId,
            sessionId,
            newEmail: badEmail,
            now: t0,
          }),
        ).rejects.toThrow(new IdentityError("invalid_input"));
      }
      await expect(
        startEmailChange(sql, kms, KEY_ARN, mail, {
          userId: "not-a-uuid",
          sessionId,
          newEmail: "valid@example.test",
          now: t0,
        }),
      ).rejects.toThrow(new IdentityError("invalid_input"));
      await expect(
        startEmailChange(sql, kms, KEY_ARN, mail, {
          userId,
          sessionId: "not-a-uuid",
          newEmail: "valid@example.test",
          now: t0,
        }),
      ).rejects.toThrow(new IdentityError("invalid_input"));
      expect(mail.sends).toBe(0);
      expect(
        await readSessionFreshness(sql, kms, KEY_ARN, {
          accessToken: (await createTenantSession(sql, userId, t0)).tokens.accessToken,
          now: t0,
        }),
      ).toEqual({ fresh: true, recovery: false });

      await expect(cancelEmailChange(sql, { userId: "not-a-uuid", now: t0 })).rejects.toThrow(
        new IdentityError("invalid_input"),
      );

      await expect(
        confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId: "not-a-uuid",
          keepSessionId: sessionId,
          code: "12345678",
          now: t0,
        }),
      ).rejects.toThrow(new IdentityError("invalid_input"));
      await expect(
        confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId,
          keepSessionId: "not-a-uuid",
          code: "12345678",
          now: t0,
        }),
      ).rejects.toThrow(new IdentityError("invalid_input"));
      await expect(
        confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId,
          keepSessionId: sessionId,
          code: "bad-code",
          now: t0,
        }),
      ).resolves.toEqual({ outcome: "code_invalid" });
    });
  });

  // Pin 12
  it("profile-settings pin 12: code is bound to user so B's session cannot spend A's code", async () => {
    const t0 = new Date("2026-12-09T10:05:00.000Z");
    const t1 = new Date(t0.getTime() + 10_000);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const userA = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin12-a@example.test",
      });
      const userB = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin12-b@example.test",
      });
      const sessA = await createTenantSession(sql, userA.userId, t0);
      const sessB = await createTenantSession(sql, userB.userId, t0);

      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA.userId,
        sessionId: sessA.sessionId,
        newEmail: "pin12-a-new@example.test",
        now: t0,
      });
      const codeA = mail.last!.code;

      const bAttempt = await confirmEmailChange(sql, kms, KEY_ARN, notice, {
        userId: userB.userId,
        keepSessionId: sessB.sessionId,
        code: codeA,
        now: t1,
      });
      expect(bAttempt).toEqual({ outcome: "code_invalid" });
      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId: userB.userId })).toEqual({
        email: "pin12-b@example.test",
        name: null,
      });

      const [rowA] = await sql<{ attempts: number; consumed_at: Date | null }[]>`
        select attempts, consumed_at from identity.email_changes where user_id = ${userA.userId}
      `;
      expect(rowA?.attempts).toBe(0);
      expect(rowA?.consumed_at).toBeNull();

      const aConfirm = await confirmEmailChange(sql, kms, KEY_ARN, notice, {
        userId: userA.userId,
        keepSessionId: sessA.sessionId,
        code: codeA,
        now: t1,
      });
      expect(aConfirm).toEqual({ outcome: "changed", email: "pin12-a-new@example.test" });
    });
  });

  // Pin 13
  it("profile-settings pin 13: 5 wrong tries spend the code and a 6th try with the right code fails", async () => {
    const t0 = new Date("2026-12-09T10:10:00.000Z");
    const t1 = new Date(t0.getTime() + 10_000);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin13@example.test",
      });
      const sess = await createTenantSession(sql, userId, t0);

      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "pin13-new@example.test",
        now: t0,
      });
      const rightCode = mail.last!.code;
      const wrongCode = rightCode === "00000000" ? "11111111" : "00000000";

      for (let i = 0; i < 5; i += 1) {
        const res = await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId,
          keepSessionId: sess.sessionId,
          code: wrongCode,
          now: t1,
        });
        expect(res).toEqual({ outcome: "code_invalid" });
      }

      const [spent] = await sql<
        {
          attempts: number;
          consumed_at: Date | null;
          new_email: Uint8Array | null;
          new_email_bidx: Uint8Array | null;
        }[]
      >`
        select attempts, consumed_at, new_email, new_email_bidx
        from identity.email_changes
        where user_id = ${userId}
      `;
      expect(spent?.attempts).toBe(5);
      expect(spent?.consumed_at).toEqual(t1);
      expect(spent?.new_email).toBeNull();
      expect(spent?.new_email_bidx).toBeNull();

      const sixth = await confirmEmailChange(sql, kms, KEY_ARN, notice, {
        userId,
        keepSessionId: sess.sessionId,
        code: rightCode,
        now: t1,
      });
      expect(sixth).toEqual({ outcome: "code_invalid" });
      expect(notice.calls).toHaveLength(0);
    });
  });

  // Pin 14
  it("profile-settings pin 14: expired code is refused using injected clock", async () => {
    const t0 = new Date("2026-12-09T10:15:00.000Z");
    const exactBoundary = new Date(t0.getTime() + TEN_MINUTES_MS);
    const pastBoundary = new Date(t0.getTime() + TEN_MINUTES_MS + 1);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin14@example.test",
      });
      const sess = await createTenantSession(sql, userId, t0);

      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "pin14-new@example.test",
        now: t0,
      });
      const expiredCode = mail.last!.code;

      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId,
          keepSessionId: sess.sessionId,
          code: expiredCode,
          now: pastBoundary,
        }),
      ).toEqual({ outcome: "code_invalid" });

      // At exact 10-minute boundary the code is still accepted
      await refreshFreshness(sql, sess.sessionId, t0);
      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "pin14-valid@example.test",
        now: t0,
      });
      const boundaryCode = mail.last!.code;
      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId,
          keepSessionId: sess.sessionId,
          code: boundaryCode,
          now: exactBoundary,
        }),
      ).toEqual({ outcome: "changed", email: "pin14-valid@example.test" });
    });
  });

  // Pin 15
  it("profile-settings pin 15: spent code is refused on second confirm and after email_unavailable", async () => {
    const t0 = new Date("2026-12-09T10:20:00.000Z");
    const t1 = new Date(t0.getTime() + 5_000);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const userA = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin15-a@example.test",
      });
      await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin15-taken@example.test",
      });
      const sessA = await createTenantSession(sql, userA.userId, t0);

      // 1. Confirm after success
      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA.userId,
        sessionId: sessA.sessionId,
        newEmail: "pin15-ok@example.test",
        now: t0,
      });
      const okCode = mail.last!.code;
      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId: userA.userId,
          keepSessionId: sessA.sessionId,
          code: okCode,
          now: t1,
        }),
      ).toEqual({ outcome: "changed", email: "pin15-ok@example.test" });
      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId: userA.userId,
          keepSessionId: sessA.sessionId,
          code: okCode,
          now: t1,
        }),
      ).toEqual({ outcome: "code_invalid" });

      // 2. Confirm after email_unavailable
      await refreshFreshness(sql, sessA.sessionId, t1);
      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA.userId,
        sessionId: sessA.sessionId,
        newEmail: "pin15-taken@example.test",
        now: t1,
      });
      const takenCode = mail.last!.code;
      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId: userA.userId,
          keepSessionId: sessA.sessionId,
          code: takenCode,
          now: t1,
        }),
      ).toEqual({ outcome: "email_unavailable" });
      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId: userA.userId,
          keepSessionId: sessA.sessionId,
          code: takenCode,
          now: t1,
        }),
      ).toEqual({ outcome: "code_invalid" });

      // 3. Confirm after cancel
      await refreshFreshness(sql, sessA.sessionId, t1);
      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA.userId,
        sessionId: sessA.sessionId,
        newEmail: "pin15-cancel@example.test",
        now: t1,
      });
      const cancelCode = mail.last!.code;
      await cancelEmailChange(sql, { userId: userA.userId, now: t1 });
      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId: userA.userId,
          keepSessionId: sessA.sessionId,
          code: cancelCode,
          now: t1,
        }),
      ).toEqual({ outcome: "code_invalid" });
    });
  });

  // Pin 16
  it("profile-settings pin 16: a new start spends the previous live code so the old code fails", async () => {
    const t0 = new Date("2026-12-09T10:25:00.000Z");
    const t1 = new Date(t0.getTime() + 10_000);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin16@example.test",
      });
      const sess = await createTenantSession(sql, userId, t0);

      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "pin16-first@example.test",
        now: t0,
      });
      const firstCode = mail.last!.code;

      await refreshFreshness(sql, sess.sessionId, t1);
      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "pin16-second@example.test",
        now: t1,
      });
      const secondCode = mail.last!.code;

      const rows = await sql<{ consumed_at: Date | null; new_email: Uint8Array | null }[]>`
        select consumed_at, new_email
        from identity.email_changes
        where user_id = ${userId}
        order by created_at asc
      `;
      expect(rows).toHaveLength(2);
      expect(rows[0]?.consumed_at).toEqual(t1);
      expect(rows[0]?.new_email).toBeNull();
      expect(rows[1]?.consumed_at).toBeNull();

      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId,
          keepSessionId: sess.sessionId,
          code: firstCode,
          now: t1,
        }),
      ).toEqual({ outcome: "code_invalid" });
      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId,
          keepSessionId: sess.sessionId,
          code: secondCode,
          now: t1,
        }),
      ).toEqual({ outcome: "changed", email: "pin16-second@example.test" });
    });
  });

  // Pin 17
  it("profile-settings pin 17: start returns the identical sent result for free, taken, and same-as-current addresses", async () => {
    const t0 = new Date("2026-12-09T10:30:00.000Z");
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const userA = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin17-a@example.test",
      });
      await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin17-taken@example.test",
      });
      const sessA = await createTenantSession(sql, userA.userId, t0);

      const resFree = await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA.userId,
        sessionId: sessA.sessionId,
        newEmail: "pin17-free@example.test",
        now: t0,
      });
      await refreshFreshness(sql, sessA.sessionId, t0);
      const resTaken = await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA.userId,
        sessionId: sessA.sessionId,
        newEmail: "pin17-taken@example.test",
        now: t0,
      });
      await refreshFreshness(sql, sessA.sessionId, t0);
      const resSame = await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA.userId,
        sessionId: sessA.sessionId,
        newEmail: "pin17-a@example.test",
        now: t0,
      });

      expect(resFree).toEqual({ outcome: "sent" });
      expect(resTaken).toEqual(resFree);
      expect(resSame).toEqual(resFree);
      expect(mail.sends).toBe(3);
      expect(mail.calls.every((call) => call.purpose === "email_change")).toBe(true);
    });
  });

  // Pin 18
  it("profile-settings pin 18: taken address is refused cleanly at confirm with email_unavailable", async () => {
    const t0 = new Date("2026-12-09T10:35:00.000Z");
    const t1 = new Date(t0.getTime() + 5_000);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const userA = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin18-a@example.test",
      });
      const userB = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin18-b@example.test",
      });
      const sessA = await createTenantSession(sql, userA.userId, t0);
      const otherSessA = await createTenantSession(sql, userA.userId, t0);

      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA.userId,
        sessionId: sessA.sessionId,
        newEmail: "PIN18-B@EXAMPLE.TEST",
        now: t0,
      });

      const outcome = await confirmEmailChange(sql, kms, KEY_ARN, notice, {
        userId: userA.userId,
        keepSessionId: sessA.sessionId,
        code: mail.last!.code,
        now: t1,
      });
      expect(outcome).toEqual({ outcome: "email_unavailable" });
      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId: userA.userId })).toEqual({
        email: "pin18-a@example.test",
        name: null,
      });
      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId: userB.userId })).toEqual({
        email: "pin18-b@example.test",
        name: null,
      });
      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: otherSessA.tokens.accessToken,
          now: t1,
        }),
      ).not.toBeNull();
      expect(notice.calls).toHaveLength(0);
    });
  });

  // Pin 19
  it("profile-settings pin 19: 4th start in an hour returns sent without sending mail and 1 hour later is allowed again", async () => {
    const t0 = new Date("2026-12-09T10:40:00.000Z");
    const tWithin = new Date(t0.getTime() + 5 * 60 * 1000);
    const tFiftyNine = new Date(t0.getTime() + 59 * 60 * 1000);
    const tAfterHour = new Date(t0.getTime() + HOUR_MS);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin19@example.test",
      });
      const sess = await createTenantSession(sql, userId, t0);

      for (let i = 1; i <= 3; i += 1) {
        await refreshFreshness(sql, sess.sessionId, t0);
        const res = await startEmailChange(sql, kms, KEY_ARN, mail, {
          userId,
          sessionId: sess.sessionId,
          newEmail: `pin19-${i}@example.test`,
          now: t0,
        });
        expect(res).toEqual({ outcome: "sent" });
      }
      expect(mail.sends).toBe(3);
      const thirdCode = mail.last!.code;

      await refreshFreshness(sql, sess.sessionId, tWithin);
      const fourth = await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "pin19-4@example.test",
        now: tWithin,
      });
      expect(fourth).toEqual({ outcome: "sent" });
      expect(mail.sends).toBe(3);

      // The 3rd live code was not invalidated by the rate-limited 4th call
      const [liveCount] = await sql<{ n: number }[]>`
        select count(*)::int as n from identity.email_changes where user_id = ${userId}
      `;
      expect(liveCount?.n).toBe(3);
      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId,
          keepSessionId: sess.sessionId,
          code: thirdCode,
          now: tWithin,
        }),
      ).toEqual({ outcome: "changed", email: "pin19-3@example.test" });

      // Still rate-limited at 59 minutes
      const sessLate = await createTenantSession(sql, userId, tFiftyNine);
      const fourthLate = await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sessLate.sessionId,
        newEmail: "pin19-4b@example.test",
        now: tFiftyNine,
      });
      expect(fourthLate).toEqual({ outcome: "sent" });
      expect(mail.sends).toBe(3);

      // One hour later, a new start sends again
      const sessAfter = await createTenantSession(sql, userId, tAfterHour);
      const fifth = await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sessAfter.sessionId,
        newEmail: "pin19-5@example.test",
        now: tAfterHour,
      });
      expect(fifth).toEqual({ outcome: "sent" });
      expect(mail.sends).toBe(4);
    });
  });

  // Pin 20
  it("profile-settings pin 20: mail provider refusal still returns sent, logs only the kind, and spends and clears the row", async () => {
    const t0 = new Date("2026-12-09T10:45:00.000Z");
    await withSql(async (sql) => {
      const notice = new MemoryNotice();
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin20@example.test",
      });
      const sess = await createTenantSession(sql, userId, t0);
      const logs: EmailChangeMailLogFields[] = [];

      const throwingMail: OtpMail = {
        send() {
          return Promise.reject(new Error("secret-email@example.test code 99999999"));
        },
      };

      const res = await startEmailChange(
        sql,
        kms,
        KEY_ARN,
        { mail: throwingMail, log: (fields) => logs.push(fields) },
        {
          userId,
          sessionId: sess.sessionId,
          newEmail: "pin20-new@example.test",
          now: t0,
        },
      );
      expect(res).toEqual({ outcome: "sent" });
      expect(logs).toEqual([{ event: "email_change_mail_failed", kind: "email_change" }]);

      // Also works with rejectingOtpMail directly
      await refreshFreshness(sql, sess.sessionId, t0);
      const res2 = await startEmailChange(sql, kms, KEY_ARN, rejectingOtpMail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "pin20-new2@example.test",
        now: t0,
      });
      expect(res2).toEqual({ outcome: "sent" });

      const rows = await sql<
        {
          consumed_at: Date | null;
          new_email: Uint8Array | null;
          new_email_bidx: Uint8Array | null;
        }[]
      >`
        select consumed_at, new_email, new_email_bidx
        from identity.email_changes
        where user_id = ${userId}
      `;
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.consumed_at).toEqual(t0);
        expect(row.new_email).toBeNull();
        expect(row.new_email_bidx).toBeNull();
      }
      await expect(
        confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId,
          keepSessionId: sess.sessionId,
          code: "12345678",
          now: t0,
        }),
      ).resolves.toEqual({ outcome: "code_invalid" });
    });
  });

  // Pin 21
  it("profile-settings pin 21: after email change sign-in OTP for the old address finds no user and the new address finds A", async () => {
    const t0 = new Date("2026-12-09T10:50:00.000Z");
    const t1 = new Date(t0.getTime() + 5_000);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId: userA } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin21-old@example.test",
      });
      const sessA = await createTenantSession(sql, userA, t0);

      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA,
        sessionId: sessA.sessionId,
        newEmail: "pin21-new@example.test",
        now: t0,
      });
      await confirmEmailChange(sql, kms, KEY_ARN, notice, {
        userId: userA,
        keepSessionId: sessA.sessionId,
        code: mail.last!.code,
        now: t1,
      });

      expect(
        await findUserByEmail(sql, kms, KEY_ARN, { email: "pin21-old@example.test" }),
      ).toBeNull();
      expect(await findUserByEmail(sql, kms, KEY_ARN, { email: "pin21-new@example.test" })).toEqual(
        {
          userId: userA,
        },
      );

      await startEmailOtp(sql, kms, KEY_ARN, mail, { email: "pin21-new@example.test", now: t1 });
      const signInNew = await verifyEmailOtp(sql, kms, KEY_ARN, {
        email: "pin21-new@example.test",
        code: mail.last!.code,
        now: t1,
      });
      expect(signInNew?.userId).toBe(userA);

      await startEmailOtp(sql, kms, KEY_ARN, mail, { email: "pin21-old@example.test", now: t1 });
      const signInOld = await verifyEmailOtp(sql, kms, KEY_ARN, {
        email: "pin21-old@example.test",
        code: mail.last!.code,
        now: t1,
      });
      expect(signInOld).not.toBeNull();
      expect(signInOld?.userId).not.toBe(userA);
    });
  });

  // Pin 22
  it("profile-settings pin 22: confirm ends other tenant and second_factor sessions while keeping current, operator, enrolment, and other users' sessions live", async () => {
    const t0 = new Date("2026-12-09T10:55:00.000Z");
    const t1 = new Date(t0.getTime() + 10_000);
    const t2 = new Date(t1.getTime() + 10_000);
    const absExp = new Date(t0.getTime() + HOUR_MS);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId: userA } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin22-a@example.test",
      });
      const { userId: userB } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin22-b@example.test",
      });

      const keep = await createTenantSession(sql, userA, t0);
      const otherTenant = await createTenantSession(sql, userA, t0, { factor: "passkey_uv" });
      const otherSf = await createSession(sql, kms, KEY_ARN, {
        userId: userA,
        now: t0,
        kind: "second_factor",
      });
      const op = await createSession(sql, kms, KEY_ARN, {
        userId: userA,
        now: t0,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });
      const enrol = await createSession(sql, kms, KEY_ARN, {
        userId: userA,
        now: t0,
        kind: "enrolment",
      });
      const tenantB = await createTenantSession(sql, userB, t0);

      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA,
        sessionId: keep.sessionId,
        newEmail: "pin22-a-new@example.test",
        now: t0,
      });
      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId: userA,
          keepSessionId: keep.sessionId,
          code: mail.last!.code,
          now: t1,
        }),
      ).toEqual({ outcome: "changed", email: "pin22-a-new@example.test" });

      // Kept session, operator, enrolment, and B's session stay live
      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: keep.tokens.accessToken, now: t2 }),
      ).toEqual({ userId: userA, sessionId: keep.sessionId });
      expect(
        await refreshSession(sql, kms, KEY_ARN, {
          refreshToken: keep.tokens.refreshToken,
          now: t2,
        }),
      ).not.toBeNull();
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: op.accessToken,
          now: t2,
          kinds: ["operator"],
        }),
      ).toEqual({ userId: userA, kind: "operator" });
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: enrol.accessToken,
          now: t2,
          kinds: ["enrolment"],
        }),
      ).toEqual({ userId: userA, kind: "enrolment" });
      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: tenantB.tokens.accessToken, now: t2 }),
      ).toEqual({ userId: userB, sessionId: tenantB.sessionId });

      // Other tenant and second_factor sessions of A are revoked
      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: otherTenant.tokens.accessToken,
          now: t2,
        }),
      ).toBeNull();
      expect(
        await refreshSession(sql, kms, KEY_ARN, {
          refreshToken: otherTenant.tokens.refreshToken,
          now: t2,
        }),
      ).toBeNull();
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: otherSf.accessToken,
          now: t2,
          kinds: ["second_factor"],
        }),
      ).toBeNull();
    });
  });

  // Pin 23
  it("profile-settings pin 23: confirm writes one signed_out session event per revoked family", async () => {
    const t0 = new Date("2026-12-09T11:00:00.000Z");
    const t1 = new Date(t0.getTime() + 10_000);
    const t2 = new Date(t1.getTime() + 10_000);
    const absExp = new Date(t0.getTime() + HOUR_MS);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin23@example.test",
      });

      const keep = await createTenantSession(sql, userId, t0);
      const other1 = await createTenantSession(sql, userId, t0);
      const other2 = await createTenantSession(sql, userId, t0, { factor: "passkey_uv" });
      const sf1 = await createSession(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "second_factor",
      });
      const sf1Id = await sessionIdForAccessToken(sql, sf1.accessToken);
      const alreadyRevoked = await createTenantSession(sql, userId, t0);
      await sql`
        update identity.sessions set revoked_at = ${t1.toISOString()}::timestamptz
        where id = ${alreadyRevoked.sessionId}
      `;
      await createSession(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });
      await createSession(sql, kms, KEY_ARN, { userId, now: t0, kind: "enrolment" });

      const expectedFamilies = await sql<{ refresh_family: string }[]>`
        select refresh_family::text
        from identity.sessions
        where id = any(${[other1.sessionId, other2.sessionId, sf1Id]}::uuid[])
      `;

      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: keep.sessionId,
        newEmail: "pin23-new@example.test",
        now: t0,
      });
      await confirmEmailChange(sql, kms, KEY_ARN, notice, {
        userId,
        keepSessionId: keep.sessionId,
        code: mail.last!.code,
        now: t2,
      });

      const events = await sql<
        {
          action: string;
          method: string | null;
          refresh_family: string;
          occurred_at: Date;
        }[]
      >`
        select action, method, refresh_family::text, occurred_at
        from identity.session_events
        where user_id = ${userId}
      `;
      expect(events).toHaveLength(3);
      expect(events.map((e) => e.refresh_family).sort()).toEqual(
        expectedFamilies.map((f) => f.refresh_family).sort(),
      );
      for (const event of events) {
        expect(event.action).toBe("signed_out");
        expect(event.method).toBeNull();
        expect(event.occurred_at).toEqual(t2);
      }
    });
  });

  // Pin 24
  it("profile-settings pin 24: confirm sends email_changed notice to the old address and logs only kind on notice failure", async () => {
    const t0 = new Date("2026-12-09T11:05:00.000Z");
    const t1 = new Date(t0.getTime() + 5_000);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin24-old@example.test",
      });
      const sess = await createTenantSession(sql, userId, t0);

      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "pin24-new@example.test",
        now: t0,
      });
      expect(mail.last).toEqual({
        to: "pin24-new@example.test",
        code: expect.stringMatching(/^\d{8}$/),
        purpose: "email_change",
      });

      const res1 = await confirmEmailChange(sql, kms, KEY_ARN, notice, {
        userId,
        keepSessionId: sess.sessionId,
        code: mail.last!.code,
        now: t1,
      });
      expect(res1).toEqual({ outcome: "changed", email: "pin24-new@example.test" });
      expect(notice.calls).toEqual([{ to: "pin24-old@example.test", kind: "email_changed" }]);
      expect(Object.keys(notice.calls[0]!).sort()).toEqual(["kind", "to"]);

      // On notice failure, change still commits and only kind is logged
      await refreshFreshness(sql, sess.sessionId, t1);
      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "pin24-final@example.test",
        now: t1,
      });
      const failLogs: SecondFactorNoticeLogFields[] = [];
      const res2 = await confirmEmailChange(
        sql,
        kms,
        KEY_ARN,
        {
          notice: rejectingSecondFactorNotice,
          log: (fields) => failLogs.push(fields),
        },
        {
          userId,
          keepSessionId: sess.sessionId,
          code: mail.last!.code,
          now: t1,
        },
      );
      expect(res2).toEqual({ outcome: "changed", email: "pin24-final@example.test" });
      expect(failLogs).toEqual([{ event: "second_factor_notice_failed", kind: "email_changed" }]);
      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId })).toEqual({
        email: "pin24-final@example.test",
        name: null,
      });
    });
  });

  // Pin 25
  it("profile-settings pin 25: confirm closes and clears open invitation emails for the old address", async () => {
    const t0 = new Date("2026-12-09T11:10:00.000Z");
    const t1 = new Date(t0.getTime() + 5_000);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId: userA } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin25-old@example.test",
      });
      const sessA = await createTenantSession(sql, userA, t0);
      const [dbClock] = await sql<{ now: Date }[]>`select now() as now`;
      const future = new Date(dbClock!.now.getTime() + HOUR_MS);
      const communityId = newId();
      const invOld = newId();
      const invOther = newId();

      const createdOld = await createInvitationEmail(sql, kms, KEY_ARN, {
        invitationId: invOld,
        communityId,
        address: "pin25-old@example.test",
        expiresAt: future,
      });
      await createInvitationEmail(sql, kms, KEY_ARN, {
        invitationId: invOther,
        communityId,
        address: "pin25-unrelated@example.test",
        expiresAt: future,
      });

      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA,
        sessionId: sessA.sessionId,
        newEmail: "pin25-new@example.test",
        now: t0,
      });
      await confirmEmailChange(sql, kms, KEY_ARN, notice, {
        userId: userA,
        keepSessionId: sessA.sessionId,
        code: mail.last!.code,
        now: t1,
      });

      const [closedRow] = await sql<
        {
          email: Uint8Array | null;
          email_bidx: Uint8Array | null;
          dedupe_key: Uint8Array | null;
          closed_at: Date | null;
        }[]
      >`
        select email, email_bidx, dedupe_key, closed_at
        from identity.invitation_emails
        where invitation_id = ${invOld}::uuid
      `;
      expect(closedRow?.email).toBeNull();
      expect(closedRow?.email_bidx).toBeNull();
      expect(closedRow?.dedupe_key).toBeNull();
      expect(closedRow?.closed_at).toEqual(t1);

      const opened = await openInvitationEmails(sql, kms, KEY_ARN, [invOld, invOther]);
      expect(opened.has(invOld)).toBe(false);
      expect(opened.get(invOther)).toBe("pin25-unrelated@example.test");

      // A second account created for the old address does not match the closed invitation
      await startEmailOtp(sql, kms, KEY_ARN, mail, { email: "pin25-old@example.test", now: t1 });
      const secondAccount = await verifyEmailOtp(sql, kms, KEY_ARN, {
        email: "pin25-old@example.test",
        code: mail.last!.code,
        now: t1,
      });
      expect(secondAccount?.userId).toBeDefined();
      expect(secondAccount?.userId).not.toBe(userA);
      if (!createdOld.ok) {
        throw new Error("the invitation was not created");
      }
      await expect(
        proveInvitationCode(sql, kms, KEY_ARN, {
          invitationId: invOld,
          userId: secondAccount!.userId,
          code: createdOld.code,
        }),
      ).resolves.toBe("code_invalid");
    });
  });

  // Pin 26
  it("profile-settings pin 26: new_email and new_email_bidx are null after spend, cancel, failure, and success", async () => {
    const t0 = new Date("2026-12-09T11:15:00.000Z");
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const userA = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin26-a@example.test",
      });
      await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin26-taken@example.test",
      });
      const sess = await createTenantSession(sql, userA.userId, t0);

      // 1. Cancel
      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA.userId,
        sessionId: sess.sessionId,
        newEmail: "pin26-1@example.test",
        now: t0,
      });
      await cancelEmailChange(sql, { userId: userA.userId, now: t0 });

      // 2. Unchanged
      await refreshFreshness(sql, sess.sessionId, t0);
      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA.userId,
        sessionId: sess.sessionId,
        newEmail: "pin26-a@example.test",
        now: t0,
      });
      await confirmEmailChange(sql, kms, KEY_ARN, notice, {
        userId: userA.userId,
        keepSessionId: sess.sessionId,
        code: mail.last!.code,
        now: t0,
      });

      // 3. Success
      await refreshFreshness(sql, sess.sessionId, t0);
      expect(
        await startEmailChange(sql, kms, KEY_ARN, mail, {
          userId: userA.userId,
          sessionId: sess.sessionId,
          newEmail: "pin26-success@example.test",
          now: t0,
        }),
      ).toEqual({ outcome: "sent" });
      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId: userA.userId,
          keepSessionId: sess.sessionId,
          code: mail.last!.code,
          now: t0,
        }),
      ).toEqual({ outcome: "changed", email: "pin26-success@example.test" });

      const allRows = await sql<
        {
          consumed_at: Date | null;
          new_email: Uint8Array | null;
          new_email_bidx: Uint8Array | null;
        }[]
      >`
        select consumed_at, new_email, new_email_bidx
        from identity.email_changes
        where user_id = ${userA.userId}
      `;
      expect(allRows).toHaveLength(3);
      for (const row of allRows) {
        expect(row.consumed_at).not.toBeNull();
        expect(row.new_email).toBeNull();
        expect(row.new_email_bidx).toBeNull();
      }
    });
  });

  // Pin 27
  it("profile-settings pin 27: user with a pending or active operator grant gets operator_account at start with no mail sent and fresh factor unspent", async () => {
    const t0 = new Date("2026-12-09T11:20:00.000Z");
    const t1 = new Date(t0.getTime() + 5_000);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin27@example.test",
      });
      const sess = await createTenantSession(sql, userId, t0);

      // Pending grant (activated_at is null, revoked_at is null)
      await grantOperator(sql, kms, KEY_ARN, {
        userId,
        roleKeys: ["platform_support"],
        enrolmentCode: newOperatorEnrolmentCode(),
        opsRpId: "ops.example.test",
        now: t0,
      });

      const pendingRes = await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "pin27-new@example.test",
        now: t0,
      });
      expect(pendingRes).toEqual({ outcome: "operator_account" });
      expect(mail.sends).toBe(0);
      expect(
        await readSessionFreshness(sql, kms, KEY_ARN, {
          accessToken: sess.tokens.accessToken,
          now: t0,
        }),
      ).toEqual({ fresh: true, recovery: false });

      // Active grant
      await sql`
        update identity.operator_grants
        set activated_at = ${t0.toISOString()}::timestamptz
        where user_id = ${userId} and revoked_at is null
      `;
      const activeRes = await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "pin27-new@example.test",
        now: t0,
      });
      expect(activeRes).toEqual({ outcome: "operator_account" });
      expect(mail.sends).toBe(0);

      // Revoked grant allows email change
      await revokeOperator(sql, {
        userId,
        opsRpId: "ops.example.test",
        now: t1,
      });
      const afterRevoke = await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "pin27-new@example.test",
        now: t1,
      });
      expect(afterRevoke).toEqual({ outcome: "sent" });
      expect(mail.sends).toBe(1);
    });
  });

  // Pin 43
  it("profile-settings pin 43: confirmEmailChange waits for the 2fa advisory lock and revokes a concurrent refresh successor", async () => {
    const t0 = new Date("2026-12-09T11:25:00.000Z");
    const t1 = new Date(t0.getTime() + 10_000);
    const t2 = new Date(t1.getTime() + 10_000);
    const t3 = new Date(t2.getTime() + 10_000);
    const runtime = loadRuntime();
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    const conn1 = createPlaintextIdentitySql(identityUrl(runtime));
    const conn2 = createPlaintextIdentitySql(identityUrl(runtime));
    const observer = createPlaintextDirectSql(runtime.productOnlyUrl);

    let releaseTx1: () => void = () => undefined;
    const tx1Gate = new Promise<void>((resolve) => {
      releaseTx1 = resolve;
    });
    let markTx1Ready: () => void = () => undefined;
    const tx1Ready = new Promise<void>((resolve) => {
      markTx1Ready = resolve;
    });
    let holderPid = 0;
    let settled = false;
    let tx1Promise: Promise<void> | undefined;
    let confirmPromise: Promise<Awaited<ReturnType<typeof confirmEmailChange>>> | undefined;

    try {
      await clearIdentity(direct, conn1);
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId } = await insertIdentityUser(conn1, kms, KEY_ARN, {
        email: "pin43-old@example.test",
      });
      const keep = await createTenantSession(conn1, userId, t0);
      const otherOld = await createTenantSession(conn1, userId, t0);
      const [oldRow] = await conn1<{ refresh_family: string }[]>`
        select refresh_family::text from identity.sessions where id = ${otherOld.sessionId}
      `;
      const family = oldRow!.refresh_family;

      await startEmailChange(conn1, kms, KEY_ARN, mail, {
        userId,
        sessionId: keep.sessionId,
        newEmail: "pin43-new@example.test",
        now: t0,
      });
      const code = mail.last!.code;

      const keys = await deriveIdentityEmailKeys(conn1, kms, KEY_ARN);
      const successorId = newId();
      const successorAccessRaw = crypto.getRandomValues(new Uint8Array(32));
      const successorRefreshRaw = crypto.getRandomValues(new Uint8Array(32));
      const successorAccessHash = await hmac(keys.bidx, "identity.access", successorAccessRaw);
      const successorRefreshHash = await hmac(keys.bidx, "identity.refresh", successorRefreshRaw);
      const successorRefreshToken = Buffer.from(successorRefreshRaw).toString("base64url");
      const successorAccessExpiresAt = new Date(t1.getTime() + 15 * 60 * 1000);
      const successorRefreshExpiresAt = new Date(t1.getTime() + 30 * 24 * 60 * 60 * 1000);

      tx1Promise = conn1.begin(async (tx1) => {
        const pidRows = await tx1<{ pid: number }[]>`select pg_backend_pid() as pid`;
        holderPid = pidRows[0]!.pid;
        await lockSecondFactor(tx1, userId);

        await tx1`
          update identity.sessions
          set replaced_by = ${successorId}, revoked_at = ${t1.toISOString()}::timestamptz
          where id = ${otherOld.sessionId}
        `;
        await tx1`
          insert into identity.sessions (
            id, user_id, refresh_family, access_hash, refresh_hash,
            access_expires_at, refresh_expires_at, kind, absolute_expires_at, factor,
            recovery_until, second_factor_attempts
          )
          values (
            ${successorId},
            ${userId},
            ${family},
            ${successorAccessHash},
            ${successorRefreshHash},
            ${successorAccessExpiresAt.toISOString()}::timestamptz,
            ${successorRefreshExpiresAt.toISOString()}::timestamptz,
            'tenant',
            null,
            'otp_totp',
            null,
            0
          )
        `;
        markTx1Ready();
        await tx1Gate;
      });
      await Promise.race([tx1Ready, tx1Promise]);

      confirmPromise = confirmEmailChange(conn2, kms, KEY_ARN, notice, {
        userId,
        keepSessionId: keep.sessionId,
        code,
        now: t2,
      }).finally(() => {
        settled = true;
      });

      const waiterFound = await waitForAdvisoryLockWaiter(
        observer,
        userId,
        holderPid,
        () => settled,
      );
      expect(waiterFound).toBe(true);
      expect(settled).toBe(false);

      releaseTx1();
      await tx1Promise;
      const result = await confirmPromise;
      expect(settled).toBe(true);
      expect(result).toEqual({ outcome: "changed", email: "pin43-new@example.test" });

      const [successorRow] = await conn1<{ revoked_at: Date | null }[]>`
        select revoked_at from identity.sessions where id = ${successorId}
      `;
      expect(successorRow?.revoked_at).toEqual(t2);
      expect(
        await refreshSession(conn1, kms, KEY_ARN, {
          refreshToken: successorRefreshToken,
          now: t3,
        }),
      ).toBeNull();
    } finally {
      releaseTx1();
      await confirmPromise?.catch(() => undefined);
      await tx1Promise?.catch(() => undefined);
      await clearIdentity(direct, conn1);
      await observer.end({ timeout: 1 });
      await conn2.end({ timeout: 1 });
      await conn1.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    }
  }, 15_000);

  // Pin 44
  it("profile-settings pin 44: confirm race when another user claims new address before savepoint returns email_unavailable and keeps code spent", async () => {
    const t0 = new Date("2026-12-09T11:30:00.000Z");
    const t1 = new Date(t0.getTime() + 5_000);
    const runtime = loadRuntime();
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    const competingConn = createPlaintextIdentitySql(identityUrl(runtime));
    try {
      await clearIdentity(direct, sql);
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId: userA } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin44-a@example.test",
      });
      const sessA = await createTenantSession(sql, userA, t0);
      const otherSessA = await createTenantSession(sql, userA, t0);

      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA,
        sessionId: sessA.sessionId,
        newEmail: "pin44-race@example.test",
        now: t0,
      });
      const code = mail.last!.code;

      let competingUserId = "";
      const outcome = await confirmEmailChangeWithHooks(
        sql,
        kms,
        KEY_ARN,
        notice,
        {
          userId: userA,
          keepSessionId: sessA.sessionId,
          code,
          now: t1,
        },
        {
          beforeSavepoint: async () => {
            const inserted = await insertIdentityUser(competingConn, kms, KEY_ARN, {
              email: "pin44-race@example.test",
            });
            competingUserId = inserted.userId;
          },
        },
      );

      expect(outcome).toEqual({ outcome: "email_unavailable" });
      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId: userA })).toEqual({
        email: "pin44-a@example.test",
        name: null,
      });
      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId: competingUserId })).toEqual({
        email: "pin44-race@example.test",
        name: null,
      });
      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: otherSessA.tokens.accessToken,
          now: t1,
        }),
      ).not.toBeNull();
      expect(notice.calls).toHaveLength(0);

      const [row] = await sql<
        {
          consumed_at: Date | null;
          new_email: Uint8Array | null;
          new_email_bidx: Uint8Array | null;
        }[]
      >`
        select consumed_at, new_email, new_email_bidx
        from identity.email_changes
        where user_id = ${userA}
      `;
      expect(row?.consumed_at).toEqual(t1);
      expect(row?.new_email).toBeNull();
      expect(row?.new_email_bidx).toBeNull();

      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId: userA,
          keepSessionId: sessA.sessionId,
          code,
          now: t1,
        }),
      ).toEqual({ outcome: "code_invalid" });
    } finally {
      await clearIdentity(direct, sql);
      await competingConn.end({ timeout: 1 });
      await sql.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    }
  });

  // Pin 45
  it("profile-settings pin 45: expired new_email is cleared by sweep on startEmailChange, confirmEmailChange, and startEmailOtp", async () => {
    const t0 = new Date("2026-12-09T11:35:00.000Z");
    const tBeforeExpiry = new Date(t0.getTime() + 5 * 60 * 1000);
    const tExpired = new Date(t0.getTime() + TEN_MINUTES_MS + 1);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const userA = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin45-a@example.test",
      });
      const userB = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin45-b@example.test",
      });
      const sessA = await createTenantSession(sql, userA.userId, t0);

      // 1. Expired row swept by startEmailOtp for an unrelated address
      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId: userA.userId,
        sessionId: sessA.sessionId,
        newEmail: "pin45-swept-by-otp@example.test",
        now: t0,
      });

      // Unexpired row must remain intact when sweep runs at tBeforeExpiry
      await startEmailOtp(sql, kms, KEY_ARN, mail, {
        email: "pin45-unrelated@example.test",
        now: tBeforeExpiry,
      });
      const [beforeExpiryRow] = await sql<
        {
          new_email: Uint8Array | null;
          new_email_bidx: Uint8Array | null;
        }[]
      >`
        select new_email, new_email_bidx from identity.email_changes where user_id = ${userA.userId}
      `;
      expect(beforeExpiryRow?.new_email).not.toBeNull();
      expect(beforeExpiryRow?.new_email_bidx).not.toBeNull();

      // Past expiry, startEmailOtp sweeps A's expired row
      await startEmailOtp(sql, kms, KEY_ARN, mail, {
        email: "pin45-unrelated@example.test",
        now: tExpired,
      });
      const [afterOtpRow] = await sql<
        {
          new_email: Uint8Array | null;
          new_email_bidx: Uint8Array | null;
        }[]
      >`
        select new_email, new_email_bidx from identity.email_changes where user_id = ${userA.userId}
      `;
      expect(afterOtpRow?.new_email).toBeNull();
      expect(afterOtpRow?.new_email_bidx).toBeNull();

      // 2. Expired row swept by startEmailChange (for another user)
      const sessA2 = await createTenantSession(sql, userA.userId, tExpired);
      expect(
        await startEmailChange(sql, kms, KEY_ARN, mail, {
          userId: userA.userId,
          sessionId: sessA2.sessionId,
          newEmail: "pin45-swept-by-start@example.test",
          now: tExpired,
        }),
      ).toEqual({ outcome: "sent" });
      const tExpired2 = new Date(tExpired.getTime() + TEN_MINUTES_MS + 1);
      const sessB2 = await createTenantSession(sql, userB.userId, tExpired2);
      expect(
        await startEmailChange(sql, kms, KEY_ARN, mail, {
          userId: userB.userId,
          sessionId: sessB2.sessionId,
          newEmail: "pin45-b-next@example.test",
          now: tExpired2,
        }),
      ).toEqual({ outcome: "sent" });
      const [afterStartRow] = await sql<
        {
          new_email: Uint8Array | null;
          new_email_bidx: Uint8Array | null;
        }[]
      >`
        select new_email, new_email_bidx
        from identity.email_changes
        where user_id = ${userA.userId}
        order by created_at desc
        limit 1
      `;
      expect(afterStartRow?.new_email).toBeNull();
      expect(afterStartRow?.new_email_bidx).toBeNull();

      // 3. Expired row swept by confirmEmailChange (B has expired row, A confirms)
      // B starts at tExpired2 (expires at +10m); A starts at +5m (expires at +15m);
      // A confirms at +11m (past B's expiry, before A's expiry).
      const sessB3 = await createTenantSession(sql, userB.userId, tExpired2);
      expect(
        await startEmailChange(sql, kms, KEY_ARN, mail, {
          userId: userB.userId,
          sessionId: sessB3.sessionId,
          newEmail: "pin45-b-swept-by-confirm@example.test",
          now: tExpired2,
        }),
      ).toEqual({ outcome: "sent" });
      const tStartA3 = new Date(tExpired2.getTime() + 5 * 60 * 1000);
      const sessA3 = await createTenantSession(sql, userA.userId, tStartA3);
      expect(
        await startEmailChange(sql, kms, KEY_ARN, mail, {
          userId: userA.userId,
          sessionId: sessA3.sessionId,
          newEmail: "pin45-a-confirm@example.test",
          now: tStartA3,
        }),
      ).toEqual({ outcome: "sent" });
      const codeA = mail.last!.code;
      const tConfirmA3 = new Date(tExpired2.getTime() + TEN_MINUTES_MS + 1);
      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId: userA.userId,
          keepSessionId: sessA3.sessionId,
          code: codeA,
          now: tConfirmA3,
        }),
      ).toEqual({ outcome: "changed", email: "pin45-a-confirm@example.test" });
      const [afterConfirmRow] = await sql<
        {
          new_email: Uint8Array | null;
          new_email_bidx: Uint8Array | null;
        }[]
      >`
        select new_email, new_email_bidx
        from identity.email_changes
        where user_id = ${userB.userId}
        order by created_at desc
        limit 1
      `;
      expect(afterConfirmRow?.new_email).toBeNull();
      expect(afterConfirmRow?.new_email_bidx).toBeNull();
    });
  });

  // Pin 46
  it("profile-settings pin 46: fresh factor is spent inside the start transaction and not_fresh rolls everything back", async () => {
    const t0 = new Date("2026-12-09T11:40:00.000Z");
    const t1 = new Date(t0.getTime() + 10_000);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin46@example.test",
      });
      const freshSess = await createTenantSession(sql, userId, t0);
      const staleSess = await createTenantSession(sql, userId, t0, { freshFactorAt: null });
      const backupSess = await createTenantSession(sql, userId, t0, {
        factor: "otp_backup_code",
        freshFactorAt: t0,
      });
      const recoverySess = await createTenantSession(sql, userId, t0, {
        factor: "otp_totp",
        freshFactorAt: t0,
        recoveryUntil: new Date(t0.getTime() + HOUR_MS),
      });

      // Establish an initial live code
      expect(
        await startEmailChange(sql, kms, KEY_ARN, mail, {
          userId,
          sessionId: freshSess.sessionId,
          newEmail: "pin46-first@example.test",
          now: t0,
        }),
      ).toEqual({ outcome: "sent" });
      const firstCode = mail.last!.code;

      // Fresh factor was spent
      expect(
        await readSessionFreshness(sql, kms, KEY_ARN, {
          accessToken: freshSess.tokens.accessToken,
          now: t0,
        }),
      ).toEqual({ fresh: false, recovery: false });

      // Calling start with stale session rolls back: no mail sent, no new row, and firstCode stays live
      expect(
        await startEmailChange(sql, kms, KEY_ARN, mail, {
          userId,
          sessionId: staleSess.sessionId,
          newEmail: "pin46-stale@example.test",
          now: t1,
        }),
      ).toEqual({ outcome: "fresh_required" });
      expect(mail.sends).toBe(1);

      expect(
        await startEmailChange(sql, kms, KEY_ARN, mail, {
          userId,
          sessionId: backupSess.sessionId,
          newEmail: "pin46-backup@example.test",
          now: t1,
        }),
      ).toEqual({ outcome: "recovery_session" });
      expect(
        await startEmailChange(sql, kms, KEY_ARN, mail, {
          userId,
          sessionId: recoverySess.sessionId,
          newEmail: "pin46-recovery@example.test",
          now: t1,
        }),
      ).toEqual({ outcome: "recovery_session" });
      expect(mail.sends).toBe(1);

      const rows = await sql<{ id: string; consumed_at: Date | null }[]>`
        select id, consumed_at from identity.email_changes where user_id = ${userId}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.consumed_at).toBeNull();

      // Confirming firstCode succeeds
      expect(
        await confirmEmailChange(sql, kms, KEY_ARN, notice, {
          userId,
          keepSessionId: freshSess.sessionId,
          code: firstCode,
          now: t1,
        }),
      ).toEqual({ outcome: "changed", email: "pin46-first@example.test" });

      // Two concurrent starts sharing one fresh factor: only one succeeds and sends one mail
      await refreshFreshness(sql, freshSess.sessionId, t1);
      const concurrent = await Promise.all([
        startEmailChange(sql, kms, KEY_ARN, mail, {
          userId,
          sessionId: freshSess.sessionId,
          newEmail: "pin46-c1@example.test",
          now: t1,
        }),
        startEmailChange(sql, kms, KEY_ARN, mail, {
          userId,
          sessionId: freshSess.sessionId,
          newEmail: "pin46-c2@example.test",
          now: t1,
        }),
      ]);
      expect(concurrent.map((r) => r.outcome).sort()).toEqual(["fresh_required", "sent"]);
      expect(mail.sends).toBe(2);
    });
  });

  // Pin 47
  it("profile-settings pin 47: operator grant created between start and confirm makes confirm refuse with operator_account", async () => {
    const t0 = new Date("2026-12-09T11:45:00.000Z");
    const t1 = new Date(t0.getTime() + 5_000);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin47@example.test",
      });
      const sess = await createTenantSession(sql, userId, t0);
      const otherSess = await createTenantSession(sql, userId, t0);

      expect(
        await startEmailChange(sql, kms, KEY_ARN, mail, {
          userId,
          sessionId: sess.sessionId,
          newEmail: "pin47-new@example.test",
          now: t0,
        }),
      ).toEqual({ outcome: "sent" });
      const code = mail.last!.code;

      await grantOperator(sql, kms, KEY_ARN, {
        userId,
        roleKeys: ["platform_support"],
        enrolmentCode: newOperatorEnrolmentCode(),
        opsRpId: "ops.example.test",
        now: t1,
      });

      const confirmRes = await confirmEmailChange(sql, kms, KEY_ARN, notice, {
        userId,
        keepSessionId: sess.sessionId,
        code,
        now: t1,
      });
      expect(confirmRes).toEqual({ outcome: "operator_account" });
      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId })).toEqual({
        email: "pin47@example.test",
        name: null,
      });
      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: otherSess.tokens.accessToken,
          now: t1,
        }),
      ).not.toBeNull();
      expect(notice.calls).toHaveLength(0);
    });
  });

  // Pin 48
  it("profile-settings pin 48: confirming the user's own current address returns unchanged, spends the code, ends no sessions, and sends no notice", async () => {
    const t0 = new Date("2026-12-09T11:50:00.000Z");
    const t1 = new Date(t0.getTime() + 5_000);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin48@example.test",
      });
      const sess = await createTenantSession(sql, userId, t0);
      const otherSess = await createTenantSession(sql, userId, t0);

      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "Pin48@Example.Test",
        now: t0,
      });
      const code = mail.last!.code;

      const res = await confirmEmailChange(sql, kms, KEY_ARN, notice, {
        userId,
        keepSessionId: sess.sessionId,
        code,
        now: t1,
      });
      expect(res).toEqual({ outcome: "unchanged", email: "pin48@example.test" });

      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: otherSess.tokens.accessToken,
          now: t1,
        }),
      ).not.toBeNull();
      const events = await sql<{ id: string }[]>`
        select id from identity.session_events where user_id = ${userId}
      `;
      expect(events).toHaveLength(0);
      expect(notice.calls).toHaveLength(0);

      const [row] = await sql<
        {
          consumed_at: Date | null;
          new_email: Uint8Array | null;
          new_email_bidx: Uint8Array | null;
        }[]
      >`
        select consumed_at, new_email, new_email_bidx
        from identity.email_changes
        where user_id = ${userId}
      `;
      expect(row?.consumed_at).toEqual(t1);
      expect(row?.new_email).toBeNull();
      expect(row?.new_email_bidx).toBeNull();
    });
  });

  // Pin 50
  it("profile-settings pin 50: stored ciphertexts decrypt only with their own AAD labels (identity.users.name, identity.email_changes.new_email, identity.users.email)", async () => {
    const t0 = new Date("2026-12-09T11:55:00.000Z");
    const t1 = new Date(t0.getTime() + 5_000);
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const notice = new MemoryNotice();
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin50-old@example.test",
      });
      const sess = await createTenantSession(sql, userId, t0);
      await updateOwnName(sql, kms, KEY_ARN, { userId, name: "Pin Fifty" });

      await startEmailChange(sql, kms, KEY_ARN, mail, {
        userId,
        sessionId: sess.sessionId,
        newEmail: "pin50-new@example.test",
        now: t0,
      });

      const keys = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);
      const [changeRow] = await sql<{ id: string; new_email: Uint8Array }[]>`
        select id, new_email from identity.email_changes where user_id = ${userId}
      `;
      const decChange = await decrypt(changeRow!.new_email as never, () => keys.enc, {
        tag: "chub/field-identity/v1",
        label: "identity.email_changes.new_email",
        rowId: uuidToBytes(changeRow!.id),
        region: "au",
      });
      expect(new TextDecoder().decode(decChange)).toBe("pin50-new@example.test");
      await expect(
        decrypt(changeRow!.new_email as never, () => keys.enc, {
          tag: "chub/field-identity/v1",
          label: "identity.users.email",
          rowId: uuidToBytes(changeRow!.id),
          region: "au",
        }),
      ).rejects.toThrow("decryption failed");
      await expect(
        decrypt(changeRow!.new_email as never, () => keys.enc, {
          tag: "chub/field-identity/v1",
          label: "identity.email_changes.new_email",
          rowId: uuidToBytes(userId),
          region: "au",
        }),
      ).rejects.toThrow("decryption failed");

      await confirmEmailChange(sql, kms, KEY_ARN, notice, {
        userId,
        keepSessionId: sess.sessionId,
        code: mail.last!.code,
        now: t1,
      });

      const [userRow] = await sql<{ email: Uint8Array; name: Uint8Array }[]>`
        select email, name from identity.users where id = ${userId}
      `;
      const decName = await decrypt(userRow!.name as never, () => keys.enc, {
        tag: "chub/field-identity/v1",
        label: "identity.users.name",
        rowId: uuidToBytes(userId),
        region: "au",
      });
      expect(new TextDecoder().decode(decName)).toBe("Pin Fifty");
      await expect(
        decrypt(userRow!.name as never, () => keys.enc, {
          tag: "chub/field-identity/v1",
          label: "identity.users.email",
          rowId: uuidToBytes(userId),
          region: "au",
        }),
      ).rejects.toThrow("decryption failed");

      const decEmail = await decrypt(userRow!.email as never, () => keys.enc, {
        tag: "chub/field-identity/v1",
        label: "identity.users.email",
        rowId: uuidToBytes(userId),
        region: "au",
      });
      expect(new TextDecoder().decode(decEmail)).toBe("pin50-new@example.test");
      await expect(
        decrypt(userRow!.email as never, () => keys.enc, {
          tag: "chub/field-identity/v1",
          label: "identity.email_changes.new_email",
          rowId: uuidToBytes(userId),
          region: "au",
        }),
      ).rejects.toThrow("decryption failed");
      await expect(
        decrypt(userRow!.email as never, () => keys.enc, {
          tag: "chub/field-identity/v1",
          label: "identity.users.name",
          rowId: uuidToBytes(userId),
          region: "au",
        }),
      ).rejects.toThrow("decryption failed");
    });
  });
});
