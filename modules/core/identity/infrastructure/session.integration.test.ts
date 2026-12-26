import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres, { type Sql } from "postgres";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { IdentityError } from "../domain/error.js";
import type { OtpMail } from "../domain/otp-mail.js";
import type { SecondFactorNotice } from "../domain/second-factor-notice.js";
import { base32Decode, stepAt, totpCode } from "../domain/totp.js";
import { insertIdentityUser } from "./identity-user.js";
import { waitForAdvisoryLockWaiter } from "./advisory-lock-waiter.js";
import {
  confirmTotpSetup,
  endAllTenantSessions,
  endSession,
  freshCheckTotp,
  readSession,
  readSessionWithKind,
  refreshSession,
  startEmailOtp,
  startTotpSetup,
  verifyEmailOtp,
  verifySecondStep,
} from "../public/index.js";
import { deriveIdentityEmailKeys } from "./email-lookup.js";
import { hmac } from "./hmac.js";
import { lockSecondFactor } from "./second-factor-lock.js";
import {
  createSession,
  createSessionWithoutRecord,
  createSessionInTransaction,
  endOtherSessions,
  extendStaffSession,
  insertSession,
  sessionAccessHash,
  type RefreshCheck,
  type SessionKind,
} from "./session.js";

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

function pauseOnSessionInsert(sql: Sql): {
  bound: Sql;
  reached: Promise<void>;
  release: () => void;
} {
  let releaseInsert = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    releaseInsert = resolve;
  });
  let markReached = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    markReached = resolve;
  });
  let armed = true;
  const originalBegin = sql.begin.bind(sql);
  const bound = new Proxy(sql, {
    apply(target, thisArg, argArray) {
      return Reflect.apply(target, thisArg, argArray);
    },
    get(target, prop, receiver) {
      if (prop === "begin") {
        return (fn: (tx: Sql) => Promise<unknown>) =>
          originalBegin(async (tx) => {
            const wrapped = new Proxy(tx, {
              apply(txTarget, txThis, txArgs) {
                const strings = txArgs[0];
                const text = Array.isArray(strings) ? strings.join("") : "";
                if (armed && text.includes("insert into identity.sessions")) {
                  armed = false;
                  markReached();
                  return released.then(() => Reflect.apply(txTarget, txThis, txArgs));
                }
                return Reflect.apply(txTarget, txThis, txArgs);
              },
            });
            return fn(wrapped as unknown as Sql);
          });
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { bound, reached, release: releaseInsert };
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

describe("sessions", () => {
  async function clearIdentity(sql: ReturnType<typeof createPlaintextIdentitySql>): Promise<void> {
    await sql`delete from identity.sessions`;
    await sql`delete from identity.passkey_credentials`;
    await sql`delete from identity.passkey_challenges`;
    await sql`delete from identity.otp_challenges`;
    await sql`delete from identity.users`;
    await sql`delete from identity.identity_keys`;
  }

  it("rotates a refresh token and revokes the family when that token is reused", async () => {
    const now = new Date("2026-10-11T00:00:00.000Z");
    const later = new Date(now.getTime() + 2 * 60 * 60 * 1000 + 1);
    const kms = createLocalKmsPort();
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      await clearIdentity(sql);
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "ada@example.com",
      });
      const opened = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      expect(opened).toMatchObject({ userId: expect.any(String), expiresIn: 7200 });

      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: opened.accessToken, now }),
      ).toEqual({ userId: opened.userId, sessionId: expect.any(String) });
      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: opened.accessToken, now: later }),
      ).toBeNull();

      const rotated = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: opened.refreshToken,
        now,
      });
      expect(rotated).toMatchObject({ userId: opened.userId, expiresIn: 7200 });
      if (rotated === null) {
        throw new Error("session was not rotated");
      }
      expect(rotated.accessToken).not.toBe(opened.accessToken);
      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: opened.accessToken, now }),
      ).toBeNull();
      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: rotated.accessToken, now }),
      ).toEqual({ userId: opened.userId, sessionId: expect.any(String) });

      expect(
        await refreshSession(sql, kms, KEY_ARN, { refreshToken: opened.refreshToken, now }),
      ).toBeNull();
      expect(
        await refreshSession(sql, kms, KEY_ARN, { refreshToken: rotated.refreshToken, now }),
      ).toBeNull();
      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: rotated.accessToken, now }),
      ).toBeNull();

      const expired = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      expect(
        await refreshSession(sql, kms, KEY_ARN, {
          refreshToken: expired.refreshToken,
          now: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000 + 1),
        }),
      ).toBeNull();
    } finally {
      await clearIdentity(sql);
      await sql.end({ timeout: 1 });
    }
  });

  it("returns null and creates no row when a refresh token is past refresh_expires_at", async () => {
    const now = new Date("2026-10-11T00:00:00.000Z");
    const later = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000 + 1);
    const kms = createLocalKmsPort();
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      await clearIdentity(sql);
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "ada@example.com",
      });
      const opened = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const before = await sql<{ n: number }[]>`
        select count(*)::int as n from identity.sessions
      `;
      expect(
        await refreshSession(sql, kms, KEY_ARN, { refreshToken: opened.refreshToken, now: later }),
      ).toBeNull();
      const after = await sql<{ n: number }[]>`
        select count(*)::int as n from identity.sessions
      `;
      expect(after).toEqual(before);
    } finally {
      await clearIdentity(sql);
      await sql.end({ timeout: 1 });
    }
  });

  it("returns one session when one refresh token is presented twice in parallel", async () => {
    const now = new Date("2026-10-11T00:00:00.000Z");
    const kms = createLocalKmsPort();
    const runtime = loadRuntime();
    const url = identityUrl(runtime);
    const holder = postgres(url, { max: 1, prepare: true, onnotice: () => undefined });
    const sql = postgres(url, { max: 4, prepare: true, onnotice: () => undefined });
    const observer = createPlaintextDirectSql(runtime.productOnlyUrl);
    let pending: Promise<Awaited<ReturnType<typeof refreshSession>>[]> = Promise.resolve([]);
    try {
      await clearIdentity(sql);
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "ada@example.com",
      });
      const opened = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      let locked: () => void = () => undefined;
      const lockHeld = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const gate = holder.begin(async (tx) => {
        await tx`select id from identity.sessions for update`;
        locked();
        const started = Date.now();
        while (Date.now() - started < 5_000) {
          const waiting = await observer<{ n: number }[]>`
            select count(*)::int as n
            from pg_stat_activity
            where datname = current_database()
              and state = 'active'
              and wait_event_type = 'Lock'
              and (
                query like '%update identity.sessions%'
                or query like '%pg_advisory_xact_lock%'
              )
          `;
          if ((waiting[0]?.n ?? 0) >= 2) {
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        throw new Error("refreshes did not wait on the session");
      });
      await lockHeld;
      pending = Promise.all([
        refreshSession(sql, kms, KEY_ARN, { refreshToken: opened.refreshToken, now }),
        refreshSession(sql, kms, KEY_ARN, { refreshToken: opened.refreshToken, now }),
      ]);
      await gate;
      const results = await pending;
      expect(results.filter((result) => result !== null)).toHaveLength(1);
    } finally {
      await pending.catch(() => undefined);
      await clearIdentity(sql);
      await sql.end({ timeout: 1 });
      await holder.end({ timeout: 1 });
      await observer.end({ timeout: 1 });
    }
  }, 15_000);

  it("leaves no live row when reuse is detected during a rotation", async () => {
    const now = new Date("2026-10-11T00:00:00.000Z");
    const kms = createLocalKmsPort();
    const runtime = loadRuntime();
    const sql = postgres(identityUrl(runtime), {
      max: 4,
      prepare: true,
      onnotice: () => undefined,
    });
    const observer = createPlaintextDirectSql(runtime.productOnlyUrl);
    let rotation: Promise<Awaited<ReturnType<typeof refreshSession>>> = Promise.resolve(null);
    let reuse: Promise<Awaited<ReturnType<typeof refreshSession>>> = Promise.resolve(null);
    let release = (): void => undefined;
    try {
      await clearIdentity(sql);
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "ada@example.com",
      });
      const opened = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const rotated = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: opened.refreshToken,
        now,
      });
      if (rotated === null) {
        throw new Error("session was not rotated");
      }
      const families = await sql<{ refresh_family: string }[]>`
        select refresh_family from identity.sessions limit 1
      `;
      const family = families[0]?.refresh_family;
      if (family === undefined) {
        throw new Error("refresh family is missing");
      }
      const paused = pauseOnSessionInsert(sql);
      release = paused.release;
      rotation = refreshSession(paused.bound, kms, KEY_ARN, {
        refreshToken: rotated.refreshToken,
        now,
      });
      await paused.reached;
      reuse = refreshSession(paused.bound, kms, KEY_ARN, {
        refreshToken: opened.refreshToken,
        now,
      });
      const started = Date.now();
      let waiting = false;
      while (Date.now() - started < 5_000) {
        const rows = await observer<{ n: number }[]>`
          select count(*)::int as n
          from pg_stat_activity
          where datname = current_database()
            and state = 'active'
            and wait_event_type = 'Lock'
            and (
              query like '%identity.sessions%'
              or query like '%pg_advisory_xact_lock%'
            )
        `;
        if ((rows[0]?.n ?? 0) >= 1) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      if (!waiting) {
        throw new Error("reuse did not wait during rotation");
      }
      release();
      await rotation;
      await reuse;
      const live = await sql<{ n: number }[]>`
        select count(*)::int as n
        from identity.sessions
        where refresh_family = ${family}
          and revoked_at is null
      `;
      expect(Number(live[0]?.n)).toBe(0);
    } finally {
      release();
      await rotation.catch(() => undefined);
      await reuse.catch(() => undefined);
      await clearIdentity(sql);
      await sql.end({ timeout: 1 });
      await observer.end({ timeout: 1 });
    }
  }, 15_000);
});

describe("the sessions check constraint", () => {
  it("rejects invalid combinations of kind and absolute_expires_at, and unknown kinds", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    const kms = createLocalKmsPort();
    try {
      const email = `constraint-${newId()}@example.test`;
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, { email });
      const now = new Date("2026-10-22T00:00:00.000Z");
      const accessHash = crypto.getRandomValues(new Uint8Array(32));
      const refreshHash = crypto.getRandomValues(new Uint8Array(32));

      // 1. a tenant row is accepted with and without absolute_expires_at, and every other kind
      // keeps its rule
      const insert = (kind: string, absolute: Date | null) => {
        const support = kind === "support" ? newId() : null;
        const member = kind === "member" ? newId() : null;
        return sql`
          insert into identity.sessions (
            id, user_id, refresh_family, access_hash, refresh_hash,
            access_expires_at, refresh_expires_at, kind, absolute_expires_at,
            support_org_id, support_community_id, operator_family,
            member_org_id, member_community_id
          ) values (
            ${newId()}, ${userId}, ${newId()},
            ${crypto.getRandomValues(new Uint8Array(32))},
            ${crypto.getRandomValues(new Uint8Array(32))},
            ${now}, ${now}, ${kind}, ${absolute},
            ${support}, ${support}, ${support}, ${member}, ${member}
          )
        `;
      };
      const refused = { code: "23514", constraint_name: "sessions_absolute_expiry" };

      await expect(insert("tenant", now)).resolves.toBeDefined();
      await expect(insert("tenant", null)).resolves.toBeDefined();
      for (const kind of ["operator", "support"]) {
        await expect(insert(kind, now)).resolves.toBeDefined();
        await expect(insert(kind, null)).rejects.toMatchObject(refused);
      }
      for (const kind of ["member", "enrolment", "second_factor"]) {
        await expect(insert(kind, null)).resolves.toBeDefined();
        await expect(insert(kind, now)).rejects.toMatchObject(refused);
      }

      // 2. row with kind = 'admin' fails with 23514
      await expect(
        sql`
          insert into identity.sessions (
            id, user_id, refresh_family, access_hash, refresh_hash,
            access_expires_at, refresh_expires_at, kind, absolute_expires_at
          ) values (
            ${newId()}, ${userId}, ${newId()}, ${accessHash}, ${refreshHash},
            ${now}, ${now}, 'admin', null
          )
        `,
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await sql`delete from identity.sessions`;
      await sql.end({ timeout: 1 });
    }
  });
});

