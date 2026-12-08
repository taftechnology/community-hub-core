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
import { findOrCreateUserByEmail, findUserByEmail } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { createImplicitOrganisation } from "@community-hub/tenancy";

import { bootstrapFirstOwner, type FirstOwnerOutcome } from "./first-owner.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const NOW = new Date("2026-12-06T00:00:00+11:00");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

const runtime = loadRuntime();
const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
const app = createPlaintextAppSql(roleUrl(runtime, "app"));
const identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
const kms = createLocalKmsPort();
const deps = { app, identity, kms, keyArn: KEY_ARN, now: () => NOW };

type Scope = { orgId: string; communityId: string };

beforeAll(async () => {
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

afterAll(async () => {
  await Promise.all([
    platform.end({ timeout: 1 }),
    app.end({ timeout: 1 }),
    identity.end({ timeout: 1 }),
  ]);
});

/** Identity rows carry no org scope, so each test that counts them starts from empty. */
async function clearIdentity(): Promise<void> {
  await identity`delete from identity.setup_codes`;
  await identity`delete from identity.backup_codes`;
  await identity`delete from identity.totp_credentials`;
  await identity`delete from identity.sessions`;
  await identity`delete from identity.passkey_credentials`;
  await identity`delete from identity.passkey_challenges`;
  await identity`delete from identity.otp_challenges`;
  await identity`delete from identity.users`;
  await identity`delete from identity.identity_keys`;
}

async function newScope(label: string): Promise<Scope> {
  const suffix = newId().slice(0, 8);
  const created = await createImplicitOrganisation(platform, {
    organisationSlug: `fo-${label}-${suffix}-org`,
    communitySlug: `fo-${label}-${suffix}-com`,
  });
  return { orgId: created.organisationId, communityId: created.communityId };
}

function run(scope: Scope, email: string): Promise<FirstOwnerOutcome> {
  // The caller owns the request context; the step opens none.
  return withRequest({ requestId: newId() }, () => bootstrapFirstOwner(deps, { ...scope, email }));
}

async function counts(scope: Scope): Promise<{ grants: number; memberships: number }> {
  return withAppTransaction(app, scope, async (tx) => {
    const grants = await tx<{ n: number }[]>`
      select (
        (select count(*) from app.organisation_role_grants) +
        (select count(*) from app.community_role_grants)
      )::int as n
    `;
    const memberships = await tx<{ n: number }[]>`
      select count(*)::int as n from app.organisation_members
    `;
    return { grants: grants[0]?.n ?? 0, memberships: memberships[0]?.n ?? 0 };
  });
}

async function markOf(userId: string): Promise<Date | null> {
  const rows = await identity<{ setup_code_required_at: Date | null }[]>`
    select setup_code_required_at from identity.users where id = ${userId}
  `;
  return rows[0]?.setup_code_required_at ?? null;
}

async function userCount(): Promise<number> {
  const rows = await identity<{ n: number }[]>`select count(*)::int as n from identity.users`;
  return rows[0]?.n ?? 0;
}

describe("bootstrapFirstOwner against the test database", () => {
  it("created: marks the new user and gives it both owner grants", async () => {
    await clearIdentity();
    const scope = await newScope("created");
    expect(await run(scope, "first@example.test")).toBe("created");

    const user = await findUserByEmail(identity, kms, KEY_ARN, { email: "first@example.test" });
    expect(user).not.toBeNull();
    // The row was created marked, never committed unmarked.
    expect(await markOf(user!.userId)).toBeInstanceOf(Date);
    const owner = await withAppTransaction(app, scope, (tx) => findOwner(tx));
    expect(owner?.userId).toBe(user!.userId);
    expect((await counts(scope)).grants).toBe(2);
  });

  it("in_use: an existing user with a factor writes no membership and no grant, and stays unmarked", async () => {
    await clearIdentity();
    const existing = await findOrCreateUserByEmail(identity, kms, KEY_ARN, {
      email: "secured@example.test",
    });
    await identity`
      insert into identity.totp_credentials (id, user_id, secret, confirmed_at, created_at)
      values (
        ${newId()},
        ${existing.userId},
        ${crypto.getRandomValues(new Uint8Array(32))},
        ${NOW},
        ${NOW}
      )
    `;
    const scope = await newScope("inuse");
    expect(await run(scope, "secured@example.test")).toBe("in_use");

    expect(await counts(scope)).toEqual({ grants: 0, memberships: 0 });
    expect(await withAppTransaction(app, scope, (tx) => findOwner(tx))).toBeNull();
    expect(await markOf(existing.userId)).toBeNull();
    expect(await userCount()).toBe(1);
  });

  it("same_owner on a re-run with the same address; other_owner for a different address", async () => {
    await clearIdentity();
    const scope = await newScope("rerun");
    expect(await run(scope, "owner@example.test")).toBe("created");
    expect(await run(scope, "owner@example.test")).toBe("same_owner");
    expect(await run(scope, "OWNER@example.test")).toBe("same_owner");
    const users = await userCount();
    expect(await run(scope, "someone-else@example.test")).toBe("other_owner");
    // The read-only lookup never created a stray identity row.
    expect(await userCount()).toBe(users);
    expect((await counts(scope)).grants).toBe(2);
  });

  it("beforeGrant runs inside the transaction: a throw leaves no grant, a rerun completes", async () => {
    await clearIdentity();
    const scope = await newScope("hook");
    await expect(
      withRequest({ requestId: newId() }, () =>
        bootstrapFirstOwner(deps, {
          ...scope,
          email: "hook@example.test",
          beforeGrant: () => Promise.reject(new Error("boom")),
        }),
      ),
    ).rejects.toThrow("boom");
    expect(await counts(scope)).toEqual({ grants: 0, memberships: 0 });
    expect(await run(scope, "hook@example.test")).toBe("created");
  });

  // Forces the lost-race path: A has read "no owner" and marked the user but holds back its grant
  // while B completes, then A's grant finds B's and A re-reads. Gated by promises, not timing.
  for (const [name, second, expected] of [
    ["the same address", "loser@example.test", "same_owner"],
    ["a different address", "loser-b@example.test", "other_owner"],
  ] as const) {
    it(`a call that loses the race for the grant re-reads: ${expected} for ${name}`, async () => {
      await clearIdentity();
      const scope = await newScope(`lost-${expected.replace("_", "-")}`);
      let reachedHook!: () => void;
      const atHook = new Promise<void>((resolve) => {
        reachedHook = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const loser = withRequest({ requestId: newId() }, () =>
        bootstrapFirstOwner(deps, {
          ...scope,
          email: second,
          beforeGrant: async () => {
            reachedHook();
            await gate;
          },
        }),
      );
      await atHook;
      // The winner uses the first address, in full, while the loser waits before its grant.
      const winner = await run(scope, "loser@example.test");
      expect(winner).toBe("created");
      release();
      expect(await loser).toBe(expected);
      expect((await counts(scope)).grants).toBe(2);
    });
  }

  // No sleeps: both calls race for the organisation lock inside bootstrapOwner, and exactly one
  // takes it first. The loser is rolled back and re-reads, whichever it is.
  for (let round = 1; round <= 3; round += 1) {
    it(`two concurrent calls with the same address end created and same_owner (round ${round})`, async () => {
      await clearIdentity();
      const scope = await newScope(`race-same-${round}`);
      const outcomes = await Promise.all([
        run(scope, "racer@example.test"),
        run(scope, "racer@example.test"),
      ]);
      expect([...outcomes].sort()).toEqual(["created", "same_owner"]);
      expect((await counts(scope)).grants).toBe(2);
      expect(await userCount()).toBe(1);
    });

    it(`two concurrent calls with different addresses end created and other_owner (round ${round})`, async () => {
      await clearIdentity();
      const scope = await newScope(`race-diff-${round}`);
      const outcomes = await Promise.all([
        run(scope, "racer-a@example.test"),
        run(scope, "racer-b@example.test"),
      ]);
      expect([...outcomes].sort()).toEqual(["created", "other_owner"]);
      expect((await counts(scope)).grants).toBe(2);
    });
  }
});
