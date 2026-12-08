import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Sql } from "postgres";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { SecondFactorNotice, SecondFactorNoticeKind } from "../domain/second-factor-notice.js";
import { base32Decode, stepAt, totpCode } from "../domain/totp.js";
import {
  IdentityError,
  confirmTotpSetup,
  deleteSetupCode,
  enterSetupCode,
  formatSetupCode,
  grantOperator,
  issueSetupCode,
  issueSetupCodeBySupport,
  issueSetupCodeForProvision,
  normaliseSetupCode,
  readSessionWithKind,
  readSetupCodeStatus,
  requireSetupCode,
  sendSetupCodeNotice,
  startTotpSetup,
  type SecondFactorNoticeLogFields,
} from "../public/index.js";
import { deriveIdentityEmailKeys } from "./email-lookup.js";
import { hmac } from "./hmac.js";
import { insertIdentityUser } from "./identity-user.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import {
  createSession,
  createSessionWithoutRecord,
  sessionAccessHash,
  type SessionTokens,
} from "./session.js";
import { writeSetupCodeTx } from "./setup-code.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const ADMIN_RP_ID = "admin.example.test";
const NON_ADMIN_RP_ID = "ops.example.test";
const OPS_RP_ID = "ops.example.test";
const ENROLMENT_CODE = "A".repeat(26);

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

class MemoryNotice implements SecondFactorNotice {
  calls: { to: string; kind: SecondFactorNoticeKind }[] = [];

  send(input: { to: string; kind: SecondFactorNoticeKind }): Promise<void> {
    this.calls.push(input);
    return Promise.resolve();
  }
}