describe("session kinds and absolute expiry", () => {
  const kms = createLocalKmsPort();

  beforeAll(async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    try {
      await sql`delete from identity.identity_keys`;
      await sql`delete from identity.sessions`;
      await sql`delete from identity.users`;
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  afterAll(async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    try {
      await sql`delete from identity.identity_keys`;
      await sql`delete from identity.sessions`;
      await sql`delete from identity.users`;
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("readSession refuses operator and enrolment sessions by default", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin1-${newId()}@example.test`,
      });
      const absExp = new Date(now.getTime() + 60 * 60 * 1000);
      const opSession = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });
      const enSession = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "enrolment",
      });

      // Default readSession (no kinds option) refuses operator and enrolment
      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: opSession.accessToken, now }),
      ).toBeNull();
      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: enSession.accessToken, now }),
      ).toBeNull();

      // Specifying accepted kind succeeds
      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: opSession.accessToken,
          now,
          kinds: ["operator"],
        }),
      ).toEqual({ userId, sessionId: expect.any(String) });
      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: enSession.accessToken,
          now,
          kinds: ["enrolment"],
        }),
      ).toEqual({ userId, sessionId: expect.any(String) });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("refreshSession refuses other kinds by default", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin2-${newId()}@example.test`,
      });
      const absExp = new Date(now.getTime() + 60 * 60 * 1000);
      const opSession = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });
      const enSession = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "enrolment",
      });

      // Default refresh refuses operator
      const opRefused = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: opSession.refreshToken,
        now,
      });
      expect(opRefused).toBeNull();

      // Default refresh refuses enrolment
      const enRefused = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: enSession.refreshToken,
        now,
      });
      expect(enRefused).toBeNull();

      // The operator session's row and family are untouched:
      // It still refreshes with kinds: ["operator"]
      const refreshed = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: opSession.refreshToken,
        now,
        kinds: ["operator"],
      });
      expect(refreshed).not.toBeNull();
      expect(refreshed?.userId).toBe(userId);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("refreshSession refuses enrolment even when listed", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const later = new Date(now.getTime() + 60 * 1000);
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin2b-${newId()}@example.test`,
      });
      const tenantSession = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        factor: "otp_totp",
      });
      const enSession1 = await createSession(sql, kms, KEY_ARN, { userId, now, kind: "enrolment" });
      const enSession2 = await createSession(sql, kms, KEY_ARN, { userId, now, kind: "enrolment" });

      // Same-time tenant refresh succeeds
      const tenantRefreshed = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: tenantSession.refreshToken,
        now: later,
      });
      expect(tenantRefreshed).not.toBeNull();

      // Enrolment with ["enrolment"] is refused
      const enRefused1 = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: enSession1.refreshToken,
        now: later,
        kinds: ["enrolment"],
      });
      expect(enRefused1).toBeNull();

      // Enrolment with all three kinds is refused
      const enRefused2 = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: enSession2.refreshToken,
        now: later,
        kinds: ["tenant", "operator", "enrolment"],
      });
      expect(enRefused2).toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("operator refresh never passes the absolute expiry", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const absExp = new Date(now.getTime() + 50 * 60 * 1000); // 50 min
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin3a-${newId()}@example.test`,
      });
      const session = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });

      // Check DB row at creation (Pin 3a)
      const rows1 = await sql<{ refresh_expires_at: Date; absolute_expires_at: Date }[]>`
        select refresh_expires_at, absolute_expires_at
        from identity.sessions
        where user_id = ${userId}
      `;
      expect(rows1[0]?.refresh_expires_at).toEqual(absExp);

      // Refresh 1 (at now + 10 min)
      const ref1 = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: session.refreshToken,
        now: new Date(now.getTime() + 10 * 60 * 1000),
        kinds: ["operator"],
      });
      expect(ref1).not.toBeNull();

      // Refresh 2 (at now + 20 min)
      const ref2 = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: ref1!.refreshToken,
        now: new Date(now.getTime() + 20 * 60 * 1000),
        kinds: ["operator"],
      });
      expect(ref2).not.toBeNull();

      // Check successor refresh_expires_at <= absolute_expires_at
      const rows2 = await sql<{ refresh_expires_at: Date }[]>`
        select refresh_expires_at
        from identity.sessions
        where replaced_by is null and user_id = ${userId}
      `;
      expect(rows2[0]?.refresh_expires_at).toEqual(absExp);

      // Refresh 3 after absolute_expires_at (at now + 51 min) (Pin 3b)
      const ref3 = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: ref2!.refreshToken,
        now: new Date(now.getTime() + 51 * 60 * 1000),
        kinds: ["operator"],
      });
      expect(ref3).toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("operator access ends at the absolute expiry", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const absExp = new Date(now.getTime() + 5 * 60 * 1000); // 5 min from now
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin3c-${newId()}@example.test`,
      });
      const session = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });

      // Check DB row access_expires_at is absExp
      const rows = await sql<{ access_expires_at: Date }[]>`
        select access_expires_at from identity.sessions where user_id = ${userId}
      `;
      expect(rows[0]?.access_expires_at).toEqual(absExp);

      // Readable at now + 4 min
      const readable = await readSession(sql, kms, KEY_ARN, {
        accessToken: session.accessToken,
        now: new Date(now.getTime() + 4 * 60 * 1000),
        kinds: ["operator"],
      });
      expect(readable).toEqual({ userId, sessionId: expect.any(String) });

      // Unreadable 1 min after absolute expiry (at now + 6 min)
      const unreadable = await readSession(sql, kms, KEY_ARN, {
        accessToken: session.accessToken,
        now: new Date(now.getTime() + 6 * 60 * 1000),
        kinds: ["operator"],
      });
      expect(unreadable).toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("reports expiresIn from the stored access expiry for capped operator sessions", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const absExp = new Date(now.getTime() + 5 * 60 * 1000);
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `expires-in-${newId()}@example.test`,
      });

      const tenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        factor: "otp_totp",
      });
      expect(tenant.expiresIn).toBe(7200);

      const operator = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });
      expect(operator.expiresIn).toBeGreaterThan(0);
      expect(operator.expiresIn).toBeLessThanOrEqual(300);

      const rotated = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: operator.refreshToken,
        now,
        kinds: ["operator"],
      });
      expect(rotated).not.toBeNull();
      expect(rotated!.expiresIn).toBeGreaterThan(0);
      expect(rotated!.expiresIn).toBeLessThanOrEqual(300);

      const tenantRotated = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: tenant.refreshToken,
        now,
      });
      expect(tenantRotated).not.toBeNull();
      expect(tenantRotated!.expiresIn).toBe(7200);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("a tenant session created with no options reads, refreshes and carries kind = 'tenant' in the row", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `tenant-def-${newId()}@example.test`,
      });
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        factor: "otp_totp",
      });

      const rows = await sql<{ kind: string; absolute_expires_at: Date | null }[]>`
        select kind, absolute_expires_at from identity.sessions where user_id = ${userId}
      `;
      expect(rows[0]?.kind).toBe("tenant");
      expect(rows[0]?.absolute_expires_at).toEqual(new Date(now.getTime() + 12 * 60 * 60 * 1000));

      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: session.accessToken, now }),
      ).toEqual({ userId, sessionId: expect.any(String) });

      const rotated = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: session.refreshToken,
        now,
      });
      expect(rotated).not.toBeNull();

      const successorRows = await sql<{ kind: string; absolute_expires_at: Date | null }[]>`
        select kind, absolute_expires_at
        from identity.sessions
        where user_id = ${userId} and replaced_by is null
      `;
      expect(successorRows[0]?.kind).toBe("tenant");
      expect(successorRows[0]?.absolute_expires_at).toEqual(
        new Date(now.getTime() + 12 * 60 * 60 * 1000),
      );
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("readSessionWithKind returns the kind", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `rswk-${newId()}@example.test`,
      });
      const absExp = new Date(now.getTime() + 60 * 60 * 1000);
      const tenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const op = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });
      const en = await createSession(sql, kms, KEY_ARN, { userId, now, kind: "enrolment" });

      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: tenant.accessToken,
          now,
          kinds: ["tenant"],
        }),
      ).toEqual({ userId, kind: "tenant" });
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: op.accessToken,
          now,
          kinds: ["operator"],
        }),
      ).toEqual({ userId, kind: "operator" });
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: en.accessToken,
          now,
          kinds: ["enrolment"],
        }),
      ).toEqual({ userId, kind: "enrolment" });

      // Not matching kind returns null
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: op.accessToken,
          now,
          kinds: ["tenant"],
        }),
      ).toBeNull();

      // Empty kinds matches nothing
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: tenant.accessToken,
          now,
          kinds: [],
        }),
      ).toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("createSession throws for operator without absoluteExpiresAt and with one not after now", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `throw-${newId()}@example.test`,
      });

      // operator without absoluteExpiresAt
      await expect(
        createSession(sql, kms, KEY_ARN, { userId, now, kind: "operator" }),
      ).rejects.toBeInstanceOf(IdentityError);

      // operator with absoluteExpiresAt equal to now
      await expect(
        createSession(sql, kms, KEY_ARN, {
          userId,
          now,
          kind: "operator",
          absoluteExpiresAt: now,
        }),
      ).rejects.toBeInstanceOf(IdentityError);

      // operator with absoluteExpiresAt in past
      await expect(
        createSession(sql, kms, KEY_ARN, {
          userId,
          now,
          kind: "operator",
          absoluteExpiresAt: new Date(now.getTime() - 1000),
        }),
      ).rejects.toBeInstanceOf(IdentityError);

      // tenant with absoluteExpiresAt
      await expect(
        createSessionWithoutRecord(sql, kms, KEY_ARN, {
          userId,
          now,
          kind: "tenant",
          factor: "otp_totp",
          absoluteExpiresAt: new Date(now.getTime() + 1000),
        }),
      ).rejects.toBeInstanceOf(IdentityError);

      // enrolment with absoluteExpiresAt
      await expect(
        createSession(sql, kms, KEY_ARN, {
          userId,
          now,
          kind: "enrolment",
          absoluteExpiresAt: new Date(now.getTime() + 1000),
        }),
      ).rejects.toBeInstanceOf(IdentityError);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("stores an enrolment session created through createSession", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `en-stored-${newId()}@example.test`,
      });
      await createSession(sql, kms, KEY_ARN, { userId, now, kind: "enrolment" });

      const rows = await sql<
        {
          kind: string;
          absolute_expires_at: Date | null;
          access_expires_at: Date;
          refresh_expires_at: Date;
        }[]
      >`
        select kind, absolute_expires_at, access_expires_at, refresh_expires_at
        from identity.sessions
        where user_id = ${userId}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.kind).toBe("enrolment");
      expect(rows[0]?.absolute_expires_at).toBeNull();
      expect(rows[0]?.refresh_expires_at).toEqual(rows[0]?.access_expires_at);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("stores an operator session with a future absoluteExpiresAt created through createSession", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const absExp = new Date(now.getTime() + 2 * 60 * 60 * 1000);
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `op-stored-${newId()}@example.test`,
      });
      await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });

      const rows = await sql<{ kind: string; absolute_expires_at: Date }[]>`
        select kind, absolute_expires_at
        from identity.sessions
        where user_id = ${userId}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.kind).toBe("operator");
      expect(rows[0]?.absolute_expires_at).toEqual(absExp);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("presenting a rotated operator refresh token with default kinds does not revoke the family", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin2-locate-${newId()}@example.test`,
      });
      const absExp = new Date(now.getTime() + 60 * 60 * 1000);
      const original = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });

      // Refresh with kinds: ["operator"] to get a successor (original token is now rotated)
      const rotated = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: original.refreshToken,
        now: new Date(now.getTime() + 10 * 1000),
        kinds: ["operator"],
      });
      expect(rotated).not.toBeNull();
      if (rotated === null) {
        throw new Error("successor session was not created");
      }

      // Present the ORIGINAL token to refreshSession with default kinds: expect null
      const defaultRefresh = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: original.refreshToken,
        now: new Date(now.getTime() + 20 * 1000),
      });
      expect(defaultRefresh).toBeNull();

      // The successor's row and family are not revoked
      const successorRows = await sql<{ refresh_family: string; revoked_at: Date | null }[]>`
        select refresh_family, revoked_at
        from identity.sessions
        where user_id = ${userId} and replaced_by is null
      `;
      expect(successorRows).toHaveLength(1);
      expect(successorRows[0]?.revoked_at).toBeNull();

      const liveFamilyRows = await sql<{ n: number }[]>`
        select count(*)::int as n
        from identity.sessions
        where refresh_family = ${successorRows[0]!.refresh_family} and revoked_at is null
      `;
      expect(Number(liveFamilyRows[0]?.n)).toBe(1);

      // And the successor still refreshes with kinds: ["operator"]
      const refreshedSuccessor = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: rotated.refreshToken,
        now: new Date(now.getTime() + 30 * 1000),
        kinds: ["operator"],
      });
      expect(refreshedSuccessor).not.toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("operator access token ends at absolute expiry on refresh", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const absoluteExpiresAt = new Date(now.getTime() + 60 * 60 * 1000);
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin3c-ref-${newId()}@example.test`,
      });
      const session = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt,
      });

      // Refresh at absolute - 5 min with kinds: ["operator"]
      const refreshNow = new Date(absoluteExpiresAt.getTime() - 5 * 60 * 1000);
      const refreshed = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: session.refreshToken,
        now: refreshNow,
        kinds: ["operator"],
      });
      expect(refreshed).not.toBeNull();
      if (refreshed === null) {
        throw new Error("refreshSession returned null");
      }

      // Successor's access_expires_at equals absoluteExpiresAt
      const successorRows = await sql<{ access_expires_at: Date }[]>`
        select access_expires_at
        from identity.sessions
        where user_id = ${userId} and replaced_by is null
      `;
      expect(successorRows).toHaveLength(1);
      expect(successorRows[0]?.access_expires_at).toEqual(absoluteExpiresAt);

      // readSessionWithKind (kinds: ["operator"]) succeeds 1 minute before absolute
      const beforeAbs = new Date(absoluteExpiresAt.getTime() - 60 * 1000);
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: refreshed.accessToken,
          now: beforeAbs,
          kinds: ["operator"],
        }),
      ).toEqual({ userId, kind: "operator" });

      // readSessionWithKind (kinds: ["operator"]) returns null 1 minute after absolute
      const afterAbs = new Date(absoluteExpiresAt.getTime() + 60 * 1000);
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: refreshed.accessToken,
          now: afterAbs,
          kinds: ["operator"],
        }),
      ).toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("a refusing refresh check leaves the session unclaimed", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin-t3b-${newId()}@example.test`,
      });
      const absoluteExpiresAt = new Date(now.getTime() + 8 * 60 * 60 * 1000);
      const opSession = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt,
      });

      // 1. Operator session: check receives userId and absoluteExpiresAt as a Date
      let checkCalled = false;
      let checkReceived: { userId: string; absoluteExpiresAt: Date | null } | undefined;
      const refusingCheck: RefreshCheck = async (_tx, row) => {
        checkCalled = true;
        checkReceived = row;
        return false;
      };

      const refused = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: opSession.refreshToken,
        now: new Date(now.getTime() + 60 * 1000),
        kinds: ["operator"],
        check: refusingCheck,
      });

      expect(checkCalled).toBe(true);
      expect(checkReceived).toBeDefined();
      expect(checkReceived?.userId).toBe(userId);
      expect(checkReceived?.absoluteExpiresAt).toEqual(absoluteExpiresAt);
      expect(refused).toBeNull();

      // Row remains unclaimed: replaced_by is null, revoked_at is null
      const unclaimedRows = await sql<{ replaced_by: string | null; revoked_at: Date | null }[]>`
        select replaced_by, revoked_at
        from identity.sessions
        where user_id = ${userId} and kind = 'operator'
      `;
      expect(unclaimedRows).toHaveLength(1);
      expect(unclaimedRows[0]?.replaced_by).toBeNull();
      expect(unclaimedRows[0]?.revoked_at).toBeNull();

      // No successor row was created
      const totalRows = await sql<{ count: string | number }[]>`
        select count(*)::int as count from identity.sessions where user_id = ${userId}
      `;
      expect(Number(totalRows[0]?.count)).toBe(1);

      // The same refresh token refreshes successfully with no check
      const refreshedNoCheck = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: opSession.refreshToken,
        now: new Date(now.getTime() + 120 * 1000),
        kinds: ["operator"],
      });
      expect(refreshedNoCheck).not.toBeNull();
      expect(refreshedNoCheck?.userId).toBe(userId);

      // 2. Tenant session: check receives null absoluteExpiresAt
      const tenantSession = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });

      let tenantCheckReceived: { userId: string; absoluteExpiresAt: Date | null } | undefined;
      const tenantRefusingCheck: RefreshCheck = async (_tx, row) => {
        tenantCheckReceived = row;
        return false;
      };

      const tenantRefused = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: tenantSession.refreshToken,
        now: new Date(now.getTime() + 60 * 1000),
        kinds: ["tenant"],
        check: tenantRefusingCheck,
      });

      expect(tenantRefused).toBeNull();
      expect(tenantCheckReceived?.userId).toBe(userId);
      expect(tenantCheckReceived?.absoluteExpiresAt).toEqual(
        new Date(now.getTime() + 12 * 60 * 60 * 1000),
      );

      // 3. A check returning true behaves exactly like no check
      let trueCheckCalled = false;
      const acceptingCheck: RefreshCheck = async () => {
        trueCheckCalled = true;
        return true;
      };
      const refreshedWithTrue = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: tenantSession.refreshToken,
        now: new Date(now.getTime() + 120 * 1000),
        kinds: ["tenant"],
        check: acceptingCheck,
      });
      expect(trueCheckCalled).toBe(true);
      expect(refreshedWithTrue).not.toBeNull();
      expect(refreshedWithTrue?.userId).toBe(userId);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("createSessionInTransaction produces equal rows to createSession and reads with readSessionWithKind", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin-t3-tx-${newId()}@example.test`,
      });
      const { bidx } = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);

      // 1. Tenant session
      const normalTenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const normalTenantHash = await sessionAccessHash(sql, kms, KEY_ARN, normalTenant.accessToken);
      const [normalTenantRow] = await sql<
        {
          kind: string;
          access_expires_at: Date;
          refresh_expires_at: Date;
          absolute_expires_at: Date | null;
        }[]
      >`
        select kind, access_expires_at, refresh_expires_at, absolute_expires_at
        from identity.sessions where access_hash = ${normalTenantHash}
      `;

      const txTenant = await sql.begin((tx) =>
        createSessionInTransaction(tx, bidx, {
          userId,
          now,
          kind: "tenant",
          factor: "otp_totp",
        }),
      );
      const txTenantHash = await sessionAccessHash(sql, kms, KEY_ARN, txTenant.accessToken);
      const [txTenantRow] = await sql<
        {
          kind: string;
          access_expires_at: Date;
          refresh_expires_at: Date;
          absolute_expires_at: Date | null;
        }[]
      >`
        select kind, access_expires_at, refresh_expires_at, absolute_expires_at
        from identity.sessions where access_hash = ${txTenantHash}
      `;
      expect(txTenantRow?.kind).toBe("tenant");
      expect(txTenantRow?.kind).toBe(normalTenantRow?.kind);
      expect(txTenantRow?.access_expires_at).toEqual(normalTenantRow?.access_expires_at);
      expect(txTenantRow?.refresh_expires_at).toEqual(normalTenantRow?.refresh_expires_at);
      expect(txTenantRow?.absolute_expires_at).toEqual(
        new Date(now.getTime() + 12 * 60 * 60 * 1000),
      );
      expect(txTenantRow?.absolute_expires_at).toEqual(normalTenantRow?.absolute_expires_at);
      expect(txTenant.expiresIn).toBe(normalTenant.expiresIn);

      const readTenant = await readSessionWithKind(sql, kms, KEY_ARN, {
        accessToken: txTenant.accessToken,
        now,
        kinds: ["tenant"],
      });
      expect(readTenant).toEqual({ userId, kind: "tenant" });

      // 2. Enrolment session
      const normalEnrolment = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "enrolment",
      });
      const normalEnrolHash = await sessionAccessHash(
        sql,
        kms,
        KEY_ARN,
        normalEnrolment.accessToken,
      );
      const [normalEnrolRow] = await sql<
        {
          kind: string;
          access_expires_at: Date;
          refresh_expires_at: Date;
          absolute_expires_at: Date | null;
        }[]
      >`
        select kind, access_expires_at, refresh_expires_at, absolute_expires_at
        from identity.sessions where access_hash = ${normalEnrolHash}
      `;

      const txEnrolment = await sql.begin((tx) =>
        createSessionInTransaction(tx, bidx, {
          userId,
          now,
          kind: "enrolment",
        }),
      );
      const txEnrolHash = await sessionAccessHash(sql, kms, KEY_ARN, txEnrolment.accessToken);
      const [txEnrolRow] = await sql<
        {
          kind: string;
          access_expires_at: Date;
          refresh_expires_at: Date;
          absolute_expires_at: Date | null;
        }[]
      >`
        select kind, access_expires_at, refresh_expires_at, absolute_expires_at
        from identity.sessions where access_hash = ${txEnrolHash}
      `;
      expect(txEnrolRow?.kind).toBe("enrolment");
      expect(txEnrolRow?.kind).toBe(normalEnrolRow?.kind);
      expect(txEnrolRow?.access_expires_at).toEqual(normalEnrolRow?.access_expires_at);
      expect(txEnrolRow?.refresh_expires_at).toEqual(normalEnrolRow?.refresh_expires_at);
      expect(txEnrolRow?.absolute_expires_at).toBeNull();
      expect(txEnrolRow?.absolute_expires_at).toEqual(normalEnrolRow?.absolute_expires_at);
      expect(txEnrolment.expiresIn).toBe(normalEnrolment.expiresIn);

      const readEnrolment = await readSessionWithKind(sql, kms, KEY_ARN, {
        accessToken: txEnrolment.accessToken,
        now,
        kinds: ["enrolment"],
      });
      expect(readEnrolment).toEqual({ userId, kind: "enrolment" });

      // 3. Operator session
      const absoluteExpiresAt = new Date(now.getTime() + 8 * 60 * 60 * 1000);
      const normalOperator = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt,
      });
      const normalOpHash = await sessionAccessHash(sql, kms, KEY_ARN, normalOperator.accessToken);
      const [normalOpRow] = await sql<
        {
          kind: string;
          access_expires_at: Date;
          refresh_expires_at: Date;
          absolute_expires_at: Date | null;
        }[]
      >`
        select kind, access_expires_at, refresh_expires_at, absolute_expires_at
        from identity.sessions where access_hash = ${normalOpHash}
      `;

      const txOperator = await sql.begin((tx) =>
        createSessionInTransaction(tx, bidx, {
          userId,
          now,
          kind: "operator",
          absoluteExpiresAt,
        }),
      );
      const txOpHash = await sessionAccessHash(sql, kms, KEY_ARN, txOperator.accessToken);
      const [txOpRow] = await sql<
        {
          kind: string;
          access_expires_at: Date;
          refresh_expires_at: Date;
          absolute_expires_at: Date | null;
        }[]
      >`
        select kind, access_expires_at, refresh_expires_at, absolute_expires_at
        from identity.sessions where access_hash = ${txOpHash}
      `;
      expect(txOpRow?.kind).toBe("operator");
      expect(txOpRow?.kind).toBe(normalOpRow?.kind);
      expect(txOpRow?.access_expires_at).toEqual(normalOpRow?.access_expires_at);
      expect(txOpRow?.refresh_expires_at).toEqual(normalOpRow?.refresh_expires_at);
      expect(txOpRow?.absolute_expires_at).toEqual(absoluteExpiresAt);
      expect(txOpRow?.absolute_expires_at).toEqual(normalOpRow?.absolute_expires_at);
      expect(txOperator.expiresIn).toBe(normalOperator.expiresIn);

      const readOperator = await readSessionWithKind(sql, kms, KEY_ARN, {
        accessToken: txOperator.accessToken,
        now,
        kinds: ["operator"],
      });
      expect(readOperator).toEqual({ userId, kind: "operator" });

      // throws for operator without absoluteExpiresAt
      await expect(
        sql.begin((tx) =>
          createSessionInTransaction(tx, bidx, {
            userId,
            now,
            kind: "operator",
          }),
        ),
      ).rejects.toBeInstanceOf(IdentityError);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("sessionAccessHash returns null for malformed tokens and stored access hash for valid tokens", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin-t3-hash-${newId()}@example.test`,
      });
      // Malformed tokens
      expect(await sessionAccessHash(sql, kms, KEY_ARN, "")).toBeNull();
      expect(await sessionAccessHash(sql, kms, KEY_ARN, "short")).toBeNull();
      expect(await sessionAccessHash(sql, kms, KEY_ARN, "not!base64url===")).toBeNull();

      // Valid token for created session
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const computedHash = await sessionAccessHash(sql, kms, KEY_ARN, session.accessToken);
      expect(computedHash).not.toBeNull();
      expect(computedHash).toBeInstanceOf(Uint8Array);

      const rows = await sql<{ access_hash: Uint8Array }[]>`
        select access_hash from identity.sessions where user_id = ${userId}
      `;
      expect(rows).toHaveLength(1);
      expect(computedHash).toEqual(new Uint8Array(rows[0]!.access_hash));
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("pin 1: endSession revokes the whole refresh family even when called with an earlier, rotated-out access token", async () => {
    const now = new Date("2026-11-03T10:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin1-${newId()}@example.test`,
      });
      const s1 = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });

      const s2 = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: s1.refreshToken,
        now: new Date(now.getTime() + 10_000),
      });
      expect(s2).not.toBeNull();

      const s3 = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: s2!.refreshToken,
        now: new Date(now.getTime() + 20_000),
      });
      expect(s3).not.toBeNull();

      const famRows = await sql<{ refresh_family: string }[]>`
        select refresh_family from identity.sessions where user_id = ${userId} limit 1
      `;
      const family = famRows[0]!.refresh_family;

      await endSession(sql, kms, KEY_ARN, {
        accessToken: s1.accessToken,
        now: new Date(now.getTime() + 30_000),
      });

      const refreshed = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: s3!.refreshToken,
        now: new Date(now.getTime() + 40_000),
      });
      expect(refreshed).toBeNull();

      const rows = await sql<{ id: string; revoked_at: Date | null }[]>`
        select id, revoked_at from identity.sessions where refresh_family = ${family}
      `;
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.revoked_at).not.toBeNull();
      }
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("pin 2: an expired access token still ends its family", async () => {
    const now = new Date("2026-11-03T10:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin2-${newId()}@example.test`,
      });
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });

      // Pass now > access_expires_at (20 mins past creation; expiry is 15 mins)
      const expiredNow = new Date(now.getTime() + 20 * 60 * 1000);
      await endSession(sql, kms, KEY_ARN, {
        accessToken: session.accessToken,
        now: expiredNow,
      });

      // Refreshing within refresh window (30 days) returns null
      const refreshed = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: session.refreshToken,
        now: new Date(now.getTime() + 25 * 60 * 1000),
      });
      expect(refreshed).toBeNull();

      const rows = await sql<{ revoked_at: Date | null }[]>`
        select revoked_at from identity.sessions where user_id = ${userId}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.revoked_at).not.toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("pin 3: an operator session's access token passed to endSession leaves the operator family untouched", async () => {
    const now = new Date("2026-11-03T10:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin3-${newId()}@example.test`,
      });
      const absoluteExpiresAt = new Date(now.getTime() + 8 * 60 * 60 * 1000);
      const opSession = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt,
      });

      await endSession(sql, kms, KEY_ARN, {
        accessToken: opSession.accessToken,
        now: new Date(now.getTime() + 60_000),
      });

      const rows = await sql<{ revoked_at: Date | null }[]>`
        select revoked_at from identity.sessions where user_id = ${userId} and kind = 'operator'
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.revoked_at).toBeNull();

      const refreshed = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: opSession.refreshToken,
        now: new Date(now.getTime() + 120_000),
        kinds: ["operator"],
      });
      expect(refreshed).not.toBeNull();
      expect(refreshed!.userId).toBe(userId);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("pin 4: two families for one user; ending one leaves the other refreshable", async () => {
    const now = new Date("2026-11-03T10:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin4-${newId()}@example.test`,
      });
      const sessionA = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const sessionB = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });

      await endSession(sql, kms, KEY_ARN, {
        accessToken: sessionA.accessToken,
        now: new Date(now.getTime() + 60_000),
      });

      const refreshedB = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: sessionB.refreshToken,
        now: new Date(now.getTime() + 120_000),
      });
      expect(refreshedB).not.toBeNull();
      expect(refreshedB?.userId).toBe(userId);

      const refreshedA = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: sessionA.refreshToken,
        now: new Date(now.getTime() + 120_000),
      });
      expect(refreshedA).toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("pin 5: endSession waits on the family advisory lock before revoking", async () => {
    const now = new Date("2026-11-03T10:00:00.000Z");
    const runtime = loadRuntime();
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    const secondSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const observer = createPlaintextDirectSql(runtime.productOnlyUrl);

    let releaseSecondTx: () => void = () => undefined;
    const secondTxHeld = new Promise<void>((resolve) => {
      releaseSecondTx = resolve;
    });
    let lockAcquiredNotify: () => void = () => undefined;
    const lockAcquired = new Promise<void>((resolve) => {
      lockAcquiredNotify = resolve;
    });
    let secondPid = 0;
    let settled = false;
    let endPromise: Promise<void> | undefined;
    let secondTxPromise: Promise<void> | undefined;

    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin5-${newId()}@example.test`,
      });
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });

      const famRows = await sql<{ refresh_family: string }[]>`
        select refresh_family from identity.sessions where user_id = ${userId} limit 1
      `;
      const family = famRows[0]!.refresh_family;

      // 1. On second connection, open a transaction and take advisory lock
      secondTxPromise = secondSql.begin(async (tx) => {
        const pidRows = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        secondPid = pidRows[0]!.pid;
        await tx`select pg_advisory_xact_lock(hashtextextended('family:' || ${family}::text, 0))`;
        lockAcquiredNotify();
        await secondTxHeld;
      });

      await lockAcquired;

      // 2. Start endSession without awaiting it
      endPromise = endSession(sql, kms, KEY_ARN, {
        accessToken: session.accessToken,
        now: new Date(now.getTime() + 60_000),
      }).then(() => {
        settled = true;
      });

      // 3. Poll pg_locks until a backend that is not secondPid shows granted = false for locktype = 'advisory'
      const pollStart = Date.now();
      let waiterFound = false;
      while (Date.now() - pollStart < 5000) {
        if (settled) break;
        const waitingRows = await observer<{ pid: number }[]>`
          select pid
          from pg_locks
          where locktype = 'advisory'
            and not granted
            and pid <> ${secondPid}
        `;
        if (waitingRows.length > 0) {
          waiterFound = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiterFound).toBe(true);

      // 4. Assert endSession has not settled
      expect(settled).toBe(false);

      // 5. Release second connection, await endSession, assert every row is revoked
      releaseSecondTx();
      await secondTxPromise;
      await endPromise;
      expect(settled).toBe(true);

      const rows = await sql<{ revoked_at: Date | null }[]>`
        select revoked_at from identity.sessions where refresh_family = ${family}
      `;
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.revoked_at).not.toBeNull();
      }
    } finally {
      releaseSecondTx();
      await endPromise?.catch(() => undefined);
      await secondTxPromise?.catch(() => undefined);
      await secondSql.end({ timeout: 1 });
      await observer.end({ timeout: 1 });
      await sql.end({ timeout: 1 });
    }
  });

  it("pin 5a: an enrolment session's access token passed to endSession leaves the enrolment family untouched", async () => {
    const now = new Date("2026-11-03T10:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin5a-${newId()}@example.test`,
      });
      const enrolSession = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "enrolment",
      });

      await endSession(sql, kms, KEY_ARN, {
        accessToken: enrolSession.accessToken,
        now: new Date(now.getTime() + 60_000),
      });

      const rows = await sql<{ revoked_at: Date | null }[]>`
        select revoked_at from identity.sessions where user_id = ${userId} and kind = 'enrolment'
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.revoked_at).toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("endSession resolves without error and changes no row when passed an unknown token", async () => {
    const now = new Date("2026-11-03T10:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `unknown-token-${newId()}@example.test`,
      });
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });

      const randomBytes = new Uint8Array(32);
      crypto.getRandomValues(randomBytes);
      const unknownToken = Buffer.from(randomBytes).toString("base64url");

      await expect(
        endSession(sql, kms, KEY_ARN, {
          accessToken: unknownToken,
          now: new Date(now.getTime() + 60_000),
        }),
      ).resolves.toBeUndefined();

      const rows = await sql<{ revoked_at: Date | null }[]>`
        select revoked_at from identity.sessions where user_id = ${userId}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.revoked_at).toBeNull();

      const refreshed = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: session.refreshToken,
        now: new Date(now.getTime() + 120_000),
      });
      expect(refreshed).not.toBeNull();
      expect(refreshed!.userId).toBe(userId);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });
});

