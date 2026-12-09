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

import { CATALOGUE_PERMISSIONS } from "../domain/role.js";
import {
  authoriseMemberRemoval,
  bootstrapOwner,
  createCustomRole,
  createInvitation,
  grantRole,
  removeMember,
} from "../public/index.js";
import { lockOrganisation } from "./membership.js";
import { MemoryInvitationAddresses } from "./testing.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

type Scope = {
  orgId: string;
  communityId: string;
};

type AuditRow = {
  actor_kind: string;
  actor_id: string | null;
  action: string;
  purpose: string;
  target_ids: string[];
};

type App = ReturnType<typeof createPlaintextAppSql>;

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const REQUEST_ID = "66666666-6666-4666-8666-666666666666";
const NOW = new Date("2026-12-08T00:00:00.000Z");
const DENIED = "access.permission.denied";
const REMOVED = "access.member.removed";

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

async function withTwoOrganisations(
  run: (env: {
    runtime: Runtime;
    app: App;
    scopeA1: Scope;
    scopeA2: Scope;
    scopeB1: Scope;
    ownerA: string;
    ownerB: string;
  }) => Promise<void>,
): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const orgA = newId();
  const orgB = newId();
  const scopeA1: Scope = { orgId: orgA, communityId: newId() };
  const scopeA2: Scope = { orgId: orgA, communityId: newId() };
  const scopeB1: Scope = { orgId: orgB, communityId: newId() };
  const ownerA = newId();
  const ownerB = newId();

  try {
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values
          (${orgA}, ${`mr-a-${orgA}`}, 'au', 'implicit'),
          (${orgB}, ${`mr-b-${orgB}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${scopeA1.communityId}, ${orgA}, ${`mr-ca1-${scopeA1.communityId}`}, 'au'),
          (${scopeA2.communityId}, ${orgA}, ${`mr-ca2-${scopeA2.communityId}`}, 'au'),
          (${scopeB1.communityId}, ${orgB}, ${`mr-cb1-${scopeB1.communityId}`}, 'au')
      `;
    });

    await withRequest({ requestId: REQUEST_ID }, async () => {
      await withAppTransaction(app, scopeA1, async (tx) => {
        await bootstrapOwner(tx, { now: NOW, userId: ownerA, actorUserId: ownerA });
      });
      await withAppTransaction(app, scopeB1, async (tx) => {
        await bootstrapOwner(tx, { now: NOW, userId: ownerB, actorUserId: ownerB });
      });
    });

    await run({ runtime, app, scopeA1, scopeA2, scopeB1, ownerA, ownerB });
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  }
}

async function inScope<T>(
  app: App,
  scope: Scope,
  fn: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, fn));
}

async function readAuditRows(app: App, scope: Scope): Promise<AuditRow[]> {
  return inScope(
    app,
    scope,
    (tx) =>
      tx<AuditRow[]>`
      select
        actor_kind,
        actor_id::text as actor_id,
        action,
        purpose,
        target_ids::text[] as target_ids
      from app.audit_events
      where org_id = current_setting('app.org_id')::uuid
      order by seq asc
    `,
  );
}

// What one user holds in the organisation of `scope`: the membership row and every grant.
async function holdings(
  app: App,
  scope: Scope,
  userId: string,
): Promise<{ member: number; community: number; organisation: number }> {
  return inScope(app, scope, async (tx) => {
    const member = await tx<{ n: number }[]>`
      select count(*)::int as n from app.organisation_members
      where org_id = current_setting('app.org_id')::uuid and user_id = ${userId}::uuid
    `;
    const community = await tx<{ n: number }[]>`
      select count(*)::int as n from app.community_role_grants
      where org_id = current_setting('app.org_id')::uuid and user_id = ${userId}::uuid
    `;
    const organisation = await tx<{ n: number }[]>`
      select count(*)::int as n from app.organisation_role_grants
      where org_id = current_setting('app.org_id')::uuid and user_id = ${userId}::uuid
    `;
    return {
      member: member[0]?.n ?? 0,
      community: community[0]?.n ?? 0,
      organisation: organisation[0]?.n ?? 0,
    };
  });
}

// The route runs both steps in one transaction and maps a thrown AccessError to a status, so a
// refusal commits its denial row; the test catches the error inside the transaction the same way.
function attemptRemoval(
  app: App,
  scope: Scope,
  actorUserId: string,
  userId: string,
): Promise<unknown> {
  return inScope(app, scope, async (tx) => {
    try {
      await authoriseMemberRemoval(tx, { actorUserId, userId });
      await removeMember(tx, { actorUserId, userId });
      return null;
    } catch (error) {
      return error;
    }
  });
}

