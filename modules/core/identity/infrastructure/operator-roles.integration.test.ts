import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import type { Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { IdentityError } from "../domain/error.js";
import type { PlatformRoleKey } from "../domain/platform-roles.js";
import { deriveIdentityEmailKeys, emailBlindIndex } from "./email-lookup.js";
import { hmac } from "./hmac.js";
import { insertIdentityUser } from "./identity-user.js";
import { changeOperatorRolesAs, grantOperatorAs, verifyOperatorEnrolment } from "./operator.js";
import { listOperators } from "./operator-read.js";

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

describe("changeOperatorRolesAs and the revoked roster", () => {
  const kms = createLocalKmsPort();
  const runtime = loadRuntime();
  let direct: Sql;
  let identity: Sql;
  let holderSql: Sql;

  beforeAll(async () => {
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    identity = createPlaintextIdentitySql(identityUrl(runtime));
    holderSql = createPlaintextIdentitySql(identityUrl(runtime));
  });

  afterAll(async () => {
    await clean();
    await identity.end({ timeout: 1 });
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
    for (let i = 0; i < (opts.passkeys ?? 0); i++) {
      await identity`
        insert into identity.passkey_credentials (id, user_id, credential_id, cose_key, sign_count, rp_id)
        values (${newId()}, ${user.userId}, ${randomBytes(32)}, ${randomBytes(32)}, 0, ${OPS_RP})
      `;
    }
    return user;
  }

  async function seedPending(label: string, role: PlatformRoleKey): Promise<Seeded> {
    const user = await seedUser(label);
    await identity`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at, enrolment_expires_at
      ) values (
        ${newId()}, ${user.userId}, ${role}, ${randomBytes(32)},
        ${new Date(NOW.getTime() - HOUR)}, ${new Date(NOW.getTime() + 12 * HOUR)}
      )
    `;
    return user;
  }

  async function passkeys(userId: string): Promise<number> {
    const [row] = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.passkey_credentials
      where user_id = ${userId} and rp_id = ${OPS_RP}
    `;
    return row?.n ?? 0;
  }

  async function liveRoles(userId: string): Promise<string[]> {
    const rows = await direct<{ role_key: string }[]>`
      select role_key from identity.operator_grants
      where user_id = ${userId} and revoked_at is null and activated_at is not null
      order by role_key
    `;
    return rows.map((r) => r.role_key);
  }

  async function events(userId: string) {
    return direct<
      {
        action: string;
        role_key: string | null;
        actor_user_id: string | null;
        ticket_reference: string | null;
      }[]
    >`
      select action, role_key, actor_user_id, ticket_reference
      from identity.operator_events
      where user_id = ${userId}
      order by role_key
    `;
  }

  function change(actor: Seeded, target: Seeded, roleKeys: readonly string[]) {
    return changeOperatorRolesAs(identity, kms, KEY_ARN, {
      actorUserId: actor.userId,
      targetUserId: target.userId,
      roleKeys,
      ticketReference: TICKET,
      now: NOW,
      requestId: randomUUID(),
    });
  }

  describe("changeOperatorRolesAs", () => {
    it("adds a role as an active grant whose window is already closed, and writes a granted event", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"], { passkeys: 1 });

      await change(actor, target, ["platform_support", "platform_admin"]);

      expect(await liveRoles(target.userId)).toEqual(["platform_admin", "platform_support"]);
      const [added] = await direct<
        { activated_at: Date; granted_at: Date; enrolment_expires_at: Date }[]
      >`
        select activated_at, granted_at, enrolment_expires_at from identity.operator_grants
        where user_id = ${target.userId} and role_key = 'platform_admin'
      `;
      expect(new Date(added!.activated_at).getTime()).toBe(NOW.getTime());
      expect(new Date(added!.granted_at).getTime()).toBe(NOW.getTime());
      expect(new Date(added!.enrolment_expires_at).getTime()).toBe(NOW.getTime());
      const list = await events(target.userId);
      expect(list).toEqual([
        {
          action: "granted",
          role_key: "platform_admin",
          actor_user_id: actor.userId,
          ticket_reference: TICKET,
        },
      ]);
      expect(await passkeys(target.userId)).toBe(1);
    });

    it("a role added by Change roles can never be used to enrol: verify refuses any code, even one that matches its hash", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"], { passkeys: 2 });
      await change(actor, target, ["platform_support", "platform_admin"]);

      // Make the best case for an attacker: the added grant's hash is the hash of a code they know,
      // and a live email one-time code exists for the address.
      const knownCode = "ABCDEFGHJKMNPQRSTVWXYZ2345";
      const { bidx } = await deriveIdentityEmailKeys(identity, kms, KEY_ARN);
      const codeHash = await hmac(
        bidx,
        "identity.operator_enrolment_code",
        new TextEncoder().encode(knownCode),
      );
      await identity`
        update identity.operator_grants set enrolment_code_hash = ${codeHash}
        where user_id = ${target.userId} and role_key = 'platform_admin'
      `;
      const emailBidxValue = await emailBlindIndex(bidx, target.email);
      const emailHash = await hmac(bidx, "identity.otp", new TextEncoder().encode("12345678"));
      await identity`
        insert into identity.otp_challenges (id, email_bidx, code_hash, attempts, expires_at, purpose)
        values (${newId()}, ${emailBidxValue}, ${emailHash}, 0, ${new Date(NOW.getTime() + HOUR)}, 'operator_enrolment')
      `;

      const result = await verifyOperatorEnrolment(identity, kms, KEY_ARN, {
        email: target.email,
        emailCode: "12345678",
        enrolmentCode: knownCode,
        opsRpId: OPS_RP,
        // Before the added grant's closed window ends, so only "already active" can refuse it.
        now: new Date(NOW.getTime() - HOUR),
      });
      expect(result).toBeNull();
      expect(
        await identity`select id from identity.sessions where user_id = ${target.userId} and kind = 'enrolment'`,
      ).toHaveLength(0);
    });

    it("removes only that role's grant: the other grant and the ops passkeys survive, with a revoked event", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      await seedOperator("other-admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support", "platform_admin"], {
        passkeys: 2,
      });

      await change(actor, target, ["platform_support"]);

      expect(await liveRoles(target.userId)).toEqual(["platform_support"]);
      expect(await passkeys(target.userId)).toBe(2);
      expect(await events(target.userId)).toEqual([
        {
          action: "revoked",
          role_key: "platform_admin",
          actor_user_id: actor.userId,
          ticket_reference: TICKET,
        },
      ]);
    });

    it("adds and removes in one change, with one event for each", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"]);
      await change(actor, target, ["platform_admin"]);
      expect(await liveRoles(target.userId)).toEqual(["platform_admin"]);
      expect((await events(target.userId)).map((e) => `${e.action}:${e.role_key}`)).toEqual([
        "granted:platform_admin",
        "revoked:platform_support",
      ]);
    });

    it("refuses self, empty, unchanged and not_active", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"]);
      await expectIdentityError(
        change(actor, actor, ["platform_admin", "platform_support"]),
        "self",
      );
      await expectIdentityError(change(actor, target, []), "empty");
      await expectIdentityError(change(actor, target, ["platform_support"]), "unchanged");
      const pending = await seedPending("pending", "platform_support");
      await expectIdentityError(change(actor, pending, ["platform_admin"]), "not_active");
      const nobody = await seedUser("nobody");
      await expectIdentityError(change(actor, nobody, ["platform_admin"]), "not_operator");
      expect(await liveRoles(target.userId)).toEqual(["platform_support"]);
    });

    it("D1: a platform_admin cannot add or remove platform_security, or change someone who holds it", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"]);
      await expectIdentityError(
        change(actor, target, ["platform_support", "platform_security"]),
        "forbidden_role",
      );
      const holder = await seedOperator("holder", ["platform_security", "platform_support"]);
      await expectIdentityError(change(actor, holder, ["platform_security"]), "forbidden_role");
      await expectIdentityError(
        change(actor, holder, ["platform_security", "platform_support", "platform_admin"]),
        "forbidden_role",
      );
      expect(await liveRoles(target.userId)).toEqual(["platform_support"]);
      expect(await liveRoles(holder.userId)).toEqual(["platform_security", "platform_support"]);
    });

    it("D1: a platform_security operator may add platform_security", async () => {
      const actor = await seedOperator("actor", ["platform_security"]);
      const target = await seedOperator("target", ["platform_support"]);
      await change(actor, target, ["platform_support", "platform_security"]);
      expect(await liveRoles(target.userId)).toEqual(["platform_security", "platform_support"]);
    });

    it("D5: refuses last_holder when removing the last active platform_admin, and allows it when another holds it", async () => {
      const actor = await seedOperator("actor", ["platform_security"]);
      const target = await seedOperator("target", ["platform_admin", "platform_support"]);
      await expectIdentityError(change(actor, target, ["platform_support"]), "last_holder");
      expect(await liveRoles(target.userId)).toEqual(["platform_admin", "platform_support"]);
      await seedOperator("second-admin", ["platform_admin"]);
      await change(actor, target, ["platform_support"]);
      expect(await liveRoles(target.userId)).toEqual(["platform_support"]);
    });

    it("refuses an actor who holds only platform_support, and an unknown or repeated role", async () => {
      const support = await seedOperator("support", ["platform_support"]);
      const target = await seedOperator("target", ["platform_support"]);
      await expectIdentityError(change(support, target, ["platform_admin"]), "forbidden");
      const actor = await seedOperator("actor", ["platform_admin"]);
      await expectIdentityError(change(actor, target, ["nonsense"]), "invalid_input");
      await expectIdentityError(
        change(actor, target, ["platform_admin", "platform_admin"]),
        "invalid_input",
      );
    });

    it("waits on the roster lock, so two changes that would each leave no admin cannot both pass", async () => {
      const actor = await seedOperator("actor", ["platform_security"]);
      const a1 = await seedOperator("admin-1", ["platform_admin", "platform_support"]);
      const a2 = await seedOperator("admin-2", ["platform_admin", "platform_support"]);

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
      await held;
      const settled = Promise.allSettled([
        change(actor, a1, ["platform_support"]),
        change(actor, a2, ["platform_support"]),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Both are queued behind the lock: nothing has changed yet.
      expect(await liveRoles(a1.userId)).toEqual(["platform_admin", "platform_support"]);
      expect(await liveRoles(a2.userId)).toEqual(["platform_admin", "platform_support"]);
      release();
      await done;
      const results = await settled;
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect((failed.reason as IdentityError).code).toBe("last_holder");
    });

    it("on the next request the removed role is gone: the roster reads only what is still live", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      await seedOperator("other-admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support", "platform_admin"]);
      await change(actor, target, ["platform_support"]);
      const roster = await listOperators(identity, {
        viewerUserId: actor.userId,
        opsRpId: OPS_RP,
        now: NOW,
      });
      const row = roster.find((r) => r.userId === target.userId);
      expect(row?.roles.map((r) => r.roleKey)).toEqual(["platform_support"]);
    });
  });

  describe("the revoked roster", () => {
    it("lists a revoked operator only with includeRevoked, with revokedAt and the roles last revoked", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      await seedOperator("second-admin", ["platform_admin"]);
      const gone = await seedOperator("gone", ["platform_support", "platform_admin"]);
      const revokedAt = new Date(NOW.getTime() - 2 * HOUR);
      await identity`
        update identity.operator_grants set revoked_at = ${revokedAt} where user_id = ${gone.userId}
      `;
      const base = { viewerUserId: actor.userId, opsRpId: OPS_RP, now: NOW };

      const without = await listOperators(identity, base);
      expect(without.some((r) => r.userId === gone.userId)).toBe(false);

      const withRevoked = await listOperators(identity, { ...base, includeRevoked: true });
      const row = withRevoked.find((r) => r.userId === gone.userId);
      expect(row?.revokedAt?.getTime()).toBe(revokedAt.getTime());
      expect(row?.roles.map((r) => r.status)).toEqual(["revoked", "revoked"]);
      expect(row?.roles.map((r) => r.roleKey).sort()).toEqual([
        "platform_admin",
        "platform_support",
      ]);
      expect(withRevoked.filter((r) => r.revokedAt === null).length).toBe(without.length);
    });

    it("lists every role of a revoked operator, revoked at different times, with revokedAt the latest and each role once", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const gone = await seedOperator("gone", ["platform_support", "platform_admin"]);
      const earlier = new Date(NOW.getTime() - 5 * HOUR);
      const later = new Date(NOW.getTime() - 2 * HOUR);
      await identity`
        update identity.operator_grants set revoked_at = ${earlier}
        where user_id = ${gone.userId} and role_key = 'platform_support'
      `;
      await identity`
        update identity.operator_grants set revoked_at = ${later}
        where user_id = ${gone.userId} and role_key = 'platform_admin'
      `;
      // The same role revoked twice over time is still listed once.
      await identity`
        insert into identity.operator_grants (
          id, user_id, role_key, enrolment_code_hash, granted_at, enrolment_expires_at, activated_at, revoked_at
        ) values (
          ${newId()}, ${gone.userId}, 'platform_support', ${randomBytes(32)},
          ${new Date(NOW.getTime() - 96 * HOUR)}, ${new Date(NOW.getTime() - 72 * HOUR)},
          ${new Date(NOW.getTime() - 95 * HOUR)}, ${new Date(NOW.getTime() - 60 * HOUR)}
        )
      `;
      const roster = await listOperators(identity, {
        viewerUserId: actor.userId,
        opsRpId: OPS_RP,
        now: NOW,
        includeRevoked: true,
      });
      const row = roster.find((r) => r.userId === gone.userId);
      expect(row?.revokedAt?.getTime()).toBe(later.getTime());
      expect(row?.roles.map((r) => r.roleKey).sort()).toEqual([
        "platform_admin",
        "platform_support",
      ]);
      expect(row?.roles.every((r) => r.status === "revoked")).toBe(true);
    });

    it("never shows a user with a live grant as revoked, even with older revoked grants", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const back = await seedOperator("back", ["platform_support"]);
      await identity`
        insert into identity.operator_grants (
          id, user_id, role_key, enrolment_code_hash, granted_at, enrolment_expires_at, activated_at, revoked_at
        ) values (
          ${newId()}, ${back.userId}, 'platform_admin', ${randomBytes(32)},
          ${new Date(NOW.getTime() - 96 * HOUR)}, ${new Date(NOW.getTime() - 72 * HOUR)},
          ${new Date(NOW.getTime() - 95 * HOUR)}, ${new Date(NOW.getTime() - 50 * HOUR)}
        )
      `;
      const roster = await listOperators(identity, {
        viewerUserId: actor.userId,
        opsRpId: OPS_RP,
        now: NOW,
        includeRevoked: true,
      });
      const rows = roster.filter((r) => r.userId === back.userId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.revokedAt).toBeNull();
      expect(rows[0]?.roles.map((r) => r.roleKey)).toEqual(["platform_support"]);
    });

    it("a revoked operator can be granted again at the same address", async () => {
      const actor = await seedOperator("actor", ["platform_admin"]);
      const gone = await seedOperator("gone", ["platform_support"]);
      await identity`
        update identity.operator_grants set revoked_at = ${NOW} where user_id = ${gone.userId}
      `;
      const issued = await grantOperatorAs(identity, kms, KEY_ARN, {
        actorUserId: actor.userId,
        email: gone.email,
        roleKeys: ["platform_support"],
        ticketReference: TICKET,
        opsRpId: OPS_RP,
        now: NOW,
      });
      expect(issued.userId).toBe(gone.userId);
    });
  });
});
