import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres, { type Sql } from "postgres";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { findOrCreateUserByEmail, findUserByEmail, readSessionWithKind } from "../public/index.js";
import { deriveIdentityEmailKeys, insertIdentityUserWithKeys } from "./email-lookup.js";
import { insertIdentityUser } from "./identity-user.js";
import { createSession, createSessionWithoutRecord } from "./session.js";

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

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

async function clearIdentity(sql: Sql): Promise<void> {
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

async function withSql<T>(
  run: (sql: ReturnType<typeof createPlaintextIdentitySql>) => Promise<T>,
): Promise<T> {
  const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
  try {
    await clearIdentity(sql);
    return await run(sql);
  } finally {
    await clearIdentity(sql);
    await sql.end({ timeout: 1 });
  }
}

async function installUpdateProbe(direct: Sql): Promise<void> {
  await direct.unsafe(`
    create table if not exists public.setup_code_mark_probe (
      user_id uuid not null
    );
    create or replace function identity.test_probe_setup_code_update() returns trigger
    language plpgsql security definer as $$
    begin
      insert into public.setup_code_mark_probe (user_id) values (new.id);
      return new;
    end;
    $$;
    drop trigger if exists test_probe_setup_code_update on identity.users;
    create trigger test_probe_setup_code_update
    after update of setup_code_required_at on identity.users
    for each row
    execute function identity.test_probe_setup_code_update();
  `);
}

async function dropProbeAndRaceTriggers(direct: Sql): Promise<void> {
  await direct.unsafe("drop trigger if exists test_probe_setup_code_update on identity.users");
  await direct.unsafe("drop function if exists identity.test_probe_setup_code_update()");
  await direct.unsafe("drop table if exists public.setup_code_mark_probe");
  await direct.unsafe("drop trigger if exists test_pause_marked_insert on identity.users");
  await direct.unsafe("drop function if exists identity.test_pause_marked_insert()");
}

describe("find user by email", () => {
  it("returns null when no identity.users row exists", async () => {
    const kms = createLocalKmsPort();
    await withSql(async (sql) => {
      const result = await findUserByEmail(sql, kms, KEY_ARN, { email: "nobody@example.com" });
      expect(result).toBeNull();
    });
  });

  it("resolves a mixed-case, whitespace-padded address to the inserted row", async () => {
    const kms = createLocalKmsPort();
    await withSql(async (sql) => {
      const created = await insertIdentityUser(sql, kms, KEY_ARN, { email: "Ada@Example.com" });
      const found = await findUserByEmail(sql, kms, KEY_ARN, { email: "  ada@EXAMPLE.com  " });
      expect(found).toEqual({ userId: created.userId });
    });
  });
});

describe("find or create user by email", () => {
  it("creates a new row when the email is absent", async () => {
    const kms = createLocalKmsPort();
    await withSql(async (sql) => {
      const before = await sql<{ n: number }[]>`select count(*)::int as n from identity.users`;
      expect(before[0]?.n).toBe(0);
      const created = await findOrCreateUserByEmail(sql, kms, KEY_ARN, {
        email: "Ada@Example.com",
      });
      expect(created.userId).toEqual(expect.any(String));
      expect(created.setupCode).toBe("not_requested");
      const after = await sql<{ id: string; n: number }[]>`
        select count(*)::int as n from identity.users
      `;
      expect(after[0]?.n).toBe(1);
    });
  });

  it("returns the existing userId without creating a duplicate row", async () => {
    const kms = createLocalKmsPort();
    await withSql(async (sql) => {
      const first = await insertIdentityUser(sql, kms, KEY_ARN, { email: "Ada@Example.com" });
      const resolved = await findOrCreateUserByEmail(sql, kms, KEY_ARN, {
        email: "  ADA@example.COM  ",
      });
      expect(resolved).toEqual({ userId: first.userId, setupCode: "not_requested" });
      const count = await sql<{ n: number }[]>`select count(*)::int as n from identity.users`;
      expect(count[0]?.n).toBe(1);
    });
  });

  it("resolves two racing calls on the same new email to one winning row", async () => {
    const kms = createLocalKmsPort();
    const runtime = loadRuntime();
    const sql = postgres(identityUrl(runtime), {
      max: 4,
      prepare: true,
      onnotice: () => undefined,
    });
    try {
      await clearIdentity(sql);
      const results = await Promise.all([
        findOrCreateUserByEmail(sql, kms, KEY_ARN, { email: "ada@example.com" }),
        findOrCreateUserByEmail(sql, kms, KEY_ARN, { email: "ada@example.com" }),
      ]);
      expect(results[0]?.userId).toBe(results[1]?.userId);
      const count = await sql<{ n: number }[]>`select count(*)::int as n from identity.users`;
      expect(count[0]?.n).toBe(1);
    } finally {
      await clearIdentity(sql);
      await sql.end({ timeout: 1 });
    }
  });
});

describe("findOrCreateUserByEmail with setupCodeRequired", () => {
  afterEach(async () => {
    const direct = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      await dropProbeAndRaceTriggers(direct);
    } finally {
      await direct.end({ timeout: 1 });
    }
  });

  it("pin 5: the P6 probe is empty after a call that creates a user", async () => {
    const kms = createLocalKmsPort();
    const runtime = loadRuntime();
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    try {
      await clearIdentity(sql);
      await installUpdateProbe(direct);

      const created = await findOrCreateUserByEmail(sql, kms, KEY_ARN, {
        email: "pin5@example.test",
        setupCodeRequired: true,
      });
      expect(created).toEqual({ userId: expect.any(String), setupCode: "marked" });

      const rows = await sql<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${created.userId}
      `;
      expect(rows[0]?.setup_code_required_at).not.toBeNull();

      const probeRows = await direct<{ user_id: string }[]>`
        select user_id from public.setup_code_mark_probe
      `;
      expect(probeRows).toEqual([]);
    } finally {
      await clearIdentity(sql);
      await sql.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    }
  });

  it("pin 6: a call without the option returns not_requested and the row is unmarked", async () => {
    const kms = createLocalKmsPort();
    await withSql(async (sql) => {
      const created = await findOrCreateUserByEmail(sql, kms, KEY_ARN, {
        email: "pin6@example.test",
      });
      expect(created).toEqual({ userId: expect.any(String), setupCode: "not_requested" });

      const rows = await sql<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${created.userId}
      `;
      expect(rows[0]?.setup_code_required_at).toBeNull();
    });
  });

  it("marks an existing factor-less row and applies the R1 clean-up", async () => {
    const kms = createLocalKmsPort();
    const now = new Date("2026-12-02T03:00:00.000Z");
    await withSql(async (sql) => {
      const existing = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pre-import@example.test",
      });
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId: existing.userId,
        now,
        kind: "second_factor",
      });
      await sql`
        insert into identity.totp_credentials (id, user_id, secret, confirmed_at, created_at)
        values (
          ${newId()},
          ${existing.userId},
          ${crypto.getRandomValues(new Uint8Array(32))},
          null,
          ${now}
        )
      `;

      const result = await findOrCreateUserByEmail(sql, kms, KEY_ARN, {
        email: "PRE-IMPORT@example.test",
        setupCodeRequired: true,
        now: new Date(now.getTime() + 1000),
      });
      expect(result).toEqual({ userId: existing.userId, setupCode: "marked" });

      const users = await sql<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${existing.userId}
      `;
      expect(users[0]?.setup_code_required_at).not.toBeNull();
      const totp = await sql<{ id: string }[]>`
        select id from identity.totp_credentials where user_id = ${existing.userId}
      `;
      expect(totp).toHaveLength(0);
      await expect(
        readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          now: new Date(now.getTime() + 2000),
          kinds: ["second_factor"],
        }),
      ).resolves.toBeNull();
    });
  });

  it("returns in_use unchanged when the existing row already holds a factor", async () => {
    const kms = createLocalKmsPort();
    const now = new Date("2026-12-02T03:10:00.000Z");
    await withSql(async (sql) => {
      const existing = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "already-enrolled@example.test",
      });
      await sql`
        insert into identity.passkey_credentials (
          id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
        ) values (
          ${newId()},
          ${existing.userId},
          ${crypto.getRandomValues(new Uint8Array(32))},
          ${crypto.getRandomValues(new Uint8Array(32))},
          0,
          ${"ops.example.test"},
          true,
          ${now}
        )
      `;
      const tenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId: existing.userId,
        now,
        kind: "tenant",
        factor: "passkey_uv",
      });

      const result = await findOrCreateUserByEmail(sql, kms, KEY_ARN, {
        email: "already-enrolled@example.test",
        setupCodeRequired: true,
        now: new Date(now.getTime() + 1000),
      });
      expect(result).toEqual({ userId: existing.userId, setupCode: "in_use" });

      const users = await sql<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${existing.userId}
      `;
      expect(users[0]?.setup_code_required_at).toBeNull();
      await expect(
        readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: tenant.accessToken,
          now: new Date(now.getTime() + 2000),
          kinds: ["tenant"],
        }),
      ).resolves.toEqual({ userId: existing.userId, kind: "tenant" });
    });
  });

  it("resolves two concurrent marked calls on a new email to one marked row with no update", async () => {
    const kms = createLocalKmsPort();
    const runtime = loadRuntime();
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    const sql = postgres(identityUrl(runtime), {
      max: 4,
      prepare: true,
      onnotice: () => undefined,
    });
    try {
      await clearIdentity(sql);
      await installUpdateProbe(direct);

      const results = await Promise.all([
        findOrCreateUserByEmail(sql, kms, KEY_ARN, {
          email: "concurrent-marked@example.test",
          setupCodeRequired: true,
        }),
        findOrCreateUserByEmail(sql, kms, KEY_ARN, {
          email: "concurrent-marked@example.test",
          setupCodeRequired: true,
        }),
      ]);
      expect(results[0]).toEqual({ userId: expect.any(String), setupCode: "marked" });
      expect(results[1]).toEqual({ userId: results[0]!.userId, setupCode: "marked" });

      const users = await sql<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users
      `;
      expect(users).toHaveLength(1);
      expect(users[0]?.setup_code_required_at).not.toBeNull();

      const probeRows = await direct<{ user_id: string }[]>`
        select user_id from public.setup_code_mark_probe
      `;
      expect(probeRows).toEqual([]);
    } finally {
      await clearIdentity(sql);
      await sql.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    }
  });

  it("handles a unique-index conflict against a racing unmarked sign-in by marking the winner", async () => {
    const kms = createLocalKmsPort();
    const runtime = loadRuntime();
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    const directHolder = createPlaintextDirectSql(runtime.productOnlyUrl);
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    const raceLockKey = 99441122;

    try {
      await clearIdentity(sql);
      const keys = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);

      await direct.unsafe(`
        create or replace function identity.test_pause_marked_insert() returns trigger
        language plpgsql security definer as $$
        begin
          perform pg_advisory_xact_lock(${raceLockKey});
          return new;
        end;
        $$;
        drop trigger if exists test_pause_marked_insert on identity.users;
        create trigger test_pause_marked_insert
        before insert on identity.users
        for each row when (new.setup_code_required_at is not null)
        execute function identity.test_pause_marked_insert();
      `);

      let releaseHolder!: () => void;
      const holdRace = new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
      let notifyLocked!: () => void;
      const lockReady = new Promise<void>((resolve) => {
        notifyLocked = resolve;
      });
      let winnerUserId = "";

      const holderPromise = directHolder.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(${raceLockKey})`;
        notifyLocked();
        await holdRace;
        const winner = await insertIdentityUserWithKeys(tx, keys, "race-loser@example.test");
        winnerUserId = winner.userId;
      });

      let settled = false;
      try {
        await lockReady;
        const createMarkedPromise = findOrCreateUserByEmail(sql, kms, KEY_ARN, {
          email: "race-loser@example.test",
          setupCodeRequired: true,
        }).then((res) => {
          settled = true;
          return res;
        });

        const pollStart = Date.now();
        let blocked = false;
        while (Date.now() - pollStart < 5_000) {
          if (settled) break;
          const waiters = await direct<{ pid: number }[]>`
            select a.pid
            from pg_stat_activity a
            join pg_locks l on l.pid = a.pid
            where a.wait_event_type = 'Lock'
              and a.wait_event = 'advisory'
              and l.locktype = 'advisory'
              and not l.granted
          `;
          if (waiters.length > 0) {
            blocked = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(blocked).toBe(true);

        releaseHolder();
        await holderPromise;

        const result = await createMarkedPromise;
        expect(result).toEqual({ userId: winnerUserId, setupCode: "marked" });

        const rows = await sql<{ setup_code_required_at: Date | null }[]>`
          select setup_code_required_at from identity.users where id = ${winnerUserId}
        `;
        expect(rows[0]?.setup_code_required_at).not.toBeNull();
      } finally {
        releaseHolder();
        await holderPromise.catch(() => undefined);
      }
    } finally {
      await clearIdentity(sql);
      await sql.end({ timeout: 1 });
      await directHolder.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    }
  });

  it("handles a unique-index conflict against a racing factor-holding winner by returning in_use", async () => {
    const kms = createLocalKmsPort();
    const runtime = loadRuntime();
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    const directHolder = createPlaintextDirectSql(runtime.productOnlyUrl);
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    const raceLockKey = 99441123;
    const now = new Date("2026-12-02T03:20:00.000Z");

    try {
      await clearIdentity(sql);
      const keys = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);

      await direct.unsafe(`
        create or replace function identity.test_pause_marked_insert() returns trigger
        language plpgsql security definer as $$
        begin
          perform pg_advisory_xact_lock(${raceLockKey});
          return new;
        end;
        $$;
        drop trigger if exists test_pause_marked_insert on identity.users;
        create trigger test_pause_marked_insert
        before insert on identity.users
        for each row when (new.setup_code_required_at is not null)
        execute function identity.test_pause_marked_insert();
      `);

      let releaseHolder!: () => void;
      const holdRace = new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
      let notifyLocked!: () => void;
      const lockReady = new Promise<void>((resolve) => {
        notifyLocked = resolve;
      });
      let winnerUserId = "";

      const holderPromise = directHolder.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(${raceLockKey})`;
        notifyLocked();
        await holdRace;
        const winner = await insertIdentityUserWithKeys(tx, keys, "race-factor@example.test");
        winnerUserId = winner.userId;
        await tx`
          insert into identity.totp_credentials (id, user_id, secret, confirmed_at, created_at)
          values (
            ${newId()},
            ${winnerUserId},
            ${crypto.getRandomValues(new Uint8Array(32))},
            ${now},
            ${now}
          )
        `;
      });

      let settled = false;
      try {
        await lockReady;
        const createMarkedPromise = findOrCreateUserByEmail(sql, kms, KEY_ARN, {
          email: "race-factor@example.test",
          setupCodeRequired: true,
        }).then((res) => {
          settled = true;
          return res;
        });

        const pollStart = Date.now();
        let blocked = false;
        while (Date.now() - pollStart < 5_000) {
          if (settled) break;
          const waiters = await direct<{ pid: number }[]>`
            select a.pid
            from pg_stat_activity a
            join pg_locks l on l.pid = a.pid
            where a.wait_event_type = 'Lock'
              and a.wait_event = 'advisory'
              and l.locktype = 'advisory'
              and not l.granted
          `;
          if (waiters.length > 0) {
            blocked = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(blocked).toBe(true);

        releaseHolder();
        await holderPromise;

        const result = await createMarkedPromise;
        expect(result).toEqual({ userId: winnerUserId, setupCode: "in_use" });

        const rows = await sql<{ setup_code_required_at: Date | null }[]>`
          select setup_code_required_at from identity.users where id = ${winnerUserId}
        `;
        expect(rows[0]?.setup_code_required_at).toBeNull();
      } finally {
        releaseHolder();
        await holderPromise.catch(() => undefined);
      }
    } finally {
      await clearIdentity(sql);
      await sql.end({ timeout: 1 });
      await directHolder.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    }
  });
});