describe("authoriseMemberRemoval and removeMember", () => {
  it("takes lockOrganisation before loading the actor so a concurrent removal of the actor is seen", async () => {
    await withTwoOrganisations(async ({ runtime, app, scopeA1, ownerA }) => {
      const adminA = newId();
      const staff = newId();
      await inScope(app, scopeA1, async (tx) => {
        await addMember(tx, adminA);
        await addMember(tx, staff);
        await grantRole(tx, {
          now: NOW,
          userId: adminA,
          roleKey: "org_admin",
          customRoleId: null,
          actorUserId: ownerA,
        });
        await grantRole(tx, {
          now: NOW,
          userId: staff,
          roleKey: "staff",
          customRoleId: null,
          actorUserId: ownerA,
        });
      });

      const holder = createPlaintextAppSql(roleUrl(runtime, "app"));
      const contender = createPlaintextAppSql(roleUrl(runtime, "app"));
      let lockHeld!: () => void;
      const isLockHeld = new Promise<void>((resolve) => {
        lockHeld = resolve;
      });
      let release!: () => void;
      const releaseGate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const holderPromise = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(holder, scopeA1, async (tx) => {
          await lockOrganisation(tx);
          lockHeld();
          await releaseGate;
          await authoriseMemberRemoval(tx, { actorUserId: ownerA, userId: adminA });
          await removeMember(tx, { actorUserId: ownerA, userId: adminA });
        }),
      );

      let contenderSettled = false;
      try {
        await isLockHeld;
        const contenderPromise = withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(contender, scopeA1, (tx) =>
            authoriseMemberRemoval(tx, { actorUserId: adminA, userId: staff }),
          ),
        ).finally(() => {
          contenderSettled = true;
        });

        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(contenderSettled).toBe(false);

        release();
        await holderPromise;
        await expect(contenderPromise).rejects.toMatchObject({ code: "forbidden" });
        expect((await holdings(app, scopeA1, staff)).member).toBe(1);
      } finally {
        release();
        await holderPromise.catch(() => undefined);
        await holder.end({ timeout: 1 });
        await contender.end({ timeout: 1 });
      }
    });
  });

  it("enforces D2 authorisation, writes a denial row with the removed purpose for each refusal, and removes nothing when refused", async () => {
    await withTwoOrganisations(async ({ app, scopeA1, scopeB1, ownerA, ownerB }) => {
      const adminA = newId();
      const otherAdminA = newId();
      const deactivatedOwnerA = newId();
      const staff = newId();
      const customAll = newId();
      const bOnly = newId();

      await inScope(app, scopeA1, async (tx) => {
        for (const uid of [adminA, otherAdminA, deactivatedOwnerA, staff, customAll]) {
          await addMember(tx, uid);
        }
        for (const [userId, roleKey] of [
          [adminA, "org_admin"],
          [otherAdminA, "org_admin"],
          [deactivatedOwnerA, "org_owner"],
          [staff, "staff"],
        ] as const) {
          await grantRole(tx, {
            now: NOW,
            userId,
            roleKey,
            customRoleId: null,
            actorUserId: ownerA,
          });
        }
        const allRole = await createCustomRole(tx, {
          now: NOW,
          key: "all_perms_role",
          name: "All Perms",
          description: "Holds every catalogue permission",
          permissions: [...CATALOGUE_PERMISSIONS],
          actorUserId: ownerA,
        });
        await grantRole(tx, {
          now: NOW,
          userId: customAll,
          roleKey: null,
          customRoleId: allRole.customRoleId,
          actorUserId: ownerA,
        });
        await tx`
          update app.organisation_members set status = 'deactivated'
          where org_id = current_setting('app.org_id')::uuid
            and user_id = ${deactivatedOwnerA}::uuid
        `;
      });
      await inScope(app, scopeB1, async (tx) => {
        await addMember(tx, bOnly);
        await grantRole(tx, {
          now: NOW,
          userId: bOnly,
          roleKey: "staff",
          customRoleId: null,
          actorUserId: ownerB,
        });
      });

      const before = (await readAuditRows(app, scopeA1)).length;

      expect(await attemptRemoval(app, scopeA1, adminA, ownerA)).toMatchObject({
        code: "forbidden",
      });
      expect(await attemptRemoval(app, scopeA1, adminA, deactivatedOwnerA)).toMatchObject({
        code: "forbidden",
      });
      expect(await attemptRemoval(app, scopeA1, customAll, staff)).toMatchObject({
        code: "forbidden",
      });
      expect(await attemptRemoval(app, scopeA1, adminA, adminA)).toMatchObject({ code: "self" });
      expect(await attemptRemoval(app, scopeA1, ownerA, bOnly)).toMatchObject({
        code: "not_found",
      });

      expect((await readAuditRows(app, scopeA1)).slice(before)).toEqual([
        {
          actor_kind: "user",
          actor_id: adminA,
          action: DENIED,
          purpose: REMOVED,
          target_ids: [ownerA],
        },
        {
          actor_kind: "user",
          actor_id: adminA,
          action: DENIED,
          purpose: REMOVED,
          target_ids: [deactivatedOwnerA],
        },
        {
          actor_kind: "user",
          actor_id: customAll,
          action: DENIED,
          purpose: REMOVED,
          target_ids: [staff],
        },
        {
          actor_kind: "user",
          actor_id: adminA,
          action: DENIED,
          purpose: REMOVED,
          target_ids: [adminA],
        },
        {
          actor_kind: "user",
          actor_id: ownerA,
          action: DENIED,
          purpose: REMOVED,
          target_ids: [bOnly],
        },
      ]);
      for (const userId of [ownerA, adminA, deactivatedOwnerA, staff]) {
        expect((await holdings(app, scopeA1, userId)).member).toBe(1);
      }
      expect((await holdings(app, scopeB1, bOnly)).member).toBe(1);

      // An org_admin removes staff and another org_admin; an owner removes the deactivated owner.
      expect(await attemptRemoval(app, scopeA1, adminA, staff)).toBeNull();
      expect(await attemptRemoval(app, scopeA1, adminA, otherAdminA)).toBeNull();
      expect(await attemptRemoval(app, scopeA1, ownerA, deactivatedOwnerA)).toBeNull();
    });
  });

  it("removes every grant and the membership in every community of the organisation and nothing in another organisation, writes one ids-only audit row, answers not_found the second time, and leaves invitations alone", async () => {
    await withTwoOrganisations(async ({ app, scopeA1, scopeA2, scopeB1, ownerA, ownerB }) => {
      const shared = newId();
      const bystander = newId();
      const addresses = new MemoryInvitationAddresses(() => NOW);
      addresses.userAddresses.set(shared, "shared.removal@example.test");

      await inScope(app, scopeA1, async (tx) => {
        await addMember(tx, shared);
        await addMember(tx, bystander);
        for (const [userId, roleKey] of [
          [shared, "staff"],
          [shared, "org_auditor"],
          [bystander, "staff"],
        ] as const) {
          await grantRole(tx, {
            now: NOW,
            userId,
            roleKey,
            customRoleId: null,
            actorUserId: ownerA,
          });
        }
      });
      await inScope(app, scopeA2, async (tx) => {
        await grantRole(tx, {
          now: NOW,
          userId: shared,
          roleKey: "finance",
          customRoleId: null,
          actorUserId: ownerA,
        });
        await grantRole(tx, {
          now: NOW,
          userId: bystander,
          roleKey: "finance",
          customRoleId: null,
          actorUserId: ownerA,
        });
      });
      await inScope(app, scopeB1, async (tx) => {
        await addMember(tx, shared);
        await grantRole(tx, {
          now: NOW,
          userId: shared,
          roleKey: "staff",
          customRoleId: null,
          actorUserId: ownerB,
        });
      });
      // An invitation the member sent stays as it is.
      const sent = await inScope(app, scopeA1, (tx) =>
        createInvitation(tx, addresses, {
          invitationId: newId(),
          actorUserId: ownerA,
          address: "invitee.removal@example.test",
          roleKey: "member",
          now: NOW,
        }),
      );
      const invitationRows = (): Promise<Record<string, unknown>[]> =>
        inScope(
          app,
          scopeA1,
          (tx) => tx<Record<string, unknown>[]>`select * from app.invitations order by id`,
        );
      const invitationsBefore = await invitationRows();
      expect(invitationsBefore).toHaveLength(1);
      expect(sent.invitationId).toBeDefined();

      // Community grants sit under a community policy, so each community reads its own.
      for (const scope of [scopeA1, scopeA2]) {
        expect(await holdings(app, scope, shared)).toEqual({
          member: 1,
          community: 1,
          organisation: 1,
        });
      }
      expect(await holdings(app, scopeB1, shared)).toEqual({
        member: 1,
        community: 1,
        organisation: 0,
      });
      const auditBefore = (await readAuditRows(app, scopeA1)).length;

      expect(await attemptRemoval(app, scopeA1, ownerA, shared)).toBeNull();

      // Gone in A, whichever community scope reads it; B and the bystander untouched.
      expect(await holdings(app, scopeA1, shared)).toEqual({
        member: 0,
        community: 0,
        organisation: 0,
      });
      expect(await holdings(app, scopeA2, shared)).toEqual({
        member: 0,
        community: 0,
        organisation: 0,
      });
      expect(await holdings(app, scopeB1, shared)).toEqual({
        member: 1,
        community: 1,
        organisation: 0,
      });
      expect(await holdings(app, scopeA1, bystander)).toEqual({
        member: 1,
        community: 1,
        organisation: 0,
      });
      expect(await holdings(app, scopeA2, bystander)).toEqual({
        member: 1,
        community: 1,
        organisation: 0,
      });
      expect(await invitationRows()).toEqual(invitationsBefore);

      const rows = (await readAuditRows(app, scopeA1)).slice(auditBefore);
      expect(rows).toEqual([
        {
          actor_kind: "user",
          actor_id: ownerA,
          action: REMOVED,
          purpose: REMOVED,
          target_ids: [shared],
        },
      ]);

      // Twice: not a member any more.
      expect(await attemptRemoval(app, scopeA1, ownerA, shared)).toMatchObject({
        code: "not_found",
      });
      // The function's own count of zero is also not_found, whoever calls it.
      const direct = await inScope(app, scopeA1, async (tx) => {
        try {
          await removeMember(tx, { actorUserId: ownerA, userId: shared });
          return null;
        } catch (error) {
          return error;
        }
      });
      expect(direct).toMatchObject({ code: "not_found" });
      expect((await readAuditRows(app, scopeA1)).slice(auditBefore)).toHaveLength(2);
    });
  });
});