async function clearIdentity(direct: Sql, sql: Sql): Promise<void> {
  await direct`delete from identity.support_reset_records`;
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

async function waitForSecondFactorLockWaiter(
  observer: Sql,
  userId: string,
  holderPid: number,
  isSettled: () => boolean,
): Promise<boolean> {
  const pollStart = Date.now();
  while (Date.now() - pollStart < 5_000) {
    if (isSettled()) {
      return false;
    }
    const waitingRows = await observer<{ pid: number }[]>`
      with lock_key as (
        select hashtextextended('2fa:' || ${userId}::uuid::text, 0) as key
      )
      select a.pid
      from pg_stat_activity a
      join pg_locks l on l.pid = a.pid
      cross join lock_key
      where a.wait_event_type = 'Lock'
        and a.wait_event = 'advisory'
        and l.locktype = 'advisory'
        and l.objsubid = 1
        and not l.granted
        and l.classid::bigint = ((lock_key.key >> 32) & 4294967295::bigint)
        and l.objid::bigint = (lock_key.key & 4294967295::bigint)
        and a.pid <> ${holderPid}
    `;
    if (waitingRows.length > 0) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return false;
}

async function insertVerifiedPasskey(
  sql: Sql,
  userId: string,
  rpId: string | null,
  now: Date,
  userVerified = true,
): Promise<string> {
  const id = newId();
  await sql`
    insert into identity.passkey_credentials (
      id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
    ) values (
      ${id},
      ${userId},
      ${crypto.getRandomValues(new Uint8Array(32))},
      ${crypto.getRandomValues(new Uint8Array(32))},
      0,
      ${rpId},
      ${userVerified},
      ${now}
    )
  `;
  return id;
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

describe("requireSetupCode and readSetupCodeStatus", () => {
  const kms = createLocalKmsPort();

  it("marks a user with no factor and is idempotent across repeated calls", async () => {
    const firstNow = new Date("2026-12-02T01:00:00.000Z");
    const secondNow = new Date("2026-12-02T02:00:00.000Z");
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "no-factor@example.test",
      });

      await expect(requireSetupCode(sql, { userId, now: firstNow })).resolves.toEqual({
        outcome: "marked",
      });
      const rowsAfterFirst = await sql<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${userId}
      `;
      expect(rowsAfterFirst[0]?.setup_code_required_at?.toISOString()).toBe(firstNow.toISOString());

      await expect(requireSetupCode(sql, { userId, now: secondNow })).resolves.toEqual({
        outcome: "marked",
      });
      const rowsAfterSecond = await sql<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${userId}
      `;
      expect(rowsAfterSecond[0]?.setup_code_required_at?.toISOString()).toBe(
        firstNow.toISOString(),
      );
    });
  });

  it("pin 54: marking deletes an unconfirmed totp_credentials row and any backup codes", async () => {
    const now = new Date("2026-12-02T01:05:00.000Z");
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin54@example.test",
      });
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      const started = await startTotpSetup(sql, kms, KEY_ARN, {
        accessToken: sf.accessToken,
        now,
        adminRpId: ADMIN_RP_ID,
      });
      expect(started.outcome).toBe("started");

      // Also plant an orphaned backup_codes row to verify the R1 cleanup guard.
      await sql`
        insert into identity.backup_codes (id, user_id, code_hash, used_at, created_at)
        values (
          ${newId()},
          ${userId},
          ${crypto.getRandomValues(new Uint8Array(32))},
          null,
          ${now}
        )
      `;

      const beforeTotp = await sql<{ id: string; confirmed_at: Date | null }[]>`
        select id, confirmed_at from identity.totp_credentials where user_id = ${userId}
      `;
      expect(beforeTotp).toHaveLength(1);
      expect(beforeTotp[0]?.confirmed_at).toBeNull();

      await expect(
        requireSetupCode(sql, { userId, now: new Date(now.getTime() + 5000) }),
      ).resolves.toEqual({ outcome: "marked" });

      const afterTotp = await sql<{ id: string }[]>`
        select id from identity.totp_credentials where user_id = ${userId}
      `;
      const afterBackup = await sql<{ id: string }[]>`
        select id from identity.backup_codes where user_id = ${userId}
      `;
      const afterUser = await sql<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${userId}
      `;
      expect(afterTotp).toHaveLength(0);
      expect(afterBackup).toHaveLength(0);
      expect(afterUser[0]?.setup_code_required_at).not.toBeNull();
    });
  });

  it("pin 4: a second_factor session from before the mark is gone after it", async () => {
    const now = new Date("2026-12-02T01:10:00.000Z");
    const markNow = new Date(now.getTime() + 5000);
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin4@example.test",
      });
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      const tenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const operator = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      });
      const enrolment = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "enrolment",
      });

      await expect(requireSetupCode(sql, { userId, now: markNow })).resolves.toEqual({
        outcome: "marked",
      });

      const checkNow = new Date(markNow.getTime() + 1000);
      await expect(
        readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          now: checkNow,
          kinds: ["second_factor"],
        }),
      ).resolves.toBeNull();
      await expect(
        readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: tenant.accessToken,
          now: checkNow,
          kinds: ["tenant"],
        }),
      ).resolves.toBeNull();
      // Pre-mark second_factor session can no longer be used to start set-up.
      await expect(
        startTotpSetup(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          now: checkNow,
          adminRpId: ADMIN_RP_ID,
        }),
      ).resolves.toEqual({ outcome: "refused" });
      // Operator and enrolment sessions are untouched.
      await expect(
        readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: operator.accessToken,
          now: checkNow,
          kinds: ["operator"],
        }),
      ).resolves.toEqual({ userId, kind: "operator" });
      await expect(
        readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: enrolment.accessToken,
          now: checkNow,
          kinds: ["enrolment"],
        }),
      ).resolves.toEqual({ userId, kind: "enrolment" });
    });
  });

  it("returns in_use and leaves everything unchanged when the user has a confirmed TOTP factor", async () => {
    const now = new Date("2026-12-02T01:15:00.000Z");
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "totp-in-use@example.test",
      });
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      const started = await startTotpSetup(sql, kms, KEY_ARN, {
        accessToken: sf.accessToken,
        now,
        adminRpId: ADMIN_RP_ID,
      });
      if (started.outcome !== "started") {
        throw new Error("expected started");
      }
      const key = base32Decode(started.secret)!;
      const confirmed = await confirmTotpSetup(
        sql,
        kms,
        KEY_ARN,
        {
          accessToken: sf.accessToken,
          now,
          code: totpCode(key, stepAt(now)),
          adminRpId: ADMIN_RP_ID,
        },
        { notice: new MemoryNotice() },
      );
      if (confirmed.outcome !== "confirmed" || !confirmed.tokens) {
        throw new Error("expected confirmed");
      }

      const markNow = new Date(now.getTime() + 5000);
      await expect(requireSetupCode(sql, { userId, now: markNow })).resolves.toEqual({
        outcome: "in_use",
      });

      const users = await sql<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${userId}
      `;
      expect(users[0]?.setup_code_required_at).toBeNull();
      const totpRows = await sql<{ confirmed_at: Date | null }[]>`
        select confirmed_at from identity.totp_credentials where user_id = ${userId}
      `;
      expect(totpRows).toHaveLength(1);
      expect(totpRows[0]?.confirmed_at).not.toBeNull();
      const backupRows = await sql<{ id: string }[]>`
        select id from identity.backup_codes where user_id = ${userId}
      `;
      expect(backupRows.length).toBeGreaterThan(0);
      await expect(
        readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: confirmed.tokens.accessToken,
          now: new Date(markNow.getTime() + 1000),
          kinds: ["tenant"],
        }),
      ).resolves.toEqual({ userId, kind: "tenant" });
    });
  });

  it("pin 3: a user with only a passkey on a non-admin rp_id gets in_use and no mark", async () => {
    const now = new Date("2026-12-02T01:20:00.000Z");
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin3@example.test",
      });
      await insertVerifiedPasskey(sql, userId, NON_ADMIN_RP_ID, now, true);

      await expect(
        requireSetupCode(sql, { userId, now: new Date(now.getTime() + 1000) }),
      ).resolves.toEqual({ outcome: "in_use" });

      const users = await sql<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${userId}
      `;
      expect(users[0]?.setup_code_required_at).toBeNull();
    });
  });

  it("treats a verified passkey with null rp_id as in_use and marks an unverified passkey", async () => {
    const now = new Date("2026-12-02T01:25:00.000Z");
    await withSql(async (sql) => {
      const verifiedNullUser = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "verified-null-rp@example.test",
      });
      await insertVerifiedPasskey(sql, verifiedNullUser.userId, null, now, true);
      await expect(
        requireSetupCode(sql, { userId: verifiedNullUser.userId, now }),
      ).resolves.toEqual({ outcome: "in_use" });

      const unverifiedUser = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "unverified-pk@example.test",
      });
      await insertVerifiedPasskey(sql, unverifiedUser.userId, ADMIN_RP_ID, now, false);
      await expect(requireSetupCode(sql, { userId: unverifiedUser.userId, now })).resolves.toEqual({
        outcome: "marked",
      });
    });
  });

  it("serialises concurrent factor enrolment behind lockSecondFactor", async () => {
    const now = new Date("2026-12-02T01:30:00.000Z");
    const observer = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      await withSql(async (sql, direct) => {
        const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
          email: "lock-race@example.test",
        });

        let releaseLock!: () => void;
        const holdLock = new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
        let notifyLocked!: () => void;
        const locked = new Promise<void>((resolve) => {
          notifyLocked = resolve;
        });
        let holderPid = 0;

        const holder = direct.begin(async (tx) => {
          const pidRows = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
          holderPid = pidRows[0]!.pid;
          await lockSecondFactor(tx, userId);
          notifyLocked();
          await holdLock;
          // While holding the lock, the user finishes confirming a TOTP factor.
          await tx`
            insert into identity.totp_credentials (id, user_id, secret, confirmed_at, created_at)
            values (
              ${newId()},
              ${userId},
              ${crypto.getRandomValues(new Uint8Array(32))},
              ${now},
              ${now}
            )
          `;
        });

        let settled = false;
        try {
          await locked;
          const requirePromise = requireSetupCode(sql, {
            userId,
            now: new Date(now.getTime() + 1000),
          }).then((res) => {
            settled = true;
            return res;
          });

          const waiterFound = await waitForSecondFactorLockWaiter(
            observer,
            userId,
            holderPid,
            () => settled,
          );
          expect(waiterFound).toBe(true);
          expect(settled).toBe(false);

          releaseLock();
          await holder;

          await expect(requirePromise).resolves.toEqual({ outcome: "in_use" });
          const users = await sql<{ setup_code_required_at: Date | null }[]>`
            select setup_code_required_at from identity.users where id = ${userId}
          `;
          expect(users[0]?.setup_code_required_at).toBeNull();
        } finally {
          releaseLock();
          await holder.catch(() => undefined);
        }
      });
    } finally {
      await observer.end({ timeout: 1 });
    }
  });

  it("readSetupCodeStatus returns awaitingSetupCode true only for marked users with no factor", async () => {
    const now = new Date("2026-12-02T01:35:00.000Z");
    await withSql(async (sql) => {
      await expect(readSetupCodeStatus(sql, [])).resolves.toEqual([]);

      const unmarked = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "status-unmarked@example.test",
      });
      const markedNoFactor = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "status-marked@example.test",
      });
      const markedUnconfirmedTotp = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "status-unconfirmed@example.test",
      });
      const markedThenTotp = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "status-totp@example.test",
      });
      const markedThenPasskey = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "status-passkey@example.test",
      });

      await requireSetupCode(sql, { userId: markedNoFactor.userId, now });
      await requireSetupCode(sql, { userId: markedUnconfirmedTotp.userId, now });
      await sql`
        insert into identity.totp_credentials (id, user_id, secret, confirmed_at, created_at)
        values (
          ${newId()},
          ${markedUnconfirmedTotp.userId},
          ${crypto.getRandomValues(new Uint8Array(32))},
          null,
          ${now}
        )
      `;

      await requireSetupCode(sql, { userId: markedThenTotp.userId, now });
      await sql`
        insert into identity.totp_credentials (id, user_id, secret, confirmed_at, created_at)
        values (
          ${newId()},
          ${markedThenTotp.userId},
          ${crypto.getRandomValues(new Uint8Array(32))},
          ${now},
          ${now}
        )
      `;

      await requireSetupCode(sql, { userId: markedThenPasskey.userId, now });
      await insertVerifiedPasskey(sql, markedThenPasskey.userId, NON_ADMIN_RP_ID, now, true);

      const unknownId = newId();
      const statuses = await readSetupCodeStatus(sql, [
        unmarked.userId,
        markedNoFactor.userId,
        markedUnconfirmedTotp.userId,
        markedThenTotp.userId,
        markedThenPasskey.userId,
        unknownId,
      ]);

      expect(statuses).toEqual([
        { userId: unmarked.userId, awaitingSetupCode: false },
        { userId: markedNoFactor.userId, awaitingSetupCode: true },
        { userId: markedUnconfirmedTotp.userId, awaitingSetupCode: true },
        { userId: markedThenTotp.userId, awaitingSetupCode: false },
        { userId: markedThenPasskey.userId, awaitingSetupCode: false },
        { userId: unknownId, awaitingSetupCode: false },
      ]);
    });
  });

  it("rejects invalid user ids in requireSetupCode and readSetupCodeStatus", async () => {
    const now = new Date("2026-12-02T01:40:00.000Z");
    await withSql(async (sql) => {
      await expect(requireSetupCode(sql, { userId: "not-a-uuid", now })).rejects.toMatchObject({
        code: "invalid_input",
      });
      await expect(requireSetupCode(sql, { userId: newId(), now })).rejects.toBeInstanceOf(
        IdentityError,
      );
      await expect(readSetupCodeStatus(sql, ["not-a-uuid"])).rejects.toMatchObject({
        code: "invalid_input",
      });
    });
  });
});

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DELETE_SEAM_LOCK_KEY = 89100309;

function wrongCodeFor(validCode: string): string {
  const candidate = "ABCD".repeat(4);
  return validCode.toUpperCase() === candidate ? "EFGH".repeat(4) : candidate;
}

async function waitForPin9Waiters(
  observer: Sql,
  userId: string,
  holderPid: number,
  bothSettled: () => boolean,
): Promise<boolean> {
  const pollStart = Date.now();
  while (Date.now() - pollStart < 5_000) {
    if (bothSettled()) {
      return false;
    }
    const waitingRows = await observer<{ pid: number }[]>`
      with keys as (
        select ${DELETE_SEAM_LOCK_KEY}::bigint as key
        union all
        select hashtextextended('2fa:' || ${userId}::uuid::text, 0) as key
      )
      select distinct a.pid
      from pg_stat_activity a
      join pg_locks l on l.pid = a.pid
      join keys on l.classid::bigint = ((keys.key >> 32) & 4294967295::bigint)
               and l.objid::bigint = (keys.key & 4294967295::bigint)
      where a.wait_event_type = 'Lock'
        and a.wait_event = 'advisory'
        and l.locktype = 'advisory'
        and l.objsubid = 1
        and not l.granted
        and a.pid <> ${holderPid}
    `;
    if (waitingRows.length >= 2) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return false;
}

describe("writeSetupCodeTx and enterSetupCode", () => {
  const kms = createLocalKmsPort();

  async function seedCode(sql: Sql, userId: string, issuedBy: string, now: Date): Promise<string> {
    const keys = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);
    return sql.begin((tx) => writeSetupCodeTx(tx, keys, { userId, issuedBy, now }));
  }

  it("writeSetupCodeTx stores an HMAC, replaces any earlier code, and clears setup_code_accepted_at on live sessions", async () => {
    const now = new Date("2026-12-02T02:00:00.000Z");
    const t2 = new Date(now.getTime() + 60_000);
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "issuer-write@example.test",
      });
      const target = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "target-write@example.test",
      });
      const other = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "other-write@example.test",
      });

      await requireSetupCode(sql, { userId: target.userId, now });
      await requireSetupCode(sql, { userId: other.userId, now });

      const firstCode = await seedCode(sql, target.userId, issuer.userId, now);
      const keys = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);
      const expectedFirstHash = await hmac(
        keys.bidx,
        "identity.setup_code",
        new TextEncoder().encode(firstCode),
      );
      const [firstRow] = await sql<
        {
          code_hash: Uint8Array;
          issued_by: string;
          expires_at: Date;
          failed_attempts: number;
          created_at: Date;
        }[]
      >`
        select code_hash, issued_by, expires_at, failed_attempts, created_at
        from identity.setup_codes
        where user_id = ${target.userId}
      `;
      expect(firstRow).toBeDefined();
      expect(Buffer.from(firstRow!.code_hash)).toEqual(Buffer.from(expectedFirstHash));
      expect(firstRow!.issued_by).toBe(issuer.userId);
      expect(firstRow!.expires_at.toISOString()).toBe(
        new Date(now.getTime() + SEVEN_DAYS_MS).toISOString(),
      );
      expect(firstRow!.failed_attempts).toBe(0);
      expect(firstRow!.created_at.toISOString()).toBe(now.toISOString());

      const targetLive = await createSession(sql, kms, KEY_ARN, {
        userId: target.userId,
        now,
        kind: "second_factor",
      });
      const otherLive = await createSession(sql, kms, KEY_ARN, {
        userId: other.userId,
        now,
        kind: "second_factor",
      });
      const otherCode = await seedCode(sql, other.userId, issuer.userId, now);
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: targetLive.accessToken,
          code: firstCode,
          now,
        }),
      ).resolves.toEqual({ outcome: "accepted" });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: otherLive.accessToken,
          code: otherCode,
          now,
        }),
      ).resolves.toEqual({ outcome: "accepted" });

      // Re-issuing for target inserts a new row and clears setup_code_accepted_at on target's live sessions only.
      const secondCode = await seedCode(sql, target.userId, issuer.userId, t2);
      expect(secondCode).not.toBe(firstCode);

      const targetHash = await sessionAccessHash(sql, kms, KEY_ARN, targetLive.accessToken);
      const otherHash = await sessionAccessHash(sql, kms, KEY_ARN, otherLive.accessToken);
      const [targetSession] = await sql<{ setup_code_accepted_at: Date | null }[]>`
        select setup_code_accepted_at from identity.sessions where access_hash = ${targetHash}
      `;
      const [otherSession] = await sql<{ setup_code_accepted_at: Date | null }[]>`
        select setup_code_accepted_at from identity.sessions where access_hash = ${otherHash}
      `;
      expect(targetSession?.setup_code_accepted_at).toBeNull();
      expect(otherSession?.setup_code_accepted_at?.toISOString()).toBe(now.toISOString());

      const [replacedRow] = await sql<{ expires_at: Date; failed_attempts: number }[]>`
        select expires_at, failed_attempts from identity.setup_codes where user_id = ${target.userId}
      `;
      expect(replacedRow?.expires_at.toISOString()).toBe(
        new Date(t2.getTime() + SEVEN_DAYS_MS).toISOString(),
      );
      expect(replacedRow?.failed_attempts).toBe(0);
    });
  });

  it("pin 13: accepting a valid code leaves setup_code_required_at set until first-factor set-up completes", async () => {
    const markNow = new Date("2026-12-02T02:10:00.000Z");
    const enterNow = new Date(markNow.getTime() + 30_000);
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin13-issuer@example.test",
      });
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin13-target@example.test",
      });
      await requireSetupCode(sql, { userId, now: markNow });
      const code = await seedCode(sql, userId, issuer.userId, markNow);
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now: markNow,
        kind: "second_factor",
      });

      // Normalises lowercase, spaces and hyphens on entry.
      const formattedInput = formatSetupCode(code).toLowerCase().replace("-", " ");
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          code: formattedInput,
          now: enterNow,
        }),
      ).resolves.toEqual({ outcome: "accepted" });

      const [userRow] = await sql<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${userId}
      `;
      expect(userRow?.setup_code_required_at?.toISOString()).toBe(markNow.toISOString());

      const remainingCodes = await sql<{ user_id: string }[]>`
        select user_id from identity.setup_codes where user_id = ${userId}
      `;
      expect(remainingCodes).toHaveLength(0);

      const sfHash = await sessionAccessHash(sql, kms, KEY_ARN, sf.accessToken);
      const [sessionRow] = await sql<
        { setup_code_accepted_at: Date | null; second_factor_attempts: number }[]
      >`
        select setup_code_accepted_at, second_factor_attempts
        from identity.sessions
        where access_hash = ${sfHash}
      `;
      expect(sessionRow?.setup_code_accepted_at?.toISOString()).toBe(enterNow.toISOString());
      expect(sessionRow?.second_factor_attempts).toBe(1);

      const events = await sql<
        { event: string; actor_user_id: string | null; operator_event_id: string | null }[]
      >`
        select event, actor_user_id, operator_event_id
        from identity.second_factor_events
        where user_id = ${userId}
      `;
      expect(events).toEqual([
        { event: "setup_code_accepted", actor_user_id: null, operator_event_id: null },
      ]);

      // A second use on the same session and a second session using the same code both fail.
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          code,
          now: enterNow,
        }),
      ).resolves.toEqual({ outcome: "invalid" });

      const sf2 = await createSession(sql, kms, KEY_ARN, {
        userId,
        now: enterNow,
        kind: "second_factor",
      });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf2.accessToken,
          code,
          now: enterNow,
        }),
      ).resolves.toEqual({ outcome: "invalid" });
    });
  });

  it("pin 9: two concurrent entries of the same valid code produce exactly one accepted", async () => {
    const now = new Date("2026-12-02T02:20:00.000Z");
    const runtime = loadRuntime();
    const holder = createPlaintextDirectSql(runtime.productOnlyUrl);
    const observer = createPlaintextDirectSql(runtime.productOnlyUrl);

    let releaseLock: () => void = () => undefined;
    const holdLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let notifyLocked: () => void = () => undefined;
    const locked = new Promise<void>((resolve) => {
      notifyLocked = resolve;
    });
    let holderPid = 0;

    try {
      await withSql(async (sql, direct) => {
        const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
          email: "pin9-issuer@example.test",
        });
        const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
          email: "pin9-target@example.test",
        });
        await requireSetupCode(sql, { userId, now });
        const code = await seedCode(sql, userId, issuer.userId, now);
        const sfA = await createSession(sql, kms, KEY_ARN, {
          userId,
          now,
          kind: "second_factor",
        });
        const sfB = await createSession(sql, kms, KEY_ARN, {
          userId,
          now,
          kind: "second_factor",
        });

        await direct`
          create or replace function identity.test_pin9_pause_delete()
          returns trigger
          language plpgsql
          as $$
          begin
            perform pg_advisory_xact_lock_shared(89100309);
            return null;
          end;
          $$
        `;
        await direct`
          create trigger test_pin9_setup_code_delete
          before delete on identity.setup_codes
          for each statement
          execute function identity.test_pin9_pause_delete()
        `;

        const holderPromise = holder.begin(async (tx) => {
          const pidRows = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
          holderPid = pidRows[0]!.pid;
          await tx`select pg_advisory_xact_lock(${DELETE_SEAM_LOCK_KEY})`;
          notifyLocked();
          await holdLock;
        });

        let settledCount = 0;
        let entriesPromise:
          | Promise<
              [
                Awaited<ReturnType<typeof enterSetupCode>>,
                Awaited<ReturnType<typeof enterSetupCode>>,
              ]
            >
          | undefined;

        try {
          await Promise.race([locked, holderPromise]);

          entriesPromise = Promise.all([
            enterSetupCode(sql, kms, KEY_ARN, {
              accessToken: sfA.accessToken,
              code,
              now,
            }).finally(() => {
              settledCount += 1;
            }),
            enterSetupCode(sql, kms, KEY_ARN, {
              accessToken: sfB.accessToken,
              code,
              now,
            }).finally(() => {
              settledCount += 1;
            }),
          ]);

          const bothWaiting = await waitForPin9Waiters(
            observer,
            userId,
            holderPid,
            () => settledCount === 2,
          );
          expect(bothWaiting).toBe(true);
          expect(settledCount).toBe(0);

          releaseLock();
          await holderPromise;
          const results = await entriesPromise;

          expect(results.filter((r) => r.outcome === "accepted")).toHaveLength(1);
          expect(results.filter((r) => r.outcome === "invalid")).toHaveLength(1);

          const remaining = await sql<{ user_id: string }[]>`
            select user_id from identity.setup_codes where user_id = ${userId}
          `;
          expect(remaining).toHaveLength(0);

          const events = await sql<{ event: string }[]>`
            select event from identity.second_factor_events where user_id = ${userId}
          `;
          expect(events.map((e) => e.event).sort()).toEqual([
            "setup_code_accepted",
            "verify_failed",
          ]);
        } finally {
          releaseLock();
          await Promise.allSettled([entriesPromise, holderPromise]);
          await direct`drop trigger if exists test_pin9_setup_code_delete on identity.setup_codes`;
          await direct`drop function if exists identity.test_pin9_pause_delete()`;
        }
      });
    } finally {
      await holder.end({ timeout: 1 });
      await observer.end({ timeout: 1 });
    }
  }, 15_000);

  it("pin 14: a set-up code at 7 days plus 1 second is invalid and deleted", async () => {
    const issuedAt = new Date("2026-12-02T02:30:00.000Z");
    const afterExpiry = new Date(issuedAt.getTime() + SEVEN_DAYS_MS + 1000);
    const atExpiry = new Date(issuedAt.getTime() + SEVEN_DAYS_MS);
    const beforeExpiry = new Date(issuedAt.getTime() + SEVEN_DAYS_MS - 1);

    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin14-issuer@example.test",
      });

      // 7 days + 1 second -> invalid and deletes expired row.
      const u1 = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin14-after@example.test",
      });
      await requireSetupCode(sql, { userId: u1.userId, now: issuedAt });
      const code1 = await seedCode(sql, u1.userId, issuer.userId, issuedAt);
      const sf1 = await createSession(sql, kms, KEY_ARN, {
        userId: u1.userId,
        now: afterExpiry,
        kind: "second_factor",
      });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf1.accessToken,
          code: code1,
          now: afterExpiry,
        }),
      ).resolves.toEqual({ outcome: "invalid" });
      expect(
        await sql`select user_id from identity.setup_codes where user_id = ${u1.userId}`,
      ).toHaveLength(0);
      const sf1Hash = await sessionAccessHash(sql, kms, KEY_ARN, sf1.accessToken);
      const [sf1Row] = await sql<{ setup_code_accepted_at: Date | null }[]>`
        select setup_code_accepted_at from identity.sessions where access_hash = ${sf1Hash}
      `;
      expect(sf1Row?.setup_code_accepted_at).toBeNull();

      // Exactly 7 days -> invalid and deletes expired row.
      const u2 = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin14-exact@example.test",
      });
      await requireSetupCode(sql, { userId: u2.userId, now: issuedAt });
      const code2 = await seedCode(sql, u2.userId, issuer.userId, issuedAt);
      const sf2 = await createSession(sql, kms, KEY_ARN, {
        userId: u2.userId,
        now: atExpiry,
        kind: "second_factor",
      });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf2.accessToken,
          code: code2,
          now: atExpiry,
        }),
      ).resolves.toEqual({ outcome: "invalid" });

      // 7 days minus 1 ms -> accepted.
      const u3 = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin14-before@example.test",
      });
      await requireSetupCode(sql, { userId: u3.userId, now: issuedAt });
      const code3 = await seedCode(sql, u3.userId, issuer.userId, issuedAt);
      const sf3 = await createSession(sql, kms, KEY_ARN, {
        userId: u3.userId,
        now: beforeExpiry,
        kind: "second_factor",
      });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf3.accessToken,
          code: code3,
          now: beforeExpiry,
        }),
      ).resolves.toEqual({ outcome: "accepted" });
    });
  });

  it("pin 15: five wrong entries delete the set-up code so a subsequent right code is invalid", async () => {
    const now = new Date("2026-12-02T02:40:00.000Z");
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin15-issuer@example.test",
      });
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin15-target@example.test",
      });
      await requireSetupCode(sql, { userId, now });
      const code = await seedCode(sql, userId, issuer.userId, now);
      const wrongCode = wrongCodeFor(code);

      const sf1 = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      for (let i = 0; i < 4; i += 1) {
        await expect(
          enterSetupCode(sql, kms, KEY_ARN, {
            accessToken: sf1.accessToken,
            code: wrongCode,
            now,
          }),
        ).resolves.toEqual({ outcome: "invalid" });
      }
      const [beforeFifth] = await sql<{ failed_attempts: number }[]>`
        select failed_attempts from identity.setup_codes where user_id = ${userId}
      `;
      expect(beforeFifth?.failed_attempts).toBe(4);

      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf1.accessToken,
          code: wrongCode,
          now,
        }),
      ).resolves.toEqual({ outcome: "invalid" });
      expect(
        await sql`select user_id from identity.setup_codes where user_id = ${userId}`,
      ).toHaveLength(0);

      // Fresh session avoids session limit; right code is still invalid because the code row was deleted.
      const sf2 = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf2.accessToken,
          code,
          now,
        }),
      ).resolves.toEqual({ outcome: "invalid" });
    });
  });

  it("pin 16: wrong entries write verify_failed and ten in an hour across sessions make the eleventh limited", async () => {
    const now = new Date("2026-12-02T02:50:00.000Z");
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin16-issuer@example.test",
      });
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin16-target@example.test",
      });
      await requireSetupCode(sql, { userId, now });
      const code = await seedCode(sql, userId, issuer.userId, now);
      const wrongCode = wrongCodeFor(code);

      const sf1 = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      const sf2 = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });

      for (let i = 0; i < 5; i += 1) {
        const supplied = i === 0 ? "bad-format" : wrongCode;
        await expect(
          enterSetupCode(sql, kms, KEY_ARN, {
            accessToken: sf1.accessToken,
            code: supplied,
            now,
          }),
        ).resolves.toEqual({ outcome: "invalid" });
      }
      for (let i = 0; i < 5; i += 1) {
        await expect(
          enterSetupCode(sql, kms, KEY_ARN, {
            accessToken: sf2.accessToken,
            code: wrongCode,
            now,
          }),
        ).resolves.toEqual({ outcome: "invalid" });
      }

      const [failures] = await sql<{ n: number }[]>`
        select count(*)::int as n
        from identity.second_factor_events
        where user_id = ${userId} and event = 'verify_failed'
      `;
      expect(failures?.n).toBe(10);

      const sf3 = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf3.accessToken,
          code: wrongCode,
          now,
        }),
      ).resolves.toEqual({ outcome: "limited" });

      // After 1 hour, a fresh session can enter a newly issued code.
      const afterHour = new Date(now.getTime() + HOUR_MS);
      const freshCode = await seedCode(sql, userId, issuer.userId, afterHour);
      const sf4 = await createSession(sql, kms, KEY_ARN, {
        userId,
        now: afterHour,
        kind: "second_factor",
      });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf4.accessToken,
          code: freshCode,
          now: afterHour,
        }),
      ).resolves.toEqual({ outcome: "accepted" });
    });
  });

  it("pin 47: limits are checked before comparing the code so the right code is limited and leaves the code row untouched", async () => {
    const now = new Date("2026-12-02T03:00:00.000Z");
    await withSql(async (sql, direct) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin47-issuer@example.test",
      });

      // Case 1: session limit (second_factor_attempts = 5)
      const u1 = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin47-session@example.test",
      });
      await requireSetupCode(sql, { userId: u1.userId, now });
      const code1 = await seedCode(sql, u1.userId, issuer.userId, now);
      const sf1 = await createSession(sql, kms, KEY_ARN, {
        userId: u1.userId,
        now,
        kind: "second_factor",
      });
      const sf1Hash = await sessionAccessHash(sql, kms, KEY_ARN, sf1.accessToken);
      await sql`
        update identity.sessions
        set second_factor_attempts = 5
        where access_hash = ${sf1Hash}
      `;

      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf1.accessToken,
          code: code1,
          now,
        }),
      ).resolves.toEqual({ outcome: "limited" });

      const [row1] = await sql<{ failed_attempts: number }[]>`
        select failed_attempts from identity.setup_codes where user_id = ${u1.userId}
      `;
      expect(row1).toEqual({ failed_attempts: 0 });
      const [sf1After] = await sql<{ setup_code_accepted_at: Date | null }[]>`
        select setup_code_accepted_at from identity.sessions where access_hash = ${sf1Hash}
      `;
      expect(sf1After?.setup_code_accepted_at).toBeNull();
      expect(
        await sql`select id from identity.second_factor_events where user_id = ${u1.userId}`,
      ).toHaveLength(0);

      // Case 2: hourly limit (10 verify_failed rows inside the hour)
      const u2 = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin47-hourly@example.test",
      });
      await requireSetupCode(sql, { userId: u2.userId, now });
      const code2 = await seedCode(sql, u2.userId, issuer.userId, now);
      for (let i = 0; i < 10; i += 1) {
        await direct`
          insert into identity.second_factor_events (
            id, user_id, event, occurred_at, actor_user_id, operator_event_id
          ) values (
            ${newId()}, ${u2.userId}, 'verify_failed', ${new Date(now.getTime() - (i + 1) * 1000)}, null, null
          )
        `;
      }
      const sf2 = await createSession(sql, kms, KEY_ARN, {
        userId: u2.userId,
        now,
        kind: "second_factor",
      });
      const sf2Hash = await sessionAccessHash(sql, kms, KEY_ARN, sf2.accessToken);

      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf2.accessToken,
          code: code2,
          now,
        }),
      ).resolves.toEqual({ outcome: "limited" });

      const [row2] = await sql<{ failed_attempts: number }[]>`
        select failed_attempts from identity.setup_codes where user_id = ${u2.userId}
      `;
      expect(row2).toEqual({ failed_attempts: 0 });
      const [sf2After] = await sql<
        { setup_code_accepted_at: Date | null; second_factor_attempts: number }[]
      >`
        select setup_code_accepted_at, second_factor_attempts
        from identity.sessions
        where access_hash = ${sf2Hash}
      `;
      expect(sf2After).toEqual({ setup_code_accepted_at: null, second_factor_attempts: 0 });
    });
  });

  it("pin 48: the sixth entry in one session is limited, not invalid", async () => {
    const now = new Date("2026-12-02T03:10:00.000Z");
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin48-issuer@example.test",
      });
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin48-target@example.test",
      });
      await requireSetupCode(sql, { userId, now });
      const code = await seedCode(sql, userId, issuer.userId, now);
      const wrongCode = wrongCodeFor(code);
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      const sfHash = await sessionAccessHash(sql, kms, KEY_ARN, sf.accessToken);

      for (let i = 0; i < 5; i += 1) {
        await expect(
          enterSetupCode(sql, kms, KEY_ARN, {
            accessToken: sf.accessToken,
            code: wrongCode,
            now,
          }),
        ).resolves.toEqual({ outcome: "invalid" });
      }

      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          code: wrongCode,
          now,
        }),
      ).resolves.toEqual({ outcome: "limited" });

      const [sfRow] = await sql<{ second_factor_attempts: number }[]>`
        select second_factor_attempts from identity.sessions where access_hash = ${sfHash}
      `;
      expect(sfRow?.second_factor_attempts).toBe(5);
      const [events] = await sql<{ n: number }[]>`
        select count(*)::int as n from identity.second_factor_events where user_id = ${userId}
      `;
      expect(events?.n).toBe(5);
    });
  });

  it("counts rejected normalisation as a wrong entry and refuses missing or wrong-kind sessions", async () => {
    const now = new Date("2026-12-02T03:20:00.000Z");
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "edge-issuer@example.test",
      });
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "edge-target@example.test",
      });
      await requireSetupCode(sql, { userId, now });
      const code = await seedCode(sql, userId, issuer.userId, now);

      const tenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const operator = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: new Date(now.getTime() + HOUR_MS),
      });
      const enrolment = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "enrolment",
      });
      const expiredSf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });

      for (const token of [
        "not-a-token",
        tenant.accessToken,
        operator.accessToken,
        enrolment.accessToken,
      ]) {
        await expect(
          enterSetupCode(sql, kms, KEY_ARN, { accessToken: token, code, now }),
        ).resolves.toEqual({ outcome: "refused" });
      }
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: expiredSf.accessToken,
          code,
          now: new Date(now.getTime() + 15 * 60 * 1000),
        }),
      ).resolves.toEqual({ outcome: "refused" });
      expect(
        await sql`select id from identity.second_factor_events where user_id = ${userId}`,
      ).toHaveLength(0);

      // Invalid-format input increments code failed_attempts, session attempts, and writes verify_failed.
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          code: "INVALID-1890",
          now,
        }),
      ).resolves.toEqual({ outcome: "invalid" });
      const [codeRow] = await sql<{ failed_attempts: number }[]>`
        select failed_attempts from identity.setup_codes where user_id = ${userId}
      `;
      expect(codeRow?.failed_attempts).toBe(1);
      const [eventRow] = await sql<{ event: string }[]>`
        select event from identity.second_factor_events where user_id = ${userId}
      `;
      expect(eventRow?.event).toBe("verify_failed");
    });
  });
});

