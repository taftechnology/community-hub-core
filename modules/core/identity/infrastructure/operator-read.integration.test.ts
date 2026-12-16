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
import { insertIdentityUser } from "./identity-user.js";
import { appendOperatorEvent, type OperatorAction } from "./operator.js";
import { findOperatorByEmail, listOperatorEvents, listOperators } from "./operator-read.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const OPS_RP = "ops.example.test";
const NOW = new Date("2026-12-07T10:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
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

describe("operator reads", () => {
  const kms = createLocalKmsPort();
  const runtime = loadRuntime();
  let direct: Sql;
  let identity: Sql;

  beforeAll(async () => {
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    identity = createPlaintextIdentitySql(identityUrl(runtime));
  });

  afterAll(async () => {
    await clean();
    await identity.end({ timeout: 1 });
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

  async function addGrant(
    userId: string,
    role: PlatformRoleKey,
    opts: { activated?: boolean; windowOpen?: boolean; revoked?: boolean; grantedAt?: Date },
  ): Promise<void> {
    const grantedAt = opts.grantedAt ?? new Date(NOW.getTime() - 48 * HOUR);
    const expires = opts.windowOpen
      ? new Date(NOW.getTime() + 12 * HOUR)
      : new Date(NOW.getTime() - 1 * HOUR);
    const activatedAt = opts.activated ? new Date(grantedAt.getTime() + HOUR) : null;
    const revokedAt = opts.revoked ? new Date(NOW.getTime() - HOUR) : null;
    await identity`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at, enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, ${role}, ${randomBytes(32)}, ${grantedAt}, ${expires}, ${activatedAt}, ${revokedAt}
      )
    `;
  }

  async function addPasskeys(userId: string, count: number, rpId: string): Promise<void> {
    for (let i = 0; i < count; i++) {
      await identity`
        insert into identity.passkey_credentials (id, user_id, credential_id, cose_key, sign_count, rp_id)
        values (${newId()}, ${userId}, ${randomBytes(32)}, ${randomBytes(32)}, 0, ${rpId})
      `;
    }
  }

  async function addEvent(input: {
    userId: string;
    action: OperatorAction;
    at: Date;
    actorUserId?: string;
    targetUserId?: string;
    roleKey?: PlatformRoleKey;
    ticket?: string;
    requestId?: string;
  }): Promise<string> {
    return identity.begin((tx) =>
      appendOperatorEvent(tx, {
        userId: input.userId,
        action: input.action,
        actorUserId: input.actorUserId,
        targetUserId: input.targetUserId,
        roleKey: input.roleKey,
        ticketReference: input.ticket,
        requestId: input.requestId,
        now: input.at,
      }),
    );
  }

  describe("listOperators", () => {
    it("lists one row per user with a live grant, with role statuses, ops passkeys, last sign-in and newest grant", async () => {
      const viewer = await seedUser("viewer");
      await addGrant(viewer.userId, "platform_admin", { activated: true });
      await addPasskeys(viewer.userId, 2, OPS_RP);
      await addPasskeys(viewer.userId, 3, "auth.example.test");

      const mixed = await seedUser("mixed");
      const older = new Date(NOW.getTime() - 5 * DAY);
      const newer = new Date(NOW.getTime() - 2 * DAY);
      await addGrant(mixed.userId, "platform_support", { activated: true, grantedAt: older });
      await addGrant(mixed.userId, "platform_security", { windowOpen: true, grantedAt: newer });
      await addGrant(mixed.userId, "platform_admin", { windowOpen: false, grantedAt: older });
      await addEvent({
        userId: mixed.userId,
        action: "signed_in",
        at: new Date(NOW.getTime() - 3 * DAY),
      });
      await addEvent({
        userId: mixed.userId,
        action: "signed_in",
        at: new Date(NOW.getTime() - 1 * DAY),
      });
      await addEvent({
        userId: mixed.userId,
        action: "sign_in_refused",
        at: new Date(NOW.getTime() - HOUR),
      });

      const revoked = await seedUser("revoked");
      await addGrant(revoked.userId, "platform_support", { activated: true, revoked: true });
      await seedUser("nobody");

      const rows = await listOperators(identity, {
        viewerUserId: viewer.userId,
        opsRpId: OPS_RP,
        now: NOW,
      });

      expect(rows.map((r) => r.userId).sort()).toEqual([viewer.userId, mixed.userId].sort());
      const me = rows.find((r) => r.userId === viewer.userId);
      expect(me).toMatchObject({ isYou: true, passkeyCount: 2, lastSignedInAt: null });
      expect(me?.roles).toEqual([
        expect.objectContaining({ roleKey: "platform_admin", status: "active" }),
      ]);
      const other = rows.find((r) => r.userId === mixed.userId);
      expect(other?.isYou).toBe(false);
      expect(other?.passkeyCount).toBe(0);
      expect(other?.lastSignedInAt).toEqual(new Date(NOW.getTime() - 1 * DAY));
      expect(other?.grantedAt).toEqual(newer);
      const statuses = Object.fromEntries((other?.roles ?? []).map((r) => [r.roleKey, r.status]));
      expect(statuses).toEqual({
        platform_support: "active",
        platform_security: "pending",
        platform_admin: "window_closed",
      });
    });

    it("holds no address and no fixture address in the result", async () => {
      const viewer = await seedUser("viewer");
      await addGrant(viewer.userId, "platform_admin", { activated: true });
      const rows = await listOperators(identity, {
        viewerUserId: viewer.userId,
        opsRpId: OPS_RP,
        now: NOW,
      });
      expect(rows).toHaveLength(1);
      const text = JSON.stringify(rows);
      expect(text).not.toContain("@");
      expect(text).not.toContain(viewer.email);
      expect(Object.keys(rows[0] ?? {}).sort()).toEqual([
        "grantedAt",
        "isYou",
        "lastSignedInAt",
        "passkeyCount",
        "revokedAt",
        "roles",
        "userId",
      ]);
    });
  });

  describe("findOperatorByEmail", () => {
    it("finds an operator by address, whatever its case or padding", async () => {
      const op = await seedUser("finder");
      await addGrant(op.userId, "platform_support", { windowOpen: true });
      const found = await findOperatorByEmail(identity, kms, KEY_ARN, {
        email: `  ${op.email.toUpperCase()} `,
      });
      expect(found).toEqual({ userId: op.userId });
    });

    it("answers null for an unknown address and for a user with no live grant", async () => {
      const revoked = await seedUser("gone");
      await addGrant(revoked.userId, "platform_support", { activated: true, revoked: true });
      const plain = await seedUser("plain");
      expect(
        await findOperatorByEmail(identity, kms, KEY_ARN, { email: "nobody@example.test" }),
      ).toBeNull();
      expect(
        await findOperatorByEmail(identity, kms, KEY_ARN, { email: revoked.email }),
      ).toBeNull();
      expect(await findOperatorByEmail(identity, kms, KEY_ARN, { email: plain.email })).toBeNull();
    });
  });

  describe("listOperatorEvents", () => {
    async function seedMany(userId: string, count: number, start: Date): Promise<string[]> {
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        ids.push(
          await addEvent({
            userId,
            action: "sign_in_refused",
            at: new Date(start.getTime() - i * 1000),
          }),
        );
      }
      return ids;
    }

    it("returns newest first and pages by an opaque keyset cursor that is stable across inserts", async () => {
      const u = await seedUser("pager");
      // Same timestamp for several rows to exercise the id tie-break.
      const same = new Date(NOW.getTime() - HOUR);
      for (let i = 0; i < 3; i++) {
        await addEvent({ userId: u.userId, action: "sign_in_refused", at: same });
      }
      await seedMany(u.userId, 4, new Date(NOW.getTime() - 2 * HOUR));

      const page1 = await listOperatorEvents(identity, {
        includeRoutine: true,
        limit: 2,
        now: NOW,
      });
      // The page boundary falls inside the three rows that share one timestamp.
      expect(page1.items).toHaveLength(2);
      expect(page1.nextCursor).not.toBeNull();
      expect(page1.nextCursor).not.toContain("@");

      // A newer row arrives between pages: it must not shift page 2.
      await addEvent({
        userId: u.userId,
        action: "sign_in_refused",
        at: new Date(NOW.getTime() - 1000),
      });

      const page2 = await listOperatorEvents(identity, {
        includeRoutine: true,
        limit: 10,
        cursor: page1.nextCursor!,
        now: NOW,
      });
      expect(page2.items).toHaveLength(5);
      expect(page2.nextCursor).toBeNull();

      const all = [...page1.items, ...page2.items];
      expect(new Set(all.map((e) => e.id)).size).toBe(7);
      for (let i = 1; i < all.length; i++) {
        const prev = all[i - 1]!;
        const cur = all[i]!;
        const before =
          prev.occurredAt.getTime() > cur.occurredAt.getTime() ||
          (prev.occurredAt.getTime() === cur.occurredAt.getTime() && prev.id > cur.id);
        expect(before).toBe(true);
      }
    });

    it("matches subjectId on the operator, the actor and the target", async () => {
      const actor = await seedUser("actor");
      const target = await seedUser("target");
      const bystander = await seedUser("bystander");
      const at = new Date(NOW.getTime() - HOUR);
      await addEvent({ userId: actor.userId, action: "sign_in_refused", at });
      await addEvent({
        userId: target.userId,
        action: "granted",
        roleKey: "platform_support",
        actorUserId: actor.userId,
        ticket: TICKET,
        at,
      });
      await addEvent({
        userId: actor.userId,
        action: "second_factor_reset",
        targetUserId: target.userId,
        ticket: TICKET,
        at,
      });
      await addEvent({ userId: bystander.userId, action: "sign_in_refused", at });

      const forActor = await listOperatorEvents(identity, {
        subjectId: actor.userId,
        includeRoutine: true,
        limit: 50,
        now: NOW,
      });
      expect(forActor.items).toHaveLength(3);
      const forTarget = await listOperatorEvents(identity, {
        subjectId: target.userId,
        includeRoutine: true,
        limit: 50,
        now: NOW,
      });
      expect(forTarget.items).toHaveLength(2);
      const forBystander = await listOperatorEvents(identity, {
        subjectId: bystander.userId,
        includeRoutine: true,
        limit: 50,
        now: NOW,
      });
      expect(forBystander.items).toHaveLength(1);
    });

    it("leaves out routine sign-ins and sign-outs unless asked, and keeps refused sign-ins", async () => {
      const u = await seedUser("routine");
      const at = new Date(NOW.getTime() - HOUR);
      await addEvent({ userId: u.userId, action: "signed_in", at });
      await addEvent({ userId: u.userId, action: "signed_out", at });
      await addEvent({ userId: u.userId, action: "sign_in_refused", at });

      const quiet = await listOperatorEvents(identity, {
        includeRoutine: false,
        limit: 50,
        now: NOW,
      });
      expect(quiet.items.map((e) => e.action)).toEqual(["sign_in_refused"]);
      const loud = await listOperatorEvents(identity, {
        includeRoutine: true,
        limit: 50,
        now: NOW,
      });
      expect(loud.items).toHaveLength(3);
    });

    it("filters by target organisation, newest first, with a cursor, and by action (sign-ins even with routine off)", async () => {
      const u = await seedUser("orgfilter");
      const orgA = newId();
      const orgB = newId();
      const at = (minutes: number) => new Date(NOW.getTime() - minutes * 60 * 1000);
      const ids: string[] = [];
      for (const [org, minutes] of [
        [orgA, 50],
        [orgB, 40],
        [orgA, 30],
        [orgA, 20],
      ] as const) {
        ids.push(
          await identity.begin((tx) =>
            appendOperatorEvent(tx, {
              userId: u.userId,
              action: "organisation_update",
              targetOrganisationId: org,
              now: at(minutes),
            }),
          ),
        );
      }
      await addEvent({ userId: u.userId, action: "signed_in", at: at(10) });
      await addEvent({ userId: u.userId, action: "sign_in_refused", at: at(5) });

      const first = await listOperatorEvents(identity, {
        organisationId: orgA,
        includeRoutine: false,
        limit: 2,
        now: NOW,
      });
      expect(first.items.map((e) => e.id)).toEqual([ids[3], ids[2]]);
      expect(first.nextCursor).not.toBeNull();
      const second = await listOperatorEvents(identity, {
        organisationId: orgA,
        includeRoutine: false,
        limit: 2,
        cursor: first.nextCursor!,
        now: NOW,
      });
      expect(second.items.map((e) => e.id)).toEqual([ids[0]]);
      expect(second.nextCursor).toBeNull();
      // A different organisation sees only its own.
      const other = await listOperatorEvents(identity, {
        organisationId: orgB,
        includeRoutine: false,
        limit: 10,
        now: NOW,
      });
      expect(other.items.map((e) => e.id)).toEqual([ids[1]]);

      const signIns = await listOperatorEvents(identity, {
        action: "signed_in",
        includeRoutine: false,
        limit: 10,
        now: NOW,
      });
      expect(signIns.items.map((e) => e.action)).toEqual(["signed_in"]);
      const none = await listOperatorEvents(identity, {
        organisationId: orgA,
        action: "signed_in",
        includeRoutine: false,
        limit: 10,
        now: NOW,
      });
      expect(none.items).toEqual([]);
    });

    it("clamps a limit above 100 to 100", async () => {
      const u = await seedUser("clamp");
      for (let i = 0; i < 105; i++) {
        await addEvent({
          userId: u.userId,
          action: "sign_in_refused",
          at: new Date(NOW.getTime() - i * 1000),
        });
      }
      const page = await listOperatorEvents(identity, {
        includeRoutine: true,
        limit: 500,
        now: NOW,
      });
      expect(page.items).toHaveLength(100);
      expect(page.nextCursor).not.toBeNull();
    });

    it("covers the last 30 days on the first page and goes further back by cursor", async () => {
      const u = await seedUser("window");
      const recent = await addEvent({
        userId: u.userId,
        action: "sign_in_refused",
        at: new Date(NOW.getTime() - 10 * DAY),
      });
      const old1 = await addEvent({
        userId: u.userId,
        action: "sign_in_refused",
        at: new Date(NOW.getTime() - 40 * DAY),
      });
      const old2 = await addEvent({
        userId: u.userId,
        action: "sign_in_refused",
        at: new Date(NOW.getTime() - 90 * DAY),
      });

      const first = await listOperatorEvents(identity, {
        includeRoutine: true,
        limit: 50,
        now: NOW,
      });
      expect(first.items.map((e) => e.id)).toEqual([recent]);
      expect(first.nextCursor).not.toBeNull();

      const second = await listOperatorEvents(identity, {
        includeRoutine: true,
        limit: 1,
        cursor: first.nextCursor!,
        now: NOW,
      });
      expect(second.items.map((e) => e.id)).toEqual([old1]);
      expect(second.nextCursor).not.toBeNull();
      const third = await listOperatorEvents(identity, {
        includeRoutine: true,
        limit: 1,
        cursor: second.nextCursor!,
        now: NOW,
      });
      expect(third.items.map((e) => e.id)).toEqual([old2]);
      expect(third.nextCursor).toBeNull();
    });

    it("gives a cursor when the 30-day window is empty but older rows exist, and none when nothing is older", async () => {
      const u = await seedUser("emptywin");
      const empty = await listOperatorEvents(identity, {
        includeRoutine: true,
        limit: 50,
        now: NOW,
      });
      expect(empty).toEqual({ items: [], nextCursor: null });
      const old = await addEvent({
        userId: u.userId,
        action: "sign_in_refused",
        at: new Date(NOW.getTime() - 60 * DAY),
      });
      const first = await listOperatorEvents(identity, {
        includeRoutine: true,
        limit: 50,
        now: NOW,
      });
      expect(first.items).toEqual([]);
      expect(first.nextCursor).not.toBeNull();
      const next = await listOperatorEvents(identity, {
        includeRoutine: true,
        limit: 50,
        cursor: first.nextCursor!,
        now: NOW,
      });
      expect(next.items.map((e) => e.id)).toEqual([old]);
    });

    it("returns actorUserId null for an old-shape granted row and for a clean-up revoke", async () => {
      const actor = await seedUser("actor");
      const target = await seedUser("target");
      const at = new Date(NOW.getTime() - HOUR);
      await addEvent({ userId: target.userId, action: "granted", roleKey: "platform_support", at });
      await addEvent({
        userId: target.userId,
        action: "revoked",
        roleKey: "platform_support",
        at: new Date(at.getTime() + 1000),
      });
      await addEvent({
        userId: target.userId,
        action: "granted",
        roleKey: "platform_admin",
        actorUserId: actor.userId,
        ticket: TICKET,
        at: new Date(at.getTime() + 2000),
      });
      const page = await listOperatorEvents(identity, {
        includeRoutine: true,
        limit: 50,
        now: NOW,
      });
      const byRole = page.items.map((e) => [e.action, e.roleKey, e.actorUserId]);
      expect(byRole).toEqual([
        ["granted", "platform_admin", actor.userId],
        ["revoked", "platform_support", null],
        ["granted", "platform_support", null],
      ]);
    });

    it("selects a named column list and holds no address", async () => {
      const u = await seedUser("shape");
      const requestId = randomUUID();
      await addEvent({
        userId: u.userId,
        action: "sign_in_refused",
        at: new Date(NOW.getTime() - HOUR),
        requestId,
      });
      const page = await listOperatorEvents(identity, {
        includeRoutine: true,
        limit: 50,
        now: NOW,
      });
      expect(Object.keys(page.items[0] ?? {}).sort()).toEqual(
        [
          "action",
          "actorUserId",
          "id",
          "occurredAt",
          "requestId",
          "roleKey",
          "targetCommunityId",
          "targetOrganisationId",
          "targetUserId",
          "ticketReference",
          "userId",
        ].sort(),
      );
      expect(page.items[0]?.requestId).toBe(requestId);
      const text = JSON.stringify(page);
      expect(text).not.toContain("@");
      expect(text).not.toContain(u.email);
    });

    it("rejects a malformed cursor or subject id", async () => {
      const impossible = Buffer.from(
        JSON.stringify({ t: "2026-13-01T00:00:00.000000Z", i: randomUUID() }),
        "utf8",
      ).toString("base64url");
      for (const input of [
        { cursor: "not-a-cursor" },
        { cursor: impossible },
        { subjectId: "not-a-uuid" },
      ]) {
        const error: unknown = await listOperatorEvents(identity, {
          includeRoutine: true,
          limit: 10,
          now: NOW,
          ...input,
        }).then(
          () => null,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(IdentityError);
        expect((error as IdentityError).code).toBe("invalid_input");
      }
    });
  });
});
