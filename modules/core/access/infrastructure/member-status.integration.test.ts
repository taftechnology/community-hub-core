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
  acceptInvitation,
  bootstrapOwner,
  createCustomRole,
  createInvitation,
  grantRole,
  holdsPermission,
  setMemberStatus,
} from "../public/index.js";
import { loadActor } from "./grants.js";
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

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const REQUEST_ID = "55555555-5555-4555-8555-555555555555";
const NOW = new Date("2026-12-08T00:00:00.000Z");
const DENIED = "access.permission.denied";
const DEACTIVATED = "access.member.deactivated";
const REACTIVATED = "access.member.reactivated";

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
    app: ReturnType<typeof createPlaintextAppSql>;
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
          (${orgA}, ${`ms-a-${orgA}`}, 'au', 'implicit'),
          (${orgB}, ${`ms-b-${orgB}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${scopeA1.communityId}, ${orgA}, ${`ms-ca1-${scopeA1.communityId}`}, 'au'),
          (${scopeA2.communityId}, ${orgA}, ${`ms-ca2-${scopeA2.communityId}`}, 'au'),
          (${scopeB1.communityId}, ${orgB}, ${`ms-cb1-${scopeB1.communityId}`}, 'au')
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
  app: ReturnType<typeof createPlaintextAppSql>,
  scope: Scope,
  fn: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, fn));
}

async function memberStatusIn(
  app: ReturnType<typeof createPlaintextAppSql>,
  scope: Scope,
  userId: string,
): Promise<string | null> {
  return inScope(app, scope, async (tx) => {
    const rows = await tx<{ status: string }[]>`
      select status
      from app.organisation_members
      where org_id = current_setting('app.org_id')::uuid
        and user_id = ${userId}::uuid
    `;
    return rows[0]?.status ?? null;
  });
}

async function readAuditRows(
  app: ReturnType<typeof createPlaintextAppSql>,
  scope: Scope,
): Promise<AuditRow[]> {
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

describe("setMemberStatus", () => {
  it("takes lockOrganisation before loading the actor so a concurrent deactivation is seen", async () => {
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
          await setMemberStatus(tx, {
            now: NOW,
            userId: adminA,
            status: "deactivated",
            actorUserId: ownerA,
          });
        }),
      );

      let contenderSettled = false;
      try {
        await isLockHeld;
        const contenderPromise = withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(contender, scopeA1, (tx) =>
            setMemberStatus(tx, {
              now: NOW,
              userId: staff,
              status: "deactivated",
              actorUserId: adminA,
            }),
          ),
        ).finally(() => {
          contenderSettled = true;
        });

        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(contenderSettled).toBe(false);

        release();
        await holderPromise;
        await expect(contenderPromise).rejects.toMatchObject({ code: "forbidden" });
        expect(await memberStatusIn(app, scopeA1, staff)).toBe("active");
      } finally {
        release();
        await holderPromise.catch(() => undefined);
        await holder.end({ timeout: 1 });
        await contender.end({ timeout: 1 });
      }
    });
  });

  it("enforces D2 authorisation for deactivate and reactivate, writes ids-only audit rows, and treats repeats as no-ops", async () => {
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
        await grantRole(tx, {
          now: NOW,
          userId: adminA,
          roleKey: "org_admin",
          customRoleId: null,
          actorUserId: ownerA,
        });
        await grantRole(tx, {
          now: NOW,
          userId: otherAdminA,
          roleKey: "org_admin",
          customRoleId: null,
          actorUserId: ownerA,
        });
        await grantRole(tx, {
          now: NOW,
          userId: deactivatedOwnerA,
          roleKey: "org_owner",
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
        await setMemberStatus(tx, {
          now: NOW,
          userId: deactivatedOwnerA,
          status: "deactivated",
          actorUserId: ownerA,
        });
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

      const auditCountBefore = (await readAuditRows(app, scopeA1)).length;

      // org_admin acts on staff -> succeeds, one audit row with userId only
      await inScope(app, scopeA1, (tx) =>
        setMemberStatus(tx, {
          now: NOW,
          userId: staff,
          status: "deactivated",
          actorUserId: adminA,
        }),
      );
      expect(await memberStatusIn(app, scopeA1, staff)).toBe("deactivated");

      // Repeat deactivate -> 200 no-op, no new audit row
      await inScope(app, scopeA1, (tx) =>
        setMemberStatus(tx, {
          now: NOW,
          userId: staff,
          status: "deactivated",
          actorUserId: adminA,
        }),
      );

      // org_admin reactivates staff -> succeeds
      await inScope(app, scopeA1, (tx) =>
        setMemberStatus(tx, {
          now: NOW,
          userId: staff,
          status: "active",
          actorUserId: adminA,
        }),
      );
      expect(await memberStatusIn(app, scopeA1, staff)).toBe("active");

      // Repeat reactivate -> no-op, no new audit row
      await inScope(app, scopeA1, (tx) =>
        setMemberStatus(tx, {
          now: NOW,
          userId: staff,
          status: "active",
          actorUserId: adminA,
        }),
      );

      // org_admin reactivates another org_admin
      await inScope(app, scopeA1, (tx) =>
        setMemberStatus(tx, {
          now: NOW,
          userId: otherAdminA,
          status: "deactivated",
          actorUserId: adminA,
        }),
      );
      await inScope(app, scopeA1, (tx) =>
        setMemberStatus(tx, {
          now: NOW,
          userId: otherAdminA,
          status: "active",
          actorUserId: adminA,
        }),
      );

      const auditsAfterChanges = (await readAuditRows(app, scopeA1)).slice(auditCountBefore);
      expect(auditsAfterChanges).toEqual([
        {
          actor_kind: "user",
          actor_id: adminA,
          action: DEACTIVATED,
          purpose: DEACTIVATED,
          target_ids: [staff],
        },
        {
          actor_kind: "user",
          actor_id: adminA,
          action: REACTIVATED,
          purpose: REACTIVATED,
          target_ids: [staff],
        },
        {
          actor_kind: "user",
          actor_id: adminA,
          action: DEACTIVATED,
          purpose: DEACTIVATED,
          target_ids: [otherAdminA],
        },
        {
          actor_kind: "user",
          actor_id: adminA,
          action: REACTIVATED,
          purpose: REACTIVATED,
          target_ids: [otherAdminA],
        },
      ]);

      // Refusals for both deactivate and reactivate (caught inside the transaction as access-routes.ts transact() does, so the denial row commits)
      const runRefusal = (status: "active" | "deactivated", userId: string, actorUserId: string) =>
        inScope(app, scopeA1, async (tx) => {
          try {
            await setMemberStatus(tx, { now: NOW, userId, status, actorUserId });
            return null;
          } catch (error) {
            return error;
          }
        });

      for (const [status, purpose] of [
        ["deactivated", DEACTIVATED],
        ["active", REACTIVATED],
      ] as const) {
        const before = (await readAuditRows(app, scopeA1)).length;

        // org_admin on active org_owner -> forbidden
        expect(await runRefusal(status, ownerA, adminA)).toMatchObject({ code: "forbidden" });

        // org_admin on deactivated org_owner -> forbidden
        expect(await runRefusal(status, deactivatedOwnerA, adminA)).toMatchObject({
          code: "forbidden",
        });

        // custom role with all catalogue permissions and no org role -> forbidden
        expect(await runRefusal(status, staff, customAll)).toMatchObject({ code: "forbidden" });

        // self -> self
        expect(await runRefusal(status, adminA, adminA)).toMatchObject({ code: "self" });

        // member of B only -> not_found
        expect(await runRefusal(status, bOnly, ownerA)).toMatchObject({ code: "not_found" });

        const denialRows = (await readAuditRows(app, scopeA1)).slice(before);
        expect(denialRows).toEqual([
          { actor_kind: "user", actor_id: adminA, action: DENIED, purpose, target_ids: [ownerA] },
          {
            actor_kind: "user",
            actor_id: adminA,
            action: DENIED,
            purpose,
            target_ids: [deactivatedOwnerA],
          },
          {
            actor_kind: "user",
            actor_id: customAll,
            action: DENIED,
            purpose,
            target_ids: [staff],
          },
          { actor_kind: "user", actor_id: adminA, action: DENIED, purpose, target_ids: [adminA] },
          { actor_kind: "user", actor_id: ownerA, action: DENIED, purpose, target_ids: [bOnly] },
        ]);
      }

      expect(await memberStatusIn(app, scopeB1, bOnly)).toBe("active");
    });
  });

  it("tenancy and D4: deactivation is scoped to one organisation, allows grants and accepted invitations while deactivated, and voids pending invitations sent by the deactivated member", async () => {
    await withTwoOrganisations(async ({ app, scopeA1, scopeB1, ownerA, ownerB }) => {
      const sharedUser = newId();
      const inviteeAfterDeact = newId();
      const addresses = new MemoryInvitationAddresses(() => NOW);
      const sharedEmail = "shared.d4@example.test";
      const secondEmail = "invitee.d4@example.test";
      addresses.userAddresses.set(sharedUser, sharedEmail);
      addresses.userAddresses.set(inviteeAfterDeact, secondEmail);

      await inScope(app, scopeA1, async (tx) => {
        await addMember(tx, sharedUser);
        await grantRole(tx, {
          now: NOW,
          userId: sharedUser,
          roleKey: "community_admin",
          customRoleId: null,
          actorUserId: ownerA,
        });
      });
      await inScope(app, scopeB1, async (tx) => {
        await addMember(tx, sharedUser);
        await grantRole(tx, {
          now: NOW,
          userId: sharedUser,
          roleKey: "staff",
          customRoleId: null,
          actorUserId: ownerB,
        });
      });

      // Pending invitation sent by sharedUser before deactivation
      const pendingBeforeDeact = await inScope(app, scopeA1, (tx) =>
        createInvitation(tx, addresses, {
          invitationId: newId(),
          actorUserId: sharedUser,
          address: secondEmail,
          roleKey: "member",
          now: NOW,
        }),
      );

      // Deactivate sharedUser in A
      await inScope(app, scopeA1, (tx) =>
        setMemberStatus(tx, {
          now: NOW,
          userId: sharedUser,
          status: "deactivated",
          actorUserId: ownerA,
        }),
      );
      expect(await memberStatusIn(app, scopeA1, sharedUser)).toBe("deactivated");
      expect(await memberStatusIn(app, scopeB1, sharedUser)).toBe("active");

      // Pending invitation sent by sharedUser before deactivation is voided on accept
      const voidOutcome = await inScope(app, scopeA1, async (tx) => {
        try {
          await acceptInvitation(tx, addresses, {
            token: pendingBeforeDeact.token,
            code: pendingBeforeDeact.code,
            userId: inviteeAfterDeact,
            now: NOW,
          });
          return null;
        } catch (error) {
          return error;
        }
      });
      expect(voidOutcome).toMatchObject({ code: "invitation_void" });
      await inScope(app, scopeA1, async (tx) => {
        const rows = await tx<{ status: string }[]>`
          select status from app.invitations where id = ${pendingBeforeDeact.invitationId}::uuid
        `;
        expect(rows[0]?.status).toBe("void");
      });

      // D4: granting a role to a deactivated member succeeds and gives nothing until reactivation
      await inScope(app, scopeA1, async (tx) => {
        await grantRole(tx, {
          now: NOW,
          userId: sharedUser,
          roleKey: "finance",
          customRoleId: null,
          actorUserId: ownerA,
        });
        const actor = await loadActor(tx, sharedUser);
        expect(actor.organisationRoleKeys).toEqual([]);
        expect(actor.communityRoleKeys).toEqual([]);
        expect(await holdsPermission(tx, sharedUser, "people.view")).toBe(false);
      });

      // D4: a deactivated member who accepts an invitation gets its grant and stays deactivated
      const invToDeactivated = await inScope(app, scopeA1, (tx) =>
        createInvitation(tx, addresses, {
          invitationId: newId(),
          actorUserId: ownerA,
          address: sharedEmail,
          roleKey: "content_editor",
          now: NOW,
        }),
      );
      await inScope(app, scopeA1, (tx) =>
        acceptInvitation(tx, addresses, {
          token: invToDeactivated.token,
          code: invToDeactivated.code,
          userId: sharedUser,
          now: NOW,
        }),
      );
      expect(await memberStatusIn(app, scopeA1, sharedUser)).toBe("deactivated");
      await inScope(app, scopeA1, async (tx) => {
        expect(await holdsPermission(tx, sharedUser, "bulletins.manage")).toBe(false);
      });

      // After reactivation, every grant (old, granted while deactivated, accepted while deactivated) takes effect
      await inScope(app, scopeA1, async (tx) => {
        await setMemberStatus(tx, {
          now: NOW,
          userId: sharedUser,
          status: "active",
          actorUserId: ownerA,
        });
        expect(await holdsPermission(tx, sharedUser, "people.view")).toBe(true);
        expect(await holdsPermission(tx, sharedUser, "bulletins.manage")).toBe(true);
        const actor = await loadActor(tx, sharedUser);
        expect(actor.communityRoleKeys).toContain("community_admin");
        expect(actor.communityRoleKeys).toContain("finance");
        expect(actor.communityRoleKeys).toContain("content_editor");
      });
    });
  });
});
