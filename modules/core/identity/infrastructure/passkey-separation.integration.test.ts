import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import { beforeAll, describe, expect, it } from "vitest";

import { readSecondFactorPrompt } from "./email-otp.js";
import { insertIdentityUser } from "./identity-user.js";
import { hasSecondFactor } from "./second-factor.js";
import { readSetupCodeStatus, requireSetupCode } from "./setup-code.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"cd".repeat(16)}`;
const APEX = "example.test";
const ADMIN_RP_ID = "admin.example.test";
const NOW = new Date("2026-12-22T01:00:00.000Z");

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);
const runtime = (): { productOnlyUrl: string; passwords: { identity: string } } =>
  JSON.parse(readFileSync(RUNTIME, "utf8")) as ReturnType<typeof runtime>;

type IdentitySql = ReturnType<typeof createPlaintextIdentitySql>;

const kms = await createLocalKmsPort();

beforeAll(async () => {
  const migration = createPlaintextDirectSql(runtime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

async function clear(sql: IdentitySql): Promise<void> {
  const direct = createPlaintextDirectSql(runtime().productOnlyUrl);
  try {
    await direct`delete from identity.second_factor_events`;
  } finally {
    await direct.end({ timeout: 1 });
  }
  await sql`delete from identity.setup_codes`;
  await sql`delete from identity.sessions`;
  await sql`delete from identity.passkey_credentials`;
  await sql`delete from identity.users`;
  await sql`delete from identity.identity_keys`;
}

async function withSql(run: (sql: IdentitySql) => Promise<void>): Promise<void> {
  const password = encodeURIComponent(runtime().passwords.identity);
  const sql = createPlaintextIdentitySql(
    `postgres://identity:${password}@127.0.0.1:5432/hub_product_only`,
  );
  try {
    await clear(sql);
    await run(sql);
  } finally {
    await clear(sql);
    await sql.end({ timeout: 1 });
  }
}

async function newUser(sql: IdentitySql, email: string): Promise<string> {
  const user = await insertIdentityUser(sql, kms, KEY_ARN, { email });
  return user.userId;
}

async function insertPasskey(
  sql: IdentitySql,
  input: { userId: string; rpId: string | null; userVerified: boolean; forMember: boolean },
): Promise<void> {
  await sql`
    insert into identity.passkey_credentials
      (id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at, for_member)
    values (
      ${newId()}, ${input.userId}, ${crypto.getRandomValues(new Uint8Array(32))},
      ${new Uint8Array(1)}, 0, ${input.rpId}, ${input.userVerified}, ${NOW}, ${input.forMember}
    )
  `;
}

describe("app passkeys are stored apart from staff passkeys", () => {
  it("refuses a member passkey that is not user-verified or names no domain", async () => {
    await withSql(async (sql) => {
      const userId = await newUser(sql, "member-checks@example.test");
      await expect(
        insertPasskey(sql, { userId, rpId: APEX, userVerified: false, forMember: true }),
      ).rejects.toMatchObject({ constraint_name: "passkey_credentials_member_verified" });
      await expect(
        insertPasskey(sql, { userId, rpId: null, userVerified: true, forMember: true }),
      ).rejects.toMatchObject({ constraint_name: "passkey_credentials_member_verified" });
      await insertPasskey(sql, { userId, rpId: APEX, userVerified: true, forMember: true });
      await insertPasskey(sql, { userId, rpId: null, userVerified: false, forMember: false });
    });
  });

  it("records an added app passkey without an actor and a reset only with one", async () => {
    await withSql(async (sql) => {
      const userId = await newUser(sql, "member-events@example.test");
      const event = (kind: string, actor: string | null) => sql`
        insert into identity.second_factor_events (id, user_id, event, occurred_at, actor_user_id)
        values (${newId()}, ${userId}, ${kind}, ${NOW}, ${actor})
      `;
      const actorRefused = { constraint_name: "second_factor_events_actor_user_id" };
      await expect(event("member_passkey_reset", null)).rejects.toMatchObject(actorRefused);
      await expect(event("member_passkey_added", newId())).rejects.toMatchObject(actorRefused);
      await event("member_passkey_added", null);
      await event("member_passkey_reset", newId());
    });
  });

  it.each([
    ["with an admin origin", ADMIN_RP_ID],
    ["without an admin origin", null],
  ])(
    "asks a staff account that has only an app passkey to set up a second factor, %s",
    async (_name, adminRpId) => {
      await withSql(async (sql) => {
        const userId = await newUser(sql, "staff-app-only@example.test");
        await insertPasskey(sql, { userId, rpId: APEX, userVerified: true, forMember: true });
        await expect(readSecondFactorPrompt(sql, { userId, adminRpId })).resolves.toMatchObject({
          secondFactor: "setup",
        });
        await expect(sql.begin((tx) => hasSecondFactor(tx, userId, adminRpId))).resolves.toBe(
          false,
        );
      });
    },
  );

  it("still shows a marked account with only an app passkey as awaiting its set-up code", async () => {
    await withSql(async (sql) => {
      const userId = await newUser(sql, "staff-marked@example.test");
      await requireSetupCode(sql, { userId, now: NOW });
      await insertPasskey(sql, { userId, rpId: APEX, userVerified: true, forMember: true });
      await expect(readSetupCodeStatus(sql, [userId])).resolves.toEqual([
        { userId, awaitingSetupCode: true },
      ]);
    });
  });
});
