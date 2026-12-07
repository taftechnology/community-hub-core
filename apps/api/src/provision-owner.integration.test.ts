import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { findOwner } from "@community-hub/access";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  findOrCreateUserByEmail,
  findUserByEmail,
  startEmailOtp,
  verifyEmailOtp,
  type OtpMail,
} from "@community-hub/identity";

import type { KmsPort } from "@community-hub/crypto";

import { runProvisionOwner, type ProvisionOwnerResult } from "./provision-owner.js";

/** Captures the last code the OTP flow would have mailed, like the identity suite's own fake. */
class MemoryMail implements OtpMail {
  last: { to: string; code: string } | undefined;

  send(input: { to: string; code: string }): Promise<void> {
    this.last = input;
    return Promise.resolve();
  }
}

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const ARN =
  "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:ch-test-provision-owner-ab12CD";
const NOW = new Date("2026-10-13T00:00:00+11:00");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

type Conns = {
  platform: ReturnType<typeof createPlaintextPlatformSql>;
  app: ReturnType<typeof createPlaintextAppSql>;
  identity: ReturnType<typeof createPlaintextIdentitySql>;
  kms: ReturnType<typeof createLocalKmsPort>;
};

function connect(runtime: Runtime): Conns {
  return {
    platform: createPlaintextPlatformSql(roleUrl(runtime, "platform")),
    app: createPlaintextAppSql(roleUrl(runtime, "app")),
    identity: createPlaintextIdentitySql(roleUrl(runtime, "identity")),
    kms: createLocalKmsPort(),
  };
}

async function closeConns(conns: Conns): Promise<void> {
  await Promise.all([
    conns.platform.end({ timeout: 1 }),
    conns.app.end({ timeout: 1 }),
    conns.identity.end({ timeout: 1 }),
  ]);
}

/** Identity rows carry no org scope, so each test that counts them starts from empty. */
async function clearIdentity(conns: Conns): Promise<void> {
  await conns.identity`delete from identity.setup_codes`;
  await conns.identity`delete from identity.backup_codes`;
  await conns.identity`delete from identity.totp_credentials`;
  await conns.identity`delete from identity.sessions`;
  await conns.identity`delete from identity.passkey_credentials`;
  await conns.identity`delete from identity.passkey_challenges`;
  await conns.identity`delete from identity.otp_challenges`;
  await conns.identity`delete from identity.users`;
  await conns.identity`delete from identity.identity_keys`;
}

function provision(
  conns: Conns,
  payload: { organisationSlug: string; communitySlug: string; email: string },
): Promise<ProvisionOwnerResult> {
  return runProvisionOwner({
    source: { PROVISION_SECRET_ARN: ARN },
    readSecret: async () => JSON.stringify(payload),
    platform: conns.platform,
    app: conns.app,
    identity: conns.identity,
    kms: conns.kms,
    keyArn: KEY_ARN,
    now: () => NOW,
  });
}

async function scopeBySlug(
  conns: Conns,
  organisationSlug: string,
  communitySlug: string,
): Promise<{ orgId: string; communityId: string } | null> {
  const org = await conns.platform<{ id: string }[]>`
    select id::text as id from platform.organisations where slug = ${organisationSlug}
  `;
  const community = await conns.platform<{ id: string }[]>`
    select id::text as id from platform.communities where slug = ${communitySlug}
  `;
  if (org[0] === undefined || community[0] === undefined) {
    return null;
  }
  return { orgId: org[0].id, communityId: community[0].id };
}

async function grantCounts(
  conns: Conns,
  scope: { orgId: string; communityId: string },
): Promise<{ organisation: number; community: number }> {
  return withAppTransaction(conns.app, scope, async (tx) => {
    const organisation = await tx<{ n: number; role_key: string }[]>`
      select count(*)::int as n, max(role_key) as role_key from app.organisation_role_grants
    `;
    const community = await tx<{ n: number; role_key: string }[]>`
      select count(*)::int as n, max(role_key) as role_key from app.community_role_grants
    `;
    return {
      organisation: organisation[0]?.n ?? 0,
      community: community[0]?.n ?? 0,
    };
  });
}

