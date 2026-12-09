import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decrypt, type KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import type { Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { IdentityError } from "../domain/error.js";
import { readOwnProfile, readUserProfiles, updateOwnName } from "../public/index.js";
import { deriveIdentityEmailKeys, insertIdentityUserWithKeys } from "./email-lookup.js";
import { ensureIdentityKey } from "./identity-key.js";
import { insertIdentityUser } from "./identity-user.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;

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

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function clearIdentity(direct: Sql, sql: Sql): Promise<void> {
  await direct`delete from identity.email_changes`;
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

function createCountingKmsPort(base: KmsPort = createLocalKmsPort()) {
  let decryptCalls = 0;
  let generateDataKeyCalls = 0;
  return {
    get decryptCalls() {
      return decryptCalls;
    },
    get generateDataKeyCalls() {
      return generateDataKeyCalls;
    },
    resetCounts() {
      decryptCalls = 0;
      generateDataKeyCalls = 0;
    },
    async generateDataKey(keyId: string, context: Parameters<KmsPort["generateDataKey"]>[1]) {
      generateDataKeyCalls += 1;
      return base.generateDataKey(keyId, context);
    },
    async decrypt(keyId: string, blob: Uint8Array, context: Parameters<KmsPort["decrypt"]>[2]) {
      decryptCalls += 1;
      return base.decrypt(keyId, blob, context);
    },
  };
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

describe("account profile and readUserProfiles", () => {
  const kms = createLocalKmsPort();

  it("readOwnProfile returns email and null name before any name is set, and null for an unknown user", async () => {
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "new-user@example.test",
      });

      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId })).toEqual({
        email: "new-user@example.test",
        name: null,
      });
      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId: newId() })).toBeNull();
      await expect(readOwnProfile(sql, kms, KEY_ARN, { userId: "not-a-uuid" })).rejects.toThrow(
        new IdentityError("invalid_input"),
      );
    });
  });

  // Pin 4
  it("profile-settings pin 4: stores account name encrypted so the raw column does not contain plaintext bytes", async () => {
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin4-name@example.test",
      });

      const updated = await updateOwnName(sql, kms, KEY_ARN, {
        userId,
        name: "  Alice Example  ",
      });
      expect(updated).toEqual({ name: "Alice Example" });

      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId })).toEqual({
        email: "pin4-name@example.test",
        name: "Alice Example",
      });

      const [row] = await sql<{ name: Uint8Array | null }[]>`
        select name from identity.users where id = ${userId}::uuid
      `;
      expect(row?.name).not.toBeNull();
      const raw = Buffer.from(row!.name!);
      expect(raw.includes(Buffer.from("Alice Example", "utf8"))).toBe(false);
      expect(raw.toString("utf8")).not.toContain("Alice");
    });
  });

  // Pin 5
  it("profile-settings pin 5: validates account name length in Unicode code points after trimming and rejects control characters", async () => {
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin5-validate@example.test",
      });

      const invalidNames = [
        "",
        "   ",
        "\t\n\r",
        "a".repeat(256),
        "😀".repeat(256),
        "Alice\u0000Bob",
        "Alice\nBob",
        "Alice\rBob",
        "Alice\tBob",
        "Alice\u0007",
        "\u0007Alice",
        "Alice\x1b[31m",
        "Alice\x7f",
      ];

      for (const badName of invalidNames) {
        await expect(updateOwnName(sql, kms, KEY_ARN, { userId, name: badName })).rejects.toThrow(
          new IdentityError("invalid_input"),
        );
      }

      await expect(
        updateOwnName(sql, kms, KEY_ARN, { userId: "not-a-uuid", name: "Valid Name" }),
      ).rejects.toThrow(new IdentityError("invalid_input"));

      // None of the invalid attempts stored a name
      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId })).toEqual({
        email: "pin5-validate@example.test",
        name: null,
      });

      // 255 four-byte emoji (510 UTF-16 code units, 255 Unicode code points) are accepted
      const maxEmojiName = "😀".repeat(255);
      const savedEmoji = await updateOwnName(sql, kms, KEY_ARN, {
        userId,
        name: `  ${maxEmojiName}  `,
      });
      expect(savedEmoji).toEqual({ name: maxEmojiName });
      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId })).toEqual({
        email: "pin5-validate@example.test",
        name: maxEmojiName,
      });
    });
  });

  // Pin 6
  it("profile-settings pin 6: updating user A's name never modifies user B's name", async () => {
    await withSql(async (sql) => {
      const userA = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin6-a@example.test",
      });
      const userB = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin6-b@example.test",
      });

      await updateOwnName(sql, kms, KEY_ARN, {
        userId: userA.userId,
        name: "Alice First",
      });
      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId: userB.userId })).toEqual({
        email: "pin6-b@example.test",
        name: null,
      });

      await updateOwnName(sql, kms, KEY_ARN, {
        userId: userB.userId,
        name: "Bob Original",
      });
      await updateOwnName(sql, kms, KEY_ARN, {
        userId: userA.userId,
        name: "Alice Second",
      });

      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId: userA.userId })).toEqual({
        email: "pin6-a@example.test",
        name: "Alice Second",
      });
      expect(await readOwnProfile(sql, kms, KEY_ARN, { userId: userB.userId })).toEqual({
        email: "pin6-b@example.test",
        name: "Bob Original",
      });
    });
  });

  // Pin 50
  it("profile-settings pin 50: encrypts account name with AAD label identity.users.name so decrypting with identity.users.email fails", async () => {
    await withSql(async (sql) => {
      const userA = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin50-a@example.test",
      });
      const userB = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin50-b@example.test",
      });

      await updateOwnName(sql, kms, KEY_ARN, {
        userId: userA.userId,
        name: "Alice AAD",
      });

      const keys = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);
      const [rowA] = await sql<{ email: Uint8Array; name: Uint8Array | null }[]>`
        select email, name from identity.users where id = ${userA.userId}::uuid
      `;
      expect(rowA?.name).not.toBeNull();

      const decryptedRightLabel = await decrypt(rowA!.name as never, () => keys.enc, {
        tag: "chub/field-identity/v1",
        label: "identity.users.name",
        rowId: uuidToBytes(userA.userId),
        region: "au",
      });
      expect(new TextDecoder().decode(decryptedRightLabel)).toBe("Alice AAD");

      await expect(
        decrypt(rowA!.name as never, () => keys.enc, {
          tag: "chub/field-identity/v1",
          label: "identity.users.email",
          rowId: uuidToBytes(userA.userId),
          region: "au",
        }),
      ).rejects.toThrow("decryption failed");

      // Swapping email ciphertext into user B's name fails decryption on readOwnProfile & readUserProfiles
      await sql`
        update identity.users set name = ${rowA!.email} where id = ${userB.userId}::uuid
      `;
      await expect(readOwnProfile(sql, kms, KEY_ARN, { userId: userB.userId })).rejects.toThrow(
        "decryption failed",
      );
      await expect(readUserProfiles(sql, kms, KEY_ARN, [userB.userId])).rejects.toThrow(
        "decryption failed",
      );

      // Copying user A's name ciphertext onto user B's row fails rowId binding
      await sql`
        update identity.users set name = ${rowA!.name} where id = ${userB.userId}::uuid
      `;
      await expect(readOwnProfile(sql, kms, KEY_ARN, { userId: userB.userId })).rejects.toThrow(
        "decryption failed",
      );
    });
  });

  it("readUserProfiles returns email and name for mixed users, omits unknown ids, and never generates a missing key", async () => {
    const countingKms = createCountingKmsPort();
    await withSql(async (sql) => {
      await ensureIdentityKey(sql, countingKms, KEY_ARN);
      const keys = await deriveIdentityEmailKeys(sql, countingKms, KEY_ARN);
      const user1 = await insertIdentityUserWithKeys(sql, keys, "ada@example.test");
      const user2 = await insertIdentityUserWithKeys(sql, keys, "grace@example.test");
      await updateOwnName(sql, countingKms, KEY_ARN, {
        userId: user1.userId,
        name: "Ada Lovelace",
      });
      const unknownId = newId();

      countingKms.resetCounts();
      const profiles = await readUserProfiles(sql, countingKms, KEY_ARN, [
        user2.userId,
        user1.userId,
        unknownId,
      ]);

      expect(profiles.size).toBe(2);
      expect(profiles.get(user1.userId)).toEqual({
        email: "ada@example.test",
        name: "Ada Lovelace",
      });
      expect(profiles.get(user2.userId)).toEqual({
        email: "grace@example.test",
        name: null,
      });
      expect(profiles.has(unknownId)).toBe(false);
      expect(countingKms.decryptCalls).toBe(1);
      expect(countingKms.generateDataKeyCalls).toBe(0);

      await sql`delete from identity.identity_keys`;
      countingKms.resetCounts();
      await expect(readUserProfiles(sql, countingKms, KEY_ARN, [user1.userId])).rejects.toThrow(
        "identity key is missing",
      );
      expect(countingKms.generateDataKeyCalls).toBe(0);
    });
  });
});
