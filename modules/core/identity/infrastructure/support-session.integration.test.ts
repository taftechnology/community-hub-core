import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import type { Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { insertIdentityUser } from "./identity-user.js";
import {
  endOperatorSession,
  recordPlatformOperatorEvent,
  refreshOperatorSession,
} from "./operator.js";
import { createSession, readSession } from "./session.js";
import {
  claimSupportHandoff,
  endSupportSession,
  listSupportSessions,
  peekSupportHandoff,
  readOperatorFamily,
  readSupportSession,
  startSupportSession,
} from "./support-session.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const NOW = new Date("2026-12-14T10:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const ORG = "11111111-1111-4111-8111-111111111111";
const COMMUNITY = "22222222-2222-4222-8222-222222222222";

type Runtime = { productOnlyUrl: string; passwords: { identity: string } };

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

describe("admin (support) sessions", () => {
  const kms = createLocalKmsPort();
  const runtime = loadRuntime();
  let direct: Sql;
  let identity: Sql;

  beforeAll(async () => {
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    const password = encodeURIComponent(runtime.passwords.identity);
    identity = createPlaintextIdentitySql(
      `postgres://identity:${password}@127.0.0.1:5432/hub_product_only`,
    );
  });

  afterAll(async () => {
    await clean();
    await identity.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  async function clean(): Promise<void> {
    await direct`delete from identity.support_handoffs`;
    await direct`delete from identity.operator_events`;
    await direct`delete from identity.operator_grants`;
    await direct`delete from identity.sessions`;
    await direct`delete from identity.passkey_credentials`;
    await direct`delete from identity.otp_challenges`;
    await direct`delete from identity.identity_keys`;
    await direct`delete from identity.users`;
  }

  beforeEach(clean);

  async function seedOperator(): Promise<{
    userId: string;
    accessToken: string;
    refreshToken: string;
    family: string;
  }> {
    const { userId } = await insertIdentityUser(identity, kms, KEY_ARN, {
      email: `op-${randomBytes(6).toString("hex")}@example.test`,
    });
    await identity`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at, enrolment_expires_at, activated_at
      ) values (
        ${newId()}, ${userId}, 'platform_support', ${randomBytes(32)},
        ${new Date(NOW.getTime() - 48 * HOUR)}, ${new Date(NOW.getTime() - 24 * HOUR)},
        ${new Date(NOW.getTime() - 47 * HOUR)}
      )
    `;
    const tokens = await createSession(identity, kms, KEY_ARN, {
      userId,
      now: NOW,
      kind: "operator",
      absoluteExpiresAt: new Date(NOW.getTime() + 8 * HOUR),
    });
    const family = await readOperatorFamily(identity, kms, KEY_ARN, {
      accessToken: tokens.accessToken,
      now: NOW,
    });
    expect(family).not.toBeNull();
    return {
      userId,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      family: family!.family,
    };
  }

  async function open(operator: { userId: string; family: string }, now = NOW) {
    return startSupportSession(identity, kms, KEY_ARN, {
      operatorFamily: operator.family,
      operatorUserId: operator.userId,
      orgId: ORG,
      communityId: COMMUNITY,
      now,
    });
  }

  async function claimed(operator: { userId: string; family: string }) {
    const started = await open(operator);
    const claim = await claimSupportHandoff(identity, kms, KEY_ARN, {
      code: started.handoffCode,
      now: new Date(NOW.getTime() + 5_000),
    });
    expect(claim).not.toBeNull();
    return { started, claim: claim! };
  }

  it("hands a code over once, then refuses it", async () => {
    const operator = await seedOperator();
    const started = await open(operator);
    const first = await claimSupportHandoff(identity, kms, KEY_ARN, {
      code: started.handoffCode,
      now: new Date(NOW.getTime() + 5_000),
    });
    expect(first).toMatchObject({ orgId: ORG, communityId: COMMUNITY, userId: operator.userId });
    const second = await claimSupportHandoff(identity, kms, KEY_ARN, {
      code: started.handoffCode,
      now: new Date(NOW.getTime() + 6_000),
    });
    expect(second).toBeNull();
    const stored = await direct<
      { code_hash: Uint8Array }[]
    >`select code_hash from identity.support_handoffs`;
    expect(Buffer.from(stored[0]!.code_hash).toString("base64url")).not.toBe(started.handoffCode);
  });

  it("peeks at a code's community without using it up", async () => {
    const operator = await seedOperator();
    const started = await open(operator);
    const at = new Date(NOW.getTime() + 5_000);
    const peeked = await peekSupportHandoff(identity, kms, KEY_ARN, {
      code: started.handoffCode,
      now: at,
    });
    expect(peeked).toEqual({ orgId: ORG, communityId: COMMUNITY });
    expect(
      await claimSupportHandoff(identity, kms, KEY_ARN, { code: started.handoffCode, now: at }),
    ).not.toBeNull();
    expect(
      await peekSupportHandoff(identity, kms, KEY_ARN, { code: started.handoffCode, now: at }),
    ).toBeNull();
  });

  it("refuses a code after 60 seconds", async () => {
    const operator = await seedOperator();
    const started = await open(operator);
    const late = await claimSupportHandoff(identity, kms, KEY_ARN, {
      code: started.handoffCode,
      now: new Date(NOW.getTime() + 61_000),
    });
    expect(late).toBeNull();
  });

  it("refuses a code when the operator signed out first", async () => {
    const operator = await seedOperator();
    const started = await open(operator);
    await endOperatorSession(identity, kms, KEY_ARN, {
      accessToken: operator.accessToken,
      now: NOW,
    });
    const answer = await claimSupportHandoff(identity, kms, KEY_ARN, {
      code: started.handoffCode,
      now: new Date(NOW.getTime() + 5_000),
    });
    expect(answer).toBeNull();
  });

  it("refuses to start for a signed-out operator", async () => {
    const operator = await seedOperator();
    await endOperatorSession(identity, kms, KEY_ARN, {
      accessToken: operator.accessToken,
      now: NOW,
    });
    await expect(open(operator)).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("keeps reading after the operator's session is refreshed, and ends with the family", async () => {
    const operator = await seedOperator();
    const { claim } = await claimed(operator);
    const at = new Date(NOW.getTime() + 20 * 60 * 1000);
    const rotated = await refreshOperatorSession(identity, kms, KEY_ARN, {
      refreshToken: operator.refreshToken,
      now: at,
    });
    expect(rotated).not.toBeNull();
    const read = await readSupportSession(identity, kms, KEY_ARN, {
      accessToken: claim.accessToken,
      now: new Date(at.getTime() + 1_000),
    });
    expect(read).toMatchObject({ userId: operator.userId, orgId: ORG, communityId: COMMUNITY });

    await endOperatorSession(identity, kms, KEY_ARN, {
      accessToken: rotated!.accessToken,
      now: new Date(at.getTime() + 2_000),
    });
    expect(
      await readSupportSession(identity, kms, KEY_ARN, {
        accessToken: claim.accessToken,
        now: new Date(at.getTime() + 3_000),
      }),
    ).toBeNull();
  });

  it("is not ended by an idle ops tab whose access token has lapsed", async () => {
    const operator = await seedOperator();
    const { claim } = await claimed(operator);
    const later = new Date(NOW.getTime() + 3 * HOUR);
    expect(
      await readSupportSession(identity, kms, KEY_ARN, {
        accessToken: claim.accessToken,
        now: later,
      }),
    ).not.toBeNull();
  });

  it("ends when the operator's absolute lifetime ends", async () => {
    const operator = await seedOperator();
    const { claim } = await claimed(operator);
    const over = new Date(NOW.getTime() + 8 * HOUR + 1_000);
    expect(
      await readSupportSession(identity, kms, KEY_ARN, {
        accessToken: claim.accessToken,
        now: over,
      }),
    ).toBeNull();
  });

  it("ends when the operator's grant is revoked", async () => {
    const operator = await seedOperator();
    const { claim } = await claimed(operator);
    await direct`update identity.operator_grants set revoked_at = ${NOW.toISOString()}::timestamptz where user_id = ${operator.userId}`;
    expect(
      await readSupportSession(identity, kms, KEY_ARN, {
        accessToken: claim.accessToken,
        now: new Date(NOW.getTime() + 10_000),
      }),
    ).toBeNull();
  });

  it("is refused by readSession with its default kinds, and by any other session kind's read", async () => {
    const operator = await seedOperator();
    const { claim } = await claimed(operator);
    expect(
      await readSession(identity, kms, KEY_ARN, { accessToken: claim.accessToken, now: NOW }),
    ).toBeNull();
    expect(
      await readSupportSession(identity, kms, KEY_ARN, {
        accessToken: operator.accessToken,
        now: NOW,
      }),
    ).toBeNull();
  });

  it("lists the operator's own open sessions and ends only the operator's own", async () => {
    const mine = await seedOperator();
    const { claim } = await claimed(mine);
    const other = await seedOperator();
    const listed = await listSupportSessions(identity, {
      operatorUserId: mine.userId,
      now: new Date(NOW.getTime() + 10_000),
    });
    expect(listed.map((s) => s.sessionId)).toEqual([claim.sessionId]);
    expect(await listSupportSessions(identity, { operatorUserId: other.userId, now: NOW })).toEqual(
      [],
    );
    expect(
      await endSupportSession(identity, {
        sessionId: claim.sessionId,
        operatorUserId: other.userId,
        now: NOW,
      }),
    ).toBeNull();
    expect(
      await endSupportSession(identity, {
        sessionId: claim.sessionId,
        operatorUserId: mine.userId,
        now: NOW,
      }),
    ).toMatchObject({ orgId: ORG, communityId: COMMUNITY });
    expect(
      await readSupportSession(identity, kms, KEY_ARN, {
        accessToken: claim.accessToken,
        now: NOW,
      }),
    ).toBeNull();
  });

  it("fails the database check for a support row with no community", async () => {
    const operator = await seedOperator();
    await expect(
      direct`
        insert into identity.sessions (
          id, user_id, refresh_family, access_hash, refresh_hash, access_expires_at,
          refresh_expires_at, kind, absolute_expires_at, support_org_id, operator_family
        ) values (
          ${newId()}, ${operator.userId}, ${newId()}, ${randomBytes(32)}, ${randomBytes(32)},
          ${new Date(NOW.getTime() + HOUR).toISOString()}::timestamptz, ${new Date(NOW.getTime() + HOUR).toISOString()}::timestamptz, 'support',
          ${new Date(NOW.getTime() + HOUR).toISOString()}::timestamptz, ${ORG}, ${operator.family}
        )
      `,
    ).rejects.toMatchObject({ constraint_name: "sessions_support_binding" });
  });

  it("writes the admin session operator events with their targets", async () => {
    const operator = await seedOperator();
    await recordPlatformOperatorEvent(identity, {
      operatorUserId: operator.userId,
      action: "admin_session_started",
      targetOrganisationId: ORG,
      targetCommunityId: COMMUNITY,
      ticketReference: "OPS-1234",
      now: NOW,
    });
    await recordPlatformOperatorEvent(identity, {
      operatorUserId: operator.userId,
      action: "admin_session_ended",
      targetOrganisationId: ORG,
      targetCommunityId: COMMUNITY,
      subjectKey: "incomplete",
      now: NOW,
    });
    await expect(
      recordPlatformOperatorEvent(identity, {
        operatorUserId: operator.userId,
        action: "admin_session_ended",
        targetOrganisationId: ORG,
        targetCommunityId: COMMUNITY,
        ticketReference: "OPS-1234",
        subjectKey: "incomplete",
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});