async function identityUserCount(conns: Conns): Promise<number> {
  const rows = await conns.identity<{ n: number }[]>`select count(*)::int as n from identity.users`;
  return rows[0]?.n ?? 0;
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

describe("runProvisionOwner against the test database", () => {
  it("creates the tenant, the identity user, and both owner grants on a fresh run", async () => {
    const conns = connect(loadRuntime());
    try {
      await clearIdentity(conns);
      const result = await provision(conns, {
        organisationSlug: "prov-fresh-org",
        communitySlug: "prov-fresh-com",
        email: "owner@example.com",
      });
      expect(result).toEqual({ exitCode: 0, stdout: "created\n", stderr: "" });

      const scope = await scopeBySlug(conns, "prov-fresh-org", "prov-fresh-com");
      expect(scope).not.toBeNull();
      expect(await identityUserCount(conns)).toBe(1);
      const grants = await grantCounts(conns, scope!);
      expect(grants).toEqual({ organisation: 1, community: 1 });
      // The grants belong to the identity user the command created.
      const owner = await withAppTransaction(conns.app, scope!, (tx) => findOwner(tx));
      const user = await findUserByEmail(conns.identity, conns.kms, KEY_ARN, {
        email: "owner@example.com",
      });
      expect(owner).not.toBeNull();
      expect(user).toEqual({ userId: owner!.userId });
    } finally {
      await closeConns(conns);
    }
  });

  it("is a no-op on a second run with the same email", async () => {
    const conns = connect(loadRuntime());
    try {
      await clearIdentity(conns);
      const payload = {
        organisationSlug: "prov-idem-org",
        communitySlug: "prov-idem-com",
        email: "owner@example.com",
      };
      expect((await provision(conns, payload)).stdout).toBe("created\n");

      const scope = await scopeBySlug(conns, "prov-idem-org", "prov-idem-com");
      const before = {
        identity: await identityUserCount(conns),
        grants: await grantCounts(conns, scope!),
      };

      const second = await provision(conns, payload);
      expect(second).toEqual({ exitCode: 0, stdout: "already_bootstrapped\n", stderr: "" });

      // Nothing was created or changed anywhere.
      const orgs = await conns.platform<{ n: number }[]>`
        select count(*)::int as n from platform.organisations where slug = 'prov-idem-org'
      `;
      const communities = await conns.platform<{ n: number }[]>`
        select count(*)::int as n from platform.communities where slug = 'prov-idem-com'
      `;
      expect(orgs[0]?.n).toBe(1);
      expect(communities[0]?.n).toBe(1);
      expect(await identityUserCount(conns)).toBe(before.identity);
      expect(await grantCounts(conns, scope!)).toEqual(before.grants);
    } finally {
      await closeConns(conns);
    }
  });

  it("refuses a second run naming a different email and creates no identity.users row", async () => {
    const conns = connect(loadRuntime());
    try {
      await clearIdentity(conns);
      expect(
        (
          await provision(conns, {
            organisationSlug: "prov-diff-org",
            communitySlug: "prov-diff-com",
            email: "first@example.com",
          })
        ).stdout,
      ).toBe("created\n");

      // REGRESSION PIN: the bug this spec revision fixed was that a second run with a
      // different email silently created a stray identity.users row while succeeding.
      // Capture the count, re-run with a different email, assert it refuses AND the
      // identity.users count is unchanged — not merely that the exit code is 1.
      const beforeUsers = await identityUserCount(conns);
      expect(beforeUsers).toBe(1);

      const second = await provision(conns, {
        organisationSlug: "prov-diff-org",
        communitySlug: "prov-diff-com",
        email: "second@example.com",
      });
      expect(second).toEqual({ exitCode: 1, stdout: "", stderr: "owner\n" });
      expect(await identityUserCount(conns)).toBe(beforeUsers);
    } finally {
      await closeConns(conns);
    }
  });

  it("refuses when the named community belongs to a different organisation and creates nothing", async () => {
    const conns = connect(loadRuntime());
    try {
      await clearIdentity(conns);
      // Establish community "prov-mismatch-com" under organisation "prov-mismatch-a".
      expect(
        (
          await provision(conns, {
            organisationSlug: "prov-mismatch-a",
            communitySlug: "prov-mismatch-com",
            email: "owner@example.com",
          })
        ).stdout,
      ).toBe("created\n");
      const usersAfterSetup = await identityUserCount(conns);

      // Now name the same community but a different organisation slug.
      const result = await provision(conns, {
        organisationSlug: "prov-mismatch-b",
        communitySlug: "prov-mismatch-com",
        email: "owner@example.com",
      });
      expect(result).toEqual({ exitCode: 1, stdout: "", stderr: "organisation\n" });

      // No organisation "prov-mismatch-b" was created, and no new identity user.
      const orgs = await conns.platform<{ n: number }[]>`
        select count(*)::int as n from platform.organisations where slug = 'prov-mismatch-b'
      `;
      expect(orgs[0]?.n).toBe(0);
      expect(await identityUserCount(conns)).toBe(usersAfterSetup);
    } finally {
      await closeConns(conns);
    }
  });

  it("refuses when both organisations exist and the named one does not own the community, touching nothing under it", async () => {
    const conns = connect(loadRuntime());
    try {
      await clearIdentity(conns);
      // Organisation A: a full successful run with its own community and owner.
      expect(
        (
          await provision(conns, {
            organisationSlug: "prov-dual-a",
            communitySlug: "prov-dual-a-com",
            email: "owner-a@example.com",
          })
        ).stdout,
      ).toBe("created\n");
      // Organisation B: a genuinely separate, already-provisioned row with its own owner.
      // Unlike the single-org mismatch test above, B really exists in platform.organisations.
      expect(
        (
          await provision(conns, {
            organisationSlug: "prov-dual-b",
            communitySlug: "prov-dual-b-com",
            email: "owner-b@example.com",
          })
        ).stdout,
      ).toBe("created\n");

      const scopeB = await scopeBySlug(conns, "prov-dual-b", "prov-dual-b-com");
      const ownerBBefore = await withAppTransaction(conns.app, scopeB!, (tx) => findOwner(tx));
      const grantsBBefore = await grantCounts(conns, scopeB!);
      const usersBefore = await identityUserCount(conns);

      // Name organisation B (real) together with organisation A's community (owned by A, not B).
      // The organisationId equality check is the only thing that refuses this; weakening it to
      // "both non-null" would let the run proceed under B and this assertion would fail.
      const result = await provision(conns, {
        organisationSlug: "prov-dual-b",
        communitySlug: "prov-dual-a-com",
        email: "intruder@example.com",
      });
      expect(result).toEqual({ exitCode: 1, stdout: "", stderr: "organisation\n" });

      // Nothing changed under B: same owner, same grant counts, no new identity user anywhere.
      const ownerBAfter = await withAppTransaction(conns.app, scopeB!, (tx) => findOwner(tx));
      expect(ownerBAfter).toEqual(ownerBBefore);
      expect(await grantCounts(conns, scopeB!)).toEqual(grantsBBefore);
      expect(await identityUserCount(conns)).toBe(usersBefore);
    } finally {
      await closeConns(conns);
    }
  });

  it("resolves a differently-cased email to the same owner with exactly one identity.users row", async () => {
    const conns = connect(loadRuntime());
    try {
      await clearIdentity(conns);
      expect(
        (
          await provision(conns, {
            organisationSlug: "prov-case-org",
            communitySlug: "prov-case-com",
            email: "Ada@Example.com",
          })
        ).stdout,
      ).toBe("created\n");

      const scope = await scopeBySlug(conns, "prov-case-org", "prov-case-com");
      const owner = await withAppTransaction(conns.app, scope!, (tx) => findOwner(tx));

      // The claim is that the real OTP sign-in path — not a read helper — resolves the
      // lower-case address to the owner the mixed-case provisioning created. Drive the
      // exact functions a user's sign-in calls: start a code, then verify it, against a
      // real otp_challenges row and a real code match. The session's user is the proof.
      const mail = new MemoryMail();
      await startEmailOtp(conns.identity, conns.kms, KEY_ARN, mail, {
        email: "ada@example.com",
        now: NOW,
      });
      const session = await verifyEmailOtp(conns.identity, conns.kms, KEY_ARN, {
        email: "ada@example.com",
        code: mail.last!.code,
        now: new Date(NOW.getTime() + 60 * 1000),
      });
      expect(session).not.toBeNull();
      expect(session!.userId).toBe(owner!.userId);
      expect(await identityUserCount(conns)).toBe(1);

      // Secondary corroboration: the read helper agrees with the OTP session's user.
      const resolved = await findUserByEmail(conns.identity, conns.kms, KEY_ARN, {
        email: "ada@example.com",
      });
      expect(resolved).toEqual({ userId: owner!.userId });
    } finally {
      await closeConns(conns);
    }
  });

  it("keeps organisation A's new grants invisible to organisation B's scoped transaction", async () => {
    const conns = connect(loadRuntime());
    try {
      await clearIdentity(conns);
      expect(
        (
          await provision(conns, {
            organisationSlug: "prov-iso-a",
            communitySlug: "prov-iso-a-com",
            email: "owner-a@example.com",
          })
        ).stdout,
      ).toBe("created\n");
      // Organisation B exists but has no owner provisioned.
      expect(
        (
          await provision(conns, {
            organisationSlug: "prov-iso-b",
            communitySlug: "prov-iso-b-com",
            email: "owner-b@example.com",
          })
        ).stdout,
      ).toBe("created\n");

      const scopeA = await scopeBySlug(conns, "prov-iso-a", "prov-iso-a-com");
      const scopeB = await scopeBySlug(conns, "prov-iso-b", "prov-iso-b-com");
      const ownerA = await withAppTransaction(conns.app, scopeA!, (tx) => findOwner(tx));

      // Organisation B's scoped transaction sees its own owner, never organisation A's.
      const seenFromB = await withAppTransaction(conns.app, scopeB!, async (tx) => {
        const owner = await findOwner(tx);
        const rowsOfA = await tx<{ n: number }[]>`
          select count(*)::int as n
          from app.organisation_role_grants
          where user_id = ${ownerA!.userId}::uuid
        `;
        return { ownerUserId: owner?.userId, rowsOfA: rowsOfA[0]?.n ?? 0 };
      });
      expect(seenFromB.ownerUserId).not.toBe(ownerA!.userId);
      expect(seenFromB.rowsOfA).toBe(0);
    } finally {
      await closeConns(conns);
    }
  });

  it("pin 41: the new owner's row is marked", async () => {
    const conns = connect(loadRuntime());
    try {
      await clearIdentity(conns);
      const result = await provision(conns, {
        organisationSlug: "prov-pin41-org",
        communitySlug: "prov-pin41-com",
        email: "owner-pin41@example.test",
      });
      expect(result).toEqual({ exitCode: 0, stdout: "created\n", stderr: "" });

      const user = await findUserByEmail(conns.identity, conns.kms, KEY_ARN, {
        email: "owner-pin41@example.test",
      });
      expect(user).not.toBeNull();
      const rows = await conns.identity<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${user!.userId}
      `;
      expect(rows[0]?.setup_code_required_at).toBeInstanceOf(Date);
    } finally {
      await closeConns(conns);
    }
  });

  it("pin 40: exit 1, in_use on stderr, no membership", async () => {
    const conns = connect(loadRuntime());
    try {
      await clearIdentity(conns);
      const existing = await findOrCreateUserByEmail(conns.identity, conns.kms, KEY_ARN, {
        email: "owner-pin40@example.test",
      });
      await conns.identity`
        insert into identity.totp_credentials (id, user_id, secret, confirmed_at, created_at)
        values (
          ${newId()},
          ${existing.userId},
          ${crypto.getRandomValues(new Uint8Array(32))},
          ${NOW},
          ${NOW}
        )
      `;

      const result = await provision(conns, {
        organisationSlug: "prov-pin40-org",
        communitySlug: "prov-pin40-com",
        email: "owner-pin40@example.test",
      });
      expect(result).toEqual({ exitCode: 1, stdout: "", stderr: "in_use\n" });

      const scope = await scopeBySlug(conns, "prov-pin40-org", "prov-pin40-com");
      expect(scope).not.toBeNull();
      const owner = await withAppTransaction(conns.app, scope!, (tx) => findOwner(tx));
      expect(owner).toBeNull();
      expect(await grantCounts(conns, scope!)).toEqual({ organisation: 0, community: 0 });
      const memberships = await withAppTransaction(conns.app, scope!, async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n from app.organisation_members
        `;
        return rows[0]?.n ?? 0;
      });
      expect(memberships).toBe(0);

      const userRows = await conns.identity<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${existing.userId}
      `;
      expect(userRows[0]?.setup_code_required_at).toBeNull();
      expect(await identityUserCount(conns)).toBe(1);
    } finally {
      await closeConns(conns);
    }
  });

  it("marks an existing factor-less user and leaves owner and already_bootstrapped unchanged", async () => {
    const conns = connect(loadRuntime());
    try {
      await clearIdentity(conns);
      const preExisting = await findOrCreateUserByEmail(conns.identity, conns.kms, KEY_ARN, {
        email: "pre-existing@example.test",
      });

      const first = await provision(conns, {
        organisationSlug: "prov-pre-org",
        communitySlug: "prov-pre-com",
        email: "pre-existing@example.test",
      });
      expect(first).toEqual({ exitCode: 0, stdout: "created\n", stderr: "" });

      const userRows = await conns.identity<{ setup_code_required_at: Date | null }[]>`
        select setup_code_required_at from identity.users where id = ${preExisting.userId}
      `;
      expect(userRows[0]?.setup_code_required_at).toBeInstanceOf(Date);

      const second = await provision(conns, {
        organisationSlug: "prov-pre-org",
        communitySlug: "prov-pre-com",
        email: "pre-existing@example.test",
      });
      expect(second).toEqual({ exitCode: 0, stdout: "already_bootstrapped\n", stderr: "" });

      const mismatch = await provision(conns, {
        organisationSlug: "prov-pre-org",
        communitySlug: "prov-pre-com",
        email: "other-person@example.test",
      });
      expect(mismatch).toEqual({ exitCode: 1, stdout: "", stderr: "owner\n" });
    } finally {
      await closeConns(conns);
    }
  });
});

describe("runProvisionOwner proof path against the test database", () => {
  const DOMAIN = "inbox.staging.example.test";
  const PROOF_EMAIL = "proof-owner-abcd@inbox.staging.example.test";
  const CODE = "WXYZ-2345-6723-ABCD";
  const CODE_RAW = "WXYZ23456723ABCD";

  // Other suites in this package delete identity.users without clearing these rows first.
  afterAll(async () => {
    const runtime = loadRuntime();
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    const conns = connect(runtime);
    try {
      await direct`delete from identity.second_factor_events`;
      await clearIdentity(conns);
    } finally {
      await closeConns(conns);
      await direct.end({ timeout: 1 });
    }
  });

  function proofRun(
    conns: Conns,
    payload: { organisationSlug: string; communitySlug: string },
    kms: KmsPort = conns.kms,
  ): Promise<ProvisionOwnerResult> {
    return runProvisionOwner({
      source: { PROVISION_SECRET_ARN: ARN },
      readSecret: async () =>
        JSON.stringify({ ...payload, email: PROOF_EMAIL, proof: { setupCode: CODE } }),
      platform: conns.platform,
      app: conns.app,
      identity: conns.identity,
      kms,
      keyArn: KEY_ARN,
      now: () => NOW,
      environment: "staging",
      proofInboxDomain: DOMAIN,
    });
  }

  function noFourCharRunOfCode(text: string): void {
    for (let i = 0; i + 4 <= CODE_RAW.length; i += 1) {
      expect(text).not.toContain(CODE_RAW.slice(i, i + 4));
    }
  }

  it("stores the code and its event, and prints only created", async () => {
    const conns = connect(loadRuntime());
    try {
      await clearIdentity(conns);
      const result = await proofRun(conns, {
        organisationSlug: "prov-proof-org",
        communitySlug: "prov-proof-com",
      });
      expect(result).toEqual({ exitCode: 0, stdout: "created\n", stderr: "" });
      noFourCharRunOfCode(result.stdout);
      noFourCharRunOfCode(result.stderr);

      const user = await findUserByEmail(conns.identity, conns.kms, KEY_ARN, {
        email: PROOF_EMAIL,
      });
      const codes = await conns.identity<{ n: number; issued_by: string }[]>`
        select count(*)::int as n, max(issued_by::text) as issued_by
        from identity.setup_codes where user_id = ${user!.userId}
      `;
      expect(codes[0]).toEqual({ n: 1, issued_by: user!.userId });
      const events = await conns.identity<{ actor: string | null }[]>`
        select actor_user_id::text as actor from identity.second_factor_events
        where user_id = ${user!.userId} and event = 'setup_code_issued_by_provision'
      `;
      expect(events).toEqual([{ actor: null }]);

      const scope = await scopeBySlug(conns, "prov-proof-org", "prov-proof-com");
      expect(await grantCounts(conns, scope!)).toEqual({ organisation: 1, community: 1 });
    } finally {
      await closeConns(conns);
    }
  });

  it("issues nothing on a rerun once the owner is bootstrapped", async () => {
    const conns = connect(loadRuntime());
    try {
      await clearIdentity(conns);
      const payload = { organisationSlug: "prov-proof-re-org", communitySlug: "prov-proof-re-com" };
      expect((await proofRun(conns, payload)).stdout).toBe("created\n");
      const before = await conns.identity<{ n: number }[]>`
        select count(*)::int as n from identity.second_factor_events
        where event = 'setup_code_issued_by_provision'
      `;
      const second = await proofRun(conns, payload);
      expect(second).toEqual({ exitCode: 0, stdout: "already_bootstrapped\n", stderr: "" });
      const after = await conns.identity<{ n: number }[]>`
        select count(*)::int as n from identity.second_factor_events
        where event = 'setup_code_issued_by_provision'
      `;
      expect(after[0]?.n).toBe(before[0]?.n);
    } finally {
      await closeConns(conns);
    }
  });

  it("leaves no owner grant when the issue throws, and a rerun completes", async () => {
    const conns = connect(loadRuntime());
    try {
      await clearIdentity(conns);
      const payload = {
        organisationSlug: "prov-proof-fail-org",
        communitySlug: "prov-proof-fail-com",
      };
      // Fails the key derivation inside the issue (the first KMS use after the user exists).
      let armed = true;
      const flaky: KmsPort = {
        generateDataKey: (...args) => conns.kms.generateDataKey(...args),
        decrypt: async (...args) => {
          if (armed) {
            const rows = await conns.identity<{ n: number }[]>`
              select count(*)::int as n from identity.users
            `;
            if ((rows[0]?.n ?? 0) > 0) {
              throw new Error(`kms failed ${CODE_RAW}`);
            }
          }
          return conns.kms.decrypt(...args);
        },
      };
      const failed = await proofRun(conns, payload, flaky);
      expect(failed.exitCode).toBe(1);
      expect(failed.stdout).toBe("");
      expect(failed.stderr).toBe("proof_code\n");
      noFourCharRunOfCode(`${failed.stdout}${failed.stderr}`);

      const scope = await scopeBySlug(conns, "prov-proof-fail-org", "prov-proof-fail-com");
      expect(scope).not.toBeNull();
      expect(await withAppTransaction(conns.app, scope!, (tx) => findOwner(tx))).toBeNull();
      expect(await grantCounts(conns, scope!)).toEqual({ organisation: 0, community: 0 });

      armed = false;
      const rerun = await proofRun(conns, payload, flaky);
      expect(rerun).toEqual({ exitCode: 0, stdout: "created\n", stderr: "" });
      expect(await grantCounts(conns, scope!)).toEqual({ organisation: 1, community: 1 });
    } finally {
      await closeConns(conns);
    }
  });
});
