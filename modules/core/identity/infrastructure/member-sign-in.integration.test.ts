import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { blindIndex, deriveKeys, unwrapKmsRoot } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import { beforeAll, describe, expect, it } from "vitest";

import type { OtpMail, OtpMailPurpose } from "../domain/otp-mail.js";
import {
  closeAccount,
  closedAccountAddress,
  createMemberSession,
  endMemberSessions,
  readSession,
  refreshSession,
  startMemberSignIn,
  verifyMemberSignIn,
} from "../public/index.js";
import { createSessionWithoutRecord } from "./session.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const CONTEXT = { key_kind: "identity", region: "au", key_version: "1" } as const;
const ORG = "11111111-1111-4111-8111-111111111111";
const COMMUNITY_A = "22222222-2222-4222-8222-222222222222";
const COMMUNITY_B = "33333333-3333-4333-8333-333333333333";
// One KMS for the file: a second one could not unwrap the identity key the first wrapped.
const kms = createLocalKmsPort();
const NOW = new Date("2026-12-17T00:00:00.000Z");

type Runtime = { productOnlyUrl: string; passwords: { identity: string } };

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
  calls: { to: string; code: string; purpose: OtpMailPurpose; siteTitle?: string | undefined }[] =
    [];

  get last() {
    return this.calls[this.calls.length - 1];
  }

  send(input: {
    to: string;
    code: string;
    purpose: OtpMailPurpose;
    siteTitle?: string | undefined;
  }): Promise<void> {
    this.calls.push(input);
    return Promise.resolve();
  }
}

type IdentitySql = ReturnType<typeof createPlaintextIdentitySql>;

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

async function clearIdentity(sql: IdentitySql): Promise<void> {
  // Append-only tables refuse delete to the identity role, so the owner connection clears them.
  const direct = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await direct`delete from identity.email_changes`;
    await direct`delete from identity.session_events`;
  } finally {
    await direct.end({ timeout: 1 });
  }
  await sql`delete from identity.sessions`;
  await sql`delete from identity.otp_challenges`;
  await sql`delete from identity.passkey_credentials`;
  await sql`delete from identity.totp_credentials`;
  await sql`delete from identity.backup_codes`;
  await sql`delete from identity.users`;
  await sql`delete from identity.identity_keys`;
}

async function withSql<T>(run: (sql: IdentitySql) => Promise<T>): Promise<T> {
  const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
  try {
    await clearIdentity(sql);
    return await run(sql);
  } finally {
    await clearIdentity(sql);
    await sql.end({ timeout: 1 });
  }
}

async function start(
  sql: IdentitySql,
  mail: MemoryMail,
  options: { email?: string; communityId?: string; eligible?: boolean; now?: Date } = {},
): Promise<{ sent: boolean }> {
  const result = await startMemberSignIn(sql, kms, KEY_ARN, mail, {
    email: options.email ?? "ada@example.com",
    communityId: options.communityId ?? COMMUNITY_A,
    eligible: options.eligible ?? true,
    siteTitle: "St Synthetic Parish",
    now: options.now ?? NOW,
  });
  if (result.send === null) {
    return { sent: false };
  }
  await result.send();
  return { sent: true };
}

async function verify(
  sql: IdentitySql,
  code: string,
  options: { email?: string; communityId?: string; now?: Date } = {},
) {
  return await verifyMemberSignIn(sql, kms, KEY_ARN, {
    email: options.email ?? "ada@example.com",
    code,
    communityId: options.communityId ?? COMMUNITY_A,
    now: options.now ?? NOW,
  });
}

