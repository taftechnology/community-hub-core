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
  readSessionWithKind,
  readSetupCodeStatus,
  requireSetupCode,
  startTotpSetup,
} from "../public/index.js";
import { insertIdentityUser } from "./identity-user.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import { createSession } from "./session.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const ADMIN_RP_ID = "admin.example.test";
const NON_ADMIN_RP_ID = "ops.example.test";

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
      const tenant = await createSession(sql, kms, KEY_ARN, {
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
