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
import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";

import { CATALOGUE_PERMISSIONS } from "../domain/role.js";
import {
  authoriseSecondFactorReset,
  bootstrapOwner,
  createCustomRole,
  grantRole,
  recordAdminReset,
  recordSetupCodeIssued,
  recordSupportRequired,
  revokeRole,
  targetInOtherOrganisation,
} from "../public/index.js";
import { lockOrganisation } from "./membership.js";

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
const NOW = new Date("2026-11-29T00:00:00.000Z");
const DENIED = "access.permission.denied";
const RESET = "access.second_factor.reset";
const ISSUE = "access.setup_code.issue";
const ISSUED = "access.setup_code.issued";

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

async function withTwoParishes(
  run: (env: {
    app: ReturnType<typeof createPlaintextAppSql>;
    orgA: Scope;
    orgB: Scope;
    ownerA: string;
    ownerB: string;
  }) => Promise<void>,
): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const orgA: Scope = { orgId: newId(), communityId: newId() };
  const orgB: Scope = { orgId: newId(), communityId: newId() };
  const ownerA = newId();
  const ownerB = newId();

  try {
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values
          (${orgA.orgId}, ${`sfr-a-${orgA.orgId}`}, 'au', 'implicit'),
          (${orgB.orgId}, ${`sfr-b-${orgB.orgId}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${orgA.communityId}, ${orgA.orgId}, ${`sfr-ca-${orgA.communityId}`}, 'au'),
          (${orgB.communityId}, ${orgB.orgId}, ${`sfr-cb-${orgB.communityId}`}, 'au')
      `;
    });

    await withRequest({ requestId: REQUEST_ID }, async () => {
      await withAppTransaction(app, orgA, async (tx) => {
        await bootstrapOwner(tx, { now: NOW, userId: ownerA, actorUserId: ownerA });
      });
      await withAppTransaction(app, orgB, async (tx) => {
        await bootstrapOwner(tx, { now: NOW, userId: ownerB, actorUserId: ownerB });
      });
    });

    await run({ app, orgA, orgB, ownerA, ownerB });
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

async function readAuditRows(tx: AppTransaction, whereAction?: string): Promise<AuditRow[]> {
  if (whereAction === undefined) {
    return tx<AuditRow[]>`
      select
        actor_kind,
        actor_id::text as actor_id,
        action,
        purpose,
        target_ids::text[] as target_ids
      from app.audit_events
      order by seq
    `;
  }
  return tx<AuditRow[]>`
    select
      actor_kind,
      actor_id::text as actor_id,
      action,
      purpose,
      target_ids::text[] as target_ids
    from app.audit_events
    where action = ${whereAction}
    order by seq
  `;
}

async function seedRoleMember(
  tx: AppTransaction,
  actorUserId: string,
  roleKey: string,
  userId = newId(),
): Promise<{ userId: string; grantId: string }> {
  await addMember(tx, userId);
  const granted = await grantRole(tx, {
    now: NOW,
    userId,
    roleKey,
    customRoleId: null,
    actorUserId,
  });
  return { userId, grantId: granted.grantId };
}

async function seedAllPermsCustomUser(
  tx: AppTransaction,
  ownerId: string,
  key = "all_perms_reset",
): Promise<string> {
  const userId = newId();
  const role = await createCustomRole(tx, {
    now: NOW,
    key,
    name: `All Perms ${key}`,
    description: "All catalogue permissions for reset test",
    permissions: [...CATALOGUE_PERMISSIONS],
    actorUserId: ownerId,
  });
  await addMember(tx, userId);
  await grantRole(tx, {
    now: NOW,
    userId,
    roleKey: null,
    customRoleId: role.customRoleId,
    actorUserId: ownerId,
  });
  return userId;
}

describe("second-factor reset access service", () => {
  it("pin 29: a custom role with all 11 permissions gets forbidden and one denial row", async () => {
    await withTwoParishes(async ({ app, orgA, orgB, ownerA, ownerB }) => {
      const { customUser, target } = await inScope(app, orgA, async (tx) => {
        const customUser = await seedAllPermsCustomUser(tx, ownerA);
        const { userId: target } = await seedRoleMember(tx, ownerA, "staff");
        return { customUser, target };
      });
      await inScope(app, orgB, async (tx) => {
        await seedRoleMember(tx, ownerB, "staff");
      });

      const { outcome, denials } = await inScope(app, orgA, async (tx) => {
        await lockOrganisation(tx);
        const before = await readAuditRows(tx, DENIED);
        const outcome = await authoriseSecondFactorReset(tx, {
          actorUserId: customUser,
          targetUserId: target,
        });
        const after = await readAuditRows(tx, DENIED);
        return { outcome, denials: after.slice(before.length) };
      });

      expect(outcome).toBe("forbidden");
      expect(denials).toEqual([
        {
          actor_kind: "user",
          actor_id: customUser,
          action: DENIED,
          purpose: RESET,
          target_ids: [target],
        },
      ]);
    });
  });

  it("pin 30: an org_admin resetting an org_owner gets forbidden and one denial row", async () => {
    await withTwoParishes(async ({ app, orgA, orgB, ownerA, ownerB }) => {
      const { orgAdmin, secondOwner } = await inScope(app, orgA, async (tx) => {
        const { userId: orgAdmin } = await seedRoleMember(tx, ownerA, "org_admin");
        const { userId: secondOwner } = await seedRoleMember(tx, ownerA, "org_owner");
        return { orgAdmin, secondOwner };
      });
      await inScope(app, orgB, async (tx) => {
        await seedRoleMember(tx, ownerB, "org_owner");
      });

      const { outcome, denials } = await inScope(app, orgA, async (tx) => {
        await lockOrganisation(tx);
        const before = await readAuditRows(tx, DENIED);
        const outcome = await authoriseSecondFactorReset(tx, {
          actorUserId: orgAdmin,
          targetUserId: secondOwner,
        });
        const after = await readAuditRows(tx, DENIED);
        return { outcome, denials: after.slice(before.length) };
      });

      expect(outcome).toBe("forbidden");
      expect(denials).toEqual([
        {
          actor_kind: "user",
          actor_id: orgAdmin,
          action: DENIED,
          purpose: RESET,
          target_ids: [secondOwner],
        },
      ]);
    });
  });

  it("pin 31: a member of another organisation only gives not_found and one denial row", async () => {
    await withTwoParishes(async ({ app, orgA, orgB, ownerA, ownerB }) => {
      const { userId: orgBOnly } = await inScope(app, orgB, (tx) =>
        seedRoleMember(tx, ownerB, "staff"),
      );

      const { outcome, denials } = await inScope(app, orgA, async (tx) => {
        await lockOrganisation(tx);
        const before = await readAuditRows(tx, DENIED);
        const outcome = await authoriseSecondFactorReset(tx, {
          actorUserId: ownerA,
          targetUserId: orgBOnly,
        });
        const after = await readAuditRows(tx, DENIED);
        return { outcome, denials: after.slice(before.length) };
      });

      expect(outcome).toBe("not_found");
      expect(denials).toEqual([
        {
          actor_kind: "user",
          actor_id: ownerA,
          action: DENIED,
          purpose: RESET,
          target_ids: [orgBOnly],
        },
      ]);
    });
  });

  it("pin 59: after a forbidden, the denial row is present once the transaction ends", async () => {
    await withTwoParishes(async ({ app, orgA, orgB, ownerA, ownerB }) => {
      const { staff, target } = await inScope(app, orgA, async (tx) => {
        const { userId: staff } = await seedRoleMember(tx, ownerA, "staff");
        const { userId: target } = await seedRoleMember(tx, ownerA, "staff");
        return { staff, target };
      });
      await inScope(app, orgB, async (tx) => {
        await seedRoleMember(tx, ownerB, "staff");
      });

      const outcome = await inScope(app, orgA, async (tx) => {
        await lockOrganisation(tx);
        return authoriseSecondFactorReset(tx, {
          actorUserId: staff,
          targetUserId: target,
        });
      }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );

      const committedDenials = await inScope(app, orgA, (tx) => readAuditRows(tx, DENIED));
      expect(committedDenials).toEqual([
        {
          actor_kind: "user",
          actor_id: staff,
          action: DENIED,
          purpose: RESET,
          target_ids: [target],
        },
      ]);
      expect(outcome).toEqual({ ok: true, value: "forbidden" });
    });
  });

  it("spec tests 3 and 4: org_owner resets org_admin, community_admin, staff and another org_owner; org_admin resets community_admin and staff", async () => {
    await withTwoParishes(async ({ app, orgA, orgB, ownerA, ownerB }) => {
      const { secondOwner, orgAdmin, commAdmin, staff, memberOnly } = await inScope(
        app,
        orgA,
        async (tx) => {
          const { userId: secondOwner } = await seedRoleMember(tx, ownerA, "org_owner");
          const { userId: orgAdmin } = await seedRoleMember(tx, ownerA, "org_admin");
          const { userId: commAdmin } = await seedRoleMember(tx, ownerA, "community_admin");
          const { userId: staff } = await seedRoleMember(tx, ownerA, "staff");
          const memberOnly = newId();
          await addMember(tx, memberOnly);
          return { secondOwner, orgAdmin, commAdmin, staff, memberOnly };
        },
      );
      await inScope(app, orgB, async (tx) => {
        await seedRoleMember(tx, ownerB, "org_admin");
      });

      await inScope(app, orgA, async (tx) => {
        await lockOrganisation(tx);
        const before = await readAuditRows(tx);

        expect(
          await authoriseSecondFactorReset(tx, { actorUserId: ownerA, targetUserId: orgAdmin }),
        ).toBe("ok");
        expect(
          await authoriseSecondFactorReset(tx, { actorUserId: ownerA, targetUserId: commAdmin }),
        ).toBe("ok");
        expect(
          await authoriseSecondFactorReset(tx, { actorUserId: ownerA, targetUserId: staff }),
        ).toBe("ok");
        expect(
          await authoriseSecondFactorReset(tx, { actorUserId: ownerA, targetUserId: memberOnly }),
        ).toBe("ok");
        expect(
          await authoriseSecondFactorReset(tx, { actorUserId: ownerA, targetUserId: secondOwner }),
        ).toBe("ok");

        expect(
          await authoriseSecondFactorReset(tx, { actorUserId: orgAdmin, targetUserId: commAdmin }),
        ).toBe("ok");
        expect(
          await authoriseSecondFactorReset(tx, { actorUserId: orgAdmin, targetUserId: staff }),
        ).toBe("ok");
        expect(
          await authoriseSecondFactorReset(tx, { actorUserId: orgAdmin, targetUserId: memberOnly }),
        ).toBe("ok");

        const after = await readAuditRows(tx);
        expect(after.slice(before.length)).toEqual([]);
      });
    });
  });

  it("spec test 5: custom role with all 11 permissions, community_admin, org_billing and org_auditor each get forbidden with one denial row", async () => {
    await withTwoParishes(async ({ app, orgA, orgB, ownerA, ownerB }) => {
      const { actors, target } = await inScope(app, orgA, async (tx) => {
        const customAll = await seedAllPermsCustomUser(tx, ownerA, "all_perms_s5");
        const { userId: commAdmin } = await seedRoleMember(tx, ownerA, "community_admin");
        const { userId: orgBilling } = await seedRoleMember(tx, ownerA, "org_billing");
        const { userId: orgAuditor } = await seedRoleMember(tx, ownerA, "org_auditor");
        const { userId: target } = await seedRoleMember(tx, ownerA, "staff");
        return { actors: [customAll, commAdmin, orgBilling, orgAuditor], target };
      });
      await inScope(app, orgB, async (tx) => {
        await seedRoleMember(tx, ownerB, "org_billing");
      });

      for (const actorUserId of actors) {
        const { outcome, denials } = await inScope(app, orgA, async (tx) => {
          await lockOrganisation(tx);
          const before = await readAuditRows(tx, DENIED);
          const outcome = await authoriseSecondFactorReset(tx, {
            actorUserId,
            targetUserId: target,
          });
          const after = await readAuditRows(tx, DENIED);
          return { outcome, denials: after.slice(before.length) };
        });

        expect(outcome).toBe("forbidden");
        expect(denials).toEqual([
          {
            actor_kind: "user",
            actor_id: actorUserId,
            action: DENIED,
            purpose: RESET,
            target_ids: [target],
          },
        ]);
      }
    });
  });

  it("spec test 6: revoke-then-reset is refused for both org_admin and community_admin targets", async () => {
    await withTwoParishes(async ({ app, orgA, orgB, ownerA, ownerB }) => {
      const { customAll, targetAdmin, adminGrantId, targetCommAdmin, commAdminGrantId } =
        await inScope(app, orgA, async (tx) => {
          const customAll = await seedAllPermsCustomUser(tx, ownerA, "all_perms_s6");
          const { userId: targetAdmin, grantId: adminGrantId } = await seedRoleMember(
            tx,
            ownerA,
            "org_admin",
          );
          const { userId: targetCommAdmin, grantId: commAdminGrantId } = await seedRoleMember(
            tx,
            ownerA,
            "community_admin",
          );
          return { customAll, targetAdmin, adminGrantId, targetCommAdmin, commAdminGrantId };
        });
      await inScope(app, orgB, async (tx) => {
        await seedRoleMember(tx, ownerB, "community_admin");
      });

      // Case 1: custom-role holder with all 11 permissions cannot revoke org_admin, nor reset them
      await inScope(app, orgA, async (tx) => {
        await expect(
          revokeRole(tx, {
            now: NOW,
            grantId: adminGrantId,
            scope: "organisation",
            actorUserId: customAll,
          }),
        ).rejects.toMatchObject({ code: "forbidden" });

        const stillPresent = await tx<{ id: string }[]>`
          select id::text as id
          from app.organisation_role_grants
          where id = ${adminGrantId}::uuid
        `;
        expect(stillPresent).toHaveLength(1);

        await lockOrganisation(tx);
        const before = await readAuditRows(tx, DENIED);
        const outcome = await authoriseSecondFactorReset(tx, {
          actorUserId: customAll,
          targetUserId: targetAdmin,
        });
        const after = await readAuditRows(tx, DENIED);
        expect(outcome).toBe("forbidden");
        expect(after.slice(before.length)).toEqual([
          {
            actor_kind: "user",
            actor_id: customAll,
            action: DENIED,
            purpose: RESET,
            target_ids: [targetAdmin],
          },
        ]);
      });

      // Case 2: same holder can revoke community_admin, and still cannot reset them
      await inScope(app, orgA, async (tx) => {
        await revokeRole(tx, {
          now: NOW,
          grantId: commAdminGrantId,
          scope: "community",
          actorUserId: customAll,
        });

        const remaining = await tx<{ id: string }[]>`
          select id::text as id
          from app.community_role_grants
          where id = ${commAdminGrantId}::uuid
        `;
        expect(remaining).toHaveLength(0);

        await lockOrganisation(tx);
        const before = await readAuditRows(tx, DENIED);
        const outcome = await authoriseSecondFactorReset(tx, {
          actorUserId: customAll,
          targetUserId: targetCommAdmin,
        });
        const after = await readAuditRows(tx, DENIED);
        expect(outcome).toBe("forbidden");
        expect(after.slice(before.length)).toEqual([
          {
            actor_kind: "user",
            actor_id: customAll,
            action: DENIED,
            purpose: RESET,
            target_ids: [targetCommAdmin],
          },
        ]);
      });
    });
  });

  it("spec test 8: member of the other organisation only answers not_found identically to an unknown id, each with a committed denial row", async () => {
    await withTwoParishes(async ({ app, orgA, orgB, ownerA, ownerB }) => {
      const orgAdmin = await inScope(app, orgA, async (tx) => {
        const { userId } = await seedRoleMember(tx, ownerA, "org_admin");
        return userId;
      });
      const { userId: orgBOnly } = await inScope(app, orgB, (tx) =>
        seedRoleMember(tx, ownerB, "org_owner"),
      );
      const unknownId = newId();

      for (const [actor, target] of [
        [ownerA, orgBOnly],
        [ownerA, unknownId],
        [orgAdmin, orgBOnly],
        [orgAdmin, unknownId],
      ] as const) {
        const beforeCount = await inScope(
          app,
          orgA,
          async (tx) => (await readAuditRows(tx, DENIED)).length,
        );
        const outcome = await inScope(app, orgA, async (tx) => {
          await lockOrganisation(tx);
          return authoriseSecondFactorReset(tx, { actorUserId: actor, targetUserId: target });
        });
        const afterDenials = await inScope(app, orgA, (tx) => readAuditRows(tx, DENIED));
        expect(outcome).toBe("not_found");
        expect(afterDenials.slice(beforeCount)).toEqual([
          {
            actor_kind: "user",
            actor_id: actor,
            action: DENIED,
            purpose: RESET,
            target_ids: [target],
          },
        ]);
      }
    });
  });

  it("spec test 9: self returns self_reset for owner and admin with exactly one denial row each, while non-admin targeting self hits step 1 forbidden", async () => {
    await withTwoParishes(async ({ app, orgA, orgB, ownerA, ownerB }) => {
      const { orgAdmin, staff } = await inScope(app, orgA, async (tx) => {
        const { userId: orgAdmin } = await seedRoleMember(tx, ownerA, "org_admin");
        const { userId: staff } = await seedRoleMember(tx, ownerA, "staff");
        return { orgAdmin, staff };
      });
      await inScope(app, orgB, async (tx) => {
        await seedRoleMember(tx, ownerB, "staff");
      });

      await inScope(app, orgA, async (tx) => {
        await lockOrganisation(tx);
        const before = await readAuditRows(tx);
        expect(
          await authoriseSecondFactorReset(tx, { actorUserId: ownerA, targetUserId: ownerA }),
        ).toBe("self_reset");
        const afterOwnerSelf = await readAuditRows(tx);
        expect(afterOwnerSelf.slice(before.length)).toEqual([
          {
            actor_kind: "user",
            actor_id: ownerA,
            action: DENIED,
            purpose: RESET,
            target_ids: [ownerA],
          },
        ]);
        expect(
          await authoriseSecondFactorReset(tx, {
            actorUserId: orgAdmin,
            targetUserId: orgAdmin.toUpperCase(),
          }),
        ).toBe("self_reset");
        const afterSelf = await readAuditRows(tx);
        expect(afterSelf.slice(afterOwnerSelf.length)).toEqual([
          {
            actor_kind: "user",
            actor_id: orgAdmin,
            action: DENIED,
            purpose: RESET,
            target_ids: [orgAdmin],
          },
        ]);

        expect(
          await authoriseSecondFactorReset(tx, { actorUserId: staff, targetUserId: staff }),
        ).toBe("forbidden");
        const afterStaff = await readAuditRows(tx);
        expect(afterStaff.slice(afterSelf.length)).toEqual([
          {
            actor_kind: "user",
            actor_id: staff,
            action: DENIED,
            purpose: RESET,
            target_ids: [staff],
          },
        ]);
      });
    });
  });

  it("targetInOtherOrganisation returns true for multi-organisation member and false for single-organisation member", async () => {
    await withTwoParishes(async ({ app, orgA, orgB, ownerA, ownerB }) => {
      const multiUser = newId();
      const singleUser = newId();

      await inScope(app, orgA, async (tx) => {
        await addMember(tx, multiUser);
        await addMember(tx, singleUser);
      });
      await inScope(app, orgB, async (tx) => {
        await seedRoleMember(tx, ownerB, "staff", multiUser);
      });

      await inScope(app, orgA, async (tx) => {
        await lockOrganisation(tx);
        expect(await targetInOtherOrganisation(tx, multiUser)).toBe(true);
        expect(await targetInOtherOrganisation(tx, singleUser)).toBe(false);
        expect(await targetInOtherOrganisation(tx, ownerA)).toBe(false);
      });
    });
  });

  it("recordAdminReset and recordSupportRequired write the expected audit rows in the scoped organisation only", async () => {
    await withTwoParishes(async ({ app, orgA, orgB, ownerA, ownerB }) => {
      const { userId: target } = await inScope(app, orgA, (tx) =>
        seedRoleMember(tx, ownerA, "staff"),
      );
      await inScope(app, orgB, (tx) => seedRoleMember(tx, ownerB, "staff"));

      await inScope(app, orgA, async (tx) => {
        await lockOrganisation(tx);
        const before = await readAuditRows(tx);
        await recordAdminReset(tx, { actorUserId: ownerA, targetUserId: target });
        await recordSupportRequired(tx, { actorUserId: ownerA, targetUserId: target });
        const after = await readAuditRows(tx);

        expect(after.slice(before.length)).toEqual([
          {
            actor_kind: "user",
            actor_id: ownerA,
            action: RESET,
            purpose: RESET,
            target_ids: [target],
          },
          {
            actor_kind: "user",
            actor_id: ownerA,
            action: DENIED,
            purpose: RESET,
            target_ids: [target],
          },
        ]);
      });

      const orgBAudits = await inScope(app, orgB, (tx) => readAuditRows(tx));
      expect(orgBAudits.filter((row) => row.purpose === RESET)).toEqual([]);
    });
  });
});

describe("set-up code issue access service", () => {
  it("registers the issue action and purpose", () => {
    expect(isAuditAction(ISSUED)).toBe(true);
    expect(isAuditPurpose(ISSUE)).toBe(true);
    expect(isAuditPurpose(ISSUED)).toBe(false);
  });

  it("pin 22: the issue denial rows carry purpose access.setup_code.issue and the reset's rows keep the reset purpose", async () => {
    await withTwoParishes(async ({ app, orgA, orgB, ownerA, ownerB }) => {
      const { staff, orgAdmin, secondOwner, member } = await inScope(app, orgA, async (tx) => {
        const { userId: staff } = await seedRoleMember(tx, ownerA, "staff");
        const { userId: orgAdmin } = await seedRoleMember(tx, ownerA, "org_admin");
        const { userId: secondOwner } = await seedRoleMember(tx, ownerA, "org_owner");
        const { userId: member } = await seedRoleMember(tx, ownerA, "staff");
        return { staff, orgAdmin, secondOwner, member };
      });
      const { userId: orgBOnly } = await inScope(app, orgB, (tx) =>
        seedRoleMember(tx, ownerB, "staff"),
      );

      const cases: [string, string, string, string][] = [
        // [actor, target, expected outcome, label]
        [staff, member, "forbidden", "role"],
        [ownerA, ownerA, "self_reset", "self"],
        [ownerA, orgBOnly, "not_found", "not a member"],
        [orgAdmin, secondOwner, "forbidden", "owner protection"],
      ];

      for (const [actor, target, expected, label] of cases) {
        const issue = await inScope(app, orgA, async (tx) => {
          const before = await readAuditRows(tx, DENIED);
          const outcome = await authoriseSecondFactorReset(tx, {
            actorUserId: actor,
            targetUserId: target,
            purpose: ISSUE,
          });
          const after = await readAuditRows(tx, DENIED);
          return { outcome, rows: after.slice(before.length) };
        });
        expect(issue.outcome, label).toBe(expected);
        expect(issue.rows, label).toEqual([
          {
            actor_kind: "user",
            actor_id: actor,
            action: DENIED,
            purpose: ISSUE,
            target_ids: [target],
          },
        ]);

        const reset = await inScope(app, orgA, async (tx) => {
          const before = await readAuditRows(tx, DENIED);
          const outcome = await authoriseSecondFactorReset(tx, {
            actorUserId: actor,
            targetUserId: target,
          });
          const after = await readAuditRows(tx, DENIED);
          return { outcome, rows: after.slice(before.length) };
        });
        expect(reset.outcome, label).toBe(expected);
        expect(reset.rows, label).toEqual([
          {
            actor_kind: "user",
            actor_id: actor,
            action: DENIED,
            purpose: RESET,
            target_ids: [target],
          },
        ]);
      }
    });
  });

  it("pin 22 (support required): recordSupportRequired takes the purpose and defaults to the reset's", async () => {
    await withTwoParishes(async ({ app, orgA, ownerA }) => {
      const { userId: target } = await inScope(app, orgA, (tx) =>
        seedRoleMember(tx, ownerA, "staff"),
      );

      const rows = await inScope(app, orgA, async (tx) => {
        const before = await readAuditRows(tx);
        await recordSupportRequired(tx, {
          actorUserId: ownerA,
          targetUserId: target,
          purpose: ISSUE,
        });
        await recordSupportRequired(tx, { actorUserId: ownerA, targetUserId: target });
        const after = await readAuditRows(tx);
        return after.slice(before.length);
      });
      expect(rows).toEqual([
        {
          actor_kind: "user",
          actor_id: ownerA,
          action: DENIED,
          purpose: ISSUE,
          target_ids: [target],
        },
        {
          actor_kind: "user",
          actor_id: ownerA,
          action: DENIED,
          purpose: RESET,
          target_ids: [target],
        },
      ]);
    });
  });

  it("recordSetupCodeIssued writes action access.setup_code.issued with purpose access.setup_code.issue and ids only", async () => {
    await withTwoParishes(async ({ app, orgA, orgB, ownerA, ownerB }) => {
      const { userId: target } = await inScope(app, orgA, (tx) =>
        seedRoleMember(tx, ownerA, "staff"),
      );
      await inScope(app, orgB, (tx) => seedRoleMember(tx, ownerB, "staff"));

      const rows = await inScope(app, orgA, async (tx) => {
        const before = await readAuditRows(tx);
        await recordSetupCodeIssued(tx, { actorUserId: ownerA, targetUserId: target });
        const after = await readAuditRows(tx);
        return after.slice(before.length);
      });
      expect(rows).toEqual([
        {
          actor_kind: "user",
          actor_id: ownerA,
          action: ISSUED,
          purpose: ISSUE,
          target_ids: [target],
        },
      ]);

      const orgBRows = await inScope(app, orgB, (tx) => readAuditRows(tx, ISSUED));
      expect(orgBRows).toEqual([]);
    });
  });

  it("b2b pin 10e: a deactivated org_owner is forbidden from resetting in A while still able to reset in B", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const orgA1: Scope = { orgId: newId(), communityId: newId() };
    const orgA2: Scope = { orgId: orgA1.orgId, communityId: newId() };
    const orgB1: Scope = { orgId: newId(), communityId: newId() };
    const ownerA = newId();
    const ownerB = newId();
    const sharedOwner = newId();
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values
            (${orgA1.orgId}, ${`sfr-da-${orgA1.orgId}`}, 'au', 'implicit'),
            (${orgB1.orgId}, ${`sfr-db-${orgB1.orgId}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${orgA1.communityId}, ${orgA1.orgId}, ${`sfr-da1-${orgA1.communityId}`}, 'au'),
            (${orgA2.communityId}, ${orgA1.orgId}, ${`sfr-da2-${orgA2.communityId}`}, 'au'),
            (${orgB1.communityId}, ${orgB1.orgId}, ${`sfr-db1-${orgB1.communityId}`}, 'au')
        `;
      });

      const targetA = await inScope(app, orgA1, async (tx) => {
        await bootstrapOwner(tx, { now: NOW, userId: ownerA, actorUserId: ownerA });
        await seedRoleMember(tx, ownerA, "org_owner", sharedOwner);
        const { userId } = await seedRoleMember(tx, ownerA, "staff");
        await tx`
          update app.organisation_members
          set status = 'deactivated'
          where org_id = current_setting('app.org_id')::uuid
            and user_id = ${sharedOwner}::uuid
        `;
        return userId;
      });
      const targetB = await inScope(app, orgB1, async (tx) => {
        await bootstrapOwner(tx, { now: NOW, userId: ownerB, actorUserId: ownerB });
        await seedRoleMember(tx, ownerB, "org_owner", sharedOwner);
        const { userId } = await seedRoleMember(tx, ownerB, "staff");
        return userId;
      });

      for (const scope of [orgA1, orgA2]) {
        const { outcome, denials } = await inScope(app, scope, async (tx) => {
          const before = await readAuditRows(tx, DENIED);
          const outcome = await authoriseSecondFactorReset(tx, {
            actorUserId: sharedOwner,
            targetUserId: targetA,
          });
          const after = await readAuditRows(tx, DENIED);
          return { outcome, denials: after.slice(before.length) };
        });
        expect(outcome).toBe("forbidden");
        expect(denials).toHaveLength(1);
      }

      const bOutcome = await inScope(app, orgB1, (tx) =>
        authoriseSecondFactorReset(tx, {
          actorUserId: sharedOwner,
          targetUserId: targetB,
        }),
      );
      expect(bOutcome).toBe("ok");
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("b2b pin 15: an active org_admin still may not reset a deactivated org_owner", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const orgA1: Scope = { orgId: newId(), communityId: newId() };
    const orgA2: Scope = { orgId: orgA1.orgId, communityId: newId() };
    const orgB1: Scope = { orgId: newId(), communityId: newId() };
    const ownerA = newId();
    const ownerB = newId();
    const sharedTargetOwner = newId();
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values
            (${orgA1.orgId}, ${`sfr-ta-${orgA1.orgId}`}, 'au', 'implicit'),
            (${orgB1.orgId}, ${`sfr-tb-${orgB1.orgId}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${orgA1.communityId}, ${orgA1.orgId}, ${`sfr-ta1-${orgA1.communityId}`}, 'au'),
            (${orgA2.communityId}, ${orgA1.orgId}, ${`sfr-ta2-${orgA2.communityId}`}, 'au'),
            (${orgB1.communityId}, ${orgB1.orgId}, ${`sfr-tb1-${orgB1.communityId}`}, 'au')
        `;
      });

      const orgAdmin = await inScope(app, orgA1, async (tx) => {
        await bootstrapOwner(tx, { now: NOW, userId: ownerA, actorUserId: ownerA });
        const { userId: admin } = await seedRoleMember(tx, ownerA, "org_admin");
        await seedRoleMember(tx, ownerA, "org_owner", sharedTargetOwner);
        await tx`
          update app.organisation_members
          set status = 'deactivated'
          where org_id = current_setting('app.org_id')::uuid
            and user_id = ${sharedTargetOwner}::uuid
        `;
        return admin;
      });
      await inScope(app, orgB1, async (tx) => {
        await bootstrapOwner(tx, { now: NOW, userId: ownerB, actorUserId: ownerB });
        await seedRoleMember(tx, ownerB, "staff", sharedTargetOwner);
      });

      const { outcome, denials } = await inScope(app, orgA2, async (tx) => {
        const before = await readAuditRows(tx, DENIED);
        const outcome = await authoriseSecondFactorReset(tx, {
          actorUserId: orgAdmin,
          targetUserId: sharedTargetOwner,
        });
        const after = await readAuditRows(tx, DENIED);
        return { outcome, denials: after.slice(before.length) };
      });
      expect(outcome).toBe("forbidden");
      expect(denials).toEqual([
        {
          actor_kind: "user",
          actor_id: orgAdmin,
          action: DENIED,
          purpose: RESET,
          target_ids: [sharedTargetOwner],
        },
      ]);
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });
});
