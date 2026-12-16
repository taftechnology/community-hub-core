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
import { deriveIdentityEmailKeys } from "./email-lookup.js";
import { hmac } from "./hmac.js";
import {
  OperatorEnrolmentMailUnavailable,
  type OperatorEnrolmentMail,
} from "../domain/operator-enrolment-mail.js";
import { sendEnrolmentLinkAs } from "./operator.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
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

describe("sendEnrolmentLinkAs", () => {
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

  async function seedGrant(
    user: Seeded,
    role: PlatformRoleKey,
    state: "active" | "open" | "closed",
  ): Promise<Uint8Array> {
    const hash = randomBytes(32);
    const expires = new Date(
      NOW.getTime() + (state === "open" ? 12 * HOUR : state === "closed" ? -1 * HOUR : -24 * HOUR),
    );
    await identity`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at, enrolment_expires_at, activated_at
      ) values (
        ${newId()}, ${user.userId}, ${role}, ${hash},
        ${new Date(expires.getTime() - 24 * HOUR)}, ${expires},
        ${state === "active" ? new Date(NOW.getTime() - 47 * HOUR) : null}
      )
    `;
    return hash;
  }

  async function seedOperator(label: string, role: PlatformRoleKey): Promise<Seeded> {
    const user = await seedUser(label);
    await seedGrant(user, role, "active");
    return user;
  }

  type Sent = { to: string; code: string };

  function capturingMail(): OperatorEnrolmentMail & { sent: Sent[] } {
    const sent: Sent[] = [];
    return {
      sent,
      async send(input) {
        sent.push(input);
      },
    };
  }

  function send(
    actor: Seeded,
    target: Seeded,
    mail: OperatorEnrolmentMail,
    sendTimeoutMs?: number,
  ) {
    return sendEnrolmentLinkAs(identity, kms, KEY_ARN, mail, {
      actorUserId: actor.userId,
      targetUserId: target.userId,
      ticketReference: TICKET,
      now: NOW,
      requestId: randomUUID(),
      sendTimeoutMs,
    });
  }

  async function grantRows(userId: string) {
    return direct<{ hash: Buffer; expires: string; activated: boolean }[]>`
      select enrolment_code_hash as hash, enrolment_expires_at::text as expires,
             activated_at is not null as activated
      from identity.operator_grants
      where user_id = ${userId} and revoked_at is null
      order by role_key
    `;
  }

  async function eventActions(userId: string): Promise<string[]> {
    const rows = await direct<{ action: string }[]>`
      select action from identity.operator_events where user_id = ${userId} order by occurred_at, id
    `;
    return rows.map((r) => r.action);
  }

  // The code opens a grant if its hash matches a waiting row with an open window, as enrolment checks.
  async function codeOpens(userId: string, code: string): Promise<boolean> {
    const { bidx } = await deriveIdentityEmailKeys(identity, kms, KEY_ARN);
    const hash = await hmac(
      bidx,
      "identity.operator_enrolment_code",
      new TextEncoder().encode(code),
    );
    const [row] = await identity<{ n: number }[]>`
      select count(*)::int as n from identity.operator_grants
      where user_id = ${userId} and enrolment_code_hash = ${hash}
        and revoked_at is null and activated_at is null and enrolment_expires_at > ${NOW}
    `;
    return (row?.n ?? 0) > 0;
  }

  it("renews every waiting grant row at once, for an open window and for a closed one, with two roles", async () => {
    const actor = await seedOperator("actor", "platform_admin");
    const target = await seedUser("target");
    const oldOpen = await seedGrant(target, "platform_admin", "open");
    const oldClosed = await seedGrant(target, "platform_support", "closed");
    const mail = capturingMail();

    await send(actor, target, mail);

    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.to).toBe(target.email);
    const rows = await grantRows(target.userId);
    expect(rows).toHaveLength(2);
    expect(Buffer.compare(rows[0]!.hash, rows[1]!.hash)).toBe(0);
    expect(Buffer.compare(rows[0]!.hash, Buffer.from(oldOpen))).not.toBe(0);
    expect(Buffer.compare(rows[1]!.hash, Buffer.from(oldClosed))).not.toBe(0);
    for (const row of rows) {
      expect(new Date(row.expires).getTime()).toBe(NOW.getTime() + 24 * HOUR);
    }
    expect(await codeOpens(target.userId, mail.sent[0]!.code)).toBe(true);
    expect(await eventActions(target.userId)).toEqual(["enrolment_link_sent"]);
    const [event] = await direct<{ actor_user_id: string; ticket_reference: string }[]>`
      select actor_user_id, ticket_reference from identity.operator_events
      where user_id = ${target.userId}
    `;
    expect(event).toEqual({ actor_user_id: actor.userId, ticket_reference: TICKET });
  });

  it("leaves an already active role alone and renews only the waiting one", async () => {
    const actor = await seedOperator("actor", "platform_admin");
    const target = await seedUser("target");
    await seedGrant(target, "platform_admin", "active");
    await seedGrant(target, "platform_support", "open");
    const mail = capturingMail();
    await send(actor, target, mail);
    const rows = await grantRows(target.userId);
    expect(rows.map((r) => r.activated)).toEqual([true, false]);
    expect(await codeOpens(target.userId, mail.sent[0]!.code)).toBe(true);
  });

  it("makes the old code stop working", async () => {
    const actor = await seedOperator("actor", "platform_admin");
    const target = await seedUser("target");
    await seedGrant(target, "platform_support", "open");
    const first = capturingMail();
    await send(actor, target, first);
    const second = capturingMail();
    await send(actor, target, second);
    expect(await codeOpens(target.userId, second.sent[0]!.code)).toBe(true);
    expect(await codeOpens(target.userId, first.sent[0]!.code)).toBe(false);
  });

  it("refuses already_enrolled, self, not_operator and D1 forbidden_role, and sends nothing", async () => {
    const actor = await seedOperator("actor", "platform_admin");
    const active = await seedOperator("active", "platform_support");
    const mail = capturingMail();
    await expectIdentityError(send(actor, active, mail), "already_enrolled");
    await expectIdentityError(send(actor, actor, mail), "self");
    const nobody = await seedUser("nobody");
    await expectIdentityError(send(actor, nobody, mail), "not_operator");
    const securityTarget = await seedUser("security");
    await seedGrant(securityTarget, "platform_security", "open");
    await expectIdentityError(send(actor, securityTarget, mail), "forbidden_role");
    const support = await seedOperator("support", "platform_support");
    const pending = await seedUser("pending");
    await seedGrant(pending, "platform_support", "open");
    await expectIdentityError(send(support, pending, mail), "forbidden");
    expect(mail.sent).toEqual([]);
    expect(await eventActions(securityTarget.userId)).toEqual([]);
  });

  it("D1: a platform_security operator may send to a waiting platform_security operator", async () => {
    const actor = await seedOperator("actor", "platform_security");
    const target = await seedUser("target");
    await seedGrant(target, "platform_security", "closed");
    const mail = capturingMail();
    await send(actor, target, mail);
    expect(mail.sent).toHaveLength(1);
  });

  it("rolls back when the mail fails: the old code stands, and no event is written", async () => {
    const actor = await seedOperator("actor", "platform_admin");
    const target = await seedUser("target");
    const old = await seedGrant(target, "platform_support", "open");
    const failing: OperatorEnrolmentMail = {
      send: () => Promise.reject(new OperatorEnrolmentMailUnavailable()),
    };
    await expectIdentityError(send(actor, target, failing), "email_unavailable");
    const [row] = await grantRows(target.userId);
    expect(Buffer.compare(row!.hash, Buffer.from(old))).toBe(0);
    expect(await eventActions(target.userId)).toEqual([]);
  });

  it("rolls back when the send takes longer than its timeout", async () => {
    const actor = await seedOperator("actor", "platform_admin");
    const target = await seedUser("target");
    const old = await seedGrant(target, "platform_support", "closed");
    const hanging: OperatorEnrolmentMail = { send: () => new Promise<void>(() => undefined) };
    const started = Date.now();
    await expectIdentityError(send(actor, target, hanging, 150), "email_unavailable");
    expect(Date.now() - started).toBeLessThan(3000);
    const [row] = await grantRows(target.userId);
    expect(Buffer.compare(row!.hash, Buffer.from(old))).toBe(0);
    expect(new Date(row!.expires).getTime()).toBeLessThan(NOW.getTime());
    expect(await eventActions(target.userId)).toEqual([]);
  });

  it("does not let the grant update commit before the send returns", async () => {
    const actor = await seedOperator("actor", "platform_admin");
    const target = await seedUser("target");
    const old = await seedGrant(target, "platform_support", "open");
    let seenDuringSend: Buffer | undefined;
    const peeking: OperatorEnrolmentMail = {
      async send() {
        const [row] = await grantRows(target.userId);
        seenDuringSend = row!.hash;
      },
    };
    await send(actor, target, peeking);
    // Read from another connection while the send ran, so the update was not committed yet.
    expect(Buffer.compare(seenDuringSend!, Buffer.from(old))).toBe(0);
    const [after] = await grantRows(target.userId);
    expect(Buffer.compare(after!.hash, Buffer.from(old))).not.toBe(0);
  });
});