describe("member sign-in code", () => {
  it("sends a six-digit code with the Site Title, stored for one community", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      await start(sql, mail);
      expect(mail.last).toEqual({
        to: "ada@example.com",
        code: expect.stringMatching(/^\d{6}$/),
        purpose: "member_sign_in",
        siteTitle: "St Synthetic Parish",
      });
      const rows = await sql<{ community_id: string; purpose: string; expires_at: Date }[]>`
        select community_id::text, purpose, expires_at from identity.otp_challenges
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.community_id).toBe(COMMUNITY_A);
      expect(rows[0]?.purpose).toBe("member_sign_in");
      expect(rows[0]!.expires_at.getTime() - NOW.getTime()).toBe(10 * 60 * 1000);
    });
  });

  it("stores and sends nothing for an ineligible address, and the caller gets the same shape", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      const result = await start(sql, mail, { eligible: false });
      expect(result).toEqual({ sent: false });
      expect(mail.calls).toHaveLength(0);
      const rows = await sql`select 1 from identity.otp_challenges`;
      expect(rows).toHaveLength(0);
    });
  });

  it("verifies a code once and finds or makes the account without making a session", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      await start(sql, mail);
      const code = mail.last?.code ?? "";
      const first = await verify(sql, code);
      expect(first).toEqual({ userId: expect.any(String), email: "ada@example.com" });
      expect(await verify(sql, code)).toBeNull();
      expect(await sql`select 1 from identity.sessions`).toHaveLength(0);
      // The same address on a later sign-in finds the same account.
      await start(sql, mail, { now: new Date(NOW.getTime() + 1000) });
      const second = await verify(sql, mail.last?.code ?? "", {
        now: new Date(NOW.getTime() + 1000),
      });
      expect(second?.userId).toBe(first?.userId);
    });
  });

  it("refuses a code that is not six digits without counting a try", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      await start(sql, mail);
      expect(await verify(sql, "12345678")).toBeNull();
      expect(await verify(sql, "12345")).toBeNull();
      const rows = await sql<{ attempts: number }[]>`select attempts from identity.otp_challenges`;
      expect(rows[0]?.attempts).toBe(0);
    });
  });

  it("does not accept a code from another community", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      await start(sql, mail, { communityId: COMMUNITY_A });
      const code = mail.last?.code ?? "";
      expect(await verify(sql, code, { communityId: COMMUNITY_B })).toBeNull();
      expect(await verify(sql, code, { communityId: COMMUNITY_A })).not.toBeNull();
    });
  });

  it("does not let a member code through the staff sign-in check", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      await start(sql, mail);
      const { verifyEmailOtp } = await import("../public/index.js");
      const asStaff = await verifyEmailOtp(sql, kms, KEY_ARN, {
        email: "ada@example.com",
        code: `${mail.last?.code ?? ""}00`,
        now: NOW,
      });
      expect(asStaff).toBeNull();
      // The staff check never looked at the member challenge: no try was counted.
      const rows = await sql<{ attempts: number }[]>`select attempts from identity.otp_challenges`;
      expect(rows[0]?.attempts).toBe(0);
      expect(await verify(sql, mail.last?.code ?? "")).not.toBeNull();
    });
  });

  it("makes a new code replace the old one for the same address and community", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      await start(sql, mail);
      const first = mail.last?.code ?? "";
      await start(sql, mail);
      const second = mail.last?.code ?? "";
      if (first !== second) {
        expect(await verify(sql, first)).toBeNull();
      }
      expect(await verify(sql, second)).not.toBeNull();
    });
  });

  it("uses a code up after five wrong tries", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      await start(sql, mail);
      const code = mail.last?.code ?? "";
      const wrong = code === "000000" ? "111111" : "000000";
      for (let i = 0; i < 5; i += 1) {
        expect(await verify(sql, wrong)).toBeNull();
      }
      expect(await verify(sql, code)).toBeNull();
    });
  });

  it("refuses an expired code", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      await start(sql, mail);
      const late = new Date(NOW.getTime() + 10 * 60 * 1000 + 1);
      expect(await verify(sql, mail.last?.code ?? "", { now: late })).toBeNull();
    });
  });

  it("sends at most five codes an hour for one address and community", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      for (let i = 0; i < 7; i += 1) {
        await start(sql, mail);
      }
      expect(mail.calls).toHaveLength(5);
      // Another community has its own count.
      await start(sql, mail, { communityId: COMMUNITY_B });
      expect(mail.calls).toHaveLength(6);
    });
  });

  it("locks the address and community out after ten wrong tries in an hour, across codes", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      for (let round = 0; round < 2; round += 1) {
        await start(sql, mail);
        const code = mail.last?.code ?? "";
        const wrong = code === "000000" ? "111111" : "000000";
        for (let i = 0; i < 5; i += 1) {
          expect(await verify(sql, wrong)).toBeNull();
        }
      }
      // Ten wrong tries: no new code is sent, and nothing verifies.
      const before = mail.calls.length;
      await start(sql, mail);
      expect(mail.calls).toHaveLength(before);
      // Another community is not locked.
      await start(sql, mail, { communityId: COMMUNITY_B });
      expect(mail.calls).toHaveLength(before + 1);
      expect(await verify(sql, mail.last?.code ?? "", { communityId: COMMUNITY_B })).not.toBeNull();
    });
  });

  it("does not let concurrent wrong codes go past ten wrong tries in the hour", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      await start(sql, mail);
      const code = mail.last?.code ?? "";
      // Two spent codes with nine wrong tries between them: one more wrong try is the last.
      for (const attempts of [5, 4]) {
        await sql`
          insert into identity.otp_challenges (
            id, email_bidx, code_hash, attempts, expires_at, purpose, community_id, consumed_at
          )
          select gen_random_uuid(), email_bidx, ${new Uint8Array(32).fill(attempts)}, ${attempts},
            ${new Date(NOW.getTime() + 60_000).toISOString()}::timestamptz, purpose, community_id,
            ${NOW.toISOString()}::timestamptz
          from identity.otp_challenges where consumed_at is null limit 1
        `;
      }
      const wrong = code === "000000" ? "111111" : "000000";
      const answers = await Promise.all(Array.from({ length: 5 }, () => verify(sql, wrong)));
      expect(answers.every((answer) => answer === null)).toBe(true);
      const total = await sql<{ n: number }[]>`
        select sum(attempts)::int as n from identity.otp_challenges
        where community_id = ${COMMUNITY_A}::uuid
      `;
      expect(total[0]?.n).toBe(10);
    });
  });

  it("refuses a correct code once ten wrong tries are recorded in the hour", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      await start(sql, mail);
      const code = mail.last?.code ?? "";
      // Two spent codes with five wrong tries each, for the same address and community.
      for (let i = 0; i < 2; i += 1) {
        await sql`
          insert into identity.otp_challenges (
            id, email_bidx, code_hash, attempts, expires_at, purpose, community_id, consumed_at
          )
          select gen_random_uuid(), email_bidx, ${new Uint8Array(32).fill(i + 1)}, 5,
            ${new Date(NOW.getTime() + 60_000).toISOString()}::timestamptz, purpose, community_id,
            ${NOW.toISOString()}::timestamptz
          from identity.otp_challenges limit 1
        `;
      }
      expect(await verify(sql, code)).toBeNull();
      // Another community still verifies its own code.
      await start(sql, mail, { communityId: COMMUNITY_B });
      expect(await verify(sql, mail.last?.code ?? "", { communityId: COMMUNITY_B })).not.toBeNull();
    });
  });
});

describe("member session", () => {
  async function makeUser(sql: IdentitySql): Promise<string> {
    const mail = new MemoryMail();
    await start(sql, mail);
    const verified = await verify(sql, mail.last?.code ?? "");
    return verified?.userId ?? "";
  }

  it("lasts 30 days, hands out no refresh token, and is bound to its community", async () => {
    await withSql(async (sql) => {
      const userId = await makeUser(sql);
      const made = await createMemberSession(sql, kms, KEY_ARN, {
        userId,
        orgId: ORG,
        communityId: COMMUNITY_A,
        now: NOW,
      });
      expect(Object.keys(made).sort()).toEqual(["accessToken", "expiresIn", "userId"]);
      expect(made.expiresIn).toBe(2_592_000);
      const rows = await sql<
        {
          kind: string;
          access_expires_at: Date;
          refresh_expires_at: Date;
          absolute_expires_at: Date | null;
          member_org_id: string;
          member_community_id: string;
          factor: string | null;
        }[]
      >`
        select kind, access_expires_at, refresh_expires_at, absolute_expires_at,
               member_org_id::text, member_community_id::text, factor
        from identity.sessions
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: "member",
        member_org_id: ORG,
        member_community_id: COMMUNITY_A,
        factor: null,
      });
      expect(rows[0]!.access_expires_at.getTime() - NOW.getTime()).toBe(2_592_000_000);
      expect(rows[0]!.refresh_expires_at.getTime()).toBe(rows[0]!.access_expires_at.getTime());
      expect(rows[0]!.absolute_expires_at).toBeNull();
      const events = await sql<{ action: string; method: string }[]>`
        select action, method from identity.session_events where user_id = ${userId}
      `;
      expect(events).toEqual([{ action: "signed_in", method: "member_email_code" }]);
    });
  });

  it("is read only when the member kind is asked for, never by the default read", async () => {
    await withSql(async (sql) => {
      const userId = await makeUser(sql);
      const made = await createMemberSession(sql, kms, KEY_ARN, {
        userId,
        orgId: ORG,
        communityId: COMMUNITY_A,
        now: NOW,
      });
      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: made.accessToken, now: NOW }),
      ).toBe(null);
      const read = await readSession(sql, kms, KEY_ARN, {
        accessToken: made.accessToken,
        now: NOW,
        kinds: ["member"],
      });
      expect(read).toMatchObject({
        userId,
        member: { orgId: ORG, communityId: COMMUNITY_A },
      });
      const late = new Date(NOW.getTime() + 2_592_000_000 + 1000);
      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: made.accessToken,
          now: late,
          kinds: ["member"],
        }),
      ).toBeNull();
    });
  });

  it("cannot be refreshed, even with the stored family's own refresh token", async () => {
    await withSql(async (sql) => {
      const userId = await makeUser(sql);
      const fixture = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now: NOW,
        kind: "member",
        member: { orgId: ORG, communityId: COMMUNITY_A },
      });
      const refreshed = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: fixture.refreshToken,
        now: NOW,
      });
      expect(refreshed).toBeNull();
      // Asking for the member kind by name does not make it refreshable either.
      const named = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: fixture.refreshToken,
        now: NOW,
        kinds: ["member"],
      });
      expect(named).toBeNull();
    });
  });

  it("ends the member sessions of one community, or of every community", async () => {
    await withSql(async (sql) => {
      const userId = await makeUser(sql);
      for (const communityId of [COMMUNITY_A, COMMUNITY_B]) {
        await createMemberSession(sql, kms, KEY_ARN, { userId, orgId: ORG, communityId, now: NOW });
      }
      expect(await endMemberSessions(sql, { userId, communityId: COMMUNITY_A, now: NOW })).toBe(1);
      const live = await sql<{ member_community_id: string }[]>`
        select member_community_id::text from identity.sessions where revoked_at is null
      `;
      expect(live).toEqual([{ member_community_id: COMMUNITY_B }]);
      expect(await endMemberSessions(sql, { userId, now: NOW })).toBe(1);
    });
  });

  it("ends the member sessions of one organisation and leaves another organisation's", async () => {
    await withSql(async (sql) => {
      const userId = await makeUser(sql);
      const otherOrg = "44444444-4444-4444-8444-444444444444";
      await createMemberSession(sql, kms, KEY_ARN, {
        userId,
        orgId: ORG,
        communityId: COMMUNITY_A,
        now: NOW,
      });
      await createMemberSession(sql, kms, KEY_ARN, {
        userId,
        orgId: otherOrg,
        communityId: COMMUNITY_B,
        now: NOW,
      });
      expect(await endMemberSessions(sql, { userId, orgId: ORG, now: NOW })).toBe(1);
      const live = await sql<{ member_org_id: string }[]>`
        select member_org_id::text from identity.sessions where revoked_at is null
      `;
      expect(live).toEqual([{ member_org_id: otherOrg }]);
    });
  });
});

