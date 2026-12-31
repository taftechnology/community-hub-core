import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import type { Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { OtpMail } from "../domain/otp-mail.js";
import { purgeOldChallenges, startEmailChange, startEmailOtp } from "../public/index.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
// Long before any row another test makes, so only this file's rows are old enough to go.
const NOW = new Date("2001-06-15T00:00:00Z");
const HOUR = 60 * 60 * 1000;
const DAYS_30 = 30 * 24 * HOUR;

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

let direct: Sql;
let identity: Sql;
const users: string[] = [];

beforeAll(async () => {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as {
    productOnlyUrl: string;
    passwords: { identity: string };
  };
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  identity = createPlaintextIdentitySql(
    `postgres://identity:${encodeURIComponent(runtime.passwords.identity)}@127.0.0.1:5432/hub_product_only`,
  );
});

afterAll(async () => {
  // Their addresses are random bytes, which another file must not try to open.
  if (users.length > 0) {
    await direct`delete from identity.email_changes where user_id in ${direct(users)}`;
    await direct`delete from identity.users where id in ${direct(users)}`;
  }
  await identity.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

beforeEach(async () => {
  await purgeOldChallenges(identity, NOW);
});

async function challenge(expiresAt: Date): Promise<string> {
  const id = newId();
  await direct`
    insert into identity.otp_challenges (id, email_bidx, code_hash, attempts, expires_at)
    values (${id}, ${randomBytes(32)}, ${randomBytes(32)}, 0, ${expiresAt.toISOString()}::timestamptz)
  `;
  return id;
}

async function emailChange(expiresAt: Date): Promise<string> {
  const id = newId();
  const userId = newId();
  users.push(userId);
  await direct`
    insert into identity.users (id, region, email, email_bidx)
    values (${userId}, 'au', ${randomBytes(32)}, ${randomBytes(32)})
  `;
  await direct`
    insert into identity.email_changes (id, user_id, code_hash, expires_at, created_at)
    values (${id}, ${userId}, ${randomBytes(32)}, ${expiresAt.toISOString()}::timestamptz,
      ${new Date(expiresAt.getTime() - HOUR / 6).toISOString()}::timestamptz)
  `;
  return id;
}

const held = async (table: "otp_challenges" | "email_changes", ids: string[]) =>
  (
    await direct<{ id: string }[]>`
      select id::text as id from ${direct(`identity.${table}`)} where id in ${direct(ids)}
    `
  ).map((r) => r.id);

describe("purgeOldChallenges", () => {
  const before = (ms: number) => new Date(NOW.getTime() - ms);

  it("deletes codes and email changes 30 days after they expired, and no sooner", async () => {
    const oldCode = await challenge(before(DAYS_30 + HOUR));
    const youngCode = await challenge(before(DAYS_30 - HOUR));
    const oldChange = await emailChange(before(DAYS_30 + HOUR));
    const youngChange = await emailChange(before(DAYS_30 - HOUR));
    expect(await purgeOldChallenges(identity, NOW)).toEqual({
      otpChallenges: 1,
      emailChanges: 1,
    });
    expect(await held("otp_challenges", [oldCode, youngCode])).toEqual([youngCode]);
    expect(await held("email_changes", [oldChange, youngChange])).toEqual([youngChange]);
  });

  it("takes 500 of each at a time", async () => {
    for (let i = 0; i < 501; i += 1) {
      await challenge(before(DAYS_30 + HOUR));
    }
    for (let i = 0; i < 501; i += 1) {
      await emailChange(before(DAYS_30 + HOUR));
    }
    expect(await purgeOldChallenges(identity, NOW)).toEqual({
      otpChallenges: 500,
      emailChanges: 500,
    });
    expect(await purgeOldChallenges(identity, NOW)).toEqual({
      otpChallenges: 1,
      emailChanges: 1,
    });
  }, 60_000);

  it("skips a row another transaction holds", async () => {
    const code = await challenge(before(DAYS_30 + HOUR));
    const change = await emailChange(before(DAYS_30 + HOUR));
    await direct.begin(async (tx) => {
      await tx`select id from identity.otp_challenges where id = ${code} for update`;
      await tx`select id from identity.email_changes where id = ${change} for update`;
      expect(await purgeOldChallenges(identity, NOW)).toEqual({
        otpChallenges: 0,
        emailChanges: 0,
      });
    });
  });

  // The identity keys are made once and wrapped under one KMS key, so both limit tests share it.
  const limitKms = createLocalKmsPort();

  it("leaves the hourly limit on sign-in codes counting", async () => {
    const sent: string[] = [];
    const mail: OtpMail = {
      send: (input) => {
        sent.push(input.code);
        return Promise.resolve();
      },
    };
    const email = `retention-${newId()}@example.org`;
    const start = () => startEmailOtp(identity, limitKms, KEY_ARN, mail, { email, now: NOW });
    for (let i = 0; i < 5; i += 1) await start();
    await purgeOldChallenges(identity, NOW);
    await start();
    expect(sent).toHaveLength(5);
  });

  it("leaves the hourly limit on email changes counting", async () => {
    const userId = newId();
    users.push(userId);
    await direct`
      insert into identity.users (id, region, email, email_bidx)
      values (${userId}, 'au', ${randomBytes(32)}, ${randomBytes(32)})
    `;
    // Three in the last hour, each already expired.
    for (let i = 0; i < 3; i += 1) {
      await direct`
        insert into identity.email_changes (id, user_id, code_hash, expires_at, created_at, consumed_at)
        values (${newId()}, ${userId}, ${randomBytes(32)},
          ${before(HOUR / 4).toISOString()}::timestamptz,
          ${before(HOUR / 2).toISOString()}::timestamptz,
          ${before(HOUR / 4).toISOString()}::timestamptz)
      `;
    }
    await purgeOldChallenges(identity, NOW);
    const answer = await startEmailChange(
      identity,
      limitKms,
      KEY_ARN,
      { send: () => Promise.resolve() },
      { userId, sessionId: newId(), newEmail: `retention-${newId()}@example.org`, now: NOW },
    );
    // A limited start answers "sent" and mails nothing. With the rows gone, it would get as far as
    // the session, which does not exist, and answer "fresh_required".
    expect(answer).toEqual({ outcome: "sent" });
  });
});
