import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import { beforeAll, describe, expect, it } from "vitest";

import type { OtpMail, OtpMailPurpose } from "../domain/otp-mail.js";
import {
  disableReviewAccount,
  isReviewAddress,
  setReviewAccount,
  startMemberSignIn,
  startReviewSignIn,
  verifyMemberSignIn,
} from "../public/index.js";

// Task 7 of the mobile compatibility router plan: the App Store review account, over a real
// database. Everything is synthetic.

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const DEMO = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const APP = "parish-hub-au";
const REVIEWER = "reviewer.synthetic@example.test";
const FIXED = "424242";
const NOW = new Date("2026-12-17T00:00:00.000Z");
const kms = createLocalKmsPort();

type Runtime = { productOnlyUrl: string; passwords: { identity: string } };
const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);
const loadRuntime = (): Runtime => JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const identityUrl = (runtime: Runtime) =>
  `postgres://identity:${encodeURIComponent(runtime.passwords.identity)}@127.0.0.1:5432/hub_product_only`;

class MemoryMail implements OtpMail {
  calls: { to: string; code: string }[] = [];
  send(input: { to: string; code: string; purpose: OtpMailPurpose }): Promise<void> {
    this.calls.push({ to: input.to, code: input.code });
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

async function withSql<T>(run: (sql: IdentitySql) => Promise<T>): Promise<T> {
  const direct = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
  const clear = async () => {
    // The identity role may not delete from these, so the owner connection clears them.
    await direct`delete from identity.review_accounts`;
    await direct`delete from identity.email_changes`;
    await direct`delete from identity.session_events`;
    await sql`delete from identity.sessions`;
    await sql`delete from identity.otp_challenges`;
    await sql`delete from identity.users`;
    await sql`delete from identity.identity_keys`;
  };
  try {
    await clear();
    return await run(sql);
  } finally {
    await clear();
    await sql.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }
}

const set = (sql: IdentitySql, over: Partial<Parameters<typeof setReviewAccount>[3]> = {}) =>
  setReviewAccount(sql, kms, KEY_ARN, {
    appKey: APP,
    communityId: DEMO,
    email: REVIEWER,
    code: FIXED,
    now: NOW,
    ...over,
  });

const check = (sql: IdentitySql, over: { communityId?: string; email?: string } = {}) =>
  isReviewAddress(sql, kms, KEY_ARN, {
    appKey: APP,
    communityId: over.communityId ?? DEMO,
    email: over.email ?? REVIEWER,
  });

const verify = (sql: IdentitySql, code: string, now = NOW) =>
  verifyMemberSignIn(sql, kms, KEY_ARN, { email: REVIEWER, code, communityId: DEMO, now });

describe("review account, real database", () => {
  it("gives the review address the fixed code with no email, and the normal verify accepts it", async () => {
    await withSql(async (sql) => {
      await set(sql);
      const fixed = await check(sql);
      expect(fixed).not.toBeNull();
      const started = await startReviewSignIn(sql, kms, KEY_ARN, {
        email: REVIEWER,
        communityId: DEMO,
        siteTitle: "Demo Parish",
        now: NOW,
        fixedCodeHash: fixed!,
      });
      expect(started.send).toBeNull();
      expect(await verify(sql, "000000")).toBeNull();
      const matched = await verify(sql, FIXED);
      expect(matched?.email).toBe(REVIEWER);
    });
  });

  it("matches the address, case and spacing aside, and no other address", async () => {
    await withSql(async (sql) => {
      await set(sql);
      expect(await check(sql, { email: "  Reviewer.Synthetic@Example.test " })).not.toBeNull();
      expect(await check(sql, { email: "someone.else@example.test" })).toBeNull();
      expect(await check(sql, { email: "not an address" })).toBeNull();
    });
  });

  it("is the review address only in the demo community; elsewhere the normal flow sends a code", async () => {
    await withSql(async (sql) => {
      await set(sql);
      expect(await check(sql, { communityId: OTHER })).toBeNull();
      const mail = new MemoryMail();
      const started = await startMemberSignIn(sql, kms, KEY_ARN, mail, {
        email: REVIEWER,
        communityId: OTHER,
        eligible: true,
        siteTitle: "Real Parish",
        now: NOW,
      });
      await started.send?.();
      expect(mail.calls).toHaveLength(1);
      expect(mail.calls[0]?.code).toMatch(/^\d{6}$/);
      expect(mail.calls[0]?.code).not.toBe(FIXED);
    });
  });

  it("does nothing once disabled, and again once set", async () => {
    await withSql(async (sql) => {
      await set(sql);
      expect(await disableReviewAccount(sql, { appKey: APP, now: NOW })).toBe(true);
      expect(await check(sql)).toBeNull();
      expect(await disableReviewAccount(sql, { appKey: "no-such-app", now: NOW })).toBe(false);
      await set(sql);
      expect(await check(sql)).not.toBeNull();
    });
  });

  it("moves to a new community when set again, so the old one is an ordinary address", async () => {
    await withSql(async (sql) => {
      await set(sql);
      await set(sql, { communityId: OTHER });
      expect(await check(sql)).toBeNull();
      expect(await check(sql, { communityId: OTHER })).not.toBeNull();
    });
  });

  it("counts wrong fixed codes toward the lockout, so even the right code is refused after 10", async () => {
    await withSql(async (sql) => {
      await set(sql);
      const fixed = (await check(sql))!;
      const start = () =>
        startReviewSignIn(sql, kms, KEY_ARN, {
          email: REVIEWER,
          communityId: DEMO,
          siteTitle: "Demo Parish",
          now: NOW,
          fixedCodeHash: fixed,
        });
      await start();
      // Five tries a code: two codes' worth of wrong tries make ten.
      for (let i = 0; i < 5; i += 1) {
        expect(await verify(sql, "111111")).toBeNull();
      }
      await start();
      for (let i = 0; i < 5; i += 1) {
        expect(await verify(sql, "111111")).toBeNull();
      }
      await start();
      expect(await verify(sql, FIXED)).toBeNull();
    });
  });

  it("stores no clear address and no clear code", async () => {
    await withSql(async (sql) => {
      await set(sql);
      const fixed = (await check(sql))!;
      await startReviewSignIn(sql, kms, KEY_ARN, {
        email: REVIEWER,
        communityId: DEMO,
        siteTitle: "Demo Parish",
        now: NOW,
        fixedCodeHash: fixed,
      });
      const direct = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
      try {
        const accounts = await direct<{ email_bidx: Buffer; code_hash: Buffer }[]>`
          select email_bidx, code_hash from identity.review_accounts
        `;
        const challenges = await direct<{ code_hash: Buffer }[]>`
          select code_hash from identity.otp_challenges
        `;
        const dump = JSON.stringify([accounts, challenges]);
        expect(dump).not.toContain(REVIEWER);
        expect(dump).not.toContain(FIXED);
        expect(accounts[0]?.code_hash.length).toBe(32);
        expect(accounts[0]?.code_hash.equals(Buffer.from(FIXED))).toBe(false);
        // The challenge holds the same hash the review row holds, and nothing in clear.
        expect(challenges[0]?.code_hash.equals(accounts[0]!.code_hash)).toBe(true);
      } finally {
        await direct.end({ timeout: 1 });
      }
    });
  });

  it("refuses a code that is not six digits and a malformed app key or community", async () => {
    await withSql(async (sql) => {
      await expect(set(sql, { code: "12345" })).rejects.toThrow();
      await expect(set(sql, { code: "12345a" })).rejects.toThrow();
      await expect(set(sql, { appKey: "Bad Key" })).rejects.toThrow();
      await expect(set(sql, { communityId: "not-a-uuid" })).rejects.toThrow();
      expect(await check(sql)).toBeNull();
    });
  });
});