describe("closeAccount", () => {
  it("replaces the address with an unreachable placeholder, clears the name and ends every session", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      await start(sql, mail);
      const verified = await verify(sql, mail.last?.code ?? "");
      const userId = verified?.userId ?? "";
      await createMemberSession(sql, kms, KEY_ARN, {
        userId,
        orgId: ORG,
        communityId: COMMUNITY_A,
        now: NOW,
      });
      await closeAccount(sql, kms, KEY_ARN, { userId, now: NOW });

      const stored = await sql<{ id: string; wrapped: Uint8Array }[]>`
        select id, wrapped from identity.identity_keys where region = 'au'
      `;
      const hkdfKey = await unwrapKmsRoot(
        kms,
        KEY_ARN,
        stored[0]?.wrapped ?? new Uint8Array(),
        CONTEXT,
      );
      const { bidx } = await deriveKeys(hkdfKey);
      const placeholder = closedAccountAddress(userId);
      expect(placeholder).toBe(`deleted-${userId}@invalid`);
      const placeholderBidx = await blindIndex(
        bidx,
        "identity.users.email",
        new TextEncoder().encode(placeholder),
      );
      const rows = await sql<{ id: string; name: Uint8Array | null }[]>`
        select id, name from identity.users where email_bidx = ${placeholderBidx}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe(userId);
      expect(rows[0]?.name).toBeNull();

      const original = await blindIndex(
        bidx,
        "identity.users.email",
        new TextEncoder().encode("ada@example.com"),
      );
      expect(await sql`select 1 from identity.users where email_bidx = ${original}`).toHaveLength(
        0,
      );
      expect(
        await sql`select 1 from identity.sessions where user_id = ${userId} and revoked_at is null`,
      ).toHaveLength(0);
      // The sign-in history stays.
      expect(
        await sql`select 1 from identity.session_events where user_id = ${userId}`,
      ).not.toHaveLength(0);

      // The address can be used again: a fresh sign-in makes a new, different account.
      await start(sql, mail, { now: new Date(NOW.getTime() + 1000) });
      const again = await verify(sql, mail.last?.code ?? "", {
        now: new Date(NOW.getTime() + 1000),
      });
      expect(again?.userId).not.toBe(userId);
    });
  });

  it("removes the account's passkeys, authenticator and backup codes with it", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      await start(sql, mail);
      const userId = (await verify(sql, mail.last?.code ?? ""))?.userId ?? "";
      await start(sql, mail, { email: "bob@example.com" });
      const bobId =
        (await verify(sql, mail.last?.code ?? "", { email: "bob@example.com" }))?.userId ?? "";
      for (const id of [userId, bobId]) {
        await sql`
          insert into identity.passkey_credentials (
            id, user_id, credential_id, cose_key, sign_count, user_verified, created_at
          ) values (
            gen_random_uuid(), ${id}, ${crypto.getRandomValues(new Uint8Array(32))},
            ${new Uint8Array([1, 2, 3])}, 0, true, ${NOW.toISOString()}::timestamptz
          )
        `;
        await sql`
          insert into identity.totp_credentials (id, user_id, secret, confirmed_at, created_at)
          values (gen_random_uuid(), ${id}, ${new Uint8Array([9, 9])},
            ${NOW.toISOString()}::timestamptz, ${NOW.toISOString()}::timestamptz)
        `;
        await sql`
          insert into identity.backup_codes (id, user_id, code_hash, created_at)
          values (gen_random_uuid(), ${id}, ${crypto.getRandomValues(new Uint8Array(32))},
            ${NOW.toISOString()}::timestamptz)
        `;
      }
      await closeAccount(sql, kms, KEY_ARN, { userId, now: NOW });
      for (const table of ["passkey_credentials", "totp_credentials", "backup_codes"]) {
        const mine = await sql.unsafe(`select 1 from identity.${table} where user_id = $1`, [
          userId,
        ]);
        const theirs = await sql.unsafe(`select 1 from identity.${table} where user_id = $1`, [
          bobId,
        ]);
        expect(mine, table).toHaveLength(0);
        expect(theirs, `${table} of another account`).toHaveLength(1);
      }
    });
  });

  it("clears the new address on the account's address-change rows", async () => {
    await withSql(async (sql) => {
      const mail = new MemoryMail();
      await start(sql, mail);
      const userId = (await verify(sql, mail.last?.code ?? ""))?.userId ?? "";
      await sql`
        insert into identity.email_changes (
          id, user_id, new_email, new_email_bidx, code_hash, attempts, expires_at, created_at
        )
        values (
          gen_random_uuid(), ${userId}, ${new Uint8Array([1, 2, 3])}, ${new Uint8Array([4, 5, 6])},
          ${new Uint8Array(32)}, 0, ${new Date(NOW.getTime() + 600_000).toISOString()}::timestamptz,
          ${NOW.toISOString()}::timestamptz
        )
      `;
      await closeAccount(sql, kms, KEY_ARN, { userId, now: NOW });
      const rows = await sql<{ new_email: Uint8Array | null; new_email_bidx: Uint8Array | null }[]>`
        select new_email, new_email_bidx from identity.email_changes where user_id = ${userId}
      `;
      expect(rows).toEqual([{ new_email: null, new_email_bidx: null }]);
    });
  });
});
