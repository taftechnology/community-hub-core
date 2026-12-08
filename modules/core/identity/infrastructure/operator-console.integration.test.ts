import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import type { Sql } from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { normaliseEnrolmentCode } from "../domain/enrolment-code.js";
import { IdentityError } from "../domain/error.js";
import type { OtpMail } from "../domain/otp-mail.js";
import type { PlatformRoleKey } from "../domain/platform-roles.js";
import { insertIdentityUser } from "./identity-user.js";
import {
  grantOperator,
  grantOperatorAs,
  newOperatorEnrolmentCode,
  recoverOperatorAs,
  revokeInTransaction,
  revokeOperatorAs,
  startOperatorEnrolment,
  verifyOperatorEnrolment,
} from "./operator.js";
import { createSession } from "./session.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const OPS_RP = "ops.example.test";
const NOW = new Date("2026-12-07T10:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const TICKET = "OPS-1234";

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

async function expectIdentityError(promise: Promise<unknown>, code: string): Promise<void> {
  const error: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(IdentityError);
  expect((error as IdentityError).code).toBe(code);
}

describe("newOperatorEnrolmentCode", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("gives 1,000 distinct 32-character codes that normaliseEnrolmentCode accepts", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const code = newOperatorEnrolmentCode();
      expect(code).toHaveLength(32);
      expect(normaliseEnrolmentCode(code)).toBe(code);
      seen.add(code);
    }
    expect(seen.size).toBe(1000);
  });

  it("fills 20 bytes from crypto.getRandomValues", () => {
    const spy = vi.spyOn(globalThis.crypto, "getRandomValues");
    newOperatorEnrolmentCode();
    expect(spy).toHaveBeenCalledTimes(1);
    const arg = spy.mock.calls[0]![0] as Uint8Array;
    expect(arg).toBeInstanceOf(Uint8Array);
    expect(arg.byteLength).toBe(20);
  });
});