async function findSecondFactorLockWaiterPid(
  observer: Sql,
  userId: string,
  holderPid: number,
  isSettled: () => boolean,
): Promise<number | null> {
  const pollStart = Date.now();
  while (Date.now() - pollStart < 5_000) {
    if (isSettled()) {
      return null;
    }
    const waitingRows = await observer<{ pid: number }[]>`
      with lock_key as (
        select hashtextextended('2fa:' || ${userId}::uuid::text, 0) as key
      )
      select a.pid
      from pg_stat_activity a
      join pg_locks l on l.pid = a.pid
      cross join lock_key
      where a.wait_event_type = 'Lock'
        and a.wait_event = 'advisory'
        and l.locktype = 'advisory'
        and l.objsubid = 1
        and not l.granted
        and l.classid::bigint = ((lock_key.key >> 32) & 4294967295::bigint)
        and l.objid::bigint = (lock_key.key & 4294967295::bigint)
        and a.pid <> ${holderPid}
    `;
    if (waitingRows[0] !== undefined) {
      return waitingRows[0].pid;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return null;
}

describe("issueSetupCode, deleteSetupCode, issueSetupCodeBySupport and sendSetupCodeNotice", () => {
  const kms = createLocalKmsPort();

  async function freshTenantSession(
    sql: Sql,
    userId: string,
    now: Date,
    overrides?: {
      factor?: "otp_totp" | "otp_backup_code";
      recoveryUntil?: Date | null;
      freshFactorAt?: Date | null;
    },
  ): Promise<SessionTokens> {
    return createSessionWithoutRecord(sql, kms, KEY_ARN, {
      userId,
      now,
      kind: "tenant",
      factor: overrides?.factor ?? "otp_totp",
      freshFactorAt: overrides?.freshFactorAt === undefined ? now : overrides.freshFactorAt,
      recoveryUntil: overrides?.recoveryUntil ?? null,
    });
  }

  async function newMarkedTarget(sql: Sql, email: string, now: Date): Promise<string> {
    const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, { email });
    await requireSetupCode(sql, { userId, now });
    return userId;
  }

  async function readCodeRow(sql: Sql, userId: string) {
    return sql<
      {
        code_hash: Uint8Array;
        issued_by: string;
        expires_at: Date;
        failed_attempts: number;
        created_at: Date;
      }[]
    >`
      select code_hash, issued_by, expires_at, failed_attempts, created_at
      from identity.setup_codes
      where user_id = ${userId}
    `;
  }

  async function readFreshFactorAt(sql: Sql, userId: string): Promise<Date | null | undefined> {
    const rows = await sql<{ fresh_factor_at: Date | null }[]>`
      select fresh_factor_at from identity.sessions
      where user_id = ${userId} and kind = 'tenant'
      order by access_expires_at desc
      limit 1
    `;
    return rows[0]?.fresh_factor_at;
  }

  async function issueOnce(
    sql: Sql,
    issuerId: string,
    targetUserId: string,
    now: Date,
  ): Promise<string> {
    const tokens = await freshTenantSession(sql, issuerId, now);
    const result = await issueSetupCode(sql, kms, KEY_ARN, {
      accessToken: tokens.accessToken,
      targetUserId,
      otherOrganisation: false,
      now,
    });
    if (result.outcome !== "issued") {
      throw new Error("expected issued");
    }
    return result.code;
  }

  it("issues a 16-character code once, records setup_code_issued with the issuer as actor, and the code is accepted at entry", async () => {
    const now = new Date("2026-12-02T04:00:00.000Z");
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "issue-ok-issuer@example.test",
      });
      const targetId = await newMarkedTarget(sql, "issue-ok-target@example.test", now);
      const tokens = await freshTenantSession(sql, issuer.userId, now);

      const result = await issueSetupCode(sql, kms, KEY_ARN, {
        accessToken: tokens.accessToken,
        targetUserId: targetId,
        otherOrganisation: false,
        now,
      });
      expect(result.outcome).toBe("issued");
      if (result.outcome !== "issued") {
        throw new Error("expected issued");
      }
      expect(result.code).toMatch(/^[A-Z2-7]{16}$/);
      expect(normaliseSetupCode(result.code)).toBe(result.code);

      const rows = await readCodeRow(sql, targetId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.issued_by).toBe(issuer.userId);
      expect(rows[0]?.failed_attempts).toBe(0);
      expect(rows[0]?.created_at.toISOString()).toBe(now.toISOString());
      expect(rows[0]?.expires_at.toISOString()).toBe(
        new Date(now.getTime() + SEVEN_DAYS_MS).toISOString(),
      );

      const events = await sql<
        {
          event: string;
          actor_user_id: string | null;
          operator_event_id: string | null;
          user_id: string;
        }[]
      >`
        select event, actor_user_id, operator_event_id, user_id
        from identity.second_factor_events
        order by occurred_at
      `;
      expect(events).toEqual([
        {
          event: "setup_code_issued",
          actor_user_id: issuer.userId,
          operator_event_id: null,
          user_id: targetId,
        },
      ]);
      // Spec check 7 at function level: the code is in no identity event or operator event row.
      const eventText = JSON.stringify([
        await sql`select * from identity.second_factor_events`,
        await sql`select * from identity.operator_events`,
      ]);
      expect(eventText).not.toContain(result.code);
      expect(eventText).not.toContain(formatSetupCode(result.code));

      const sf = await createSession(sql, kms, KEY_ARN, {
        userId: targetId,
        now,
        kind: "second_factor",
      });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, { accessToken: sf.accessToken, code: result.code, now }),
      ).resolves.toEqual({ outcome: "accepted" });
    });
  });

  it("pin 2: the stored code_hash is the HMAC of the normalised code and never the code's own bytes", async () => {
    const now = new Date("2026-12-02T04:05:00.000Z");
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin2-issuer@example.test",
      });
      const targetId = await newMarkedTarget(sql, "pin2-target@example.test", now);

      const code = await issueOnce(sql, issuer.userId, targetId, now);
      const keys = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);
      const codeBytes = new TextEncoder().encode(code);
      const expected = await hmac(keys.bidx, "identity.setup_code", codeBytes);
      const rows = await readCodeRow(sql, targetId);
      expect(rows).toHaveLength(1);
      const stored = Buffer.from(rows[0]!.code_hash);
      expect(stored).not.toEqual(Buffer.from(codeBytes));
      expect(stored.toString("utf8")).not.toContain(code);
      expect(stored).toEqual(Buffer.from(expected));
    });
  });

  it("pin 17: a re-issue makes the earlier code invalid and the new code accepted, leaving one row", async () => {
    const now = new Date("2026-12-02T04:10:00.000Z");
    const later = new Date(now.getTime() + 60_000);
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin17-issuer@example.test",
      });
      const targetId = await newMarkedTarget(sql, "pin17-target@example.test", now);

      const firstCode = await issueOnce(sql, issuer.userId, targetId, now);
      const secondCode = await issueOnce(sql, issuer.userId, targetId, later);
      expect(secondCode).not.toBe(firstCode);
      expect(await readCodeRow(sql, targetId)).toHaveLength(1);

      const sf = await createSession(sql, kms, KEY_ARN, {
        userId: targetId,
        now: later,
        kind: "second_factor",
      });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          code: firstCode,
          now: later,
        }),
      ).resolves.toEqual({ outcome: "invalid" });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          code: secondCode,
          now: later,
        }),
      ).resolves.toEqual({ outcome: "accepted" });
    });
  });

  it("a re-issue gives the new code five fresh tries and seven days from its own issue (spec check 20)", async () => {
    const t0 = new Date("2026-12-02T04:15:00.000Z");
    const t1 = new Date(t0.getTime() + 24 * 60 * 60 * 1000);
    const afterOldExpiry = new Date(t0.getTime() + SEVEN_DAYS_MS + 1_000);
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "check20-issuer@example.test",
      });
      const targetId = await newMarkedTarget(sql, "check20-target@example.test", t0);

      const firstCode = await issueOnce(sql, issuer.userId, targetId, t0);
      const sf0 = await createSession(sql, kms, KEY_ARN, {
        userId: targetId,
        now: t0,
        kind: "second_factor",
      });
      for (let i = 0; i < 3; i += 1) {
        await enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf0.accessToken,
          code: wrongCodeFor(firstCode),
          now: t0,
        });
      }
      expect((await readCodeRow(sql, targetId))[0]?.failed_attempts).toBe(3);

      const secondCode = await issueOnce(sql, issuer.userId, targetId, t1);
      const row = (await readCodeRow(sql, targetId))[0];
      expect(row?.failed_attempts).toBe(0);
      expect(row?.expires_at.toISOString()).toBe(
        new Date(t1.getTime() + SEVEN_DAYS_MS).toISOString(),
      );

      // Four wrong entries and then the right one: five tries on the new code, past the old
      // code's seven days.
      const sf1 = await createSession(sql, kms, KEY_ARN, {
        userId: targetId,
        now: afterOldExpiry,
        kind: "second_factor",
      });
      for (let i = 0; i < 4; i += 1) {
        await expect(
          enterSetupCode(sql, kms, KEY_ARN, {
            accessToken: sf1.accessToken,
            code: wrongCodeFor(secondCode),
            now: afterOldExpiry,
          }),
        ).resolves.toEqual({ outcome: "invalid" });
      }
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, {
          accessToken: sf1.accessToken,
          code: secondCode,
          now: afterOldExpiry,
        }),
      ).resolves.toEqual({ outcome: "accepted" });
    });
  });

  it("pin 18: a re-issue clears the accepted flag so a session that accepted the old code is refused at TOTP start", async () => {
    const now = new Date("2026-12-02T04:20:00.000Z");
    const later = new Date(now.getTime() + 30_000);
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin18-issuer@example.test",
      });
      const targetId = await newMarkedTarget(sql, "pin18-target@example.test", now);

      const firstCode = await issueOnce(sql, issuer.userId, targetId, now);
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId: targetId,
        now,
        kind: "second_factor",
      });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, { accessToken: sf.accessToken, code: firstCode, now }),
      ).resolves.toEqual({ outcome: "accepted" });
      const hash = await sessionAccessHash(sql, kms, KEY_ARN, sf.accessToken);
      const [accepted] = await sql<{ setup_code_accepted_at: Date | null }[]>`
        select setup_code_accepted_at from identity.sessions where access_hash = ${hash}
      `;
      expect(accepted?.setup_code_accepted_at).not.toBeNull();

      await issueOnce(sql, issuer.userId, targetId, later);

      const [cleared] = await sql<{ setup_code_accepted_at: Date | null }[]>`
        select setup_code_accepted_at from identity.sessions where access_hash = ${hash}
      `;
      expect(cleared?.setup_code_accepted_at).toBeNull();
      await expect(
        startTotpSetup(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          now: later,
          adminRpId: ADMIN_RP_ID,
        }),
      ).resolves.toEqual({ outcome: "setup_code_required" });
      expect(
        await sql`select id from identity.totp_credentials where user_id = ${targetId}`,
      ).toHaveLength(0);
    });
  });

  it("pin 19: one fresh check gives one issue and a second issue with it is fresh_required", async () => {
    const now = new Date("2026-12-02T04:25:00.000Z");
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin19-issuer@example.test",
      });
      const targetId = await newMarkedTarget(sql, "pin19-target@example.test", now);
      const tokens = await freshTenantSession(sql, issuer.userId, now);

      const first = await issueSetupCode(sql, kms, KEY_ARN, {
        accessToken: tokens.accessToken,
        targetUserId: targetId,
        otherOrganisation: false,
        now,
      });
      expect(first.outcome).toBe("issued");
      expect(await readFreshFactorAt(sql, issuer.userId)).toBeNull();
      const hashAfterFirst = Buffer.from((await readCodeRow(sql, targetId))[0]!.code_hash);

      await expect(
        issueSetupCode(sql, kms, KEY_ARN, {
          accessToken: tokens.accessToken,
          targetUserId: targetId,
          otherOrganisation: false,
          now: new Date(now.getTime() + 1_000),
        }),
      ).resolves.toEqual({ outcome: "fresh_required" });
      expect(Buffer.from((await readCodeRow(sql, targetId))[0]!.code_hash)).toEqual(hashAfterFirst);
      expect(
        await sql`select id from identity.second_factor_events where event = 'setup_code_issued'`,
      ).toHaveLength(1);
    });
  });

  it("answers fresh_required for an unknown token and a stale check, and throws invalid_input for self-issue", async () => {
    const now = new Date("2026-12-02T04:27:00.000Z");
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "edge19-issuer@example.test",
      });
      const targetId = await newMarkedTarget(sql, "edge19-target@example.test", now);

      await expect(
        issueSetupCode(sql, kms, KEY_ARN, {
          accessToken: "not-a-token",
          targetUserId: targetId,
          otherOrganisation: false,
          now,
        }),
      ).resolves.toEqual({ outcome: "fresh_required" });

      const stale = await freshTenantSession(sql, issuer.userId, now, {
        freshFactorAt: new Date(now.getTime() - 6 * 60 * 1000),
      });
      await expect(
        issueSetupCode(sql, kms, KEY_ARN, {
          accessToken: stale.accessToken,
          targetUserId: targetId,
          otherOrganisation: false,
          now,
        }),
      ).resolves.toEqual({ outcome: "fresh_required" });

      const fresh = await freshTenantSession(sql, issuer.userId, now);
      await expect(
        issueSetupCode(sql, kms, KEY_ARN, {
          accessToken: fresh.accessToken,
          targetUserId: issuer.userId,
          otherOrganisation: false,
          now,
        }),
      ).rejects.toMatchObject({ code: "invalid_input" });
      expect(await readCodeRow(sql, targetId)).toHaveLength(0);
    });
  });

  it("pin 20: a backup-code (recovery) session gets recovery_session and nothing is written", async () => {
    const now = new Date("2026-12-02T04:30:00.000Z");
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin20-issuer@example.test",
      });
      const targetId = await newMarkedTarget(sql, "pin20-target@example.test", now);

      const viaBackupCode = await freshTenantSession(sql, issuer.userId, now, {
        factor: "otp_backup_code",
      });
      await expect(
        issueSetupCode(sql, kms, KEY_ARN, {
          accessToken: viaBackupCode.accessToken,
          targetUserId: targetId,
          otherOrganisation: false,
          now,
        }),
      ).resolves.toEqual({ outcome: "recovery_session" });

      const inRecoveryWindow = await freshTenantSession(sql, issuer.userId, now, {
        recoveryUntil: new Date(now.getTime() + 60 * 60 * 1000),
      });
      await expect(
        issueSetupCode(sql, kms, KEY_ARN, {
          accessToken: inRecoveryWindow.accessToken,
          targetUserId: targetId,
          otherOrganisation: false,
          now,
        }),
      ).resolves.toEqual({ outcome: "recovery_session" });

      expect(await readCodeRow(sql, targetId)).toHaveLength(0);
      expect(
        await sql`select id from identity.second_factor_events where event = 'setup_code_issued'`,
      ).toHaveLength(0);
    });
  });

  it("pin 21: a target with a live operator grant gets support_required, no code row, and the fresh check is spent", async () => {
    const now = new Date("2026-12-02T04:35:00.000Z");
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin21-issuer@example.test",
      });
      const targetId = await newMarkedTarget(sql, "pin21-target@example.test", now);
      await grantOperator(sql, kms, KEY_ARN, {
        userId: targetId,
        roleKeys: ["platform_support"],
        enrolmentCode: ENROLMENT_CODE,
        opsRpId: OPS_RP_ID,
        now,
      });
      const tokens = await freshTenantSession(sql, issuer.userId, now);

      await expect(
        issueSetupCode(sql, kms, KEY_ARN, {
          accessToken: tokens.accessToken,
          targetUserId: targetId,
          otherOrganisation: false,
          now: new Date(now.getTime() + 1_000),
        }),
      ).resolves.toEqual({ outcome: "support_required" });
      expect(await readCodeRow(sql, targetId)).toHaveLength(0);
      expect(await readFreshFactorAt(sql, issuer.userId)).toBeNull();
      expect(
        await sql`select id from identity.second_factor_events where event = 'setup_code_issued'`,
      ).toHaveLength(0);
    });
  });

  it("otherOrganisation: true gets support_required with no code row and the fresh check spent", async () => {
    const now = new Date("2026-12-02T04:37:00.000Z");
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "other-org-issuer@example.test",
      });
      const targetId = await newMarkedTarget(sql, "other-org-target@example.test", now);
      const tokens = await freshTenantSession(sql, issuer.userId, now);

      await expect(
        issueSetupCode(sql, kms, KEY_ARN, {
          accessToken: tokens.accessToken,
          targetUserId: targetId,
          otherOrganisation: true,
          now,
        }),
      ).resolves.toEqual({ outcome: "support_required" });
      expect(await readCodeRow(sql, targetId)).toHaveLength(0);
      expect(await readFreshFactorAt(sql, issuer.userId)).toBeNull();
    });
  });

  it("an unmarked target and a target with a factor get setup_code_not_required and no code row", async () => {
    const now = new Date("2026-12-02T04:40:00.000Z");
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "notreq-issuer@example.test",
      });
      const unmarked = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "notreq-unmarked@example.test",
      });
      const enrolled = await newMarkedTarget(sql, "notreq-enrolled@example.test", now);
      await insertVerifiedPasskey(sql, enrolled, ADMIN_RP_ID, now, true);

      for (const targetUserId of [unmarked.userId, enrolled]) {
        const tokens = await freshTenantSession(sql, issuer.userId, now);
        await expect(
          issueSetupCode(sql, kms, KEY_ARN, {
            accessToken: tokens.accessToken,
            targetUserId,
            otherOrganisation: false,
            now,
          }),
        ).resolves.toEqual({ outcome: "setup_code_not_required" });
        expect(await readCodeRow(sql, targetUserId)).toHaveLength(0);
      }
      expect(
        await sql`select id from identity.second_factor_events where event = 'setup_code_issued'`,
      ).toHaveLength(0);
    });
  });

  it("pin 58: issue takes the lower user id's 2fa lock first, so while it waits it holds no lock on the higher key", async () => {
    const now = new Date("2026-12-02T04:45:00.000Z");
    const runtime = loadRuntime();
    const holder = createPlaintextDirectSql(runtime.productOnlyUrl);
    const observer = createPlaintextDirectSql(runtime.productOnlyUrl);

    let releaseLock: () => void = () => undefined;
    const holdLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let notifyLocked: () => void = () => undefined;
    const locked = new Promise<void>((resolve) => {
      notifyLocked = resolve;
    });
    let holderPid = 0;

    try {
      await withSql(async (sql) => {
        const a = await insertIdentityUser(sql, kms, KEY_ARN, { email: "pin58-a@example.test" });
        const b = await insertIdentityUser(sql, kms, KEY_ARN, { email: "pin58-b@example.test" });
        // The issuer holds the lower id and the target the higher one, so a target-first order
        // would take the higher key before it waits on the lower.
        const [lowId, highId] = [a.userId, b.userId].sort();
        if (lowId === undefined || highId === undefined) {
          throw new Error("expected two ids");
        }
        await requireSetupCode(sql, { userId: highId, now });
        const tokens = await freshTenantSession(sql, lowId, now);

        const holderPromise = holder.begin(async (tx) => {
          const pidRows = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
          holderPid = pidRows[0]!.pid;
          await lockSecondFactor(tx, lowId);
          notifyLocked();
          await holdLock;
        });

        let settled = false;
        let issuePromise: ReturnType<typeof issueSetupCode> | undefined;
        try {
          await Promise.race([locked, holderPromise]);
          issuePromise = issueSetupCode(sql, kms, KEY_ARN, {
            accessToken: tokens.accessToken,
            targetUserId: highId,
            otherOrganisation: false,
            now,
          }).finally(() => {
            settled = true;
          });

          const waiterPid = await findSecondFactorLockWaiterPid(
            observer,
            lowId,
            holderPid,
            () => settled,
          );
          expect(waiterPid).not.toBeNull();
          expect(settled).toBe(false);

          const heldOnHigh = await observer<{ pid: number }[]>`
            with lock_key as (
              select hashtextextended('2fa:' || ${highId}::uuid::text, 0) as key
            )
            select l.pid
            from pg_locks l
            cross join lock_key
            where l.locktype = 'advisory'
              and l.objsubid = 1
              and l.granted
              and l.classid::bigint = ((lock_key.key >> 32) & 4294967295::bigint)
              and l.objid::bigint = (lock_key.key & 4294967295::bigint)
              and l.pid = ${waiterPid ?? 0}
          `;
          expect(heldOnHigh).toHaveLength(0);

          releaseLock();
          await holderPromise;
          await expect(issuePromise).resolves.toMatchObject({ outcome: "issued" });
        } finally {
          releaseLock();
          await Promise.allSettled([issuePromise, holderPromise]);
        }
      });
    } finally {
      await holder.end({ timeout: 1 });
      await observer.end({ timeout: 1 });
    }
  }, 20_000);

  it("deleteSetupCode removes the row only when created_at matches the issue time", async () => {
    const t0 = new Date("2026-12-02T04:50:00.000Z");
    const t1 = new Date(t0.getTime() + 60_000);
    await withSql(async (sql) => {
      const issuer = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "delete-issuer@example.test",
      });
      const targetId = await newMarkedTarget(sql, "delete-target@example.test", t0);

      await issueOnce(sql, issuer.userId, targetId, t0);
      await deleteSetupCode(sql, { targetUserId: targetId, issuedAt: t1 });
      expect(await readCodeRow(sql, targetId)).toHaveLength(1);

      // A re-issue at t1 replaced the row; compensating for the first issue must not delete it.
      await issueOnce(sql, issuer.userId, targetId, t1);
      await deleteSetupCode(sql, { targetUserId: targetId, issuedAt: t0 });
      expect(await readCodeRow(sql, targetId)).toHaveLength(1);

      await deleteSetupCode(sql, { targetUserId: targetId, issuedAt: t1 });
      expect(await readCodeRow(sql, targetId)).toHaveLength(0);

      await expect(
        deleteSetupCode(sql, { targetUserId: "not-a-uuid", issuedAt: t1 }),
      ).rejects.toMatchObject({ code: "invalid_input" });
    });
  });

  it("issueSetupCodeBySupport writes the operator event, the code row and setup_code_issued_by_support in one commit", async () => {
    const now = new Date("2026-12-02T05:00:00.000Z");
    await withSql(async (sql) => {
      const operator = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "support-op@example.test",
      });
      const targetId = await newMarkedTarget(sql, "support-target@example.test", now);

      const result = await issueSetupCodeBySupport(sql, kms, KEY_ARN, {
        operatorUserId: operator.userId,
        targetUserId: targetId,
        ticketReference: "SUP-300",
        now,
      });
      if (result.outcome !== "issued") {
        throw new Error("expected issued");
      }
      expect(result.code).toMatch(/^[A-Z2-7]{16}$/);

      const operatorEvents = await sql<
        { id: string; user_id: string; action: string; target_user_id: string; ticket: string }[]
      >`
        select id, user_id, action, target_user_id, ticket_reference as ticket
        from identity.operator_events
        where action = 'setup_code_issue'
      `;
      expect(operatorEvents).toEqual([
        {
          id: result.eventId,
          user_id: operator.userId,
          action: "setup_code_issue",
          target_user_id: targetId,
          ticket: "SUP-300",
        },
      ]);
      const rows = await readCodeRow(sql, targetId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.issued_by).toBe(operator.userId);
      expect(rows[0]?.expires_at.toISOString()).toBe(
        new Date(now.getTime() + SEVEN_DAYS_MS).toISOString(),
      );
      const factorEvents = await sql<
        { event: string; user_id: string; actor_user_id: string; operator_event_id: string }[]
      >`
        select event, user_id, actor_user_id, operator_event_id
        from identity.second_factor_events
      `;
      expect(factorEvents).toEqual([
        {
          event: "setup_code_issued_by_support",
          user_id: targetId,
          actor_user_id: operator.userId,
          operator_event_id: result.eventId,
        },
      ]);
      const everything = JSON.stringify([
        await sql`select * from identity.second_factor_events`,
        await sql`select * from identity.operator_events`,
      ]);
      expect(everything).not.toContain(result.code);
      expect(everything).not.toContain(formatSetupCode(result.code));

      const sf = await createSession(sql, kms, KEY_ARN, {
        userId: targetId,
        now,
        kind: "second_factor",
      });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, { accessToken: sf.accessToken, code: result.code, now }),
      ).resolves.toEqual({ outcome: "accepted" });
    });
  });

  it("issueSetupCodeBySupport refuses a live operator grant, an unmarked user and an enrolled user and writes nothing", async () => {
    const now = new Date("2026-12-02T05:05:00.000Z");
    await withSql(async (sql) => {
      const operator = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "support-op2@example.test",
      });
      const granted = await newMarkedTarget(sql, "support-granted@example.test", now);
      await grantOperator(sql, kms, KEY_ARN, {
        userId: granted,
        roleKeys: ["platform_support"],
        enrolmentCode: ENROLMENT_CODE,
        opsRpId: OPS_RP_ID,
        now,
      });
      const unmarked = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "support-unmarked@example.test",
      });
      const enrolled = await newMarkedTarget(sql, "support-enrolled@example.test", now);
      await insertVerifiedPasskey(sql, enrolled, ADMIN_RP_ID, now, true);

      const cases: [string, "operator_target" | "setup_code_not_required"][] = [
        [granted, "operator_target"],
        [unmarked.userId, "setup_code_not_required"],
        [enrolled, "setup_code_not_required"],
      ];
      for (const [targetUserId, outcome] of cases) {
        await expect(
          issueSetupCodeBySupport(sql, kms, KEY_ARN, {
            operatorUserId: operator.userId,
            targetUserId,
            ticketReference: "SUP-301",
            now,
          }),
        ).resolves.toEqual({ outcome });
      }
      expect(await sql`select user_id from identity.setup_codes`).toHaveLength(0);
      expect(
        await sql`select id from identity.operator_events where action = 'setup_code_issue'`,
      ).toHaveLength(0);
      expect(
        await sql`select id from identity.second_factor_events where event like 'setup_code%'`,
      ).toHaveLength(0);
    });
  });

  it("sendSetupCodeNotice sends kind setup_code_issued with only to and kind, and logs only the kind on failure", async () => {
    await withSql(async (sql) => {
      const address = "setup-notice@example.test";
      const user = await insertIdentityUser(sql, kms, KEY_ARN, { email: address });

      const notice = new MemoryNotice();
      const logs: SecondFactorNoticeLogFields[] = [];
      await sendSetupCodeNotice(
        sql,
        kms,
        KEY_ARN,
        { notice, log: (fields) => logs.push(fields) },
        { userId: user.userId },
      );
      expect(notice.calls).toEqual([{ to: address, kind: "setup_code_issued" }]);
      expect(Object.keys(notice.calls[0] ?? {}).sort()).toEqual(["kind", "to"]);
      expect(logs).toEqual([]);

      const failLogs: SecondFactorNoticeLogFields[] = [];
      await expect(
        sendSetupCodeNotice(
          sql,
          kms,
          KEY_ARN,
          {
            notice: {
              send() {
                return Promise.reject(new Error(`smtp failed for ${address}`));
              },
            },
            log: (fields) => failLogs.push(fields),
          },
          { userId: user.userId },
        ),
      ).resolves.toBeUndefined();
      await expect(
        sendSetupCodeNotice(
          sql,
          kms,
          KEY_ARN,
          { notice, log: (fields) => failLogs.push(fields) },
          { userId: newId() },
        ),
      ).resolves.toBeUndefined();
      expect(failLogs).toEqual([
        { event: "second_factor_notice_failed", kind: "setup_code_issued" },
        { event: "second_factor_notice_failed", kind: "setup_code_issued" },
      ]);
      expect(JSON.stringify(failLogs)).not.toContain(address);
      expect(JSON.stringify(failLogs)).not.toContain(user.userId);
    });
  });
});

