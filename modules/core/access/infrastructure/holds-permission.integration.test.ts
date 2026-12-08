import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { addMember } from "@community-hub/access/testing";
import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import { bootstrapOwner, createCustomRole, grantRole, holdsPermission } from "../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const REQUEST_ID = "55555555-5555-4555-8555-555555555555";
const NOW = new Date("2026-10-12T00:00:00.000Z");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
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

async function auditCount(tx: AppTransaction): Promise<number> {
  const rows = await tx<{ n: number }[]>`
    select count(*)::int as n
    from app.audit_events
    where org_id = current_setting('app.org_id')::uuid
  `;
  return rows[0]?.n ?? 0;
}

describe("holdsPermission", () => {
  it("reads staff and a custom role without writing an audit row", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const slug = `holds-${newId().replaceAll("-", "").slice(0, 12)}`;
    const ownerId = newId();
    const staffId = newId();
    const strangerId = newId();
    const customUserId = newId();
    const customRoleId = newId();
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, ${slug}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, ${slug}, 'au')
        `;
      });
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: ownerId, actorUserId: ownerId });
          await addMember(tx, staffId);
          await grantRole(tx, {
            now: NOW,
            userId: staffId,
            roleKey: "staff",
            customRoleId: null,
            actorUserId: ownerId,
          });
          await tx`
            insert into app.custom_roles (id, org_id, community_id, key)
            values (
              ${customRoleId}::uuid,
              current_setting('app.org_id')::uuid,
              current_setting('app.community_id')::uuid,
              'toggle_lead'
            )
          `;
          await tx`
            insert into app.custom_role_permissions (
              org_id, community_id, custom_role_id, permission
            ) values (
              current_setting('app.org_id')::uuid,
              current_setting('app.community_id')::uuid,
              ${customRoleId}::uuid,
              'entitlements.manage'
            )
          `;
          await addMember(tx, customUserId);
          await tx`
            insert into app.community_role_grants (
              id, org_id, community_id, user_id, role_key, custom_role_id
            ) values (
              ${newId()}::uuid,
              current_setting('app.org_id')::uuid,
              current_setting('app.community_id')::uuid,
              ${customUserId}::uuid,
              null,
              ${customRoleId}::uuid
            )
          `;
          const before = await auditCount(tx);
          expect(await holdsPermission(tx, staffId, "entitlements.view")).toBe(true);
          expect(await holdsPermission(tx, staffId, "entitlements.manage")).toBe(false);
          expect(await holdsPermission(tx, strangerId, "entitlements.view")).toBe(false);
          expect(await holdsPermission(tx, customUserId, "entitlements.manage")).toBe(true);
          expect(await holdsPermission(tx, customUserId, "entitlements.view")).toBe(false);
          expect(await auditCount(tx)).toBe(before);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("denies a permission granted only in another organisation", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationA = newId();
    const communityA = newId();
    const organisationB = newId();
    const communityB = newId();
    const slugA = `holda-${newId().replaceAll("-", "").slice(0, 12)}`;
    const slugB = `holdb-${newId().replaceAll("-", "").slice(0, 12)}`;
    const ownerB = newId();
    const staffId = newId();
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values
            (${organisationA}, ${slugA}, 'au', 'implicit'),
            (${organisationB}, ${slugB}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${communityA}, ${organisationA}, ${slugA}, 'au'),
            (${communityB}, ${organisationB}, ${slugB}, 'au')
        `;
      });
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationB, communityId: communityB }, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: ownerB, actorUserId: ownerB });
          await addMember(tx, staffId);
          await grantRole(tx, {
            now: NOW,
            userId: staffId,
            roleKey: "staff",
            customRoleId: null,
            actorUserId: ownerB,
          });
          expect(await holdsPermission(tx, staffId, "entitlements.view")).toBe(true);
        }),
      );
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationA, communityId: communityA }, async (tx) => {
          expect(await holdsPermission(tx, staffId, "entitlements.view")).toBe(false);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("b2b pin 10b: holdsPermission returns false for a deactivated member in A while keeping permissions in B", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const orgA = newId();
    const commA1 = newId();
    const commA2 = newId();
    const orgB = newId();
    const commB1 = newId();
    const ownerA = newId();
    const ownerB = newId();
    const sharedUser = newId();
    const prefix = newId().replaceAll("-", "").slice(0, 10);
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values
            (${orgA}, ${`hp-a-${prefix}`}, 'au', 'implicit'),
            (${orgB}, ${`hp-b-${prefix}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${commA1}, ${orgA}, ${`hp-a1-${prefix}`}, 'au'),
            (${commA2}, ${orgA}, ${`hp-a2-${prefix}`}, 'au'),
            (${commB1}, ${orgB}, ${`hp-b1-${prefix}`}, 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: ownerA, actorUserId: ownerA });
          await addMember(tx, sharedUser);
          await grantRole(tx, {
            now: NOW,
            userId: sharedUser,
            roleKey: "org_admin",
            customRoleId: null,
            actorUserId: ownerA,
          });
          await grantRole(tx, {
            now: NOW,
            userId: sharedUser,
            roleKey: "staff",
            customRoleId: null,
            actorUserId: ownerA,
          });
          const customRole = await createCustomRole(tx, {
            now: NOW,
            key: "custom_hp",
            name: "Custom Holds Permission",
            description: "Custom role for holdsPermission test",
            permissions: ["entitlements.manage"],
            actorUserId: ownerA,
          });
          await grantRole(tx, {
            now: NOW,
            userId: sharedUser,
            roleKey: null,
            customRoleId: customRole.customRoleId,
            actorUserId: ownerA,
          });
          expect(await holdsPermission(tx, sharedUser, "people.view")).toBe(true);
          expect(await holdsPermission(tx, sharedUser, "entitlements.manage")).toBe(true);
        });

        await withAppTransaction(app, { orgId: orgB, communityId: commB1 }, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: ownerB, actorUserId: ownerB });
          await addMember(tx, sharedUser);
          await grantRole(tx, {
            now: NOW,
            userId: sharedUser,
            roleKey: "staff",
            customRoleId: null,
            actorUserId: ownerB,
          });
        });

        await withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
          await tx`
            update app.organisation_members
            set status = 'deactivated'
            where org_id = current_setting('app.org_id')::uuid
              and user_id = ${sharedUser}::uuid
          `;
          expect(await holdsPermission(tx, sharedUser, "people.view")).toBe(false);
          expect(await holdsPermission(tx, sharedUser, "access.roles.manage")).toBe(false);
          expect(await holdsPermission(tx, sharedUser, "entitlements.manage")).toBe(false);
        });

        await withAppTransaction(app, { orgId: orgA, communityId: commA2 }, async (tx) => {
          expect(await holdsPermission(tx, sharedUser, "access.roles.manage")).toBe(false);
        });

        await withAppTransaction(app, { orgId: orgB, communityId: commB1 }, async (tx) => {
          expect(await holdsPermission(tx, sharedUser, "entitlements.view")).toBe(true);
        });
      });
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });
});