describe("console operator writes", () => {
  const kms = createLocalKmsPort();
  const runtime = loadRuntime();
  let direct: Sql;
  let identity: Sql;
  let observer: Sql;
  let holderSql: Sql;

  beforeAll(async () => {
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    identity = createPlaintextIdentitySql(identityUrl(runtime));
    observer = createPlaintextDirectSql(runtime.productOnlyUrl);
    holderSql = createPlaintextIdentitySql(identityUrl(runtime));
  });

  afterAll(async () => {
    await clean();
    await identity.end({ timeout: 1 });
    await observer.end({ timeout: 1 });
    await holderSql.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  async function clean(): Promise<void> {
    await direct`delete from identity.operator_events`;
    await direct`delete from identity.operator_grants`;
    await direct`delete from identity.sessions`;
    await direct`delete from identity.passkey_credentials`;
    await direct`delete from identity.otp_challenges`;
    await direct`delete from identity.identity_keys`;
    await direct`delete from identity.users`;
  }

  beforeEach(clean);

  type Seeded = { userId: string; email: string };

  async function seedUser(label: string): Promise<Seeded> {
    const email = `${label}-${randomUUID().slice(0, 8)}@example.test`;
    const { userId } = await insertIdentityUser(identity, kms, KEY_ARN, { email });
    return { userId, email };
  }

  async function seedOperator(
    label: string,
    roles: readonly PlatformRoleKey[],
    opts: { passkeys?: number } = {},
  ): Promise<Seeded> {
    const user = await seedUser(label);
    for (const role of roles) {
      await identity`
        insert into identity.operator_grants (
          id, user_id, role_key, enrolment_code_hash, granted_at, enrolment_expires_at, activated_at
        ) values (
          ${newId()}, ${user.userId}, ${role}, ${randomBytes(32)},
          ${new Date(NOW.getTime() - 48 * HOUR)}, ${new Date(NOW.getTime() - 24 * HOUR)},
          ${new Date(NOW.getTime() - 47 * HOUR)}
        )
      `;
    }
    await addOpsPasskeys(user.userId, opts.passkeys ?? 0);
    return user;
  }

  async function seedPending(
    label: string,
    role: PlatformRoleKey,
    opts: { windowOpen: boolean; passkeys?: number },
  ): Promise<Seeded> {
    const user = await seedUser(label);
    const expires = new Date(NOW.getTime() + (opts.windowOpen ? 12 * HOUR : -1 * HOUR));
    await identity`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at, enrolment_expires_at
      ) values (
        ${newId()}, ${user.userId}, ${role}, ${randomBytes(32)},
        ${new Date(expires.getTime() - 24 * HOUR)}, ${expires}
      )
    `;
    await addOpsPasskeys(user.userId, opts.passkeys ?? 0);
    return user;
  }

  async function addOpsPasskeys(userId: string, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      await identity`
        insert into identity.passkey_credentials (id, user_id, credential_id, cose_key, sign_count, rp_id)
        values (
          ${newId()}, ${userId}, ${randomBytes(32)},
          ${randomBytes(32)}, 0, ${OPS_RP}
        )
      `;
    }
  }

  async function opsPasskeyCount(userId: string): Promise<number> {
    const [row] = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.passkey_credentials
      where user_id = ${userId} and rp_id = ${OPS_RP}
    `;
    return row?.n ?? 0;
  }

  async function userCount(): Promise<number> {
    const [row] = await direct<{ n: number }[]>`select count(*)::int as n from identity.users`;
    return row?.n ?? 0;
  }

  type EventRow = {
    action: string;
    role_key: string | null;
    user_id: string;
    actor_user_id: string | null;
    ticket_reference: string | null;
  };

  async function eventsFor(userId: string): Promise<EventRow[]> {
    return direct<EventRow[]>`
      select action, role_key, user_id, actor_user_id, ticket_reference
      from identity.operator_events
      where user_id = ${userId}
      order by occurred_at, id
    `;
  }

  async function grantsFor(
    userId: string,
  ): Promise<{ role_key: string; activated: boolean; revoked: boolean }[]> {
    return direct<{ role_key: string; activated: boolean; revoked: boolean }[]>`
      select role_key, activated_at is not null as activated, revoked_at is not null as revoked
      from identity.operator_grants
      where user_id = ${userId}
      order by role_key, granted_at
    `;
  }

  function grantAs(actor: Seeded, email: string, roleKeys: readonly string[]) {
    return grantOperatorAs(identity, kms, KEY_ARN, {
      actorUserId: actor.userId,
      email,
      roleKeys,
      ticketReference: TICKET,
      opsRpId: OPS_RP,
      now: NOW,
      requestId: randomUUID(),
    });
  }

  function revokeAs(actor: Seeded, target: Seeded, sql: Sql = identity) {
    return revokeOperatorAs(sql, {
      actorUserId: actor.userId,
      targetUserId: target.userId,
      ticketReference: TICKET,
      opsRpId: OPS_RP,
      now: NOW,
      requestId: randomUUID(),
    });
  }

  function recoverAs(actor: Seeded, target: Seeded, roleKeys: readonly string[]) {
    return recoverOperatorAs(identity, kms, KEY_ARN, {
      actorUserId: actor.userId,
      targetUserId: target.userId,
      roleKeys,
      ticketReference: TICKET,
      opsRpId: OPS_RP,
      now: NOW,
      requestId: randomUUID(),
    });
  }

  function capturingMail(): OtpMail & { sent: { to: string; code: string }[] } {
    const sent: { to: string; code: string }[] = [];
    return {
      sent,
      async send(input) {
        sent.push(input);
      },
    };
  }

  async function waitFor(check: () => Promise<boolean>, what: string): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < 5_000) {
      if (await check()) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  async function rosterWaiters(): Promise<number> {
    const [row] = await observer<{ n: number }[]>`
      select count(*)::int as n
      from pg_locks
      where locktype = 'advisory'
        and not granted
        and objsubid = 1
        and ((classid::bigint << 32) | objid::bigint) = hashtextextended('operator:roster', 0)
    `;
    return row?.n ?? 0;
  }

  async function advisoryWaiterSessions(): Promise<number> {
    const [row] = await observer<{ n: number }[]>`
      select count(*)::int as n
      from pg_stat_activity
      where datname = current_database()
        and wait_event_type = 'Lock'
        and wait_event = 'advisory'
        and pid <> pg_backend_pid()
    `;
    return row?.n ?? 0;
  }

  function holdRosterLock(): {
    held: Promise<void>;
    release: () => void;
    done: Promise<unknown>;
  } {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    const done = holderSql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended('operator:roster', 0))`;
      markHeld();
      await hold;
    });
    return { held, release, done };
  }

  describe("grantOperatorAs", () => {
    it("writes the grants, returns the code and expiry, and stamps the granted rows with actor and ticket", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const email = `new-${randomUUID().slice(0, 8)}@example.test`;

      const res = await grantAs(actor, email, ["platform_admin", "platform_support"]);

      expect(normaliseEnrolmentCode(res.enrolmentCode)).toBe(res.enrolmentCode);
      expect(res.enrolmentCode).toHaveLength(32);
      expect(res.enrolmentExpiresAt).toEqual(new Date(NOW.getTime() + 24 * HOUR));
      const grants = await grantsFor(res.userId);
      expect(grants).toEqual([
        { role_key: "platform_admin", activated: false, revoked: false },
        { role_key: "platform_support", activated: false, revoked: false },
      ]);
      const events = await eventsFor(res.userId);
      expect(events.map((e) => e.action)).toEqual(["granted", "granted"]);
      for (const event of events) {
        expect(event.actor_user_id).toBe(actor.userId);
        expect(event.ticket_reference).toBe(TICKET);
      }
    });

    it("never stores the code in clear", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const res = await grantAs(actor, `new-${randomUUID().slice(0, 8)}@example.test`, [
        "platform_support",
      ]);
      const [hit] = await direct<{ n: number }[]>`
        select (
          (select count(*) from identity.operator_events where to_jsonb(operator_events)::text like ${"%" + res.enrolmentCode + "%"})
          + (select count(*) from identity.operator_grants where to_jsonb(operator_grants)::text like ${"%" + res.enrolmentCode + "%"})
        )::int as n
      `;
      expect(hit?.n).toBe(0);
    });

    it("refuses self when the address is the actor's own", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const before = await userCount();
      await expectIdentityError(grantAs(actor, actor.email, ["platform_support"]), "self");
      expect(await userCount()).toBe(before);
    });

    it("refuses already_operator for an active role and for a pending role inside its window, creating no user", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const active = await seedOperator("active", ["platform_support"]);
      const pending = await seedPending("pending", "platform_admin", { windowOpen: true });
      const before = await userCount();

      await expectIdentityError(
        grantAs(actor, active.email, ["platform_admin", "platform_support"]),
        "already_operator",
      );
      await expectIdentityError(
        grantAs(actor, pending.email, ["platform_admin"]),
        "already_operator",
      );
      expect(await userCount()).toBe(before);
    });

    it("adds a role to an active operator: pending, passkeys kept, and the new code activates it at once", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"], { passkeys: 2 });

      const res = await grantAs(actor, target.email, ["platform_admin"]);

      expect(res.userId).toBe(target.userId);
      expect(await opsPasskeyCount(target.userId)).toBe(2);
      expect(await grantsFor(target.userId)).toEqual([
        { role_key: "platform_admin", activated: false, revoked: false },
        { role_key: "platform_support", activated: true, revoked: false },
      ]);

      const mail = capturingMail();
      await startOperatorEnrolment(identity, kms, KEY_ARN, mail, {
        email: target.email,
        now: NOW,
      });
      const verified = await verifyOperatorEnrolment(identity, kms, KEY_ARN, {
        email: target.email,
        emailCode: mail.sent[0]!.code,
        enrolmentCode: res.enrolmentCode,
        opsRpId: OPS_RP,
        now: NOW,
      });
      expect(verified).toEqual({ kind: "activated" });
      expect(await grantsFor(target.userId)).toEqual([
        { role_key: "platform_admin", activated: true, revoked: false },
        { role_key: "platform_support", activated: true, revoked: false },
      ]);
    });

    it("allows a grant when the only pending grant's window has closed, and the clean-up row has no actor or ticket", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const stale = await seedPending("stale", "platform_support", { windowOpen: false });

      const res = await grantAs(actor, stale.email, ["platform_support"]);

      expect(res.userId).toBe(stale.userId);
      const events = await eventsFor(stale.userId);
      // Written in one transaction at one instant, so the order among them is not fixed.
      expect(events.map((e) => e.action).sort()).toEqual(["granted", "revoked"]);
      expect(events.find((e) => e.action === "revoked")).toMatchObject({
        actor_user_id: null,
        ticket_reference: null,
      });
      expect(events.find((e) => e.action === "granted")).toMatchObject({
        actor_user_id: actor.userId,
        ticket_reference: TICKET,
      });
    });

    it("refuses enrolment_open for a different role while a pending grant is inside its window, and keeps the passkeys", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const target = await seedPending("open", "platform_support", {
        windowOpen: true,
        passkeys: 1,
      });
      await expectIdentityError(grantAs(actor, target.email, ["platform_admin"]), "enrolment_open");
      expect(await opsPasskeyCount(target.userId)).toBe(1);
      expect(await eventsFor(target.userId)).toEqual([]);
    });

    it("D1: refuses forbidden when platform_security is requested and the actor lacks it, creating no user", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const before = await userCount();
      await expectIdentityError(
        grantAs(actor, `new-${randomUUID().slice(0, 8)}@example.test`, ["platform_security"]),
        "forbidden",
      );
      expect(await userCount()).toBe(before);
    });

    it("D1: refuses forbidden when the target holds a live platform_security grant and the actor lacks it", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_security"]);
      await expectIdentityError(grantAs(actor, target.email, ["platform_support"]), "forbidden");
      const pending = await seedPending("pending-sec", "platform_security", { windowOpen: true });
      await expectIdentityError(grantAs(actor, pending.email, ["platform_support"]), "forbidden");
    });

    it("D1: lets an actor who holds platform_security grant platform_security", async () => {
      const actor = await seedOperator("actor", ["platform_security"]);
      const res = await grantAs(actor, `new-${randomUUID().slice(0, 8)}@example.test`, [
        "platform_security",
      ]);
      expect((await grantsFor(res.userId)).map((g) => g.role_key)).toEqual(["platform_security"]);
    });

    it("refuses forbidden when the actor holds no active grant", async () => {
      const actor = await seedPending("pending-actor", "platform_admin", { windowOpen: true });
      await expectIdentityError(
        grantAs(actor, `new-${randomUUID().slice(0, 8)}@example.test`, ["platform_support"]),
        "forbidden",
      );
    });

    it("refuses forbidden when the actor holds only platform_support", async () => {
      const actor = await seedOperator("support", ["platform_support"]);
      const before = await userCount();
      await expectIdentityError(
        grantAs(actor, `new-${randomUUID().slice(0, 8)}@example.test`, ["platform_support"]),
        "forbidden",
      );
      expect(await userCount()).toBe(before);
    });

    it("refuses a ticket outside the format", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      await expectIdentityError(
        grantOperatorAs(identity, kms, KEY_ARN, {
          actorUserId: actor.userId,
          email: `new-${randomUUID().slice(0, 8)}@example.test`,
          roleKeys: ["platform_support"],
          ticketReference: "no spaces!",
          opsRpId: OPS_RP,
          now: NOW,
        }),
        "invalid_input",
      );
    });

    it("leaves the one-off grantOperator's rows without actor or ticket", async () => {
      const target = await seedUser("oneoff");
      await grantOperator(identity, kms, KEY_ARN, {
        userId: target.userId,
        roleKeys: ["platform_admin"],
        enrolmentCode: "A".repeat(26),
        opsRpId: OPS_RP,
        now: NOW,
      });
      expect(await eventsFor(target.userId)).toEqual([
        {
          action: "granted",
          role_key: "platform_admin",
          user_id: target.userId,
          actor_user_id: null,
          ticket_reference: null,
        },
      ]);
    });

    it("the one-off grantOperator waits on the roster lock", async () => {
      const target = await seedUser("oneoff");
      const holder = holdRosterLock();
      await holder.held;
      const call = grantOperator(identity, kms, KEY_ARN, {
        userId: target.userId,
        roleKeys: ["platform_admin"],
        enrolmentCode: "A".repeat(26),
        opsRpId: OPS_RP,
        now: NOW,
      });
      try {
        await waitFor(async () => (await rosterWaiters()) === 1, "one-off to wait on the roster");
      } finally {
        holder.release();
        await holder.done;
      }
      await call;
    });
  });

  describe("revokeOperatorAs", () => {
    it("revokes every live grant, ends operator and enrolment sessions, deletes ops passkeys, and stamps the rows", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support", "platform_admin"], {
        passkeys: 2,
      });
      await createSession(identity, kms, KEY_ARN, {
        userId: target.userId,
        now: NOW,
        kind: "operator",
        absoluteExpiresAt: new Date(NOW.getTime() + 8 * HOUR),
      });
      await createSession(identity, kms, KEY_ARN, {
        userId: target.userId,
        now: NOW,
        kind: "enrolment",
      });

      await revokeAs(actor, target);

      expect((await grantsFor(target.userId)).every((g) => g.revoked)).toBe(true);
      expect(await opsPasskeyCount(target.userId)).toBe(0);
      const [live] = await direct<{ n: number }[]>`
        select count(*)::int as n from identity.sessions
        where user_id = ${target.userId} and revoked_at is null
      `;
      expect(live?.n).toBe(0);
      const events = await eventsFor(target.userId);
      expect(events.map((e) => e.action)).toEqual(["revoked", "revoked"]);
      for (const event of events) {
        expect(event.actor_user_id).toBe(actor.userId);
        expect(event.ticket_reference).toBe(TICKET);
      }
    });

    it("refuses self", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      await expectIdentityError(revokeAs(actor, actor), "self");
    });

    it("refuses self when the target id is written in upper case", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const upper = { ...actor, userId: actor.userId.toUpperCase() };
      await expectIdentityError(revokeAs(actor, upper), "self");
    });

    it("refuses not_operator for a user with no live grant", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const nobody = await seedUser("nobody");
      await expectIdentityError(revokeAs(actor, nobody), "not_operator");
    });

    it("D1: refuses forbidden when the target holds a live platform_security grant and the actor lacks it", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      await seedOperator("other-sec", ["platform_security"]);
      const target = await seedOperator("target", ["platform_security"], { passkeys: 2 });
      await expectIdentityError(revokeAs(actor, target), "forbidden");
      expect(await opsPasskeyCount(target.userId)).toBe(2);
    });

    it("refuses forbidden when the actor holds only platform_support", async () => {
      const actor = await seedOperator("support", ["platform_support"]);
      const target = await seedOperator("target", ["platform_support"], { passkeys: 2 });
      await expectIdentityError(revokeAs(actor, target), "forbidden");
      expect(await opsPasskeyCount(target.userId)).toBe(2);
    });

    it("D5: refuses last_holder when the target is the last active platform_admin", async () => {
      const actor = await seedOperator("actor", ["platform_security"]);
      const target = await seedOperator("target", ["platform_admin"], { passkeys: 2 });
      await expectIdentityError(revokeAs(actor, target), "last_holder");
      expect((await grantsFor(target.userId)).every((g) => !g.revoked)).toBe(true);
      expect(await opsPasskeyCount(target.userId)).toBe(2);
    });

    it("D5: allows revoking a platform_admin when another active platform_admin remains", async () => {
      const actor = await seedOperator("actor", ["platform_security"]);
      await seedOperator("other-admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_admin"]);
      await revokeAs(actor, target);
      expect((await grantsFor(target.userId)).every((g) => g.revoked)).toBe(true);
    });

    it("D5 concurrency: two revokes of the last two platform_admin holders wait on the roster lock, then one succeeds and one is last_holder", async () => {
      const actor = await seedOperator("actor", ["platform_security"]);
      const a1 = await seedOperator("admin-1", ["platform_admin"]);
      const a2 = await seedOperator("admin-2", ["platform_admin"]);

      const holder = holdRosterLock();
      await holder.held;
      let results: PromiseSettledResult<void>[];
      try {
        const calls = [revokeAs(actor, a1), revokeAs(actor, a2)];
        const settled = Promise.allSettled(calls);
        await waitFor(async () => (await rosterWaiters()) === 2, "two waiters on the roster lock");
        await waitFor(async () => (await advisoryWaiterSessions()) === 2, "two advisory waiters");
        holder.release();
        await holder.done;
        results = await settled;
      } finally {
        holder.release();
      }

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toBeInstanceOf(IdentityError);
      expect((rejected[0]!.reason as IdentityError).code).toBe("last_holder");
      const [left] = await direct<{ n: number }[]>`
        select count(*)::int as n from identity.operator_grants
        where role_key = 'platform_admin' and revoked_at is null and activated_at is not null
      `;
      expect(left?.n).toBe(1);
    });

    it("stale actor: an actor revoked while the call waited for the roster lock is refused as forbidden", async () => {
      const actor = await seedOperator("actor", ["platform_security"]);
      const target = await seedOperator("target", ["platform_support"], { passkeys: 2 });

      let release!: () => void;
      const proceed = new Promise<void>((resolve) => {
        release = resolve;
      });
      let markHeld!: () => void;
      const held = new Promise<void>((resolve) => {
        markHeld = resolve;
      });
      const holderDone = holderSql.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended('operator:roster', 0))`;
        markHeld();
        await proceed;
        await revokeInTransaction(tx, { userId: actor.userId, opsRpId: OPS_RP, now: NOW });
      });
      await held;

      const call = revokeAs(actor, target);
      const outcome = call.then(
        () => null,
        (e: unknown) => e,
      );
      try {
        await waitFor(async () => (await advisoryWaiterSessions()) === 1, "the call to wait");
      } finally {
        release();
      }
      await holderDone;

      const error = await outcome;
      expect(error).toBeInstanceOf(IdentityError);
      expect((error as IdentityError).code).toBe("forbidden");
      expect((await grantsFor(target.userId)).every((g) => !g.revoked)).toBe(true);
      expect(await opsPasskeyCount(target.userId)).toBe(2);
    });
  });

  describe("recoverOperatorAs", () => {
    it("refuses forbidden when the actor does not hold platform_security", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"]);
      await expectIdentityError(recoverAs(actor, target, ["platform_support"]), "forbidden");
    });

    it("revokes everything, writes recovery_regrant and new grants with actor and ticket, and returns a new code", async () => {
      const actor = await seedOperator("actor", ["platform_security"]);
      await seedOperator("other-admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_admin"], { passkeys: 2 });
      await createSession(identity, kms, KEY_ARN, {
        userId: target.userId,
        now: NOW,
        kind: "operator",
        absoluteExpiresAt: new Date(NOW.getTime() + 8 * HOUR),
      });

      const res = await recoverAs(actor, target, ["platform_admin", "platform_support"]);

      expect(res.userId).toBe(target.userId);
      expect(normaliseEnrolmentCode(res.enrolmentCode)).toBe(res.enrolmentCode);
      expect(res.enrolmentExpiresAt).toEqual(new Date(NOW.getTime() + 24 * HOUR));
      expect(await opsPasskeyCount(target.userId)).toBe(0);
      const [live] = await direct<{ n: number }[]>`
        select count(*)::int as n from identity.sessions
        where user_id = ${target.userId} and revoked_at is null
      `;
      expect(live?.n).toBe(0);
      const events = await eventsFor(target.userId);
      // Written in one transaction at one instant, so the order among them is not fixed.
      expect(events.map((e) => e.action).sort()).toEqual([
        "granted",
        "granted",
        "recovery_regrant",
        "revoked",
      ]);
      for (const event of events) {
        expect(event.actor_user_id).toBe(actor.userId);
        expect(event.ticket_reference).toBe(TICKET);
      }
      const grants = await direct<{ role_key: string; activated: boolean }[]>`
        select role_key, activated_at is not null as activated
        from identity.operator_grants
        where user_id = ${target.userId} and revoked_at is null
        order by role_key
      `;
      expect(grants).toEqual([
        { role_key: "platform_admin", activated: false },
        { role_key: "platform_support", activated: false },
      ]);
    });

    it("refuses self and not_operator", async () => {
      const actor = await seedOperator("actor", ["platform_security"]);
      const nobody = await seedUser("nobody");
      await expectIdentityError(recoverAs(actor, actor, ["platform_security"]), "self");
      const upper = { ...actor, userId: actor.userId.toUpperCase() };
      await expectIdentityError(recoverAs(actor, upper, ["platform_security"]), "self");
      await expectIdentityError(recoverAs(actor, nobody, ["platform_support"]), "not_operator");
    });

    it("D5: refuses last_holder when the target is the only active platform_admin", async () => {
      const actor = await seedOperator("actor", ["platform_security"]);
      const target = await seedOperator("target", ["platform_admin"], { passkeys: 2 });
      await expectIdentityError(recoverAs(actor, target, ["platform_admin"]), "last_holder");
      expect(await opsPasskeyCount(target.userId)).toBe(2);
    });
  });
});