describe("issueSetupCodeForProvision", () => {
  const kms = createLocalKmsPort();
  const GIVEN_CODE = "ABCD-EFGH-JKLM-NPQR";

  async function markedUser(sql: Sql, email: string, now: Date): Promise<string> {
    const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, { email });
    await requireSetupCode(sql, { userId, now });
    return userId;
  }

  it("stores the given code for a marked user, with no actor, and enterSetupCode accepts it once", async () => {
    const now = new Date("2026-12-07T04:00:00.000Z");
    await withSql(async (sql) => {
      const userId = await markedUser(sql, "prov-ok@example.test", now);
      await expect(
        issueSetupCodeForProvision(sql, kms, KEY_ARN, { userId, code: GIVEN_CODE, now }),
      ).resolves.toEqual({ outcome: "issued" });

      const keys = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);
      const normalised = normaliseSetupCode(GIVEN_CODE);
      if (normalised === null) {
        throw new Error("fixture code must normalise");
      }
      const expected = await hmac(
        keys.bidx,
        "identity.setup_code",
        new TextEncoder().encode(normalised),
      );
      const rows = await sql<{ code_hash: Uint8Array; issued_by: string }[]>`
        select code_hash, issued_by from identity.setup_codes where user_id = ${userId}
      `;
      expect(rows).toHaveLength(1);
      expect(Buffer.from(rows[0]?.code_hash ?? []).equals(Buffer.from(expected))).toBe(true);
      expect(rows[0]?.issued_by).toBe(userId);

      const events = await sql<
        { event: string; actor_user_id: string | null; operator_event_id: string | null }[]
      >`
        select event, actor_user_id, operator_event_id from identity.second_factor_events
        where user_id = ${userId}
      `;
      expect(events).toEqual([
        {
          event: "setup_code_issued_by_provision",
          actor_user_id: null,
          operator_event_id: null,
        },
      ]);

      const sf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, { accessToken: sf.accessToken, code: GIVEN_CODE, now }),
      ).resolves.toEqual({ outcome: "accepted" });
      await expect(
        enterSetupCode(sql, kms, KEY_ARN, { accessToken: sf.accessToken, code: GIVEN_CODE, now }),
      ).resolves.toEqual({ outcome: "invalid" });
    });
  });

  it("gives setup_code_not_required and writes nothing for a user who is not marked", async () => {
    const now = new Date("2026-12-07T04:10:00.000Z");
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "prov-unmarked@example.test",
      });
      await expect(
        issueSetupCodeForProvision(sql, kms, KEY_ARN, { userId, code: GIVEN_CODE, now }),
      ).resolves.toEqual({ outcome: "setup_code_not_required" });
      expect(await sql`select user_id from identity.setup_codes`).toHaveLength(0);
      expect(await sql`select id from identity.second_factor_events`).toHaveLength(0);
    });
  });

  it("throws invalid_input for a malformed code and writes nothing", async () => {
    const now = new Date("2026-12-07T04:20:00.000Z");
    await withSql(async (sql) => {
      const userId = await markedUser(sql, "prov-bad@example.test", now);
      await expect(
        issueSetupCodeForProvision(sql, kms, KEY_ARN, { userId, code: "not a code", now }),
      ).rejects.toBeInstanceOf(IdentityError);
      expect(await sql`select user_id from identity.setup_codes`).toHaveLength(0);
      expect(await sql`select id from identity.second_factor_events`).toHaveLength(0);
    });
  });

  it("the database allows setup_code_issued_by_provision only without an actor", async () => {
    const now = new Date("2026-12-07T04:30:00.000Z");
    await withSql(async (sql, direct) => {
      const userId = await markedUser(sql, "prov-actor@example.test", now);
      await direct`
        insert into identity.second_factor_events (id, user_id, event, occurred_at)
        values (${newId()}, ${userId}, 'setup_code_issued_by_provision', ${now})
      `;
      await expect(
        direct`
          insert into identity.second_factor_events (id, user_id, event, occurred_at, actor_user_id)
          values (${newId()}, ${userId}, 'setup_code_issued_by_provision', ${now}, ${userId})
        `,
      ).rejects.toThrow(/second_factor_events_actor_user_id/);
    });
  });
});