describe("second_factor sessions and the 2fa lock", () => {
  const kms = createLocalKmsPort();

  afterAll(async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    try {
      await sql`delete from identity.identity_keys`;
      await sql`delete from identity.sessions`;
      await sql`delete from identity.users`;
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  // Pin 17
  it("refuses to refresh a second_factor session", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const later = new Date(now.getTime() + 60 * 1000);
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `sf-ref-${newId()}@example.test`,
      });
      const tenantSession = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        factor: "otp_totp",
      });
      const sfSession1 = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      const sfSession2 = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });

      const tenantRefreshed = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: tenantSession.refreshToken,
        now: later,
      });
      expect(tenantRefreshed).not.toBeNull();

      expect(
        await refreshSession(sql, kms, KEY_ARN, {
          refreshToken: sfSession1.refreshToken,
          now: later,
        }),
      ).toBeNull();

      expect(
        await refreshSession(sql, kms, KEY_ARN, {
          refreshToken: sfSession1.refreshToken,
          now: later,
          kinds: ["second_factor"],
        }),
      ).toBeNull();

      expect(
        await refreshSession(sql, kms, KEY_ARN, {
          refreshToken: sfSession2.refreshToken,
          now: later,
          kinds: ["tenant", "operator", "second_factor"],
        }),
      ).toBeNull();

      const sfRows = await sql<{ replaced_by: string | null; revoked_at: Date | null }[]>`
        select replaced_by, revoked_at
        from identity.sessions
        where user_id = ${userId} and kind = 'second_factor'
      `;
      expect(sfRows).toHaveLength(2);
      for (const row of sfRows) {
        expect(row.replaced_by).toBeNull();
        expect(row.revoked_at).toBeNull();
      }
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  // Pin 18
  it("gives a second_factor session no refresh lifetime", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const expectedExpiry = new Date(now.getTime() + 15 * 60 * 1000);
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `sf-life-${newId()}@example.test`,
      });
      const { bidx } = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);

      const session = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      expect(session.expiresIn).toBe(900);

      const txSession = await sql.begin((tx) =>
        createSessionInTransaction(tx, bidx, {
          userId,
          now,
          kind: "second_factor",
        }),
      );
      expect(txSession.expiresIn).toBe(900);

      const rows = await sql<
        {
          kind: string;
          absolute_expires_at: Date | null;
          access_expires_at: Date;
          refresh_expires_at: Date;
        }[]
      >`
        select kind, absolute_expires_at, access_expires_at, refresh_expires_at
        from identity.sessions
        where user_id = ${userId}
      `;
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.kind).toBe("second_factor");
        expect(row.absolute_expires_at).toBeNull();
        expect(row.access_expires_at).toEqual(expectedExpiry);
        expect(row.refresh_expires_at).toEqual(row.access_expires_at);
      }

      await expect(
        createSession(sql, kms, KEY_ARN, {
          userId,
          now,
          kind: "second_factor",
          absoluteExpiresAt: new Date(now.getTime() + 60_000),
        }),
      ).rejects.toMatchObject({ code: "invalid_ceremony" });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  // Pin 19
  it("carries the factor to the refresh successor", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `factor-carry-${newId()}@example.test`,
      });
      const { bidx } = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);

      const s1 = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const s1Hash = await sessionAccessHash(sql, kms, KEY_ARN, s1.accessToken);
      const [s1Row] = await sql<{ factor: string | null }[]>`
        select factor from identity.sessions where access_hash = ${s1Hash}
      `;
      expect(s1Row?.factor).toBe("otp_totp");

      const s2 = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: s1.refreshToken,
        now: new Date(now.getTime() + 10_000),
      });
      expect(s2).not.toBeNull();
      const s2Hash = await sessionAccessHash(sql, kms, KEY_ARN, s2!.accessToken);
      const [s2Row] = await sql<{ factor: string | null }[]>`
        select factor from identity.sessions where access_hash = ${s2Hash}
      `;
      expect(s2Row?.factor).toBe("otp_totp");

      const s3 = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: s2!.refreshToken,
        now: new Date(now.getTime() + 20_000),
      });
      expect(s3).not.toBeNull();
      const s3Hash = await sessionAccessHash(sql, kms, KEY_ARN, s3!.accessToken);
      const [s3Row] = await sql<{ factor: string | null }[]>`
        select factor from identity.sessions where access_hash = ${s3Hash}
      `;
      expect(s3Row?.factor).toBe("otp_totp");

      const txS1 = await sql.begin((tx) =>
        createSessionInTransaction(tx, bidx, {
          userId,
          now,
          kind: "tenant",
          factor: "passkey_uv",
        }),
      );
      const txS2 = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: txS1.refreshToken,
        now: new Date(now.getTime() + 30_000),
      });
      expect(txS2).not.toBeNull();
      const txS2Hash = await sessionAccessHash(sql, kms, KEY_ARN, txS2!.accessToken);
      const [txS2Row] = await sql<{ factor: string | null }[]>`
        select factor from identity.sessions where access_hash = ${txS2Hash}
      `;
      expect(txS2Row?.factor).toBe("passkey_uv");
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  // Pin 20
  it("carries recovery_until and second_factor_attempts on refresh, not fresh_factor_at", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const freshAt = new Date(now.getTime() - 10_000);
    const recoveryUntil = new Date(now.getTime() + 10 * 60 * 1000);
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `no-carry-${newId()}@example.test`,
      });
      const { bidx } = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);

      const freshSession = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
        freshFactorAt: freshAt,
      });
      const freshHash = await sessionAccessHash(sql, kms, KEY_ARN, freshSession.accessToken);
      const [freshRow] = await sql<{ fresh_factor_at: Date | null; recovery_until: Date | null }[]>`
        select fresh_factor_at, recovery_until
        from identity.sessions
        where access_hash = ${freshHash}
      `;
      expect(freshRow?.fresh_factor_at).toEqual(freshAt);
      expect(freshRow?.recovery_until).toBeNull();

      const freshRotated = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: freshSession.refreshToken,
        now: new Date(now.getTime() + 30_000),
      });
      expect(freshRotated).not.toBeNull();
      const freshRotatedHash = await sessionAccessHash(
        sql,
        kms,
        KEY_ARN,
        freshRotated!.accessToken,
      );
      const [freshRotatedRow] = await sql<
        { factor: string | null; fresh_factor_at: Date | null; recovery_until: Date | null }[]
      >`
        select factor, fresh_factor_at, recovery_until
        from identity.sessions
        where access_hash = ${freshRotatedHash}
      `;
      expect(freshRotatedRow?.factor).toBe("otp_totp");
      expect(freshRotatedRow?.fresh_factor_at).toBeNull();
      expect(freshRotatedRow?.recovery_until).toBeNull();

      const recoverySession = await sql.begin((tx) =>
        createSessionInTransaction(tx, bidx, {
          userId,
          now,
          kind: "tenant",
          factor: "otp_totp",
          recoveryUntil,
        }),
      );
      const recHash = await sessionAccessHash(sql, kms, KEY_ARN, recoverySession.accessToken);
      await sql`
        update identity.sessions
        set second_factor_attempts = 2
        where access_hash = ${recHash}
      `;
      const [recRow] = await sql<
        {
          fresh_factor_at: Date | null;
          recovery_until: Date | null;
          second_factor_attempts: number;
        }[]
      >`
        select fresh_factor_at, recovery_until, second_factor_attempts
        from identity.sessions
        where access_hash = ${recHash}
      `;
      expect(recRow?.fresh_factor_at).toBeNull();
      expect(recRow?.recovery_until).toEqual(recoveryUntil);
      expect(recRow?.second_factor_attempts).toBe(2);

      const recRotated = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: recoverySession.refreshToken,
        now: new Date(now.getTime() + 40_000),
      });
      expect(recRotated).not.toBeNull();
      const recRotatedHash = await sessionAccessHash(sql, kms, KEY_ARN, recRotated!.accessToken);
      const [recRotatedRow] = await sql<
        {
          factor: string | null;
          fresh_factor_at: Date | null;
          recovery_until: Date | null;
          second_factor_attempts: number;
        }[]
      >`
        select factor, fresh_factor_at, recovery_until, second_factor_attempts
        from identity.sessions
        where access_hash = ${recRotatedHash}
      `;
      expect(recRotatedRow?.factor).toBe("otp_totp");
      expect(recRotatedRow?.fresh_factor_at).toBeNull();
      expect(recRotatedRow?.recovery_until).toEqual(recoveryUntil);
      expect(recRotatedRow?.second_factor_attempts).toBe(2);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  // Pin 21
  it("sign-out ends a second_factor session", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const endNow = new Date(now.getTime() + 60_000);
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `sf-end-${newId()}@example.test`,
      });
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });

      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          now,
          kinds: ["second_factor"],
        }),
      ).toEqual({ userId, kind: "second_factor" });

      await endSession(sql, kms, KEY_ARN, {
        accessToken: sf.accessToken,
        now: endNow,
      });

      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          now: endNow,
          kinds: ["second_factor"],
        }),
      ).toBeNull();

      const rows = await sql<{ revoked_at: Date | null }[]>`
        select revoked_at from identity.sessions where user_id = ${userId}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.revoked_at).toEqual(endNow);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  // Pin 22
  it("endOtherSessions leaves operator, enrolment and the current session", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const priorRevoke = new Date(now.getTime() + 10_000);
    const later = new Date(now.getTime() + 60_000);
    const absExp = new Date(now.getTime() + 60 * 60 * 1000);
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `eos-${newId()}@example.test`,
      });
      const { userId: otherUserId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `eos-other-${newId()}@example.test`,
      });

      const currentTenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const otherTenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "passkey_uv",
      });
      const otherSf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      const opSession = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });
      const enrolSession = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "enrolment",
      });
      const alreadyEnded = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      await endSession(sql, kms, KEY_ARN, {
        accessToken: alreadyEnded.accessToken,
        now: priorRevoke,
      });
      const unrelatedTenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId: otherUserId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });

      const currentHash = await sessionAccessHash(sql, kms, KEY_ARN, currentTenant.accessToken);
      const [currentRow] = await sql<{ id: string }[]>`
        select id from identity.sessions where access_hash = ${currentHash}
      `;
      const keepSessionId = currentRow!.id;

      await sql.begin((tx) => endOtherSessions(tx, userId, keepSessionId));

      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: currentTenant.accessToken,
          now: later,
        }),
      ).toEqual({ userId, sessionId: keepSessionId });
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: opSession.accessToken,
          now: later,
          kinds: ["operator"],
        }),
      ).toEqual({ userId, kind: "operator" });
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: enrolSession.accessToken,
          now: later,
          kinds: ["enrolment"],
        }),
      ).toEqual({ userId, kind: "enrolment" });
      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: unrelatedTenant.accessToken,
          now: later,
        }),
      ).toEqual({ userId: otherUserId, sessionId: expect.any(String) });

      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: otherTenant.accessToken, now: later }),
      ).toBeNull();
      expect(
        await refreshSession(sql, kms, KEY_ARN, {
          refreshToken: otherTenant.refreshToken,
          now: later,
        }),
      ).toBeNull();
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: otherSf.accessToken,
          now: later,
          kinds: ["second_factor"],
        }),
      ).toBeNull();

      const alreadyHash = await sessionAccessHash(sql, kms, KEY_ARN, alreadyEnded.accessToken);
      const [alreadyRow] = await sql<{ revoked_at: Date | null }[]>`
        select revoked_at from identity.sessions where access_hash = ${alreadyHash}
      `;
      expect(alreadyRow?.revoked_at).toEqual(priorRevoke);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  // Pin 23
  it("readSession refuses a second_factor session by default", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `rs-sf-${newId()}@example.test`,
      });
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });

      expect(await readSession(sql, kms, KEY_ARN, { accessToken: sf.accessToken, now })).toBeNull();

      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          now,
          kinds: ["second_factor"],
        }),
      ).toEqual({ userId, sessionId: expect.any(String) });

      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          now,
          kinds: ["second_factor"],
        }),
      ).toEqual({ userId, kind: "second_factor" });

      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          now,
          kinds: ["tenant"],
        }),
      ).toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  // Pin 24
  it("a tenant refresh waits for the second factor lock", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const runtime = loadRuntime();
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    const holder = createPlaintextIdentitySql(identityUrl(runtime));
    const observer = createPlaintextDirectSql(runtime.productOnlyUrl);

    let releaseHolder: () => void = () => undefined;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let lockAcquiredNotify: () => void = () => undefined;
    const lockAcquired = new Promise<void>((resolve) => {
      lockAcquiredNotify = resolve;
    });
    let holderPid = 0;
    let settled = false;
    let holderPromise: Promise<void> | undefined;
    let refreshPromise: Promise<Awaited<ReturnType<typeof refreshSession>>> | undefined;

    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `lock-2fa-${newId()}@example.test`,
      });
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });

      holderPromise = holder.begin(async (tx) => {
        const pidRows = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        holderPid = pidRows[0]!.pid;
        await lockSecondFactor(tx, userId);
        lockAcquiredNotify();
        await holderGate;
      });

      await Promise.race([lockAcquired, holderPromise]);

      refreshPromise = refreshSession(sql, kms, KEY_ARN, {
        refreshToken: session.refreshToken,
        now: new Date(now.getTime() + 60_000),
      }).finally(() => {
        settled = true;
      });

      const pollStart = Date.now();
      let waiterFound = false;
      while (Date.now() - pollStart < 5_000) {
        if (settled) {
          break;
        }
        const waitingRows = await observer<{ pid: number }[]>`
          with lock_key as (
            select hashtextextended('2fa:' || ${userId}::text, 0) as key
          )
          select l.pid
          from pg_locks l, lock_key
          where l.locktype = 'advisory'
            and l.objsubid = 1
            and not l.granted
            and l.classid::bigint = ((lock_key.key >> 32) & 4294967295::bigint)
            and l.objid::bigint = (lock_key.key & 4294967295::bigint)
            and l.pid <> ${holderPid}
        `;
        if (waitingRows.length > 0) {
          waiterFound = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }

      expect(waiterFound).toBe(true);
      expect(settled).toBe(false);

      releaseHolder();
      await holderPromise;
      const rotated = await refreshPromise;
      expect(settled).toBe(true);
      expect(rotated).not.toBeNull();
      expect(rotated?.userId).toBe(userId);
    } finally {
      releaseHolder();
      await refreshPromise?.catch(() => undefined);
      await holderPromise?.catch(() => undefined);
      await holder.end({ timeout: 1 });
      await observer.end({ timeout: 1 });
      await sql.end({ timeout: 1 });
    }
  });

  it("operator refresh does not wait for the second factor lock", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const absExp = new Date(now.getTime() + 60 * 60 * 1000);
    const runtime = loadRuntime();
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    const holder = createPlaintextIdentitySql(identityUrl(runtime));

    let releaseHolder: () => void = () => undefined;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let lockAcquiredNotify: () => void = () => undefined;
    const lockAcquired = new Promise<void>((resolve) => {
      lockAcquiredNotify = resolve;
    });
    let holderPromise: Promise<void> | undefined;

    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `op-nolock-${newId()}@example.test`,
      });
      const opSession = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });

      holderPromise = holder.begin(async (tx) => {
        await lockSecondFactor(tx, userId);
        lockAcquiredNotify();
        await holderGate;
      });

      await Promise.race([lockAcquired, holderPromise]);

      const refreshed = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: opSession.refreshToken,
        now: new Date(now.getTime() + 60_000),
        kinds: ["operator"],
      });
      expect(refreshed).not.toBeNull();
      expect(refreshed?.userId).toBe(userId);

      releaseHolder();
      await holderPromise;
    } finally {
      releaseHolder();
      await holderPromise?.catch(() => undefined);
      await holder.end({ timeout: 1 });
      await sql.end({ timeout: 1 });
    }
  });

  it("a waiting tenant refresh returns null when endOtherSessions revokes it under the lock", async () => {
    const now = new Date("2026-10-22T00:00:00.000Z");
    const runtime = loadRuntime();
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    const holder = createPlaintextIdentitySql(identityUrl(runtime));
    const observer = createPlaintextDirectSql(runtime.productOnlyUrl);

    let releaseHolder: () => void = () => undefined;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let lockAcquiredNotify: () => void = () => undefined;
    const lockAcquired = new Promise<void>((resolve) => {
      lockAcquiredNotify = resolve;
    });
    let holderPid = 0;
    let settled = false;
    let holderPromise: Promise<void> | undefined;
    let refreshPromise: Promise<Awaited<ReturnType<typeof refreshSession>>> | undefined;

    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `wait-revoked-${newId()}@example.test`,
      });
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });

      holderPromise = holder.begin(async (tx) => {
        const pidRows = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        holderPid = pidRows[0]!.pid;
        await lockSecondFactor(tx, userId);
        await endOtherSessions(tx, userId, newId());
        lockAcquiredNotify();
        await holderGate;
      });

      await Promise.race([lockAcquired, holderPromise]);

      refreshPromise = refreshSession(sql, kms, KEY_ARN, {
        refreshToken: session.refreshToken,
        now: new Date(now.getTime() + 60_000),
      }).finally(() => {
        settled = true;
      });

      const pollStart = Date.now();
      let waiterFound = false;
      while (Date.now() - pollStart < 5_000) {
        if (settled) {
          break;
        }
        const waitingRows = await observer<{ pid: number }[]>`
          with lock_key as (
            select hashtextextended('2fa:' || ${userId}::text, 0) as key
          )
          select l.pid
          from pg_locks l, lock_key
          where l.locktype = 'advisory'
            and l.objsubid = 1
            and not l.granted
            and l.classid::bigint = ((lock_key.key >> 32) & 4294967295::bigint)
            and l.objid::bigint = (lock_key.key & 4294967295::bigint)
            and l.pid <> ${holderPid}
        `;
        if (waitingRows.length > 0) {
          waiterFound = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }

      expect(waiterFound).toBe(true);

      releaseHolder();
      await holderPromise;
      const rotated = await refreshPromise;
      expect(rotated).toBeNull();

      const countRows = await sql<{ n: number }[]>`
        select count(*)::int as n from identity.sessions where user_id = ${userId}
      `;
      expect(countRows[0]?.n).toBe(1);
    } finally {
      releaseHolder();
      await refreshPromise?.catch(() => undefined);
      await holderPromise?.catch(() => undefined);
      await holder.end({ timeout: 1 });
      await observer.end({ timeout: 1 });
      await sql.end({ timeout: 1 });
    }
  });

  // A tenant row with no factor is what an image from before the second factor left behind. The
  // service no longer mints one, so a test makes a normal session and clears its factor.
  async function tenantSessionWithoutFactor(
    sql: Sql,
    userId: string,
    now: Date,
  ): Promise<Awaited<ReturnType<typeof createSession>>> {
    const tokens = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
      userId,
      now,
      kind: "tenant",
      factor: "otp_totp",
    });
    const accessHash = await sessionAccessHash(sql, kms, KEY_ARN, tokens.accessToken);
    await sql`update identity.sessions set factor = null where access_hash = ${accessHash}`;
    return tokens;
  }

  // Pin 115
  it("refuses to refresh a tenant session with no factor", async () => {
    const now = new Date("2026-11-26T00:00:00.000Z");
    const later = new Date(now.getTime() + 60_000);
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin115-${newId()}@example.test`,
      });

      // Positive control: a tenant session with a factor refreshes and keeps its factor.
      const withFactor = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const rotated = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: withFactor.refreshToken,
        now: later,
      });
      expect(rotated).not.toBeNull();
      const rotatedHash = await sessionAccessHash(sql, kms, KEY_ARN, rotated!.accessToken);
      const [rotatedRow] = await sql<{ kind: string; factor: string | null }[]>`
        select kind, factor from identity.sessions where access_hash = ${rotatedHash}
      `;
      expect(rotatedRow).toEqual({ kind: "tenant", factor: "otp_totp" });

      // A tenant row with no factor does not refresh: no successor, no claim, no revoke.
      const factorless = await tenantSessionWithoutFactor(sql, userId, now);
      const rowsBefore = await sql<
        { id: string; revoked_at: Date | null; replaced_by: string | null }[]
      >`
        select id, revoked_at, replaced_by from identity.sessions
        where user_id = ${userId}
        order by id
      `;
      expect(rowsBefore).toHaveLength(3);
      await expect(
        refreshSession(sql, kms, KEY_ARN, { refreshToken: factorless.refreshToken, now: later }),
      ).resolves.toBeNull();
      const rowsAfter = await sql<
        { id: string; revoked_at: Date | null; replaced_by: string | null }[]
      >`
        select id, revoked_at, replaced_by from identity.sessions
        where user_id = ${userId}
        order by id
      `;
      expect(rowsAfter).toEqual(rowsBefore);
      const factorlessHash = await sessionAccessHash(sql, kms, KEY_ARN, factorless.accessToken);
      const [factorlessRow] = await sql<{ factor: string | null; revoked_at: Date | null }[]>`
        select factor, revoked_at from identity.sessions where access_hash = ${factorlessHash}
      `;
      expect(factorlessRow).toEqual({ factor: null, revoked_at: null });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  // Pin 86
  it("readSessionWithKind with the tenant kind refuses a session with no factor", async () => {
    const now = new Date("2026-10-11T00:00:00.000Z");
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin86-${newId()}@example.test`,
      });
      const factorless = await tenantSessionWithoutFactor(sql, userId, now);

      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: factorless.accessToken,
          now,
          kinds: ["tenant"],
        }),
      ).toBeNull();

      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: factorless.accessToken,
          now,
          kinds: ["tenant", "second_factor"],
        }),
      ).toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  // Pin 1 & Spec test 1
  it("pin 1: a backup-code sign-in that sets up TOTP is not renewed and gets recovery from freshCheckTotp", async () => {
    const now = new Date("2026-11-29T00:00:00.000Z");
    const t1 = new Date(now.getTime() + 30_000);
    const t2 = new Date(t1.getTime() + 30_000);
    const t3 = new Date(t2.getTime() + 30_000);
    const t4 = new Date(t3.getTime() + 30_000);
    const runtime = loadRuntime();
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    const email = `pin1-${newId()}@example.test`;
    const mail: OtpMail & { last?: { to: string; code: string } } = {
      send(input) {
        this.last = input;
        return Promise.resolve();
      },
    };
    const notice: SecondFactorNotice = {
      send() {
        return Promise.resolve();
      },
    };

    let createdUserId: string | undefined;
    try {
      await startEmailOtp(sql, kms, KEY_ARN, mail, { email, now });
      const pre1 = await verifyEmailOtp(sql, kms, KEY_ARN, {
        email,
        code: mail.last?.code ?? "",
        now,
      });
      if (pre1 === null) {
        throw new Error("expected pre1");
      }
      createdUserId = pre1.userId;
      const start1 = await startTotpSetup(sql, kms, KEY_ARN, {
        accessToken: pre1.accessToken,
        now,
        adminRpId: null,
      });
      if (start1.outcome !== "started") {
        throw new Error("expected started");
      }
      const key1 = base32Decode(start1.secret)!;
      const conf1 = await confirmTotpSetup(
        sql,
        kms,
        KEY_ARN,
        { accessToken: pre1.accessToken, now, code: totpCode(key1, stepAt(now)), adminRpId: null },
        { notice },
      );
      if (conf1.outcome !== "confirmed" || !conf1.backupCodes) {
        throw new Error("expected confirmed");
      }

      await startEmailOtp(sql, kms, KEY_ARN, mail, { email, now: t1 });
      const pre2 = await verifyEmailOtp(sql, kms, KEY_ARN, {
        email,
        code: mail.last?.code ?? "",
        now: t1,
      });
      if (pre2 === null) {
        throw new Error("expected pre2");
      }
      const recovery = await verifySecondStep(sql, kms, KEY_ARN, {
        accessToken: pre2.accessToken,
        now: t1,
        method: "backup_code",
        code: conf1.backupCodes[0]!,
      });
      if (recovery.outcome !== "verified") {
        throw new Error("expected verified");
      }

      const start2 = await startTotpSetup(sql, kms, KEY_ARN, {
        accessToken: recovery.tokens.accessToken,
        now: t2,
        adminRpId: null,
      });
      if (start2.outcome !== "started") {
        throw new Error("expected replacement start");
      }
      const key2 = base32Decode(start2.secret)!;
      const conf2 = await confirmTotpSetup(
        sql,
        kms,
        KEY_ARN,
        {
          accessToken: recovery.tokens.accessToken,
          now: t2,
          code: totpCode(key2, stepAt(t2)),
          adminRpId: null,
        },
        { notice },
      );
      expect(conf2).toEqual({ outcome: "confirmed" });

      const preHash = await sessionAccessHash(sql, kms, KEY_ARN, recovery.tokens.accessToken);
      const [preRow] = await sql<{ recovery_until: Date | null; second_factor_attempts: number }[]>`
        select recovery_until, second_factor_attempts
        from identity.sessions
        where access_hash = ${preHash}
      `;
      expect(preRow?.recovery_until).toEqual(new Date(t1.getTime() + 10 * 60 * 1000));

      const refreshed = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: recovery.tokens.refreshToken,
        now: t3,
      });
      expect(refreshed).toBeNull();

      await expect(
        freshCheckTotp(sql, kms, KEY_ARN, {
          accessToken: recovery.tokens.accessToken,
          now: t4,
          code: totpCode(key2, stepAt(t4)),
        }),
      ).resolves.toEqual({ outcome: "recovery" });
    } finally {
      if (createdUserId !== undefined) {
        await direct`delete from identity.second_factor_events where user_id = ${createdUserId}`;
        await sql`delete from identity.backup_codes where user_id = ${createdUserId}`;
        await sql`delete from identity.totp_credentials where user_id = ${createdUserId}`;
        await sql`delete from identity.sessions where user_id = ${createdUserId}`;
        await sql`delete from identity.users where id = ${createdUserId}`;
      }
      await sql.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    }
  });

  // Pin 2
  it("pin 2: refresh carries second_factor_attempts to the successor row", async () => {
    const now = new Date("2026-11-29T00:00:00.000Z");
    const later = new Date(now.getTime() + 30_000);
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `pin2-${newId()}@example.test`,
      });
      const session = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const preHash = await sessionAccessHash(sql, kms, KEY_ARN, session.accessToken);
      await sql`
        update identity.sessions
        set second_factor_attempts = 3
        where access_hash = ${preHash}
      `;

      const rotated = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: session.refreshToken,
        now: later,
      });
      expect(rotated).not.toBeNull();
      const succHash = await sessionAccessHash(sql, kms, KEY_ARN, rotated!.accessToken);
      const [succRow] = await sql<{ second_factor_attempts: number }[]>`
        select second_factor_attempts
        from identity.sessions
        where access_hash = ${succHash}
      `;
      expect(succRow?.second_factor_attempts).toBe(3);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });
});

describe("readSession sessionId, endOtherSessions returning, and endAllTenantSessions", () => {
  const kms = createLocalKmsPort();

  async function clearAll(direct: Sql, sql: Sql): Promise<void> {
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
      await clearAll(direct, sql);
      return await run(sql, direct);
    } finally {
      await clearAll(direct, sql);
      await sql.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    }
  }

  async function sessionIdForAccessToken(sql: Sql, accessToken: string): Promise<string> {
    const accessHash = await sessionAccessHash(sql, kms, KEY_ARN, accessToken);
    const rows = await sql<{ id: string }[]>`
      select id from identity.sessions where access_hash = ${accessHash}
    `;
    return rows[0]!.id;
  }

  it("readSession returns sessionId matching the session row id", async () => {
    const now = new Date("2026-12-09T09:00:00.000Z");
    const absExp = new Date(now.getTime() + 60 * 60 * 1000);
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "rs-sid@example.test",
      });
      const tenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      const op = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });

      const tenantId = await sessionIdForAccessToken(sql, tenant.accessToken);
      const sfId = await sessionIdForAccessToken(sql, sf.accessToken);
      const opId = await sessionIdForAccessToken(sql, op.accessToken);

      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: tenant.accessToken, now }),
      ).toEqual({
        userId,
        sessionId: tenantId,
      });
      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          now,
          kinds: ["second_factor"],
        }),
      ).toEqual({ userId, sessionId: sfId });
      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: op.accessToken,
          now,
          kinds: ["operator"],
        }),
      ).toEqual({ userId, sessionId: opId });

      const rotated = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: tenant.refreshToken,
        now: new Date(now.getTime() + 10_000),
      });
      expect(rotated).not.toBeNull();
      const rotatedId = await sessionIdForAccessToken(sql, rotated!.accessToken);
      expect(rotatedId).not.toBe(tenantId);
      expect(
        await readSession(sql, kms, KEY_ARN, {
          accessToken: rotated!.accessToken,
          now: new Date(now.getTime() + 10_000),
        }),
      ).toEqual({ userId, sessionId: rotatedId });
    });
  });

  it("endOtherSessions returns kind and refreshFamily for every revoked session", async () => {
    const now = new Date("2026-12-09T09:05:00.000Z");
    const later = new Date(now.getTime() + 60_000);
    const absExp = new Date(now.getTime() + 60 * 60 * 1000);
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "eos-ret@example.test",
      });
      const { userId: otherUserId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "eos-ret-other@example.test",
      });

      const kept = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });
      const otherTenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "tenant",
        factor: "passkey_uv",
      });
      const otherSf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "second_factor",
      });
      await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });
      await createSession(sql, kms, KEY_ARN, {
        userId,
        now,
        kind: "enrolment",
      });
      await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId: otherUserId,
        now,
        kind: "tenant",
        factor: "otp_totp",
      });

      const keptId = await sessionIdForAccessToken(sql, kept.accessToken);
      const otherTenantId = await sessionIdForAccessToken(sql, otherTenant.accessToken);
      const otherSfId = await sessionIdForAccessToken(sql, otherSf.accessToken);

      const expectedRows = await sql<{ kind: string; refresh_family: string }[]>`
        select kind, refresh_family::text
        from identity.sessions
        where id in (${otherTenantId}, ${otherSfId})
      `;

      const revoked = await sql.begin((tx) => endOtherSessions(tx, userId, keptId, later));
      const sortRows = <T extends { kind: string; refreshFamily: string }>(rows: T[]) =>
        [...rows].sort((a, b) => a.refreshFamily.localeCompare(b.refreshFamily));

      expect(sortRows(revoked)).toEqual(
        sortRows(
          expectedRows.map((row) => ({
            kind: row.kind,
            refreshFamily: row.refresh_family,
          })),
        ),
      );
    });
  });

  // Pin 7
  it("profile-settings pin 7: endAllTenantSessions leaves another user's tenant and second_factor sessions live", async () => {
    const t0 = new Date("2026-12-09T10:00:00.000Z");
    const t1 = new Date(t0.getTime() + 60_000);
    const t2 = new Date(t1.getTime() + 60_000);
    await withSql(async (sql) => {
      const { userId: userA } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin7-a@example.test",
      });
      const { userId: userB } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin7-b@example.test",
      });

      const tenantA = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId: userA,
        now: t0,
        kind: "tenant",
        factor: "otp_totp",
      });
      const tenantB = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId: userB,
        now: t0,
        kind: "tenant",
        factor: "otp_totp",
      });
      const sfB = await createSession(sql, kms, KEY_ARN, {
        userId: userB,
        now: t0,
        kind: "second_factor",
      });
      const tenantBId = await sessionIdForAccessToken(sql, tenantB.accessToken);

      await endAllTenantSessions(sql, userA, t1);

      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: tenantA.accessToken, now: t2 }),
      ).toBeNull();
      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: tenantB.accessToken, now: t2 }),
      ).toEqual({ userId: userB, sessionId: tenantBId });
      expect(
        await refreshSession(sql, kms, KEY_ARN, { refreshToken: tenantB.refreshToken, now: t2 }),
      ).not.toBeNull();
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: sfB.accessToken,
          now: t2,
          kinds: ["second_factor"],
        }),
      ).toEqual({ userId: userB, kind: "second_factor" });

      const eventsB = await sql<{ id: string }[]>`
        select id from identity.session_events where user_id = ${userB}
      `;
      expect(eventsB).toHaveLength(0);
    });
  });

  // Pin 8
  it("profile-settings pin 8: endAllTenantSessions leaves the user's operator and enrolment sessions live", async () => {
    const t0 = new Date("2026-12-09T10:10:00.000Z");
    const t1 = new Date(t0.getTime() + 60_000);
    const t2 = new Date(t1.getTime() + 60_000);
    const absExp = new Date(t0.getTime() + 60 * 60 * 1000);
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin8-a@example.test",
      });

      const tenant = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "tenant",
        factor: "otp_totp",
      });
      const sf = await createSession(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "second_factor",
      });
      const op = await createSession(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });
      const enrol = await createSession(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "enrolment",
      });

      await endAllTenantSessions(sql, userId, t1);

      expect(
        await readSession(sql, kms, KEY_ARN, { accessToken: tenant.accessToken, now: t2 }),
      ).toBeNull();
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: sf.accessToken,
          now: t2,
          kinds: ["second_factor"],
        }),
      ).toBeNull();
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: op.accessToken,
          now: t2,
          kinds: ["operator"],
        }),
      ).toEqual({ userId, kind: "operator" });
      expect(
        await refreshSession(sql, kms, KEY_ARN, {
          refreshToken: op.refreshToken,
          now: t2,
          kinds: ["operator"],
        }),
      ).not.toBeNull();
      expect(
        await readSessionWithKind(sql, kms, KEY_ARN, {
          accessToken: enrol.accessToken,
          now: t2,
          kinds: ["enrolment"],
        }),
      ).toEqual({ userId, kind: "enrolment" });
    });
  });

  // Pin 9
  it("profile-settings pin 9: endAllTenantSessions revokes every tenant family of the user including the current one and refresh fails", async () => {
    const t0 = new Date("2026-12-09T10:20:00.000Z");
    const t1 = new Date(t0.getTime() + 30_000);
    const t2 = new Date(t1.getTime() + 30_000);
    const t3 = new Date(t2.getTime() + 30_000);
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin9-a@example.test",
      });

      const fam1First = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "tenant",
        factor: "otp_totp",
      });
      const fam1Rotated = await refreshSession(sql, kms, KEY_ARN, {
        refreshToken: fam1First.refreshToken,
        now: t1,
      });
      expect(fam1Rotated).not.toBeNull();

      // Current (newest) session in a second family
      const current = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now: t1,
        kind: "tenant",
        factor: "passkey_uv",
      });

      await endAllTenantSessions(sql, userId, t2);

      for (const tokens of [fam1First, fam1Rotated!, current]) {
        expect(
          await readSession(sql, kms, KEY_ARN, { accessToken: tokens.accessToken, now: t3 }),
        ).toBeNull();
        expect(
          await refreshSession(sql, kms, KEY_ARN, { refreshToken: tokens.refreshToken, now: t3 }),
        ).toBeNull();
      }

      const liveRows = await sql<{ id: string }[]>`
        select id
        from identity.sessions
        where user_id = ${userId}
          and kind in ('tenant', 'second_factor')
          and revoked_at is null
      `;
      expect(liveRows).toHaveLength(0);
    });
  });

  // Pin 10
  it("profile-settings pin 10: endAllTenantSessions writes one signed_out event per revoked family including second_factor", async () => {
    const t0 = new Date("2026-12-09T10:30:00.000Z");
    const t1 = new Date(t0.getTime() + 30_000);
    const t2 = new Date(t1.getTime() + 30_000);
    const t3 = new Date(t2.getTime() + 30_000);
    const absExp = new Date(t0.getTime() + 60 * 60 * 1000);
    await withSql(async (sql) => {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: "pin10-audit@example.test",
      });

      const tenant1 = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "tenant",
        factor: "otp_totp",
      });
      const tenant2 = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "tenant",
        factor: "passkey_uv",
      });
      const sf1 = await createSession(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "second_factor",
      });
      const sf2 = await createSession(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "second_factor",
      });
      const alreadyRevoked = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "tenant",
        factor: "otp_totp",
      });
      await endSession(sql, kms, KEY_ARN, {
        accessToken: alreadyRevoked.accessToken,
        now: t1,
      });

      // Operator and enrolment sessions must not produce events
      await createSession(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "operator",
        absoluteExpiresAt: absExp,
      });
      await createSession(sql, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "enrolment",
      });

      const liveIds = await Promise.all([
        sessionIdForAccessToken(sql, tenant1.accessToken),
        sessionIdForAccessToken(sql, tenant2.accessToken),
        sessionIdForAccessToken(sql, sf1.accessToken),
        sessionIdForAccessToken(sql, sf2.accessToken),
      ]);
      const expectedFamilies = await sql<{ refresh_family: string }[]>`
        select refresh_family::text
        from identity.sessions
        where id = any(${liveIds}::uuid[])
      `;

      await endAllTenantSessions(sql, userId, t2);
      // Calling again with nothing left to revoke writes no extra events
      await endAllTenantSessions(sql, userId, t3);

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
          and occurred_at >= ${t2.toISOString()}::timestamptz
        order by refresh_family
      `;
      expect(events).toHaveLength(4);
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

  // Pin 11
  it("profile-settings pin 11: endAllTenantSessions waits for the 2fa advisory lock and revokes a concurrent refresh successor", async () => {
    const t0 = new Date("2026-12-09T10:40:00.000Z");
    const t1 = new Date(t0.getTime() + 30_000);
    const t2 = new Date(t1.getTime() + 30_000);
    const t3 = new Date(t2.getTime() + 30_000);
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
    let endAllPromise: Promise<void> | undefined;

    try {
      await clearAll(direct, conn1);
      const { userId } = await insertIdentityUser(conn1, kms, KEY_ARN, {
        email: "pin11-lock@example.test",
      });
      const initial = await createSessionWithoutRecord(conn1, kms, KEY_ARN, {
        userId,
        now: t0,
        kind: "tenant",
        factor: "otp_totp",
      });
      const oldId = await sessionIdForAccessToken(conn1, initial.accessToken);
      const [oldRow] = await conn1<{ refresh_family: string }[]>`
        select refresh_family::text from identity.sessions where id = ${oldId}
      `;
      const family = oldRow!.refresh_family;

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

        // Rotate A's session via raw SQL the way refreshSession does (session.ts:355-412), uncommitted
        await tx1`
          update identity.sessions
          set replaced_by = ${successorId}, revoked_at = ${t1.toISOString()}::timestamptz
          where id = ${oldId}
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

      endAllPromise = endAllTenantSessions(conn2, userId, t2).finally(() => {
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
      await endAllPromise;
      expect(settled).toBe(true);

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
      await endAllPromise?.catch(() => undefined);
      await tx1Promise?.catch(() => undefined);
      await clearAll(direct, conn1);
      await observer.end({ timeout: 1 });
      await conn2.end({ timeout: 1 });
      await conn1.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    }
  }, 15_000);
});

describe("how long a staff session lasts (ADR 0049)", () => {
  const kms = createLocalKmsPort();
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const start = new Date("2026-12-25T08:00:00.000Z");
  const at = (ms: number) => new Date(start.getTime() + ms);

  async function withStaff(run: (sql: Sql, userId: string) => Promise<void>): Promise<void> {
    const sql = createPlaintextIdentitySql(identityUrl(loadRuntime()));
    try {
      const { userId } = await insertIdentityUser(sql, kms, KEY_ARN, {
        email: `length-${newId()}@example.test`,
      });
      await run(sql, userId);
    } finally {
      await sql.end({ timeout: 1 });
    }
  }

  function signIn(sql: Sql, userId: string, factor: "otp_totp" | "otp_backup_code" = "otp_totp") {
    return createSessionWithoutRecord(sql, kms, KEY_ARN, { userId, now: start, factor });
  }

  async function row(sql: Sql, accessToken: string) {
    const hash = await sessionAccessHash(sql, kms, KEY_ARN, accessToken);
    const [found] = await sql<
      {
        access_expires_at: Date;
        refresh_expires_at: Date;
        absolute_expires_at: Date | null;
        revoked_at: Date | null;
        replaced_by: string | null;
      }[]
    >`
      select access_expires_at, refresh_expires_at, absolute_expires_at, revoked_at, replaced_by
      from identity.sessions
      where access_hash = ${hash}
    `;
    return found!;
  }

  const read = (sql: Sql, accessToken: string, now: Date) =>
    readSession(sql, kms, KEY_ARN, { accessToken, now });
  const renew = (sql: Sql, refreshToken: string, now: Date) =>
    refreshSession(sql, kms, KEY_ARN, { refreshToken, now });

  it("unused for 2 hours is refused", async () => {
    await withStaff(async (sql, userId) => {
      const session = await signIn(sql, userId);
      expect(session.expiresIn).toBe(7200);
      expect(await row(sql, session.accessToken)).toMatchObject({
        access_expires_at: at(2 * HOUR),
        refresh_expires_at: at(2 * HOUR),
        absolute_expires_at: at(12 * HOUR),
      });
      expect(await read(sql, session.accessToken, at(2 * HOUR))).toBeNull();
      expect(await renew(sql, session.refreshToken, at(2 * HOUR))).toBeNull();
    });
  });

  it("a chain of renewals ends at 12 hours", async () => {
    await withStaff(async (sql, userId) => {
      let session = await signIn(sql, userId);
      for (let hours = 1; hours <= 11; hours += 1) {
        const renewed = await renew(sql, session.refreshToken, at(hours * HOUR));
        expect(renewed).not.toBeNull();
        session = renewed!;
        const end = Math.min((hours + 2) * HOUR, 12 * HOUR);
        expect(session.expiresIn).toBe((end - hours * HOUR) / 1000);
        expect(await row(sql, session.accessToken)).toMatchObject({
          access_expires_at: at(end),
          refresh_expires_at: at(end),
          absolute_expires_at: at(12 * HOUR),
        });
      }
      expect(await read(sql, session.accessToken, at(12 * HOUR - 1))).not.toBeNull();
      expect(await read(sql, session.accessToken, at(12 * HOUR))).toBeNull();
      expect(await renew(sql, session.refreshToken, at(12 * HOUR))).toBeNull();
    });
  });

  it("a row past its absolute expiry is refused, whatever its other times say", async () => {
    await withStaff(async (sql, userId) => {
      const session = await signIn(sql, userId);
      const hash = await sessionAccessHash(sql, kms, KEY_ARN, session.accessToken);
      await sql`
        update identity.sessions
        set access_expires_at = ${at(20 * HOUR)}, refresh_expires_at = ${at(20 * HOUR)}
        where access_hash = ${hash}
      `;
      expect(await read(sql, session.accessToken, at(12 * HOUR))).toBeNull();
      expect(await renew(sql, session.refreshToken, at(12 * HOUR))).toBeNull();
      expect(await row(sql, session.accessToken)).toMatchObject({
        revoked_at: null,
        replaced_by: null,
      });
    });
  });

  it("an old row, with no absolute expiry, is not renewed", async () => {
    await withStaff(async (sql, userId) => {
      const session = await signIn(sql, userId);
      const hash = await sessionAccessHash(sql, kms, KEY_ARN, session.accessToken);
      await sql`
        update identity.sessions
        set absolute_expires_at = null, access_expires_at = ${at(15 * MINUTE)},
          refresh_expires_at = ${at(30 * 24 * HOUR)}
        where access_hash = ${hash}
      `;
      expect(await read(sql, session.accessToken, at(MINUTE))).not.toBeNull();
      expect(await renew(sql, session.refreshToken, at(MINUTE))).toBeNull();
      expect(await row(sql, session.accessToken)).toMatchObject({
        revoked_at: null,
        replaced_by: null,
      });
    });
  });

  it("a backup-code session has 15 minutes and is not renewed", async () => {
    await withStaff(async (sql, userId) => {
      const session = await signIn(sql, userId, "otp_backup_code");
      expect(session.expiresIn).toBe(900);
      expect(await row(sql, session.accessToken)).toMatchObject({
        access_expires_at: at(15 * MINUTE),
        refresh_expires_at: at(15 * MINUTE),
        absolute_expires_at: null,
      });
      expect(await renew(sql, session.refreshToken, at(MINUTE))).toBeNull();
      expect(await read(sql, session.accessToken, at(15 * MINUTE))).toBeNull();
    });
  });

  it("an operator session keeps its 15 minutes and 30 days, within its own limit", async () => {
    await withStaff(async (sql, userId) => {
      const session = await createSession(sql, kms, KEY_ARN, {
        userId,
        now: start,
        kind: "operator",
        absoluteExpiresAt: at(8 * HOUR),
      });
      expect(session.expiresIn).toBe(900);
      expect(await row(sql, session.accessToken)).toMatchObject({
        access_expires_at: at(15 * MINUTE),
        refresh_expires_at: at(8 * HOUR),
        absolute_expires_at: at(8 * HOUR),
      });
    });
  });

  const ABSOLUTE = at(12 * HOUR);

  // The extension as a read that passed before something else changed the row would call it.
  async function extend(
    sql: Sql,
    sessionId: string,
    accessExpiresAt: Date,
    absoluteExpiresAt: Date | null,
    now: Date,
  ): Promise<void> {
    await extendStaffSession(sql, { sessionId, accessExpiresAt, absoluteExpiresAt, now });
  }

  async function sessionId(sql: Sql, accessToken: string, kinds?: SessionKind[]): Promise<string> {
    const found = await readSession(sql, kms, KEY_ARN, {
      accessToken,
      now: start,
      ...(kinds === undefined ? {} : { kinds }),
    });
    return found!.sessionId;
  }

  it("used at 1 h 59 min, it still works at 3 h 50 min", async () => {
    await withStaff(async (sql, userId) => {
      const session = await signIn(sql, userId);
      expect(await read(sql, session.accessToken, at(119 * MINUTE))).not.toBeNull();
      expect(await row(sql, session.accessToken)).toMatchObject({
        access_expires_at: at(119 * MINUTE + 2 * HOUR),
        refresh_expires_at: at(119 * MINUTE + 2 * HOUR),
        absolute_expires_at: ABSOLUTE,
      });
      expect(await read(sql, session.accessToken, at(230 * MINUTE))).not.toBeNull();
    });
  });

  it("a refused request does not extend an unused session", async () => {
    await withStaff(async (sql, userId) => {
      const session = await signIn(sql, userId);
      expect(await read(sql, session.accessToken, at(2 * HOUR))).toBeNull();
      expect(await row(sql, session.accessToken)).toMatchObject({
        access_expires_at: at(2 * HOUR),
        refresh_expires_at: at(2 * HOUR),
      });
    });
  });

  it("used all day, the stored time never passes 12 hours and it is refused then", async () => {
    await withStaff(async (sql, userId) => {
      const session = await signIn(sql, userId);
      for (let hours = 1; hours <= 11; hours += 1) {
        // On the half hour, so the write near the limit has something to cut off.
        const now = hours * HOUR + 30 * MINUTE;
        expect(await read(sql, session.accessToken, at(now))).not.toBeNull();
        const end = at(Math.min(now + 2 * HOUR, 12 * HOUR));
        expect(await row(sql, session.accessToken)).toMatchObject({
          access_expires_at: end,
          refresh_expires_at: end,
          absolute_expires_at: ABSOLUTE,
        });
      }
      expect(await read(sql, session.accessToken, ABSOLUTE)).toBeNull();
    });
  });

  it("two reads a minute apart make one write", async () => {
    await withStaff(async (sql, userId) => {
      const session = await signIn(sql, userId);
      const id = await sessionId(sql, session.accessToken);
      await read(sql, session.accessToken, at(HOUR));
      await read(sql, session.accessToken, at(HOUR + MINUTE));
      expect(await row(sql, session.accessToken)).toMatchObject({
        access_expires_at: at(3 * HOUR),
      });

      // A second request that read the row before the first one wrote.
      await extend(sql, id, at(2 * HOUR), ABSOLUTE, at(HOUR + MINUTE));
      expect(await row(sql, session.accessToken)).toMatchObject({
        access_expires_at: at(3 * HOUR),
      });

      await read(sql, session.accessToken, at(HOUR + 5 * MINUTE));
      expect(await row(sql, session.accessToken)).toMatchObject({
        access_expires_at: at(3 * HOUR + 5 * MINUTE),
      });
    });
  });

  it("a signed-out row's times don't change", async () => {
    await withStaff(async (sql, userId) => {
      const session = await signIn(sql, userId);
      const id = await sessionId(sql, session.accessToken);
      await endSession(sql, kms, KEY_ARN, { accessToken: session.accessToken, now: at(MINUTE) });
      await extend(sql, id, at(2 * HOUR), ABSOLUTE, at(HOUR));
      expect(await row(sql, session.accessToken)).toMatchObject({
        access_expires_at: at(2 * HOUR),
        refresh_expires_at: at(2 * HOUR),
      });
      expect(await read(sql, session.accessToken, at(HOUR))).toBeNull();
    });
  });

  it("an expired row's times don't change", async () => {
    await withStaff(async (sql, userId) => {
      const session = await signIn(sql, userId);
      const id = await sessionId(sql, session.accessToken);
      await extend(sql, id, at(2 * HOUR), ABSOLUTE, at(2 * HOUR));
      expect(await row(sql, session.accessToken)).toMatchObject({
        access_expires_at: at(2 * HOUR),
        refresh_expires_at: at(2 * HOUR),
      });
    });
  });

  it("an old row isn't extended", async () => {
    await withStaff(async (sql, userId) => {
      const session = await signIn(sql, userId);
      const id = await sessionId(sql, session.accessToken);
      const hash = await sessionAccessHash(sql, kms, KEY_ARN, session.accessToken);
      await sql`
        update identity.sessions
        set absolute_expires_at = null, access_expires_at = ${at(15 * MINUTE)},
          refresh_expires_at = ${at(30 * 24 * HOUR)}
        where access_hash = ${hash}
      `;
      expect(await read(sql, session.accessToken, at(10 * MINUTE))).not.toBeNull();
      await extend(sql, id, at(15 * MINUTE), null, at(10 * MINUTE));
      expect(await row(sql, session.accessToken)).toMatchObject({
        access_expires_at: at(15 * MINUTE),
        refresh_expires_at: at(30 * 24 * HOUR),
      });
    });
  });

  it("reading a backup-code session does not extend it", async () => {
    await withStaff(async (sql, userId) => {
      const session = await signIn(sql, userId, "otp_backup_code");
      expect(await read(sql, session.accessToken, at(10 * MINUTE))).not.toBeNull();
      expect(await row(sql, session.accessToken)).toMatchObject({
        access_expires_at: at(15 * MINUTE),
        refresh_expires_at: at(15 * MINUTE),
      });
    });
  });

  it("a member, a support and an operator session keep their stored times", async () => {
    await withStaff(async (sql, userId) => {
      const operator = await createSession(sql, kms, KEY_ARN, {
        userId,
        now: start,
        kind: "operator",
        absoluteExpiresAt: at(8 * HOUR),
      });
      const member = await createSessionWithoutRecord(sql, kms, KEY_ARN, {
        userId,
        now: start,
        kind: "member",
        member: { orgId: newId(), communityId: newId() },
      });
      const supportToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
        "base64url",
      );
      const { bidx } = await deriveIdentityEmailKeys(sql, kms, KEY_ARN);
      await insertSession(sql, {
        id: newId(),
        userId,
        refreshFamily: newId(),
        accessHash: await hmac(bidx, "identity.access", Buffer.from(supportToken, "base64url")),
        refreshHash: crypto.getRandomValues(new Uint8Array(32)),
        accessExpiresAt: at(8 * HOUR),
        refreshExpiresAt: at(8 * HOUR),
        kind: "support",
        absoluteExpiresAt: at(8 * HOUR),
        factor: null,
        freshFactorAt: null,
        recoveryUntil: null,
        support: { orgId: newId(), communityId: newId(), operatorFamily: newId() },
      });

      for (const [token, kind] of [
        [operator.accessToken, "operator"],
        [member.accessToken, "member"],
        [supportToken, "support"],
      ] as const) {
        const before = await row(sql, token);
        const id = await sessionId(sql, token, [kind]);
        expect(
          await readSession(sql, kms, KEY_ARN, {
            accessToken: token,
            now: at(10 * MINUTE),
            kinds: [kind],
          }),
        ).not.toBeNull();
        await extend(
          sql,
          id,
          before.access_expires_at,
          before.absolute_expires_at,
          at(10 * MINUTE),
        );
        expect(await row(sql, token)).toEqual(before);
      }
    });
  });
});
