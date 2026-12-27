import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccessError,
  acceptInvitation,
  bootstrapOwner,
  createInvitation,
  grantRole,
  holdsPermission,
  linkUser,
} from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  confirmEmailChange,
  readSession,
  startEmailChange,
  startEmailOtp,
  verifyEmailOtp,
  type OtpMail,
  type OtpMailPurpose,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
} from "@community-hub/identity";
import { createPerson } from "@community-hub/people";
import { withRequest } from "@community-hub/kernel";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { identityInvitationAddresses } from "./invitation-addresses.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

function uniqueTail(): string {
  return newId().replaceAll("-", "").slice(16, 28);
}

class MemoryOtpMail implements OtpMail {
  last: { to: string; code: string; purpose: OtpMailPurpose } | undefined;

  send(input: { to: string; code: string; purpose: OtpMailPurpose }): Promise<void> {
    this.last = input;
    return Promise.resolve();
  }
}

class MemoryNotice implements SecondFactorNotice {
  calls: { to: string; kind: SecondFactorNoticeKind }[] = [];

  send(input: { to: string; kind: SecondFactorNoticeKind }): Promise<void> {
    this.calls.push(input);
    return Promise.resolve();
  }
}

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("email change with access grants, links, and invitations", () => {
  const runtime = loadRuntime();
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const identitySql = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
  const platformSql = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const appSql = createPlaintextAppSql(roleUrl(runtime, "app"));
  const kms = createLocalKmsPort();

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identitySql as never);
    }
    if (role === "platform") {
      return run(platformSql as never);
    }
    return run(appSql as never);
  };

  async function cleanAll(): Promise<void> {
    await direct`delete from identity.email_changes`;
    await direct`delete from identity.invitation_emails`;
    await direct`delete from identity.session_events`;
    await direct`delete from identity.second_factor_events`;
    await direct`delete from identity.operator_events`;
    await direct`delete from identity.operator_grants`;
    await identitySql`delete from identity.setup_codes`;
    await identitySql`delete from identity.backup_codes`;
    await identitySql`delete from identity.totp_credentials`;
    await identitySql`delete from identity.sessions`;
    await identitySql`delete from identity.passkey_credentials`;
    await identitySql`delete from identity.passkey_challenges`;
    await identitySql`delete from identity.otp_challenges`;
    await identitySql`delete from identity.users`;
    await identitySql`delete from identity.identity_keys`;
  }

  async function createOrgAndCommunity() {
    const organisationId = newId();
    const communityId = newId();
    const slug = `ec-${uniqueTail()}`;
    await platformSql.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${organisationId}, ${slug}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}, ${organisationId}, ${slug}, 'au')
      `;
    });
    return { organisationId, communityId };
  }

  afterAll(async () => {
    await cleanAll();
    await identitySql.end({ timeout: 1 });
    await platformSql.end({ timeout: 1 });
    await appSql.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  // Pin 51
  it("profile-settings pin 51: a grant and a user link of A are unchanged by the email change", async () => {
    const t0 = new Date("2026-12-09T12:00:00.000Z");
    const tFresh = new Date(t0.getTime() + 30_000);
    const t1 = new Date(tFresh.getTime() + 5_000);
    await cleanAll();

    const scope = await createOrgAndCommunity();
    const ownerTokens = await signInWithTotpInProcess(
      identitySql,
      kms,
      KEY_ARN,
      `owner-${uniqueTail()}@example.test`,
      t0,
    );
    const oldEmailA = `member-a-${uniqueTail()}@example.test`;
    const newEmailA = `member-a-new-${uniqueTail()}@example.test`;
    const tokensA = await signInWithTotpInProcess(identitySql, kms, KEY_ARN, oldEmailA, t0);
    const freshTokensA = await signInWithTotpInProcess(
      identitySql,
      kms,
      KEY_ARN,
      oldEmailA,
      tFresh,
    );
    const sessA = await readSession(identitySql, kms, KEY_ARN, {
      accessToken: freshTokensA.accessToken,
      now: tFresh,
    });
    expect(sessA).not.toBeNull();

    let personId = "";
    await withRequest({ requestId: newId() }, () =>
      withAppTransaction(
        appSql,
        { orgId: scope.organisationId, communityId: scope.communityId },
        async (tx) => {
          await bootstrapOwner(tx, {
            userId: ownerTokens.userId,
            actorUserId: ownerTokens.userId,
            now: t0,
          });
          await addMember(tx, tokensA.userId);
          await grantRole(tx, {
            actorUserId: ownerTokens.userId,
            userId: tokensA.userId,
            roleKey: "community_admin",
            customRoleId: null,
            now: t0,
          });
          const createdPerson = await createPerson(tx, kms, KEY_ARN, {
            now: t0,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Alice",
            familyName: "Example",
            email: null,
            phone: null,
            actorUserId: ownerTokens.userId,
          });
          personId = createdPerson.personId;
          await linkUser(tx, {
            userId: tokensA.userId,
            personId,
            actorUserId: ownerTokens.userId,
            now: t0,
          });
        },
      ),
    );

    const mail = new MemoryOtpMail();
    const notice = new MemoryNotice();
    const started = await startEmailChange(identitySql, kms, KEY_ARN, mail, {
      userId: tokensA.userId,
      sessionId: sessA!.sessionId,
      newEmail: newEmailA,
      now: tFresh,
    });
    expect(started).toEqual({ outcome: "sent" });
    const confirmed = await confirmEmailChange(identitySql, kms, KEY_ARN, notice, {
      userId: tokensA.userId,
      keepSessionId: sessA!.sessionId,
      code: mail.last!.code,
      now: t1,
    });
    expect(confirmed).toEqual({ outcome: "changed", email: newEmailA });

    await withAppTransaction(
      appSql,
      { orgId: scope.organisationId, communityId: scope.communityId },
      async (tx) => {
        const grants = await tx<{ role_key: string; user_id: string }[]>`
          select role_key, user_id::text as user_id
          from app.community_role_grants
          where org_id = ${scope.organisationId}::uuid
            and community_id = ${scope.communityId}::uuid
            and user_id = ${tokensA.userId}::uuid
        `;
        expect(grants).toEqual([{ role_key: "community_admin", user_id: tokensA.userId }]);

        const links = await tx<{ person_id: string; user_id: string }[]>`
          select person_id::text as person_id, user_id::text as user_id
          from app.user_links
          where org_id = ${scope.organisationId}::uuid
            and community_id = ${scope.communityId}::uuid
            and user_id = ${tokensA.userId}::uuid
        `;
        expect(links).toEqual([{ person_id: personId, user_id: tokensA.userId }]);

        expect(await holdsPermission(tx, tokensA.userId, "access.users.view")).toBe(true);
      },
    );
  });

  // Pin 54
  it("profile-settings pin 54: open invitation to the old address is closed and cleared so a second account signing in with the old address cannot accept it", async () => {
    const t0 = new Date();
    const tFresh = new Date(t0.getTime() + 30_000);
    const t1 = new Date(tFresh.getTime() + 5_000);
    await cleanAll();

    const scope = await createOrgAndCommunity();
    const ownerTokens = await signInWithTotpInProcess(
      identitySql,
      kms,
      KEY_ARN,
      `owner-inv-${uniqueTail()}@example.test`,
      t0,
    );
    const oldEmailA = `invitee-old-${uniqueTail()}@example.test`;
    const newEmailA = `invitee-new-${uniqueTail()}@example.test`;
    const tokensA = await signInWithTotpInProcess(identitySql, kms, KEY_ARN, oldEmailA, t0);
    const freshTokensA = await signInWithTotpInProcess(
      identitySql,
      kms,
      KEY_ARN,
      oldEmailA,
      tFresh,
    );
    const sessA = await readSession(identitySql, kms, KEY_ARN, {
      accessToken: freshTokensA.accessToken,
      now: tFresh,
    });
    expect(sessA).not.toBeNull();

    const addresses = identityInvitationAddresses({
      checkout,
      kms,
      keyArn: KEY_ARN,
    });

    const invitationId = newId();
    let token = "";
    let code = "";
    await withRequest({ requestId: newId() }, () =>
      withAppTransaction(
        appSql,
        { orgId: scope.organisationId, communityId: scope.communityId },
        async (tx) => {
          await bootstrapOwner(tx, {
            userId: ownerTokens.userId,
            actorUserId: ownerTokens.userId,
            now: t0,
          });
          const created = await createInvitation(tx, addresses, {
            invitationId,
            actorUserId: ownerTokens.userId,
            address: oldEmailA,
            roleKey: "member",
            now: t0,
          });
          token = created.token;
          code = created.code;
        },
      ),
    );

    const mail = new MemoryOtpMail();
    const notice = new MemoryNotice();
    const started = await startEmailChange(identitySql, kms, KEY_ARN, mail, {
      userId: tokensA.userId,
      sessionId: sessA!.sessionId,
      newEmail: newEmailA,
      now: tFresh,
    });
    expect(started).toEqual({ outcome: "sent" });
    const confirmed = await confirmEmailChange(identitySql, kms, KEY_ARN, notice, {
      userId: tokensA.userId,
      keepSessionId: sessA!.sessionId,
      code: mail.last!.code,
      now: t1,
    });
    expect(confirmed).toEqual({ outcome: "changed", email: newEmailA });

    const [invEmailRow] = await identitySql<
      {
        email: Uint8Array | null;
        email_bidx: Uint8Array | null;
        dedupe_key: Uint8Array | null;
        closed_at: Date | null;
      }[]
    >`
      select email, email_bidx, dedupe_key, closed_at
      from identity.invitation_emails
      where invitation_id = ${invitationId}::uuid
    `;
    expect(invEmailRow?.email).toBeNull();
    expect(invEmailRow?.email_bidx).toBeNull();
    expect(invEmailRow?.dedupe_key).toBeNull();
    expect(invEmailRow?.closed_at).not.toBeNull();

    await startEmailOtp(identitySql, kms, KEY_ARN, mail, { email: oldEmailA, now: t1 });
    const secondAccount = await verifyEmailOtp(identitySql, kms, KEY_ARN, {
      email: oldEmailA,
      code: mail.last!.code,
      now: t1,
    });
    expect(secondAccount).not.toBeNull();
    expect(secondAccount!.userId).not.toBe(tokensA.userId);

    await expect(
      withRequest({ requestId: newId() }, () =>
        withAppTransaction(
          appSql,
          { orgId: scope.organisationId, communityId: scope.communityId },
          (tx) =>
            acceptInvitation(tx, addresses, {
              token,
              code,
              userId: secondAccount!.userId,
              now: t1,
            }),
        ),
      ),
      // The closed row has no address or code left to prove.
    ).rejects.toThrow(new AccessError("invitation_code_invalid"));
  });
});
