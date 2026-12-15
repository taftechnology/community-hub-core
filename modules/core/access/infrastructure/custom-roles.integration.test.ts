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

import {
  AccessError,
  bootstrapOwner,
  createCustomRole,
  createInvitation,
  deleteCustomRole,
  grantRole,
  revokeInvitation,
  revokeRole,
  updateCustomRole,
} from "../public/index.js";
import { lockOrganisation } from "./membership.js";
import { MemoryInvitationAddresses } from "./testing.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const REQUEST_ID = "55555555-5555-4555-8555-555555555555";
const NOW = new Date("2026-10-11T00:00:00+11:00");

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

async function withParish(slug: string, run: (tx: AppTransaction) => Promise<void>): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const organisationId = newId();
  const communityId = newId();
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
      withAppTransaction(app, { orgId: organisationId, communityId }, (tx) => run(tx)),
    );
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  }
}

async function roleCount(tx: AppTransaction): Promise<number> {
  const rows = await tx<{ n: number }[]>`
    select count(*)::int as n from app.custom_roles
  `;
  return rows[0]?.n ?? 0;
}

describe("custom roles", () => {
  it("caps a community at twenty catalogue roles and keeps a granted role", async () => {
    await withParish("custom-role", async (tx) => {
      const owner = newId();
      const member = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      const created = await createCustomRole(tx, {
        now: NOW,
        key: "choir_lead",
        name: "Choir Lead",
        description: "Leads the parish choir",
        permissions: ["access.users.view"],
        actorUserId: owner,
      });
      const audits = await tx<{ target_ids: string[] }[]>`
        select target_ids::text[] as target_ids
        from app.audit_events
        where action = 'access.custom_role.created'
          and ${created.customRoleId}::uuid = any(target_ids)
      `;
      expect(audits).toEqual([{ target_ids: [created.customRoleId] }]);

      await addMember(tx, member);
      const grant = await grantRole(tx, {
        now: NOW,
        userId: member,
        roleKey: null,
        customRoleId: created.customRoleId,
        actorUserId: owner,
      });
      expect(grant.scope).toBe("community");
      const grants = await tx<{ role_key: string | null; custom_role_id: string }[]>`
        select role_key, custom_role_id::text as custom_role_id
        from app.community_role_grants
        where id = ${grant.grantId}::uuid
      `;
      expect(grants).toEqual([{ role_key: null, custom_role_id: created.customRoleId }]);

      await expect(
        createCustomRole(tx, {
          now: NOW,
          key: "choir_lead",
          name: "Choir Lead Duplicate Key",
          description: "Duplicate key test",
          permissions: ["access.users.view"],
          actorUserId: owner,
        }),
      ).rejects.toMatchObject({ code: "duplicate_role" });
      expect(await roleCount(tx)).toBe(1);

      await expect(
        createCustomRole(tx, {
          now: NOW,
          key: "refund_desk",
          name: "Refund Desk",
          description: "Invalid permission test",
          permissions: ["giving.delete"],
          actorUserId: owner,
        }),
      ).rejects.toMatchObject({ code: "invalid_permission" });
      expect(await roleCount(tx)).toBe(1);

      for (let index = 2; index <= 20; index += 1) {
        await createCustomRole(tx, {
          now: NOW,
          key: `custom_${String(index).padStart(2, "0")}`,
          name: `Custom Role ${index}`,
          description: `Custom role ${index} description`,
          permissions: ["access.users.view"],
          actorUserId: owner,
        });
      }
      await expect(
        createCustomRole(tx, {
          now: NOW,
          key: "custom_21",
          name: "Custom Role 21",
          description: "Over capacity role",
          permissions: ["access.users.view"],
          actorUserId: owner,
        }),
      ).rejects.toMatchObject({ code: "limit_reached" });
      expect(await roleCount(tx)).toBe(20);

      await expect(
        deleteCustomRole(tx, {
          now: NOW,
          customRoleId: created.customRoleId,
          actorUserId: owner,
        }),
      ).rejects.toMatchObject({ code: "role_in_use" });
      const blocked = await tx<{ n: number }[]>`
        select count(*)::int as n
        from app.custom_role_permissions
        where custom_role_id = ${created.customRoleId}::uuid
      `;
      expect(blocked).toEqual([{ n: 1 }]);

      await revokeRole(tx, {
        now: NOW,
        grantId: grant.grantId,
        scope: "community",
        actorUserId: owner,
      });
      await deleteCustomRole(tx, {
        now: NOW,
        customRoleId: created.customRoleId,
        actorUserId: owner,
      });
      const permissions = await tx<{ n: number }[]>`
        select count(*)::int as n
        from app.custom_role_permissions
        where custom_role_id = ${created.customRoleId}::uuid
      `;
      const roles = await tx<{ n: number }[]>`
        select count(*)::int as n
        from app.custom_roles
        where id = ${created.customRoleId}::uuid
      `;
      const deleted = await tx<{ target_ids: string[] }[]>`
        select target_ids::text[] as target_ids
        from app.audit_events
        where action = 'access.custom_role.deleted'
          and ${created.customRoleId}::uuid = any(target_ids)
      `;
      expect(permissions).toEqual([{ n: 0 }]);
      expect(roles).toEqual([{ n: 0 }]);
      expect(deleted).toEqual([{ target_ids: [created.customRoleId] }]);
    });
  });

  it("loads a custom role grant for a later grant", async () => {
    await withParish("custom-grant", async (tx) => {
      const owner = newId();
      const clerk = newId();
      const member = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      const choir = await createCustomRole(tx, {
        now: NOW,
        key: "choir_lead",
        name: "Choir Lead",
        description: "Leads the choir",
        permissions: ["access.users.view"],
        actorUserId: owner,
      });
      const desk = await createCustomRole(tx, {
        now: NOW,
        key: "desk_clerk",
        name: "Desk Clerk",
        description: "Manages front desk",
        permissions: ["access.roles.manage", "access.users.view"],
        actorUserId: owner,
      });
      await addMember(tx, clerk);
      await grantRole(tx, {
        now: NOW,
        userId: clerk,
        roleKey: null,
        customRoleId: desk.customRoleId,
        actorUserId: owner,
      });
      await addMember(tx, member);
      const granted = await grantRole(tx, {
        now: NOW,
        userId: member,
        roleKey: null,
        customRoleId: choir.customRoleId,
        actorUserId: clerk,
      });
      expect(granted.scope).toBe("community");
      const rows = await tx<{ role_key: string | null; custom_role_id: string }[]>`
        select role_key, custom_role_id::text as custom_role_id
        from app.community_role_grants
        where id = ${granted.grantId}::uuid
      `;
      expect(rows).toEqual([{ role_key: null, custom_role_id: choir.customRoleId }]);
    });
  });

  it("stores people.view and people.manage in custom_role_permissions and rejects an unknown permission via CHECK", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'st-check', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'st-check', 'au')
        `;
      });

      let roleId = "";
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const owner = newId();
          await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });

          const role = await createCustomRole(tx, {
            now: NOW,
            key: "contacts_lead",
            name: "Contacts Lead",
            description: "Manages contacts",
            permissions: ["people.view", "people.manage"],
            actorUserId: owner,
          });
          roleId = role.customRoleId;

          const perms = await tx<{ permission: string }[]>`
            select permission
            from app.custom_role_permissions
            where custom_role_id = ${role.customRoleId}::uuid
            order by permission
          `;
          expect(perms).toEqual([{ permission: "people.manage" }, { permission: "people.view" }]);
        }),
      );

      await expect(
        withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(
            app,
            { orgId: organisationId, communityId },
            (tx) =>
              tx`
              insert into app.custom_role_permissions (
                org_id, community_id, custom_role_id, permission
              ) values (
                current_setting('app.org_id')::uuid,
                current_setting('app.community_id')::uuid,
                ${roleId}::uuid,
                'unknown.permission'
              )
            `,
          ),
        ),
      ).rejects.toMatchObject({
        constraint_name: "custom_role_permissions_permission",
      });
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("pin 30: deletes custom roles with pending/expired/revoked invitations correctly", async () => {
    await withParish("pin-30-roles", async (tx) => {
      const owner = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      const dummyHash = Buffer.alloc(32, 7);

      // (a) unexpired pending invitation gives role_in_use
      const roleA = await createCustomRole(tx, {
        now: NOW,
        key: "role_pending_unexpired",
        name: "Pending Unexpired",
        description: "Pending unexpired invitation role",
        permissions: ["access.users.view"],
        actorUserId: owner,
      });
      const invA = newId();
      await tx`
        insert into app.invitations (
          id, org_id, community_id, invited_by, token_hash, role_key, custom_role_id,
          person_id, status, expires_at, resend_count, last_sent_at, accepted_user_id, closed_at, created_at
        ) values (
          ${invA}::uuid, current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
          ${owner}::uuid, ${dummyHash}, null, ${roleA.customRoleId}::uuid,
          null, 'pending', ${new Date(NOW.getTime() + 7 * 86400000)}, 0, ${NOW}, null, null, ${NOW}
        )
      `;
      await expect(
        deleteCustomRole(tx, {
          now: NOW,
          customRoleId: roleA.customRoleId,
          actorUserId: owner,
        }),
      ).rejects.toThrow(new AccessError("role_in_use"));

      // (b) role named only by expired pending invitation deletes; invitation becomes void with custom_role_id & person_id null, closed_at set, and audit voided row written
      const roleB = await createCustomRole(tx, {
        now: NOW,
        key: "role_pending_expired",
        name: "Pending Expired",
        description: "Pending expired invitation role",
        permissions: ["access.users.view"],
        actorUserId: owner,
      });
      const invB = newId();
      await tx`
        insert into app.invitations (
          id, org_id, community_id, invited_by, token_hash, role_key, custom_role_id,
          person_id, status, expires_at, resend_count, last_sent_at, accepted_user_id, closed_at, created_at
        ) values (
          ${invB}::uuid, current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
          ${owner}::uuid, ${dummyHash}, null, ${roleB.customRoleId}::uuid,
          null, 'pending', ${new Date(NOW.getTime() - 86400000)}, 0, ${NOW}, null, null, ${NOW}
        )
      `;
      await deleteCustomRole(tx, {
        now: NOW,
        customRoleId: roleB.customRoleId,
        actorUserId: owner,
      });

      const roleBRows = await tx<{ id: string }[]>`
        select id::text as id from app.custom_roles where id = ${roleB.customRoleId}::uuid
      `;
      expect(roleBRows).toHaveLength(0);

      const invBRows = await tx<
        {
          status: string;
          custom_role_id: string | null;
          person_id: string | null;
          closed_at: Date | null;
        }[]
      >`
        select status, custom_role_id::text as custom_role_id, person_id::text as person_id, closed_at
        from app.invitations
        where id = ${invB}::uuid
      `;
      expect(invBRows).toEqual([
        {
          status: "void",
          custom_role_id: null,
          person_id: null,
          closed_at: NOW,
        },
      ]);

      const voidAudit = await tx<{ target_ids: string[] }[]>`
        select target_ids::text[] as target_ids
        from app.audit_events
        where action = 'access.invitation.voided'
          and ${invB}::uuid = any(target_ids)
      `;
      expect(voidAudit).toEqual([{ target_ids: [invB] }]);

      // (c) a role named only by a revoked invitation deletes
      const roleC = await createCustomRole(tx, {
        now: NOW,
        key: "role_revoked",
        name: "Revoked Invitation Role",
        description: "Role with revoked invitation",
        permissions: ["access.users.view"],
        actorUserId: owner,
      });
      const invC = newId();
      const stubC = new MemoryInvitationAddresses();
      await createInvitation(tx, stubC, {
        invitationId: invC,
        actorUserId: owner,
        address: "revoked-role@example.test",
        customRoleId: roleC.customRoleId,
        now: NOW,
      });
      await revokeInvitation(tx, stubC, {
        invitationId: invC,
        actorUserId: owner,
        now: NOW,
      });
      await deleteCustomRole(tx, {
        now: NOW,
        customRoleId: roleC.customRoleId,
        actorUserId: owner,
      });
      const roleCRows = await tx<{ id: string }[]>`
        select id::text as id from app.custom_roles where id = ${roleC.customRoleId}::uuid
      `;
      expect(roleCRows).toHaveLength(0);
    });
  });

  it("serialises custom-role delete with createInvitation in both orders (delete first, create first)", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const holderApp = createPlaintextAppSql(roleUrl(runtime, "app"));
    const runnerApp = createPlaintextAppSql(roleUrl(runtime, "app"));
    const observerApp = createPlaintextAppSql(roleUrl(runtime, "app"));

    const organisationId = newId();
    const communityId = newId();
    const scope = { orgId: organisationId, communityId };
    const owner = newId();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'cr-concurrency', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'cr-concurrency', 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
        }),
      );

      // (a) Delete first: Delete runs and holds its transaction open, and create starts with that custom role.
      // Commit the delete: create gives role_not_found, and there is no invitation row.
      let roleAId = "";
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const roleA = await createCustomRole(tx, {
            now: NOW,
            key: "role_del_first",
            name: "Role Delete First",
            description: "Concurrency delete first",
            permissions: ["access.users.view"],
            actorUserId: owner,
          });
          roleAId = roleA.customRoleId;
        }),
      );

      let deleteActionDoneResolve!: () => void;
      const deleteActionDone = new Promise<void>((r) => {
        deleteActionDoneResolve = r;
      });
      let releaseDeleteResolve!: () => void;
      const releaseDelete = new Promise<void>((r) => {
        releaseDeleteResolve = r;
      });

      const deleteTxPromise = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(holderApp, scope, async (tx) => {
          await deleteCustomRole(tx, {
            now: NOW,
            customRoleId: roleAId,
            actorUserId: owner,
          });
          deleteActionDoneResolve();
          await releaseDelete;
        }),
      );

      await deleteActionDone;

      const stubA = new MemoryInvitationAddresses();
      const invAId = newId();
      let createASettled = false;
      const createAPromise = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(runnerApp, scope, async (tx) => {
          return createInvitation(tx, stubA, {
            invitationId: invAId,
            actorUserId: owner,
            address: "concurrency-a@example.test",
            customRoleId: roleAId,
            now: NOW,
          });
        }),
      ).finally(() => {
        createASettled = true;
      });

      // Poll pg_locks until the second transaction waits on advisory lock (granted = false)
      let secondWaitedA = false;
      const startA = Date.now();
      while (Date.now() - startA < 5_000) {
        const waiting = await observerApp<{ n: number }[]>`
          select count(*)::int as n
          from pg_locks
          where locktype = 'advisory'
            and not granted
        `;
        if ((waiting[0]?.n ?? 0) >= 1) {
          secondWaitedA = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }

      expect(secondWaitedA).toBe(true);
      expect(createASettled).toBe(false);

      // Commit the delete
      releaseDeleteResolve();
      await deleteTxPromise;

      // Create should finish with role_not_found
      const createAResult = await createAPromise.then(
        () => "resolved",
        (e) => e,
      );
      expect(createAResult).toBeInstanceOf(AccessError);
      expect((createAResult as AccessError).code).toBe("role_not_found");

      // Verify no invitation row
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(observerApp, scope, async (tx) => {
          const invRows = await tx<{ id: string }[]>`
            select id::text as id from app.invitations where id = ${invAId}::uuid
          `;
          expect(invRows).toHaveLength(0);
        }),
      );

      // (b) Create first: Create runs and holds its transaction open, and delete starts.
      // Commit the create: delete gives role_in_use, and the role still exists.
      let roleBId = "";
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const roleB = await createCustomRole(tx, {
            now: NOW,
            key: "role_create_first",
            name: "Role Create First",
            description: "Concurrency create first",
            permissions: ["access.users.view"],
            actorUserId: owner,
          });
          roleBId = roleB.customRoleId;
        }),
      );

      let createActionDoneResolve!: () => void;
      const createActionDone = new Promise<void>((r) => {
        createActionDoneResolve = r;
      });
      let releaseCreateResolve!: () => void;
      const releaseCreate = new Promise<void>((r) => {
        releaseCreateResolve = r;
      });

      const stubB = new MemoryInvitationAddresses();
      const invBId = newId();

      const createTxPromise = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(holderApp, scope, async (tx) => {
          await createInvitation(tx, stubB, {
            invitationId: invBId,
            actorUserId: owner,
            address: "concurrency-b@example.test",
            customRoleId: roleBId,
            now: NOW,
          });
          createActionDoneResolve();
          await releaseCreate;
        }),
      );

      await createActionDone;

      let deleteBSettled = false;
      const deleteBPromise = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(runnerApp, scope, async (tx) => {
          return deleteCustomRole(tx, {
            now: NOW,
            customRoleId: roleBId,
            actorUserId: owner,
          });
        }),
      ).finally(() => {
        deleteBSettled = true;
      });

      // Poll pg_locks until delete waits on advisory lock (granted = false)
      let secondWaitedB = false;
      const startB = Date.now();
      while (Date.now() - startB < 5_000) {
        const waiting = await observerApp<{ n: number }[]>`
          select count(*)::int as n
          from pg_locks
          where locktype = 'advisory'
            and not granted
        `;
        if ((waiting[0]?.n ?? 0) >= 1) {
          secondWaitedB = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }

      expect(secondWaitedB).toBe(true);
      expect(deleteBSettled).toBe(false);

      // Commit the create
      releaseCreateResolve();
      await createTxPromise;

      // Delete should give role_in_use
      const deleteBResult = await deleteBPromise.then(
        () => "resolved",
        (e) => e,
      );
      expect(deleteBResult).toBeInstanceOf(AccessError);
      expect((deleteBResult as AccessError).code).toBe("role_in_use");

      // Verify the role still exists
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(observerApp, scope, async (tx) => {
          const roleRows = await tx<{ id: string }[]>`
            select id::text as id from app.custom_roles where id = ${roleBId}::uuid
          `;
          expect(roleRows).toHaveLength(1);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
      await holderApp.end({ timeout: 1 });
      await runnerApp.end({ timeout: 1 });
      await observerApp.end({ timeout: 1 });
    }
  }, 15_000);

  it("pin 53: deleteCustomRole without access.roles.manage settles with forbidden while organisation lock is held", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const holderApp = createPlaintextAppSql(roleUrl(runtime, "app"));
    const runnerApp = createPlaintextAppSql(roleUrl(runtime, "app"));

    const organisationId = newId();
    const communityId = newId();
    const scope = { orgId: organisationId, communityId };
    const owner = newId();
    const unprivileged = newId();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'pin-53-org', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'pin-53-comm', 'au')
        `;
      });

      let roleId = "";
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
          await addMember(tx, unprivileged);
          const role = await createCustomRole(tx, {
            now: NOW,
            key: "pin53_role",
            name: "Pin 53 Role",
            description: "Pin 53 lock test role",
            permissions: ["access.users.view"],
            actorUserId: owner,
          });
          roleId = role.customRoleId;
        }),
      );

      let lockHeldResolve!: () => void;
      const lockHeld = new Promise<void>((r) => {
        lockHeldResolve = r;
      });
      let releaseLockResolve!: () => void;
      const releaseLock = new Promise<void>((r) => {
        releaseLockResolve = r;
      });

      const holderPromise = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(holderApp, scope, async (tx) => {
          await tx`
            select pg_advisory_xact_lock(
              hashtextextended('access.org:' || current_setting('app.org_id'), 0)
            )
          `;
          lockHeldResolve();
          await releaseLock;
        }),
      );

      await lockHeld;

      const TIMEOUT_SENTINEL = Symbol("timeout");
      const callPromise = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(runnerApp, scope, async (tx) => {
          await deleteCustomRole(tx, {
            now: NOW,
            customRoleId: roleId,
            actorUserId: unprivileged,
          });
        }),
      ).then(
        () => "resolved" as const,
        (err) => err,
      );

      const timerPromise = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
        setTimeout(() => resolve(TIMEOUT_SENTINEL), 2000);
      });

      const outcome = await Promise.race([callPromise, timerPromise]);

      releaseLockResolve();
      await holderPromise;

      expect(outcome).not.toBe(TIMEOUT_SENTINEL);
      expect(outcome).toBeInstanceOf(AccessError);
      expect((outcome as AccessError).code).toBe("forbidden");
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
      await holderApp.end({ timeout: 1 });
      await runnerApp.end({ timeout: 1 });
    }
  }, 10_000);

  it("createCustomRole stores trimmed name and description and rejects duplicate name in same community only", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const orgA = newId();
    const commA1 = newId();
    const commA2 = newId();
    const orgB = newId();
    const commB1 = newId();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgA}, 'cr-name-a', 'au', 'implicit'), (${orgB}, 'cr-name-b', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${commA1}, ${orgA}, 'cr-name-a1', 'au'),
            (${commA2}, ${orgA}, 'cr-name-a2', 'au'),
            (${commB1}, ${orgB}, 'cr-name-b1', 'au')
        `;
      });

      const ownerA = newId();
      const ownerB = newId();
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: ownerA, actorUserId: ownerA });
          const created = await createCustomRole(tx, {
            now: NOW,
            key: "leaders_a1",
            name: "  Leaders  ",
            description: "  Parish leadership team  ",
            permissions: ["access.users.view"],
            actorUserId: ownerA,
          });
          const rows = await tx<{ name: string | null; description: string | null }[]>`
            select name, description
            from app.custom_roles
            where id = ${created.customRoleId}::uuid
          `;
          expect(rows).toEqual([{ name: "Leaders", description: "Parish leadership team" }]);

          await expect(
            createCustomRole(tx, {
              now: NOW,
              key: "leaders_dup",
              name: "leaders",
              description: "Duplicate name differing only by case",
              permissions: ["access.users.view"],
              actorUserId: ownerA,
            }),
          ).rejects.toMatchObject({ code: "duplicate_name" });
        });

        await withAppTransaction(app, { orgId: orgA, communityId: commA2 }, async (tx) => {
          const sameNameOtherComm = await createCustomRole(tx, {
            now: NOW,
            key: "leaders_a2",
            name: "Leaders",
            description: "Same name in A2 is allowed",
            permissions: ["access.users.view"],
            actorUserId: ownerA,
          });
          expect(sameNameOtherComm.customRoleId).toBeTruthy();
        });

        await withAppTransaction(app, { orgId: orgB, communityId: commB1 }, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: ownerB, actorUserId: ownerB });
          const sameNameOtherOrg = await createCustomRole(tx, {
            now: NOW,
            key: "leaders_b1",
            name: "Leaders",
            description: "Same name in B1 is allowed",
            permissions: ["access.users.view"],
            actorUserId: ownerB,
          });
          expect(sameNameOtherOrg.customRoleId).toBeTruthy();
        });
      });
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("notice board pin 13: a custom role can hold notices.manage and notices.approve, and the CHECK refuses an unknown notice key", async () => {
    await withParish("cr-notices-perms", async (tx) => {
      const owner = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      const created = await createCustomRole(tx, {
        now: NOW,
        key: "notice_desk",
        name: "Notice Desk",
        description: "Writes and approves notices",
        permissions: ["notices.manage", "notices.approve"],
        actorUserId: owner,
      });
      const rows = await tx<{ permission: string }[]>`
        select permission
        from app.custom_role_permissions
        where custom_role_id = ${created.customRoleId}::uuid
        order by permission
      `;
      expect(rows).toEqual([{ permission: "notices.approve" }, { permission: "notices.manage" }]);

      // Both permissions are in the catalogue the role editor checks against, and a key that is
      // not (the same name with a different verb) is refused before it reaches the database.
      await expect(
        createCustomRole(tx, {
          now: NOW,
          key: "notice_bad",
          name: "Bad Desk",
          description: "Unknown verb",
          permissions: ["notices.delete"],
          actorUserId: owner,
        }),
      ).rejects.toMatchObject({ code: "invalid_permission" });
    });
  });

  it("events pin 18: a custom role can hold events.manage, and the CHECK refuses events.delete", async () => {
    await withParish("cr-events-perm", async (tx) => {
      const owner = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      const created = await createCustomRole(tx, {
        now: NOW,
        key: "event_desk",
        name: "Event Desk",
        description: "Manages community events",
        permissions: ["events.manage"],
        actorUserId: owner,
      });
      const rows = await tx<{ permission: string }[]>`
        select permission
        from app.custom_role_permissions
        where custom_role_id = ${created.customRoleId}::uuid
        order by permission
      `;
      expect(rows).toEqual([{ permission: "events.manage" }]);

      await expect(
        createCustomRole(tx, {
          now: NOW,
          key: "event_bad",
          name: "Bad Event Desk",
          description: "Unknown verb",
          permissions: ["events.delete"],
          actorUserId: owner,
        }),
      ).rejects.toMatchObject({ code: "invalid_permission" });
    });
  });

  it("giving: a custom role can hold the five giving permissions, and the CHECK refuses an unknown giving key", async () => {
    await withParish("cr-giving-perms", async (tx) => {
      const owner = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      const created = await createCustomRole(tx, {
        now: NOW,
        key: "treasurer",
        name: "Treasurer",
        description: "Looks after the parish giving",
        permissions: [
          "giving.view",
          "giving.manage",
          "giving.refund",
          "giving.export",
          "giving.settings",
        ],
        actorUserId: owner,
      });
      const rows = await tx<{ permission: string }[]>`
        select permission
        from app.custom_role_permissions
        where custom_role_id = ${created.customRoleId}::uuid
        order by permission
      `;
      expect(rows.map((row) => row.permission)).toEqual([
        "giving.export",
        "giving.manage",
        "giving.refund",
        "giving.settings",
        "giving.view",
      ]);
      await expect(
        createCustomRole(tx, {
          now: NOW,
          key: "treasurer_bad",
          name: "Bad Treasurer",
          description: "Unknown verb",
          permissions: ["giving.delete"],
          actorUserId: owner,
        }),
      ).rejects.toMatchObject({ code: "invalid_permission" });
    });
  });

  it("forms: a custom role can hold any subset of the three forms permissions, and the CHECK refuses an unknown forms key", async () => {
    await withParish("cr-forms-perms", async (tx) => {
      const owner = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      const all = await createCustomRole(tx, {
        now: NOW,
        key: "form_desk",
        name: "Form Desk",
        description: "Builds forms and reads enquiries",
        permissions: ["forms.manage", "enquiries.view", "enquiries.export"],
        actorUserId: owner,
      });
      const one = await createCustomRole(tx, {
        now: NOW,
        key: "form_reader",
        name: "Form Reader",
        description: "Reads enquiries only",
        permissions: ["enquiries.view"],
        actorUserId: owner,
      });
      const rowsFor = async (customRoleId: string) =>
        (
          await tx<{ permission: string }[]>`
            select permission
            from app.custom_role_permissions
            where custom_role_id = ${customRoleId}::uuid
            order by permission
          `
        ).map((row) => row.permission);
      expect(await rowsFor(all.customRoleId)).toEqual([
        "enquiries.export",
        "enquiries.view",
        "forms.manage",
      ]);
      expect(await rowsFor(one.customRoleId)).toEqual(["enquiries.view"]);
      await expect(
        createCustomRole(tx, {
          now: NOW,
          key: "form_bad",
          name: "Bad Form Desk",
          description: "Unknown verb",
          permissions: ["forms.delete"],
          actorUserId: owner,
        }),
      ).rejects.toMatchObject({ code: "invalid_permission" });
    });
  });

  it("b2b pin 29: updateCustomRole replaces name, description, and permissions in one transaction and writes audit row with customRoleId only", async () => {
    await withParish("cr-update-basic", async (tx) => {
      const owner = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      const created = await createCustomRole(tx, {
        now: NOW,
        key: "parish_helpers",
        name: "Parish Helpers",
        description: "Initial description",
        permissions: ["people.view", "bulletins.manage"],
        actorUserId: owner,
      });
      const other = await createCustomRole(tx, {
        now: NOW,
        key: "parish_leaders",
        name: "leaders",
        description: "Other role in same community",
        permissions: ["people.view"],
        actorUserId: owner,
      });

      await updateCustomRole(tx, {
        now: NOW,
        customRoleId: created.customRoleId,
        name: "  Choir Coordinators  ",
        description: "  Updated choir and group coordination  ",
        permissions: ["groups.manage", "groups.export"],
        actorUserId: owner,
      });

      const roleRows = await tx<{ key: string; name: string | null; description: string | null }[]>`
        select key, name, description
        from app.custom_roles
        where id = ${created.customRoleId}::uuid
      `;
      expect(roleRows).toEqual([
        {
          key: "parish_helpers",
          name: "Choir Coordinators",
          description: "Updated choir and group coordination",
        },
      ]);

      const permRows = await tx<{ permission: string }[]>`
        select permission
        from app.custom_role_permissions
        where custom_role_id = ${created.customRoleId}::uuid
        order by permission
      `;
      expect(permRows).toEqual([{ permission: "groups.export" }, { permission: "groups.manage" }]);

      const audits = await tx<{ target_ids: string[] }[]>`
        select target_ids::text[] as target_ids
        from app.audit_events
        where action = 'access.custom_role.updated'
          and purpose = 'access.custom_role.updated'
          and ${created.customRoleId}::uuid = any(target_ids)
      `;
      expect(audits).toEqual([{ target_ids: [created.customRoleId] }]);
      expect(JSON.stringify(audits)).not.toContain("Choir Coordinators");
      expect(JSON.stringify(audits)).not.toContain("parish_helpers");
      expect(JSON.stringify(audits)).not.toContain("Updated choir");

      // Keeping own name (recased) succeeds
      await updateCustomRole(tx, {
        now: NOW,
        customRoleId: created.customRoleId,
        name: "choir coordinators",
        description: "Second update keeping own name",
        permissions: ["groups.manage"],
        actorUserId: owner,
      });

      // Colliding with another role's name (case-insensitive) fails with duplicate_name and rolls back
      await expect(
        updateCustomRole(tx, {
          now: NOW,
          customRoleId: created.customRoleId,
          name: "Leaders",
          description: "Should roll back",
          permissions: ["people.view"],
          actorUserId: owner,
        }),
      ).rejects.toMatchObject({ code: "duplicate_name" });

      const afterDup = await tx<{ name: string | null; description: string | null }[]>`
        select name, description
        from app.custom_roles
        where id = ${created.customRoleId}::uuid
      `;
      expect(afterDup).toEqual([
        { name: "choir coordinators", description: "Second update keeping own name" },
      ]);
      const permsAfterDup = await tx<{ permission: string }[]>`
        select permission
        from app.custom_role_permissions
        where custom_role_id = ${created.customRoleId}::uuid
      `;
      expect(permsAfterDup).toEqual([{ permission: "groups.manage" }]);
      expect(other.customRoleId).toBeTruthy();
    });
  });

  it("updateCustomRole takes lockOrganisation before loadActor so concurrent deactivation/revocation is seen", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const holderApp = createPlaintextAppSql(roleUrl(runtime, "app"));
    const runnerApp = createPlaintextAppSql(roleUrl(runtime, "app"));
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);

    const orgId = newId();
    const communityId = newId();
    const scope = { orgId, communityId };
    const owner = newId();
    const editor = newId();
    let releaseLockResolve: () => void = () => undefined;
    let holderPromise: Promise<void> = Promise.resolve();
    let updatePromise: Promise<void> = Promise.resolve();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgId}, 'cr-update-lock', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${orgId}, 'cr-update-lock', 'au')
        `;
      });

      let targetRoleId = "";
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
          await addMember(tx, editor);
          const managerRole = await createCustomRole(tx, {
            now: NOW,
            key: "role_mgr_lock",
            name: "Role Manager Lock",
            description: "Can manage roles",
            permissions: ["access.roles.manage", "people.view"],
            actorUserId: owner,
          });
          await grantRole(tx, {
            now: NOW,
            userId: editor,
            roleKey: null,
            customRoleId: managerRole.customRoleId,
            actorUserId: owner,
          });
          const targetRole = await createCustomRole(tx, {
            now: NOW,
            key: "target_lock_role",
            name: "Target Lock Role",
            description: "Initial target",
            permissions: ["people.view"],
            actorUserId: owner,
          });
          targetRoleId = targetRole.customRoleId;
        }),
      );

      let lockHeldResolve!: () => void;
      const lockHeld = new Promise<void>((r) => {
        lockHeldResolve = r;
      });
      const releaseLock = new Promise<void>((r) => {
        releaseLockResolve = r;
      });

      holderPromise = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(holderApp, scope, async (tx) => {
          await lockOrganisation(tx);
          await tx`
            update app.organisation_members
            set status = 'deactivated'
            where org_id = current_setting('app.org_id')::uuid
              and user_id = ${editor}::uuid
          `;
          lockHeldResolve();
          await releaseLock;
        }),
      );

      await lockHeld;

      let writerPid: number | undefined;
      let settled = false;
      updatePromise = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(runnerApp, scope, async (tx) => {
          const pidRows = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
          writerPid = pidRows[0]?.pid;
          await updateCustomRole(tx, {
            now: NOW,
            customRoleId: targetRoleId,
            name: "Should Be Refused",
            description: "Actor deactivated while lock held",
            permissions: ["people.view"],
            actorUserId: editor,
          });
        }),
      ).finally(() => {
        settled = true;
      });
      updatePromise.catch(() => undefined);

      let waited = false;
      const deadline = Date.now() + 5_000;
      while (!settled && Date.now() < deadline) {
        if (writerPid !== undefined) {
          const rows = await direct<{ waiting: boolean }[]>`
            select (wait_event_type = 'Lock' and wait_event = 'advisory') as waiting
            from pg_stat_activity
            where pid = ${writerPid}
          `;
          if (rows[0]?.waiting === true) {
            waited = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      expect(waited).toBe(true);
      expect(settled).toBe(false);

      releaseLockResolve();
      await holderPromise;

      await expect(updatePromise).rejects.toMatchObject({ code: "forbidden" });
    } finally {
      releaseLockResolve();
      await Promise.allSettled([holderPromise, updatePromise]);
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
      await holderApp.end({ timeout: 1 });
      await runnerApp.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    }
  }, 15_000);

  it("b2b pin 17: updateCustomRole refuses adding a permission the editor does not hold", async () => {
    await withParish("cr-pin-17", async (tx) => {
      const owner = newId();
      const editor = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      await addMember(tx, editor);

      const editorRole = await createCustomRole(tx, {
        now: NOW,
        key: "editor_role_17",
        name: "Editor Role",
        description: "Has roles.manage and people.view, not people.restricted.read",
        permissions: ["access.roles.manage", "people.view"],
        actorUserId: owner,
      });
      await grantRole(tx, {
        now: NOW,
        userId: editor,
        roleKey: null,
        customRoleId: editorRole.customRoleId,
        actorUserId: owner,
      });

      const targetRole = await createCustomRole(tx, {
        now: NOW,
        key: "target_role_17",
        name: "Target Role",
        description: "Holds people.view only",
        permissions: ["people.view"],
        actorUserId: owner,
      });

      await expect(
        updateCustomRole(tx, {
          now: NOW,
          customRoleId: targetRole.customRoleId,
          name: "Target Role",
          description: "Attempts to add people.restricted.read",
          permissions: ["people.view", "people.restricted.read"],
          actorUserId: editor,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });

      const denials = await tx<{ action: string }[]>`
        select action
        from app.audit_events
        where action = 'access.permission.denied'
          and actor_id = ${editor}::uuid
      `;
      expect(denials).toHaveLength(1);
    });
  });

  it("b2b pin 18: updateCustomRole refuses removing a permission the editor does not hold", async () => {
    await withParish("cr-pin-18", async (tx) => {
      const owner = newId();
      const editor = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      await addMember(tx, editor);

      const editorRole = await createCustomRole(tx, {
        now: NOW,
        key: "editor_role_18",
        name: "Editor Role",
        description: "Has roles.manage and people.view, not people.restricted.read",
        permissions: ["access.roles.manage", "people.view"],
        actorUserId: owner,
      });
      await grantRole(tx, {
        now: NOW,
        userId: editor,
        roleKey: null,
        customRoleId: editorRole.customRoleId,
        actorUserId: owner,
      });

      const targetRole = await createCustomRole(tx, {
        now: NOW,
        key: "target_role_18",
        name: "Target Role",
        description: "Holds people.view and people.restricted.read",
        permissions: ["people.view", "people.restricted.read"],
        actorUserId: owner,
      });

      await expect(
        updateCustomRole(tx, {
          now: NOW,
          customRoleId: targetRole.customRoleId,
          name: "Target Role",
          description: "Attempts to drop people.restricted.read",
          permissions: ["people.view"],
          actorUserId: editor,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
    });
  });

  it("updateCustomRole allows adding and removing people.restricted.read when actor holds it, refuses without access.roles.manage or deactivated, and enforces community and org tenancy", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const orgA = newId();
    const commA1 = newId();
    const commA2 = newId();
    const orgB = newId();
    const commB1 = newId();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgA}, 'cr-d1-a', 'au', 'implicit'), (${orgB}, 'cr-d1-b', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${commA1}, ${orgA}, 'cr-d1-a1', 'au'),
            (${commA2}, ${orgA}, 'cr-d1-a2', 'au'),
            (${commB1}, ${orgB}, 'cr-d1-b1', 'au')
        `;
      });

      const ownerA = newId();
      const editorA = newId();
      const noManageUser = newId();
      const ownerB = newId();
      let roleA2Id = "";
      let roleB1Id = "";

      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, { orgId: orgA, communityId: commA2 }, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: ownerA, actorUserId: ownerA });
          const roleA2 = await createCustomRole(tx, {
            now: NOW,
            key: "a2_role",
            name: "A2 Role",
            description: "In A2",
            permissions: ["people.view"],
            actorUserId: ownerA,
          });
          roleA2Id = roleA2.customRoleId;
        });

        await withAppTransaction(app, { orgId: orgB, communityId: commB1 }, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: ownerB, actorUserId: ownerB });
          const roleB1 = await createCustomRole(tx, {
            now: NOW,
            key: "b1_role",
            name: "B1 Role",
            description: "In B1",
            permissions: ["people.view"],
            actorUserId: ownerB,
          });
          roleB1Id = roleB1.customRoleId;
        });

        await withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
          await addMember(tx, editorA);
          await addMember(tx, noManageUser);

          const fullEditor = await createCustomRole(tx, {
            now: NOW,
            key: "full_editor",
            name: "Full Editor",
            description: "Holds roles.manage, people.view, people.restricted.read",
            permissions: ["access.roles.manage", "people.view", "people.restricted.read"],
            actorUserId: ownerA,
          });
          await grantRole(tx, {
            now: NOW,
            userId: editorA,
            roleKey: null,
            customRoleId: fullEditor.customRoleId,
            actorUserId: ownerA,
          });
          await grantRole(tx, {
            now: NOW,
            userId: noManageUser,
            roleKey: "staff",
            customRoleId: null,
            actorUserId: ownerA,
          });

          const targetRole = await createCustomRole(tx, {
            now: NOW,
            key: "d1_target",
            name: "D1 Target",
            description: "Starts with people.view",
            permissions: ["people.view"],
            actorUserId: ownerA,
          });

          // Without access.roles.manage -> forbidden + denial row
          await expect(
            updateCustomRole(tx, {
              now: NOW,
              customRoleId: targetRole.customRoleId,
              name: "D1 Target",
              description: "No manage perm",
              permissions: ["people.view"],
              actorUserId: noManageUser,
            }),
          ).rejects.toMatchObject({ code: "forbidden" });

          const denials = await tx<{ purpose: string }[]>`
            select purpose
            from app.audit_events
            where action = 'access.permission.denied'
              and actor_id = ${noManageUser}::uuid
          `;
          expect(denials).toEqual([{ purpose: "access.custom_role.updated" }]);

          // Add people.restricted.read succeeds
          await updateCustomRole(tx, {
            now: NOW,
            customRoleId: targetRole.customRoleId,
            name: "D1 Target",
            description: "Added restricted",
            permissions: ["people.view", "people.restricted.read"],
            actorUserId: editorA,
          });
          // Remove people.restricted.read succeeds
          await updateCustomRole(tx, {
            now: NOW,
            customRoleId: targetRole.customRoleId,
            name: "D1 Target",
            description: "Removed restricted",
            permissions: ["people.view"],
            actorUserId: editorA,
          });

          // Tenancy: role from A2 and role from B1 -> not_found
          await expect(
            updateCustomRole(tx, {
              now: NOW,
              customRoleId: roleA2Id,
              name: "Cross Community",
              description: "Should not be found in A1",
              permissions: ["people.view"],
              actorUserId: ownerA,
            }),
          ).rejects.toMatchObject({ code: "not_found" });

          await expect(
            updateCustomRole(tx, {
              now: NOW,
              customRoleId: roleB1Id,
              name: "Cross Org",
              description: "Should not be found in A1",
              permissions: ["people.view"],
              actorUserId: ownerA,
            }),
          ).rejects.toMatchObject({ code: "not_found" });

          // Deactivated holder of access.roles.manage -> forbidden
          await tx`
            update app.organisation_members
            set status = 'deactivated'
            where org_id = current_setting('app.org_id')::uuid
              and user_id = ${editorA}::uuid
          `;
          await expect(
            updateCustomRole(tx, {
              now: NOW,
              customRoleId: targetRole.customRoleId,
              name: "D1 Target",
              description: "Deactivated actor",
              permissions: ["people.view"],
              actorUserId: editorA,
            }),
          ).rejects.toMatchObject({ code: "forbidden" });
        });
      });
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });
});
