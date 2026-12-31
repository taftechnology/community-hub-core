import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { createLocalKmsPort } from "@community-hub/crypto/testing";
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
import { createHousehold, createPerson } from "@community-hub/people";
import { catalogue } from "@community-hub/policy";

import { buildInvitationToken, parseInvitationToken } from "../domain/invitation-token.js";
import {
  AccessError,
  bootstrapOwner,
  createCustomRole,
  grantRole,
  linkUser,
  revokeRole,
} from "../public/index.js";
import { writeUserLink } from "./grants.js";
import {
  acceptInvitation,
  createInvitation,
  proveInvitation,
  revokeInvitation,
} from "./invitations.js";
import { readAppOnlyMembers } from "./member-status.js";
import { insertMembership } from "./membership.js";
import { addMember, MemoryInvitationAddresses } from "./testing.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const REQUEST_ID = "55555555-5555-4555-8555-555555555555";
const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const NOW = new Date();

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

async function withTwoOrgs(
  run: (env: {
    app: ReturnType<typeof createPlaintextAppSql>;
    direct: ReturnType<typeof createPlaintextDirectSql>;
    kms: ReturnType<typeof createLocalKmsPort>;
    orgA: { organisationId: string; community1Id: string; community2Id: string };
    orgB: { organisationId: string; communityId: string };
  }) => Promise<void>,
): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const kms = createLocalKmsPort();
  const orgA = {
    organisationId: newId(),
    community1Id: newId(),
    community2Id: newId(),
  };
  const orgB = { organisationId: newId(), communityId: newId() };

  const slugA = `org-a-${orgA.organisationId.replaceAll("-", "")}`;
  const slugB = `org-b-${orgB.organisationId.replaceAll("-", "")}`;
  const slugA1 = `comm-a1-${orgA.community1Id.replaceAll("-", "")}`;
  const slugA2 = `comm-a2-${orgA.community2Id.replaceAll("-", "")}`;
  const slugB1 = `comm-b-${orgB.communityId.replaceAll("-", "")}`;

  try {
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values
          (${orgA.organisationId}, ${slugA}, 'au', 'implicit'),
          (${orgB.organisationId}, ${slugB}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${orgA.community1Id}, ${orgA.organisationId}, ${slugA1}, 'au'),
          (${orgA.community2Id}, ${orgA.organisationId}, ${slugA2}, 'au'),
          (${orgB.communityId}, ${orgB.organisationId}, ${slugB1}, 'au')
      `;
    });
    await run({ app, direct, kms, orgA, orgB });
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }
}

function runInCommunity<T>(
  app: ReturnType<typeof createPlaintextAppSql>,
  scope: { orgId: string; communityId: string },
  fn: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, fn));
}

async function createAdultAndMinor(
  tx: AppTransaction,
  kms: ReturnType<typeof createLocalKmsPort>,
): Promise<{ adultId: string; minorId: string }> {
  const household = await createHousehold(tx, kms, KEY_ARN, {
    now: NOW,
    label: null,
    actorUserId: null,
  });
  const adult = await createPerson(tx, kms, KEY_ARN, {
    now: NOW,
    declaredAdult: true,
    householdId: household.householdId,
    dateOfBirth: "1990-01-01",
    givenName: "Jane",
    familyName: "Doe",
    email: null,
    phone: null,
    actorUserId: null,
  });
  const minor = await createPerson(tx, kms, KEY_ARN, {
    now: NOW,
    declaredAdult: false,
    householdId: household.householdId,
    dateOfBirth: null,
    givenName: "Bobby",
    familyName: "Doe",
    email: null,
    phone: null,
    actorUserId: null,
  });
  return { adultId: adult.personId, minorId: minor.personId };
}

async function assertNoSensitiveDataInAudit(
  tx: AppTransaction,
  sensitiveTexts: string[],
): Promise<void> {
  const auditRows = await tx<{ payload: Record<string, unknown> }[]>`
    select to_jsonb(a) as payload
    from app.audit_events a
  `;
  const targets: string[] = [];
  for (const text of sensitiveTexts) {
    if (!text) continue;
    targets.push(text);
    const parsed = parseInvitationToken(text);
    if (parsed !== "invalid") {
      const secret = Buffer.from(parsed.secret);
      targets.push(secret.toString("base64url"));
      targets.push(secret.toString("hex"));
      const hash = createHash("sha256").update(secret).digest();
      targets.push(hash.toString("hex"));
      targets.push(hash.toString("base64"));
    }
  }

  for (const row of auditRows) {
    for (const [col, val] of Object.entries(row.payload)) {
      const serialized = typeof val === "string" ? val : JSON.stringify(val);
      for (const text of targets) {
        if (text && serialized.includes(text)) {
          throw new Error(`Sensitive text matched audit event column: ${col}`);
        }
      }
    }
  }
}

describe("invitation accept repository integration (pins & behaviour)", () => {
  it("pin 23 (c): accept sets accepted, clears columns, sets closed_at, calls close", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "invitee-23c@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      await runInCommunity(app, scope, (tx) =>
        acceptInvitation(tx, stub, {
          token: created.token,
          code: created.code,
          userId: acceptingUser,
          now: NOW,
        }),
      );

      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<
          {
            status: string;
            accepted_user_id: string | null;
            person_id: string | null;
            custom_role_id: string | null;
            closed_at: Date | null;
          }[]
        >`
          select
            status,
            accepted_user_id::text as accepted_user_id,
            person_id::text as person_id,
            custom_role_id::text as custom_role_id,
            closed_at
          from app.invitations
          where id = ${invId}::uuid
        `;
        expect(rows).toHaveLength(1);
        expect(rows[0]!.status).toBe("accepted");
        expect(rows[0]!.accepted_user_id).toBe(acceptingUser);
        expect(rows[0]!.person_id).toBeNull();
        expect(rows[0]!.custom_role_id).toBeNull();
        expect(rows[0]!.closed_at).not.toBeNull();

        const closeCalls = stub.calls.filter(
          (c) => c.method === "close" && c.invitationId === invId,
        );
        expect(closeCalls).toHaveLength(1);

        await assertNoSensitiveDataInAudit(tx, [address, created.token]);
      });
    });
  });

  it("pin 23 (d): void at accept sets void, clears columns, sets closed_at, calls close, writes audit", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const inviterRole = await runInCommunity(app, scope, (tx) =>
        createCustomRole(tx, {
          now: NOW,
          key: "inviter_role_23d",
          name: "Inviter Role 23d",
          description: "Inviter role for pin 23d",
          permissions: ["access.roles.manage", "access.users.manage", "access.users.view"],
          actorUserId: owner,
        }),
      );

      const inviter = newId();
      await runInCommunity(app, scope, (tx) => addMember(tx, inviter));
      const grantRes = await runInCommunity(app, scope, (tx) =>
        grantRole(tx, {
          now: NOW,
          userId: inviter,
          roleKey: null,
          customRoleId: inviterRole.customRoleId,
          actorUserId: owner,
        }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "invitee-23d@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: inviter,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      // Revoke inviter's role so accept re-check fails and voids
      await runInCommunity(app, scope, (tx) =>
        revokeRole(tx, {
          now: NOW,
          grantId: grantRes.grantId,
          scope: "community",
          actorUserId: owner,
        }),
      );

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      let acceptErr: unknown;
      await runInCommunity(app, scope, async (tx) => {
        try {
          await acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          });
        } catch (e) {
          if (e instanceof AccessError && e.code === "invitation_void") {
            acceptErr = e;
            return;
          }
          throw e;
        }
      });
      expect(acceptErr).toBeInstanceOf(AccessError);
      expect((acceptErr as AccessError).code).toBe("invitation_void");

      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<
          {
            status: string;
            accepted_user_id: string | null;
            person_id: string | null;
            custom_role_id: string | null;
            closed_at: Date | null;
          }[]
        >`
          select
            status,
            accepted_user_id::text as accepted_user_id,
            person_id::text as person_id,
            custom_role_id::text as custom_role_id,
            closed_at
          from app.invitations
          where id = ${invId}::uuid
        `;
        expect(rows).toHaveLength(1);
        expect(rows[0]!.status).toBe("void");
        expect(rows[0]!.person_id).toBeNull();
        expect(rows[0]!.custom_role_id).toBeNull();
        expect(rows[0]!.closed_at).not.toBeNull();

        const closeCalls = stub.calls.filter(
          (c) => c.method === "close" && c.invitationId === invId,
        );
        expect(closeCalls).toHaveLength(1);

        const voidAudit = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.audit_events
          where action = 'access.invitation.voided'
            and purpose = 'access.invitation.voided'
            and target_ids = array[${invId}::uuid]
        `;
        expect(voidAudit[0]?.count).toBe(1);

        await assertNoSensitiveDataInAudit(tx, [address, created.token]);
      });
    });
  });

  it("pin 23 (e): custom role invitation accept clears custom_role_id", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const targetRole = await runInCommunity(app, scope, (tx) =>
        createCustomRole(tx, {
          now: NOW,
          key: "target_custom_23e",
          name: "Target Custom 23e",
          description: "Target role for pin 23e",
          permissions: ["access.users.view"],
          actorUserId: owner,
        }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "invitee-23e@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          customRoleId: targetRole.customRoleId,
          now: NOW,
        }),
      );

      // Verify custom_role_id is initially set on the pending invitation
      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<{ custom_role_id: string | null }[]>`
          select custom_role_id::text as custom_role_id
          from app.invitations
          where id = ${invId}::uuid
        `;
        expect(rows[0]?.custom_role_id).toBe(targetRole.customRoleId);
      });

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      await runInCommunity(app, scope, (tx) =>
        acceptInvitation(tx, stub, {
          token: created.token,
          code: created.code,
          userId: acceptingUser,
          now: NOW,
        }),
      );

      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<
          {
            status: string;
            custom_role_id: string | null;
          }[]
        >`
          select
            status,
            custom_role_id::text as custom_role_id
          from app.invitations
          where id = ${invId}::uuid
        `;
        expect(rows[0]!.status).toBe("accepted");
        expect(rows[0]!.custom_role_id).toBeNull();

        await assertNoSensitiveDataInAudit(tx, [address, created.token]);
      });
    });
  });

  it("pin 26 (ii): bundle permission removed from inviter gives invitation_void", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      // Inviter has custom role with all catalogue permissions
      const allPerms = [...catalogue()];
      const inviterRole = await runInCommunity(app, scope, (tx) =>
        createCustomRole(tx, {
          now: NOW,
          key: "inviter_full_26ii",
          name: "Inviter Full 26ii",
          description: "Inviter full role for pin 26ii",
          permissions: allPerms,
          actorUserId: owner,
        }),
      );

      const inviter = newId();
      await runInCommunity(app, scope, (tx) => addMember(tx, inviter));
      await runInCommunity(app, scope, (tx) =>
        grantRole(tx, {
          now: NOW,
          userId: inviter,
          roleKey: null,
          customRoleId: inviterRole.customRoleId,
          actorUserId: owner,
        }),
      );

      // Inviter invites with safeguarding_officer, whose bundle holds people.restricted.read. Not
      // community_admin: a custom role cannot invite to that one (plan amendment A9).
      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "invitee-26ii@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: inviter,
          address,
          roleKey: "safeguarding_officer",
          now: NOW,
        }),
      );

      // One bundle permission (people.restricted.read) is then removed from inviter's custom role
      await runInCommunity(app, scope, async (tx) => {
        await tx`
          delete from app.custom_role_permissions
          where custom_role_id = ${inviterRole.customRoleId}::uuid
            and permission = 'people.restricted.read'
            and org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
        `;
      });

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      let err: unknown;
      await runInCommunity(app, scope, async (tx) => {
        try {
          await acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          });
        } catch (e) {
          if (e instanceof AccessError && e.code === "invitation_void") {
            err = e;
            return;
          }
          throw e;
        }
      });
      expect(err).toBeInstanceOf(AccessError);
      expect((err as AccessError).code).toBe("invitation_void");

      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<{ status: string }[]>`
          select status from app.invitations where id = ${invId}::uuid
        `;
        expect(rows[0]!.status).toBe("void");

        const grants = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.community_role_grants
          where user_id = ${acceptingUser}::uuid
        `;
        expect(grants[0]!.count).toBe(0);

        await assertNoSensitiveDataInAudit(tx, [address, created.token]);
      });
    });
  });

  // Plan amendment A9. The inviter's right to give community_admin is checked again on acceptance:
  // an inviter who has lost the owner, admin or community_admin role cannot give it, even while a
  // custom role still holds every permission of its bundle.
  it("pin 145: an invitation to community_admin is void at acceptance once the inviter is no owner, admin or community admin here, though every permission remains", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );
      const everything = await runInCommunity(app, scope, (tx) =>
        createCustomRole(tx, {
          now: NOW,
          key: "everything",
          name: "Everything 145",
          description: "All permissions for pin 145",
          permissions: [...catalogue()],
          actorUserId: owner,
        }),
      );

      const stub = new MemoryInvitationAddresses();
      const accept = async (
        created: { token: string; code: string },
        userId: string,
      ): Promise<"accepted" | "void"> =>
        // invitation_void is returned, not thrown, so that the void is committed.
        runInCommunity(app, scope, (tx) =>
          acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId,
            now: NOW,
          }).then(
            () => "accepted" as const,
            (e) => {
              if (e instanceof AccessError && e.code === "invitation_void") {
                return "void" as const;
              }
              throw e;
            },
          ),
        );
      const countFor = (userId: string) =>
        runInCommunity(app, scope, async (tx) => {
          const rows = await tx<{ members: number; grants: number }[]>`
            select
              (select count(*)::int from app.organisation_members
                where user_id = ${userId}::uuid) as members,
              (select count(*)::int from app.community_role_grants
                where user_id = ${userId}::uuid) as grants
          `;
          return rows[0]!;
        });

      for (const lost of ["community_admin", "org_admin"] as const) {
        const inviter = newId();
        const role = await runInCommunity(app, scope, async (tx) => {
          await addMember(tx, inviter);
          await grantRole(tx, {
            now: NOW,
            userId: inviter,
            roleKey: null,
            customRoleId: everything.customRoleId,
            actorUserId: owner,
          });
          return grantRole(tx, {
            now: NOW,
            userId: inviter,
            roleKey: lost,
            customRoleId: null,
            actorUserId: owner,
          });
        });
        const invite = (address: string) =>
          runInCommunity(app, scope, (tx) =>
            createInvitation(tx, stub, {
              invitationId: newId(),
              actorUserId: inviter,
              address,
              roleKey: "community_admin",
              now: NOW,
            }),
          );
        const firstAddress = `first-${lost}@example.test`;
        const secondAddress = `second-${lost}@example.test`;
        const first = await invite(firstAddress);
        const second = await invite(secondAddress);

        // While the inviter holds the role, an invitation is accepted.
        const kept = newId();
        stub.userAddresses.set(kept, firstAddress);
        expect(await accept(first, kept), lost).toBe("accepted");
        expect(await countFor(kept), lost).toEqual({ members: 1, grants: 1 });

        await runInCommunity(app, scope, (tx) =>
          revokeRole(tx, {
            now: NOW,
            grantId: role.grantId,
            scope: role.scope,
            actorUserId: owner,
          }),
        );

        const refused = newId();
        stub.userAddresses.set(refused, secondAddress);
        expect(await accept(second, refused), lost).toBe("void");
        expect(await countFor(refused), lost).toEqual({ members: 0, grants: 0 });
        await runInCommunity(app, scope, async (tx) => {
          const rows = await tx<{ status: string }[]>`
            select status from app.invitations where id = ${second.invitationId}::uuid
          `;
          expect(rows, lost).toEqual([{ status: "void" }]);
          await assertNoSensitiveDataInAudit(tx, [secondAddress, second.token]);
        });
      }
    });
  });

  it("pin 26b (ii): custom role gaining permission inviter lacks gives invitation_void", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      // Target role initially has only access.users.view
      const targetRole = await runInCommunity(app, scope, (tx) =>
        createCustomRole(tx, {
          now: NOW,
          key: "target_role_26b",
          name: "Target Role 26b",
          description: "Target role for pin 26b",
          permissions: ["access.users.view"],
          actorUserId: owner,
        }),
      );

      // Inviter has access.roles.manage, access.users.manage, access.users.view (lacks people.restricted.read)
      const inviterRole = await runInCommunity(app, scope, (tx) =>
        createCustomRole(tx, {
          now: NOW,
          key: "inviter_role_26b",
          name: "Inviter Role 26b",
          description: "Inviter role for pin 26b",
          permissions: ["access.roles.manage", "access.users.manage", "access.users.view"],
          actorUserId: owner,
        }),
      );

      const inviter = newId();
      await runInCommunity(app, scope, (tx) => addMember(tx, inviter));
      await runInCommunity(app, scope, (tx) =>
        grantRole(tx, {
          now: NOW,
          userId: inviter,
          roleKey: null,
          customRoleId: inviterRole.customRoleId,
          actorUserId: owner,
        }),
      );

      // Inviter invites naming targetRole
      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "invitee-26b@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: inviter,
          address,
          customRoleId: targetRole.customRoleId,
          now: NOW,
        }),
      );

      // After invite, targetRole gains people.restricted.read, which inviter lacks
      await runInCommunity(app, scope, async (tx) => {
        await tx`
          insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
          values (
            current_setting('app.org_id')::uuid,
            current_setting('app.community_id')::uuid,
            ${targetRole.customRoleId}::uuid,
            'people.restricted.read'
          )
        `;
      });

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      let err: unknown;
      await runInCommunity(app, scope, async (tx) => {
        try {
          await acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          });
        } catch (e) {
          if (e instanceof AccessError && e.code === "invitation_void") {
            err = e;
            return;
          }
          throw e;
        }
      });
      expect(err).toBeInstanceOf(AccessError);
      expect((err as AccessError).code).toBe("invitation_void");

      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<{ status: string }[]>`
          select status from app.invitations where id = ${invId}::uuid
        `;
        expect(rows[0]!.status).toBe("void");

        const grants = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.community_role_grants
          where user_id = ${acceptingUser}::uuid
        `;
        expect(grants[0]!.count).toBe(0);

        await assertNoSensitiveDataInAudit(tx, [address, created.token]);
      });
    });
  });

  it("pin 31 (a): proveInvitation full hash comparison", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "invitee-31a@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      // Corrupt token_hash: keep first 8 bytes identical to SHA-256(secret), corrupt the remaining 24 bytes
      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<{ token_hash: Buffer }[]>`
          select token_hash from app.invitations where id = ${invId}::uuid
        `;
        const corruptHash = Buffer.from(rows[0]!.token_hash);
        for (let i = 8; i < 32; i++) {
          corruptHash[i] = corruptHash[i]! ^ 0xff;
        }
        await tx`
          update app.invitations
          set token_hash = ${corruptHash}
          where id = ${invId}::uuid
        `;
      });

      const proveResult = await runInCommunity(app, scope, (tx) =>
        proveInvitation(tx, {
          token: created.token,
          now: NOW,
        }),
      );
      expect(proveResult).toBe("invalid");
    });
  });

  it("pin 31 (b): acceptInvitation full hash comparison", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "invitee-31b@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      // Corrupt token_hash: first 8 bytes match, rest differ
      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<{ token_hash: Buffer }[]>`
          select token_hash from app.invitations where id = ${invId}::uuid
        `;
        const corruptHash = Buffer.from(rows[0]!.token_hash);
        for (let i = 8; i < 32; i++) {
          corruptHash[i] = corruptHash[i]! ^ 0xff;
        }
        await tx`
          update app.invitations
          set token_hash = ${corruptHash}
          where id = ${invId}::uuid
        `;
      });

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      const auditCountBefore = await runInCommunity(app, scope, async (tx) => {
        const res = await tx<{ count: number }[]>`
          select count(*)::int as count from app.audit_events
        `;
        return res[0]!.count;
      });

      let err: unknown;
      try {
        await runInCommunity(app, scope, (tx) =>
          acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          }),
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AccessError);
      expect((err as AccessError).code).toBe("invitation_invalid");

      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<{ status: string }[]>`
          select status from app.invitations where id = ${invId}::uuid
        `;
        expect(rows[0]!.status).toBe("pending");

        const members = await tx<{ count: number }[]>`
          select count(*)::int as count from app.organisation_members where user_id = ${acceptingUser}::uuid
        `;
        expect(members[0]!.count).toBe(0);

        const grants = await tx<{ count: number }[]>`
          select count(*)::int as count from app.community_role_grants where user_id = ${acceptingUser}::uuid
        `;
        expect(grants[0]!.count).toBe(0);

        const auditCountAfter = (
          await tx<{ count: number }[]>`select count(*)::int as count from app.audit_events`
        )[0]!.count;
        expect(auditCountAfter).toBe(auditCountBefore);
      });
    });
  });

  it("pin 32 (a): expired invitation gives invitation_invalid and writes nothing", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "invitee-32a@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      // Expire invitation
      const expiredAt = new Date(NOW.getTime() - 1000);
      await runInCommunity(app, scope, async (tx) => {
        await tx`
          update app.invitations
          set expires_at = ${expiredAt}
          where id = ${invId}::uuid
        `;
      });

      const proveRes = await runInCommunity(app, scope, (tx) =>
        proveInvitation(tx, { token: created.token, now: NOW }),
      );
      expect(proveRes).toBe("invalid");

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      const auditCountBefore = await runInCommunity(app, scope, async (tx) => {
        const res = await tx<{ count: number }[]>`
          select count(*)::int as count from app.audit_events
        `;
        return res[0]!.count;
      });

      let acceptErr: unknown;
      try {
        await runInCommunity(app, scope, (tx) =>
          acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          }),
        );
      } catch (e) {
        acceptErr = e;
      }
      expect(acceptErr).toBeInstanceOf(AccessError);
      expect((acceptErr as AccessError).code).toBe("invitation_invalid");

      expect(stub.calls.filter((c) => c.method === "close")).toHaveLength(0);
      expect(stub.calls.filter((c) => c.method === "prove")).toHaveLength(0);

      await runInCommunity(app, scope, async (tx) => {
        const auditCountAfter = (
          await tx<{ count: number }[]>`select count(*)::int as count from app.audit_events`
        )[0]!.count;
        expect(auditCountAfter).toBe(auditCountBefore);

        const memberships = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.organisation_members
          where invitation_id = ${invId}::uuid
        `;
        expect(memberships[0]!.count).toBe(0);

        const grants = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.community_role_grants
          where user_id = ${acceptingUser}::uuid
        `;
        expect(grants[0]!.count).toBe(0);

        const links = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.user_links
          where user_id = ${acceptingUser}::uuid
        `;
        expect(links[0]!.count).toBe(0);

        const invRows = await tx<{ status: string }[]>`
          select status from app.invitations where id = ${invId}::uuid
        `;
        expect(invRows[0]!.status).toBe("pending");
      });
    });
  });

  it("pin 32 (b): revoked invitation gives invitation_invalid and writes nothing", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "invitee-32b@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      await runInCommunity(app, scope, (tx) =>
        revokeInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          now: NOW,
        }),
      );

      const proveRes = await runInCommunity(app, scope, (tx) =>
        proveInvitation(tx, { token: created.token, now: NOW }),
      );
      expect(proveRes).toBe("invalid");

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      const auditCountBefore = await runInCommunity(app, scope, async (tx) => {
        const res = await tx<{ count: number }[]>`
          select count(*)::int as count from app.audit_events
        `;
        return res[0]!.count;
      });

      stub.calls.length = 0;

      let acceptErr: unknown;
      try {
        await runInCommunity(app, scope, (tx) =>
          acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          }),
        );
      } catch (e) {
        acceptErr = e;
      }
      expect(acceptErr).toBeInstanceOf(AccessError);
      expect((acceptErr as AccessError).code).toBe("invitation_invalid");

      expect(stub.calls.filter((c) => c.method === "close")).toHaveLength(0);
      expect(stub.calls.filter((c) => c.method === "prove")).toHaveLength(0);

      await runInCommunity(app, scope, async (tx) => {
        const auditCountAfter = (
          await tx<{ count: number }[]>`select count(*)::int as count from app.audit_events`
        )[0]!.count;
        expect(auditCountAfter).toBe(auditCountBefore);

        const memberships = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.organisation_members
          where invitation_id = ${invId}::uuid
        `;
        expect(memberships[0]!.count).toBe(0);

        const grants = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.community_role_grants
          where user_id = ${acceptingUser}::uuid
        `;
        expect(grants[0]!.count).toBe(0);

        const links = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.user_links
          where user_id = ${acceptingUser}::uuid
        `;
        expect(links[0]!.count).toBe(0);

        const invRows = await tx<{ status: string }[]>`
          select status from app.invitations where id = ${invId}::uuid
        `;
        expect(invRows[0]!.status).toBe("revoked");
      });
    });
  });

  it("pin 33: wrong address gets wrong_address and writes nothing", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "intended@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      // User 2 holds token but has a different address
      const otherUser = newId();
      stub.userAddresses.set(otherUser, "different@example.test");

      const auditCountBefore = await runInCommunity(app, scope, async (tx) => {
        const res = await tx<{ count: number }[]>`
          select count(*)::int as count from app.audit_events
        `;
        return res[0]!.count;
      });

      let err: unknown;
      try {
        await runInCommunity(app, scope, (tx) =>
          acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: otherUser,
            now: NOW,
          }),
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AccessError);
      expect((err as AccessError).code).toBe("wrong_address");

      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<{ status: string }[]>`
          select status from app.invitations where id = ${invId}::uuid
        `;
        expect(rows[0]!.status).toBe("pending");

        const members = await tx<{ count: number }[]>`
          select count(*)::int as count from app.organisation_members where user_id = ${otherUser}::uuid
        `;
        expect(members[0]!.count).toBe(0);

        const grants = await tx<{ count: number }[]>`
          select count(*)::int as count from app.community_role_grants where user_id = ${otherUser}::uuid
        `;
        expect(grants[0]!.count).toBe(0);

        const links = await tx<{ count: number }[]>`
          select count(*)::int as count from app.user_links where user_id = ${otherUser}::uuid
        `;
        expect(links[0]!.count).toBe(0);

        const closeCalls = stub.calls.filter((c) => c.method === "close");
        expect(closeCalls).toHaveLength(0);

        const auditCountAfter = (
          await tx<{ count: number }[]>`select count(*)::int as count from app.audit_events`
        )[0]!.count;
        expect(auditCountAfter).toBe(auditCountBefore);
      });
    });
  });

  it("pin 34: FOR UPDATE serialises concurrent accepts", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "concurrent-accept@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      const holderApp = createPlaintextAppSql(roleUrl(loadRuntime(), "app"));
      const observerApp = createPlaintextAppSql(roleUrl(loadRuntime(), "app"));
      let lockHeldResolve!: () => void;
      const lockHeld = new Promise<void>((r) => {
        lockHeldResolve = r;
      });
      let releaseLockResolve!: () => void;
      const releaseLock = new Promise<void>((r) => {
        releaseLockResolve = r;
      });

      let pendingAccepts: Promise<PromiseSettledResult<unknown>[]>;

      const gate = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(holderApp, scope, async (tx) => {
          await tx`
            select id from app.invitations
            where id = ${invId}::uuid
            for update
          `;
          lockHeldResolve();
          await releaseLock;
        }),
      );

      try {
        await lockHeld;

        let accept1Settled = false;
        let accept2Settled = false;

        const p1 = runInCommunity(app, scope, (tx) =>
          acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          }),
        ).finally(() => {
          accept1Settled = true;
        });

        const p2 = runInCommunity(app, scope, (tx) =>
          acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          }),
        ).finally(() => {
          accept2Settled = true;
        });

        pendingAccepts = Promise.allSettled([p1, p2]);

        let waitedBoth = false;
        const started = Date.now();
        while (Date.now() - started < 5_000) {
          const waiting = await observerApp<{ n: number }[]>`
            select count(*)::int as n
            from pg_locks l
            join pg_stat_activity a on a.pid = l.pid
            where a.datname = current_database()
              and l.locktype in ('transactionid', 'tuple')
              and not l.granted
              and (
                a.query like '%app.invitations%'
                or a.query like '%app.organisation_members%'
                or a.query like '%app.community_role_grants%'
              )
          `;
          if ((waiting[0]?.n ?? 0) >= 2) {
            waitedBoth = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }

        expect(waitedBoth).toBe(true);
        expect(accept1Settled).toBe(false);
        expect(accept2Settled).toBe(false);

        releaseLockResolve();
        await gate;

        const results = await pendingAccepts;
        const fulfilled = results.filter((r) => r.status === "fulfilled");
        const rejected = results.filter((r) => r.status === "rejected");

        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);

        const err = (rejected[0] as PromiseRejectedResult).reason;
        expect(err).toBeInstanceOf(AccessError);
        expect((err as AccessError).code).toBe("invitation_invalid");

        await runInCommunity(app, scope, async (tx) => {
          const acceptedAudits = await tx<{ count: number }[]>`
            select count(*)::int as count
            from app.audit_events
            where action = 'access.invitation.accepted'
              and target_ids[1] = ${invId}::uuid
          `;
          expect(acceptedAudits[0]?.count).toBe(1);

          await assertNoSensitiveDataInAudit(tx, [address, created.token]);
        });
      } finally {
        releaseLockResolve();
        await gate.catch(() => undefined);
        await holderApp.end({ timeout: 1 });
        await observerApp.end({ timeout: 1 });
      }
    });
  }, 15_000);

  it("pin 35 (a): inviter role revoked before accept gives invitation_void without denied audit", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const inviterUsersRole = await runInCommunity(app, scope, (tx) =>
        createCustomRole(tx, {
          now: NOW,
          key: "inviter_users_role_35a",
          name: "Inviter Users Role 35a",
          description: "Users manage role for 35a",
          permissions: ["access.users.manage", "access.users.view"],
          actorUserId: owner,
        }),
      );
      const inviterRolesRole = await runInCommunity(app, scope, (tx) =>
        createCustomRole(tx, {
          now: NOW,
          key: "inviter_roles_role_35a",
          name: "Inviter Roles Role 35a",
          description: "Roles manage role for 35a",
          permissions: ["access.roles.manage"],
          actorUserId: owner,
        }),
      );

      const inviter = newId();
      await runInCommunity(app, scope, (tx) => addMember(tx, inviter));
      const grantUsers = await runInCommunity(app, scope, (tx) =>
        grantRole(tx, {
          now: NOW,
          userId: inviter,
          roleKey: null,
          customRoleId: inviterUsersRole.customRoleId,
          actorUserId: owner,
        }),
      );
      await runInCommunity(app, scope, (tx) =>
        grantRole(tx, {
          now: NOW,
          userId: inviter,
          roleKey: null,
          customRoleId: inviterRolesRole.customRoleId,
          actorUserId: owner,
        }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "invitee-35a@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: inviter,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      // Revoke inviter's role
      await runInCommunity(app, scope, (tx) =>
        revokeRole(tx, {
          now: NOW,
          grantId: grantUsers.grantId,
          scope: "community",
          actorUserId: owner,
        }),
      );

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      let err: unknown;
      await runInCommunity(app, scope, async (tx) => {
        try {
          await acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          });
        } catch (e) {
          if (e instanceof AccessError && e.code === "invitation_void") {
            err = e;
            return;
          }
          throw e;
        }
      });
      expect(err).toBeInstanceOf(AccessError);
      expect((err as AccessError).code).toBe("invitation_void");

      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<{ status: string }[]>`
          select status from app.invitations where id = ${invId}::uuid
        `;
        expect(rows[0]!.status).toBe("void");

        const grants = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.community_role_grants
          where user_id = ${acceptingUser}::uuid
        `;
        expect(grants[0]!.count).toBe(0);

        const deniedAudits = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.audit_events
          where action = 'access.permission.denied'
        `;
        expect(deniedAudits[0]!.count).toBe(0);

        await assertNoSensitiveDataInAudit(tx, [address, created.token]);
      });
    });
  });

  it("pin 35 (b): member who already holds the invited role accepts successfully", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "already-has-role@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      // User is already a member and already has member role
      await runInCommunity(app, scope, (tx) => addMember(tx, acceptingUser));
      await runInCommunity(app, scope, (tx) =>
        grantRole(tx, {
          now: NOW,
          userId: acceptingUser,
          roleKey: "member",
          customRoleId: null,
          actorUserId: owner,
        }),
      );

      const result = await runInCommunity(app, scope, (tx) =>
        acceptInvitation(tx, stub, {
          token: created.token,
          code: created.code,
          userId: acceptingUser,
          now: NOW,
        }),
      );
      expect(result.invitationId).toBe(invId);

      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<{ status: string }[]>`
          select status from app.invitations where id = ${invId}::uuid
        `;
        expect(rows[0]!.status).toBe("accepted");

        const grants = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.community_role_grants
          where user_id = ${acceptingUser}::uuid
            and role_key = 'member'
        `;
        expect(grants[0]!.count).toBe(1);

        await assertNoSensitiveDataInAudit(tx, [address, created.token]);
      });
    });
  });

  it("pin 35 (c): user whose existing link is to a person now a minor gets invitation_void", async () => {
    await withTwoOrgs(async ({ app, direct, kms, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const { adultId } = await runInCommunity(app, scope, (tx) => createAdultAndMinor(tx, kms));

      const acceptingUser = newId();
      await runInCommunity(app, scope, (tx) => addMember(tx, acceptingUser));

      // Link accepting user to adultId
      await runInCommunity(app, scope, async (tx) => {
        await tx`
          insert into app.user_links (id, org_id, community_id, user_id, person_id)
          values (
            ${newId()}::uuid,
            current_setting('app.org_id')::uuid,
            current_setting('app.community_id')::uuid,
            ${acceptingUser}::uuid,
            ${adultId}::uuid
          )
        `;
      });

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "linked-user-minor@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      // Now person becomes a minor
      await direct`
        update app.persons
        set is_minor = true,
            given_name_restricted = convert_to(given_name, 'UTF8'),
            family_name_restricted = convert_to(family_name, 'UTF8'),
            given_name = null,
            family_name = null
        where id = ${adultId}::uuid
      `;

      stub.userAddresses.set(acceptingUser, address);

      let err: unknown;
      await runInCommunity(app, scope, async (tx) => {
        try {
          await acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          });
        } catch (e) {
          if (e instanceof AccessError && e.code === "invitation_void") {
            err = e;
            return;
          }
          throw e;
        }
      });
      expect(err).toBeInstanceOf(AccessError);
      expect((err as AccessError).code).toBe("invitation_void");

      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<{ status: string }[]>`
          select status from app.invitations where id = ${invId}::uuid
        `;
        expect(rows[0]!.status).toBe("void");

        await assertNoSensitiveDataInAudit(tx, [address, created.token]);
      });
    });
  });

  it("pin 36: contact made a minor after invite gives invitation_void", async () => {
    await withTwoOrgs(async ({ app, direct, kms, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const { adultId } = await runInCommunity(app, scope, (tx) => createAdultAndMinor(tx, kms));

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "contact-becomes-minor@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          personId: adultId,
          now: NOW,
        }),
      );

      // Adult is made a minor after the invite
      await direct`
        update app.persons
        set is_minor = true,
            given_name_restricted = convert_to(given_name, 'UTF8'),
            family_name_restricted = convert_to(family_name, 'UTF8'),
            given_name = null,
            family_name = null
        where id = ${adultId}::uuid
      `;

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      let err: unknown;
      await runInCommunity(app, scope, async (tx) => {
        try {
          await acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          });
        } catch (e) {
          if (e instanceof AccessError && e.code === "invitation_void") {
            err = e;
            return;
          }
          throw e;
        }
      });
      expect(err).toBeInstanceOf(AccessError);
      expect((err as AccessError).code).toBe("invitation_void");

      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<{ status: string }[]>`
          select status from app.invitations where id = ${invId}::uuid
        `;
        expect(rows[0]!.status).toBe("void");

        const links = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.user_links
          where person_id = ${adultId}::uuid
        `;
        expect(links[0]!.count).toBe(0);

        await assertNoSensitiveDataInAudit(tx, [address, created.token]);
      });
    });
  });

  it("pin 36 (c): writeUserLink refuses a minor contact with minor_forbidden", async () => {
    await withTwoOrgs(async ({ app, kms, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const { minorId } = await runInCommunity(app, scope, (tx) => createAdultAndMinor(tx, kms));

      const memberUser = newId();
      await runInCommunity(app, scope, (tx) => addMember(tx, memberUser));

      let err: unknown;
      await runInCommunity(app, scope, async (tx) => {
        try {
          await writeUserLink(tx, {
            userId: memberUser,
            personId: minorId,
            actorUserId: owner,
          });
        } catch (e) {
          err = e;
        }
      });

      expect(err).toBeInstanceOf(AccessError);
      expect((err as AccessError).code).toBe("minor_forbidden");

      await runInCommunity(app, scope, async (tx) => {
        const links = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.user_links
          where user_id = ${memberUser}::uuid
        `;
        expect(links[0]!.count).toBe(0);
      });
    });
  });

  it("pin 36 (d): a contact made a minor while accept runs gives invitation_void", async () => {
    await withTwoOrgs(async ({ app, kms, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const { adultId } = await runInCommunity(app, scope, (tx) => createAdultAndMinor(tx, kms));

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "contact-race-minor-36d@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          personId: adultId,
          roleKey: "member",
          now: NOW,
        }),
      );

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      const runtime = loadRuntime();
      const holderDirect = createPlaintextDirectSql(runtime.productOnlyUrl);
      const observerApp = createPlaintextAppSql(roleUrl(runtime, "app"));
      let lockHeldResolve!: () => void;
      const lockHeld = new Promise<void>((r) => {
        lockHeldResolve = r;
      });
      let releaseLockResolve!: () => void;
      const releaseLock = new Promise<void>((r) => {
        releaseLockResolve = r;
      });

      let pendingAccept: Promise<unknown>;

      const gate = holderDirect.begin(async (tx) => {
        await tx`
          update app.persons
          set is_minor = true,
              given_name_restricted = convert_to(given_name, 'UTF8'),
              family_name_restricted = convert_to(family_name, 'UTF8'),
              given_name = null,
              family_name = null
          where id = ${adultId}::uuid
        `;
        lockHeldResolve();
        await releaseLock;
      });

      try {
        await lockHeld;

        let acceptSettled = false;
        let acceptErr: unknown;
        pendingAccept = runInCommunity(app, scope, async (tx) => {
          try {
            await acceptInvitation(tx, stub, {
              token: created.token,
              code: created.code,
              userId: acceptingUser,
              now: NOW,
            });
          } catch (e) {
            if (e instanceof AccessError && e.code === "invitation_void") {
              acceptErr = e;
              return;
            }
            throw e;
          }
        }).finally(() => {
          acceptSettled = true;
        });

        let waited = false;
        const started = Date.now();
        while (Date.now() - started < 5_000) {
          const waiting = await observerApp<{ n: number }[]>`
            select count(*)::int as n
            from pg_locks l
            join pg_stat_activity a on a.pid = l.pid
            where a.datname = current_database()
              and l.locktype in ('transactionid', 'tuple')
              and not l.granted
              and a.query like '%app.persons%'
          `;
          if ((waiting[0]?.n ?? 0) >= 1) {
            waited = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }

        expect(waited).toBe(true);
        expect(acceptSettled).toBe(false);

        releaseLockResolve();
        await gate;
        await pendingAccept;

        expect(acceptErr).toBeInstanceOf(AccessError);
        expect((acceptErr as AccessError).code).toBe("invitation_void");

        await runInCommunity(app, scope, async (tx) => {
          const rows = await tx<{ status: string }[]>`
            select status from app.invitations where id = ${invId}::uuid
          `;
          expect(rows[0]!.status).toBe("void");

          const links = await tx<{ count: number }[]>`
            select count(*)::int as count
            from app.user_links
            where person_id = ${adultId}::uuid
          `;
          expect(links[0]!.count).toBe(0);

          const members = await tx<{ count: number }[]>`
            select count(*)::int as count
            from app.organisation_members
            where invitation_id = ${invId}::uuid
          `;
          expect(members[0]!.count).toBe(0);

          const grants = await tx<{ count: number }[]>`
            select count(*)::int as count
            from app.community_role_grants
            where user_id = ${acceptingUser}::uuid
          `;
          expect(grants[0]!.count).toBe(0);

          const voidAudits = await tx<{ count: number }[]>`
            select count(*)::int as count
            from app.audit_events
            where action = 'access.invitation.voided'
              and target_ids[1] = ${invId}::uuid
          `;
          expect(voidAudits[0]!.count).toBe(1);

          await assertNoSensitiveDataInAudit(tx, [address, created.token]);
        });
      } finally {
        releaseLockResolve();
        await gate.catch(() => undefined);
        await holderDirect.end({ timeout: 1 });
        await observerApp.end({ timeout: 1 });
      }
    });
  }, 15_000);

  it("pin 37: step 7 failure rolls back savepoint and writes void", async () => {
    await withTwoOrgs(async ({ app, kms, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const { adultId } = await runInCommunity(app, scope, (tx) => createAdultAndMinor(tx, kms));

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "contact-conflict-37@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          personId: adultId,
          roleKey: "member",
          now: NOW,
        }),
      );

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      const anotherUser = newId();
      await runInCommunity(app, scope, (tx) => addMember(tx, anotherUser));

      const holderApp = createPlaintextAppSql(roleUrl(loadRuntime(), "app"));
      const observerApp = createPlaintextAppSql(roleUrl(loadRuntime(), "app"));
      let lockHeldResolve!: () => void;
      const lockHeld = new Promise<void>((r) => {
        lockHeldResolve = r;
      });
      let releaseLockResolve!: () => void;
      const releaseLock = new Promise<void>((r) => {
        releaseLockResolve = r;
      });

      let pendingAccept: Promise<unknown>;

      const gate = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(holderApp, scope, async (tx) => {
          await tx`
            insert into app.user_links (id, org_id, community_id, user_id, person_id)
            values (
              ${newId()}::uuid,
              current_setting('app.org_id')::uuid,
              current_setting('app.community_id')::uuid,
              ${anotherUser}::uuid,
              ${adultId}::uuid
            )
          `;
          lockHeldResolve();
          await releaseLock;
        }),
      );

      try {
        await lockHeld;

        let acceptSettled = false;
        let acceptErr: unknown;
        pendingAccept = runInCommunity(app, scope, async (tx) => {
          try {
            await acceptInvitation(tx, stub, {
              token: created.token,
              code: created.code,
              userId: acceptingUser,
              now: NOW,
            });
          } catch (e) {
            if (e instanceof AccessError && e.code === "invitation_void") {
              acceptErr = e;
              return;
            }
            throw e;
          }
        }).finally(() => {
          acceptSettled = true;
        });

        let waited = false;
        const started = Date.now();
        while (Date.now() - started < 5_000) {
          const waiting = await observerApp<{ n: number }[]>`
            select count(*)::int as n
            from pg_locks l
            join pg_stat_activity a on a.pid = l.pid
            where a.datname = current_database()
              and l.locktype in ('transactionid', 'tuple')
              and not l.granted
              and a.query like '%app.user_links%'
          `;
          if ((waiting[0]?.n ?? 0) >= 1) {
            waited = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }

        expect(waited).toBe(true);
        expect(acceptSettled).toBe(false);

        releaseLockResolve();
        await gate;
        await pendingAccept;

        expect(acceptErr).toBeInstanceOf(AccessError);
        expect((acceptErr as AccessError).code).toBe("invitation_void");

        await runInCommunity(app, scope, async (tx) => {
          const rows = await tx<{ status: string }[]>`
            select status from app.invitations where id = ${invId}::uuid
          `;
          expect(rows[0]!.status).toBe("void");

          const members = await tx<{ count: number }[]>`
            select count(*)::int as count
            from app.organisation_members
            where invitation_id = ${invId}::uuid
          `;
          expect(members[0]!.count).toBe(0);

          const grants = await tx<{ count: number }[]>`
            select count(*)::int as count
            from app.community_role_grants
            where user_id = ${acceptingUser}::uuid
          `;
          expect(grants[0]!.count).toBe(0);

          const voidAudits = await tx<{ count: number }[]>`
            select count(*)::int as count
            from app.audit_events
            where action = 'access.invitation.voided'
              and target_ids[1] = ${invId}::uuid
          `;
          expect(voidAudits[0]!.count).toBe(1);

          await assertNoSensitiveDataInAudit(tx, [address, created.token]);
        });
      } finally {
        releaseLockResolve();
        await gate.catch(() => undefined);
        await holderApp.end({ timeout: 1 });
        await observerApp.end({ timeout: 1 });
      }
    });
  }, 15_000);

  it("pin 38: forged or invalid token writes no audit row", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const stub = new MemoryInvitationAddresses();
      const realInvId = newId();
      const address = "forged-test@example.test";
      await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: realInvId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      const auditCountBefore = await runInCommunity(app, scope, async (tx) => {
        const res = await tx<{ count: number }[]>`
          select count(*)::int as count from app.audit_events
        `;
        return res[0]!.count;
      });

      // 1. Forged token naming org A's real ids, with random invitation id
      const forged1 = buildInvitationToken({
        orgId: orgA.organisationId,
        communityId: orgA.community1Id,
        invitationId: newId(),
      });

      const user1 = newId();
      stub.userAddresses.set(user1, address);

      let err1: unknown;
      await runInCommunity(app, scope, async (tx) => {
        try {
          await acceptInvitation(tx, stub, {
            token: forged1.token,
            code: "unused-code",
            userId: user1,
            now: NOW,
          });
        } catch (e) {
          if (e instanceof AccessError && e.code === "invitation_invalid") {
            err1 = e;
            return;
          }
          throw e;
        }
      });
      expect(err1).toBeInstanceOf(AccessError);
      expect((err1 as AccessError).code).toBe("invitation_invalid");

      const auditCountMiddle = await runInCommunity(app, scope, async (tx) => {
        const res = await tx<{ count: number }[]>`
          select count(*)::int as count from app.audit_events
        `;
        return res[0]!.count;
      });
      expect(auditCountMiddle).toBe(auditCountBefore);

      // 2. Real invitation id with random secret
      const forged2 = buildInvitationToken({
        orgId: orgA.organisationId,
        communityId: orgA.community1Id,
        invitationId: realInvId,
      });

      let err2: unknown;
      await runInCommunity(app, scope, async (tx) => {
        try {
          await acceptInvitation(tx, stub, {
            token: forged2.token,
            code: "unused-code",
            userId: user1,
            now: NOW,
          });
        } catch (e) {
          if (e instanceof AccessError && e.code === "invitation_invalid") {
            err2 = e;
            return;
          }
          throw e;
        }
      });
      expect(err2).toBeInstanceOf(AccessError);
      expect((err2 as AccessError).code).toBe("invitation_invalid");

      const auditCountEnd = await runInCommunity(app, scope, async (tx) => {
        const res = await tx<{ count: number }[]>`
          select count(*)::int as count from app.audit_events
        `;
        return res[0]!.count;
      });
      expect(auditCountEnd).toBe(auditCountBefore);
    });
  });

  it("pin 38 (b): a token for org A used in a transaction scoped to org B gives invitation_invalid", async () => {
    await withTwoOrgs(async ({ app, orgA, orgB }) => {
      const scopeA = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const scopeB = { orgId: orgB.organisationId, communityId: orgB.communityId };
      const ownerA = newId();
      await runInCommunity(app, scopeA, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: ownerA, actorUserId: ownerA }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "cross-org@example.test";
      const created = await runInCommunity(app, scopeA, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: ownerA,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      const auditCountBeforeA = await runInCommunity(app, scopeA, async (tx) => {
        const res = await tx<
          { count: number }[]
        >`select count(*)::int as count from app.audit_events`;
        return res[0]!.count;
      });
      const auditCountBeforeB = await runInCommunity(app, scopeB, async (tx) => {
        const res = await tx<
          { count: number }[]
        >`select count(*)::int as count from app.audit_events`;
        return res[0]!.count;
      });

      const userB = newId();
      stub.userAddresses.set(userB, address);

      const proveRes = await runInCommunity(app, scopeB, (tx) =>
        proveInvitation(tx, { token: created.token, now: NOW }),
      );
      expect(proveRes).toBe("invalid");

      let acceptErr: unknown;
      try {
        await runInCommunity(app, scopeB, (tx) =>
          acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: userB,
            now: NOW,
          }),
        );
      } catch (e) {
        acceptErr = e;
      }
      expect(acceptErr).toBeInstanceOf(AccessError);
      expect((acceptErr as AccessError).code).toBe("invitation_invalid");

      const proveCalls = stub.calls.filter((c) => c.method === "prove");
      expect(proveCalls).toHaveLength(0);

      await runInCommunity(app, scopeA, async (tx) => {
        const auditCountAfter = (
          await tx<{ count: number }[]>`select count(*)::int as count from app.audit_events`
        )[0]!.count;
        expect(auditCountAfter).toBe(auditCountBeforeA);

        const invRows = await tx<{ status: string }[]>`
          select status from app.invitations where id = ${invId}::uuid
        `;
        expect(invRows[0]!.status).toBe("pending");
      });

      await runInCommunity(app, scopeB, async (tx) => {
        const auditCountAfter = (
          await tx<{ count: number }[]>`select count(*)::int as count from app.audit_events`
        )[0]!.count;
        expect(auditCountAfter).toBe(auditCountBeforeB);

        const members = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.organisation_members
          where user_id = ${userB}::uuid
        `;
        expect(members[0]!.count).toBe(0);

        const grants = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.community_role_grants
          where user_id = ${userB}::uuid
        `;
        expect(grants[0]!.count).toBe(0);

        const links = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.user_links
          where user_id = ${userB}::uuid
        `;
        expect(links[0]!.count).toBe(0);
      });
    });
  });

  it("pin 48 (accept): sweep is the first recorded port call in accept", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "sweep-order@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      // Reset recorded calls to only observe accept
      stub.calls.length = 0;

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      await runInCommunity(app, scope, (tx) =>
        acceptInvitation(tx, stub, {
          token: created.token,
          code: created.code,
          userId: acceptingUser,
          now: NOW,
        }),
      );

      const methods = stub.calls.map((c) => c.method);
      expect(methods[0]).toBe("sweep");
      expect(methods).toContain("prove");
      expect(methods).toContain("close");
      expect(methods.indexOf("sweep")).toBeLessThan(methods.indexOf("prove"));
      expect(methods.indexOf("prove")).toBeLessThan(methods.indexOf("close"));

      await runInCommunity(app, scope, (tx) =>
        assertNoSensitiveDataInAudit(tx, [address, created.token]),
      );
    });
  });

  it("a wrong code is invitation_code_invalid before the organisation is touched", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );
      const stub = new MemoryInvitationAddresses();
      const address = "wrong-code@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: newId(),
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );
      const userId = newId();
      stub.userAddresses.set(userId, address);
      const wrong = (created.code.startsWith("A") ? "B" : "A") + created.code.slice(1);

      await expect(
        runInCommunity(app, scope, (tx) =>
          acceptInvitation(tx, stub, { token: created.token, code: wrong, userId, now: NOW }),
        ),
      ).rejects.toThrow(new AccessError("invitation_code_invalid"));

      await runInCommunity(app, scope, async (tx) => {
        const members = await tx<{ n: number }[]>`
          select count(*)::int as n from app.organisation_members where user_id = ${userId}::uuid
        `;
        expect(members[0]!.n).toBe(0);
        const rows = await tx<{ status: string }[]>`select status from app.invitations`;
        expect(rows).toEqual([{ status: "pending" }]);
      });
      expect(stub.calls.filter((c) => c.method === "close")).toHaveLength(0);
    });
  });

  it("plain: accepting an invitation with a contact only succeeds", async () => {
    await withTwoOrgs(async ({ app, kms, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const { adultId } = await runInCommunity(app, scope, (tx) => createAdultAndMinor(tx, kms));

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "contact-only@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          personId: adultId,
          now: NOW,
        }),
      );

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      const res = await runInCommunity(app, scope, (tx) =>
        acceptInvitation(tx, stub, {
          token: created.token,
          code: created.code,
          userId: acceptingUser,
          now: NOW,
        }),
      );
      expect(res.invitationId).toBe(invId);
      expect(res.communityId).toBe(orgA.community1Id);

      await runInCommunity(app, scope, async (tx) => {
        const members = await tx<{ source: string; invitation_id: string | null }[]>`
          select source, invitation_id::text as invitation_id
          from app.organisation_members
          where user_id = ${acceptingUser}::uuid
        `;
        expect(members).toHaveLength(1);
        expect(members[0]!.source).toBe("invitation");
        expect(members[0]!.invitation_id).toBe(invId);

        const links = await tx<{ person_id: string }[]>`
          select person_id::text as person_id
          from app.user_links
          where user_id = ${acceptingUser}::uuid
        `;
        expect(links).toHaveLength(1);
        expect(links[0]!.person_id).toBe(adultId);

        const grants = await tx<{ id: string }[]>`
          select id::text as id
          from app.community_role_grants
          where user_id = ${acceptingUser}::uuid
        `;
        expect(grants).toHaveLength(0);

        const auditRows = await tx<{ target_ids: string[] }[]>`
          select target_ids::text[] as target_ids
          from app.audit_events
          where action = 'access.invitation.accepted'
            and target_ids[1] = ${invId}::uuid
        `;
        expect(auditRows).toHaveLength(1);
        expect(auditRows[0]!.target_ids).toEqual([invId, acceptingUser, orgA.community1Id]);

        await assertNoSensitiveDataInAudit(tx, [address, created.token]);
      });
    });
  });

  it("plain: an existing member accepting adds only the role, with no second membership row", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "existing-member@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      // Pre-existing provision membership
      await runInCommunity(app, scope, (tx) => addMember(tx, acceptingUser));

      await runInCommunity(app, scope, (tx) =>
        acceptInvitation(tx, stub, {
          token: created.token,
          code: created.code,
          userId: acceptingUser,
          now: NOW,
        }),
      );

      await runInCommunity(app, scope, async (tx) => {
        const members = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.organisation_members
          where user_id = ${acceptingUser}::uuid
        `;
        expect(members[0]!.count).toBe(1);

        const grants = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.community_role_grants
          where user_id = ${acceptingUser}::uuid
            and role_key = 'member'
        `;
        expect(grants[0]!.count).toBe(1);

        await assertNoSensitiveDataInAudit(tx, [address, created.token]);
      });
    });
  });

  it("plain: a contact linked to another user since the invite gives invitation_void", async () => {
    await withTwoOrgs(async ({ app, kms, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const { adultId } = await runInCommunity(app, scope, (tx) => createAdultAndMinor(tx, kms));

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "contact-linked-since-invite@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          personId: adultId,
          now: NOW,
        }),
      );

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      // Another user links to the contact before accept
      const otherUser = newId();
      await runInCommunity(app, scope, (tx) => addMember(tx, otherUser));
      await runInCommunity(app, scope, async (tx) => {
        await tx`
          insert into app.user_links (id, org_id, community_id, user_id, person_id)
          values (
            ${newId()}::uuid,
            current_setting('app.org_id')::uuid,
            current_setting('app.community_id')::uuid,
            ${otherUser}::uuid,
            ${adultId}::uuid
          )
        `;
      });

      let err: unknown;
      await runInCommunity(app, scope, async (tx) => {
        try {
          await acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          });
        } catch (e) {
          if (e instanceof AccessError && e.code === "invitation_void") {
            err = e;
            return;
          }
          throw e;
        }
      });
      expect(err).toBeInstanceOf(AccessError);
      expect((err as AccessError).code).toBe("invitation_void");

      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<{ status: string }[]>`
          select status from app.invitations where id = ${invId}::uuid
        `;
        expect(rows[0]!.status).toBe("void");

        await assertNoSensitiveDataInAudit(tx, [address, created.token]);
      });
    });
  });

  it("plain: accepting twice gives invitation_invalid the second time", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      await runInCommunity(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "accept-twice@example.test";
      const created = await runInCommunity(app, scope, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      // First accept succeeds
      await runInCommunity(app, scope, (tx) =>
        acceptInvitation(tx, stub, {
          token: created.token,
          code: created.code,
          userId: acceptingUser,
          now: NOW,
        }),
      );

      // Second accept fails with invitation_invalid
      let err: unknown;
      try {
        await runInCommunity(app, scope, (tx) =>
          acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          }),
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AccessError);
      expect((err as AccessError).code).toBe("invitation_invalid");

      await runInCommunity(app, scope, (tx) =>
        assertNoSensitiveDataInAudit(tx, [address, created.token]),
      );
    });
  });

  it("plain: a token for community 1 used in a transaction scoped to community 2 gives invitation_invalid", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope1 = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const scope2 = { orgId: orgA.organisationId, communityId: orgA.community2Id };
      const owner = newId();
      await runInCommunity(app, scope1, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      );

      const stub = new MemoryInvitationAddresses();
      const invId = newId();
      const address = "cross-community@example.test";
      const created = await runInCommunity(app, scope1, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address,
          roleKey: "member",
          now: NOW,
        }),
      );

      const acceptingUser = newId();
      stub.userAddresses.set(acceptingUser, address);

      // proveInvitation in community 2
      const proveRes = await runInCommunity(app, scope2, (tx) =>
        proveInvitation(tx, {
          token: created.token,
          now: NOW,
        }),
      );
      expect(proveRes).toBe("invalid");

      // acceptInvitation in community 2
      let err: unknown;
      try {
        await runInCommunity(app, scope2, (tx) =>
          acceptInvitation(tx, stub, {
            token: created.token,
            code: created.code,
            userId: acceptingUser,
            now: NOW,
          }),
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AccessError);
      expect((err as AccessError).code).toBe("invitation_invalid");
    });
  });

  it("proves app role privilege on app.persons UPDATE is false", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      await runInCommunity(app, scope, async (tx) => {
        const rows = await tx<{ can_update: boolean }[]>`
          select has_table_privilege('app', 'app.persons', 'UPDATE') as can_update
        `;
        expect(rows[0]!.can_update).toBe(false);
      });
    });
  });

  it("pin 54: accept with right invitation id and wrong secret gives invitation_invalid, stub records no sweep", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scopeA1 = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = newId();
      const user = newId();

      await runInCommunity(app, scopeA1, async (tx) => {
        await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
        await addMember(tx, user);
      });

      const invId = newId();
      const stub = new MemoryInvitationAddresses();
      const created = await runInCommunity(app, scopeA1, (tx) =>
        createInvitation(tx, stub, {
          invitationId: invId,
          actorUserId: owner,
          address: "pin54@example.test",
          roleKey: "member",
          now: NOW,
        }),
      );

      stub.calls.length = 0;

      const wrongSecret = Buffer.alloc(32, 9);
      const wrongPayload = Buffer.concat([
        Buffer.from(orgA.organisationId.replaceAll("-", ""), "hex"),
        Buffer.from(orgA.community1Id.replaceAll("-", ""), "hex"),
        Buffer.from(invId.replaceAll("-", ""), "hex"),
        wrongSecret,
      ]);
      const wrongToken = "v1." + wrongPayload.toString("base64url");

      const call = runInCommunity(app, scopeA1, (tx) =>
        acceptInvitation(tx, stub, {
          token: wrongToken,
          code: "unused-code",
          userId: user,
          now: NOW,
        }),
      );

      const err = await call.then(
        () => "resolved" as const,
        (e) => e,
      );
      expect(err).toBeInstanceOf(AccessError);
      expect((err as AccessError).code).toBe("invitation_invalid");
      expect(stub.calls).toHaveLength(0);

      await runInCommunity(app, scopeA1, async (tx) => {
        await assertNoSensitiveDataInAudit(tx, ["pin54@example.test", created.token, wrongToken]);
      });
    });
  });

  it("pin 24: an invitation to community_admin is void on acceptance when the inviter is Community Admin only in another community, even with all 28 catalogue permissions here", async () => {
    await withTwoOrgs(async ({ app, orgA, orgB }) => {
      const here = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const there = { orgId: orgA.organisationId, communityId: orgA.community2Id };
      const otherOrg = { orgId: orgB.organisationId, communityId: orgB.communityId };

      const ownerA = newId();
      const ownerB = newId();
      const inviter = newId();

      expect(catalogue()).toHaveLength(35);

      await runInCommunity(app, here, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: ownerA, actorUserId: ownerA }),
      );
      await runInCommunity(app, otherOrg, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId: ownerB, actorUserId: ownerB }),
      );

      const everythingHere = await runInCommunity(app, here, (tx) =>
        createCustomRole(tx, {
          now: NOW,
          key: "everything_pin24",
          name: "Everything Pin 24",
          description: "All permissions for pin 24",
          permissions: [...catalogue()],
          actorUserId: ownerA,
        }),
      );

      const hereAdminGrant = await runInCommunity(app, here, async (tx) => {
        await addMember(tx, inviter);
        await grantRole(tx, {
          now: NOW,
          userId: inviter,
          roleKey: null,
          customRoleId: everythingHere.customRoleId,
          actorUserId: ownerA,
        });
        return grantRole(tx, {
          now: NOW,
          userId: inviter,
          roleKey: "community_admin",
          customRoleId: null,
          actorUserId: ownerA,
        });
      });

      await runInCommunity(app, there, (tx) =>
        grantRole(tx, {
          now: NOW,
          userId: inviter,
          roleKey: "community_admin",
          customRoleId: null,
          actorUserId: ownerA,
        }),
      );

      const stub = new MemoryInvitationAddresses();
      const hereAddress = "pin24-here-void@example.test";
      const thereAddress = "pin24-there-ok@example.test";
      const hereInv = await runInCommunity(app, here, (tx) =>
        createInvitation(tx, stub, {
          invitationId: newId(),
          actorUserId: inviter,
          address: hereAddress,
          roleKey: "community_admin",
          now: NOW,
        }),
      );
      const thereInv = await runInCommunity(app, there, (tx) =>
        createInvitation(tx, stub, {
          invitationId: newId(),
          actorUserId: inviter,
          address: thereAddress,
          roleKey: "community_admin",
          now: NOW,
        }),
      );

      // Revoke the inviter's community_admin grant in `here`; they remain community_admin in `there`
      // and retain all 28 catalogue permissions in `here` through the custom role.
      await runInCommunity(app, here, (tx) =>
        revokeRole(tx, {
          now: NOW,
          grantId: hereAdminGrant.grantId,
          scope: hereAdminGrant.scope,
          actorUserId: ownerA,
        }),
      );

      const refusedUser = newId();
      stub.userAddresses.set(refusedUser, hereAddress);

      const outcome = await runInCommunity(app, here, (tx) =>
        acceptInvitation(tx, stub, {
          token: hereInv.token,
          code: hereInv.code,
          userId: refusedUser,
          now: NOW,
        }).then(
          () => "accepted" as const,
          (e) => {
            if (e instanceof AccessError && e.code === "invitation_void") {
              return "void" as const;
            }
            throw e;
          },
        ),
      );
      expect(outcome).toBe("void");

      await runInCommunity(app, here, async (tx) => {
        const invRows = await tx<
          {
            status: string;
            person_id: string | null;
            custom_role_id: string | null;
            closed_at: Date | null;
          }[]
        >`
          select
            status,
            person_id::text as person_id,
            custom_role_id::text as custom_role_id,
            closed_at
          from app.invitations
          where id = ${hereInv.invitationId}::uuid
        `;
        expect(invRows).toHaveLength(1);
        expect(invRows[0]!.status).toBe("void");
        expect(invRows[0]!.person_id).toBeNull();
        expect(invRows[0]!.custom_role_id).toBeNull();
        expect(invRows[0]!.closed_at).not.toBeNull();

        const members = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.organisation_members
          where user_id = ${refusedUser}::uuid
        `;
        expect(members[0]!.count).toBe(0);

        const grants = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.community_role_grants
          where user_id = ${refusedUser}::uuid
        `;
        expect(grants[0]!.count).toBe(0);

        const voidAudits = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.audit_events
          where action = 'access.invitation.voided'
            and target_ids[1] = ${hereInv.invitationId}::uuid
        `;
        expect(voidAudits[0]!.count).toBe(1);

        const deniedAudits = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.audit_events
          where action = 'access.permission.denied'
        `;
        expect(deniedAudits[0]!.count).toBe(0);

        await assertNoSensitiveDataInAudit(tx, [hereAddress, hereInv.token]);
      });

      // In `there`, where the inviter still holds community_admin, acceptance succeeds.
      const keptUser = newId();
      stub.userAddresses.set(keptUser, thereAddress);
      await runInCommunity(app, there, (tx) =>
        acceptInvitation(tx, stub, {
          token: thereInv.token,
          code: thereInv.code,
          userId: keptUser,
          now: NOW,
        }),
      );
      await runInCommunity(app, there, async (tx) => {
        const grants = await tx<{ role_key: string | null }[]>`
          select role_key
          from app.community_role_grants
          where user_id = ${keptUser}::uuid
        `;
        expect(grants).toEqual([{ role_key: "community_admin" }]);
      });

      // Second organisation in the fixture has neither membership nor grant for either invitee.
      await runInCommunity(app, otherOrg, async (tx) => {
        const rows = await tx<{ count: number }[]>`
          select count(*)::int as count
          from app.organisation_members
          where user_id in (${refusedUser}::uuid, ${keptUser}::uuid)
        `;
        expect(rows[0]!.count).toBe(0);
      });
    });
  });
});

describe("a role for an app-only member goes through an invitation", () => {
  type App = ReturnType<typeof createPlaintextAppSql>;
  type Scope = { orgId: string; communityId: string };

  const NOT_MEMBER = new AccessError("not_member");

  async function ownerOf(app: App, scope: Scope): Promise<string> {
    const owner = newId();
    await runInCommunity(app, scope, (tx) =>
      bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
    );
    return owner;
  }

  async function join(
    app: App,
    scope: Scope,
    source: "mobile_app" | "provision" | "backfill" = "mobile_app",
  ): Promise<string> {
    const userId = newId();
    await runInCommunity(app, scope, (tx) => insertMembership(tx, { userId, source }));
    return userId;
  }

  function grant(app: App, scope: Scope, actorUserId: string, userId: string, roleKey: string) {
    return runInCommunity(app, scope, (tx) =>
      grantRole(tx, { now: NOW, userId, roleKey, customRoleId: null, actorUserId }),
    );
  }

  function grantCustom(
    app: App,
    scope: Scope,
    actorUserId: string,
    userId: string,
    customRoleId: string,
  ) {
    return runInCommunity(app, scope, (tx) =>
      grantRole(tx, { now: NOW, userId, roleKey: null, customRoleId, actorUserId }),
    );
  }

  async function rolesOf(app: App, scope: Scope, userId: string) {
    return runInCommunity(app, scope, async (tx) => {
      const community = await tx<
        { grant_id: string; role_key: string | null; community: string }[]
      >`
        select id::text as grant_id, role_key, community_id::text as community
        from app.community_role_grants where user_id = ${userId}::uuid order by role_key
      `;
      const organisation = await tx<{ grant_id: string; role_key: string }[]>`
        select id::text as grant_id, role_key
        from app.organisation_role_grants where user_id = ${userId}::uuid order by role_key
      `;
      return { community: [...community], organisation: [...organisation] };
    });
  }

  async function memberRows(app: App, scope: Scope, userId: string) {
    return runInCommunity(app, scope, async (tx) => [
      ...(await tx<{ source: string; status: string; invitation_id: string | null }[]>`
        select source, status, invitation_id::text as invitation_id
        from app.organisation_members where user_id = ${userId}::uuid
      `),
    ]);
  }

  async function linksOf(app: App, scope: Scope, userId: string): Promise<string[]> {
    return runInCommunity(app, scope, async (tx) =>
      (
        await tx<{ person_id: string }[]>`
          select person_id::text as person_id from app.user_links where user_id = ${userId}::uuid
        `
      ).map((row) => row.person_id),
    );
  }

  async function invitationStatus(app: App, scope: Scope, invitationId: string) {
    return runInCommunity(app, scope, async (tx) => {
      const rows = await tx<{ status: string }[]>`
        select status from app.invitations where id = ${invitationId}::uuid
      `;
      return rows[0]?.status;
    });
  }

  // Invites a fresh address and accepts as `userId`. A void commits, as the route commits it.
  async function inviteAndAccept(
    app: App,
    scope: Scope,
    inviter: string,
    userId: string,
    what: { roleKey?: string; personId?: string },
    beforeAccept?: () => Promise<unknown>,
  ): Promise<{ invitationId: string; outcome: "accepted" | "invitation_void" }> {
    const stub = new MemoryInvitationAddresses();
    const invitationId = newId();
    const address = `invitee-${invitationId.slice(-12)}@example.test`;
    const created = await runInCommunity(app, scope, (tx) =>
      createInvitation(tx, stub, {
        invitationId,
        actorUserId: inviter,
        address,
        now: NOW,
        ...what,
      }),
    );
    stub.userAddresses.set(userId, address);
    await beforeAccept?.();
    const outcome = await runInCommunity(app, scope, async (tx) => {
      try {
        await acceptInvitation(tx, stub, {
          token: created.token,
          code: created.code,
          userId,
          now: NOW,
        });
        return "accepted" as const;
      } catch (error) {
        if (error instanceof AccessError && error.code === "invitation_void") {
          return "invitation_void" as const;
        }
        throw error;
      }
    });
    return { invitationId, outcome };
  }

  it("an app-only member is refused a built-in role, community_admin and a custom role, as a stranger is", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = await ownerOf(app, scope);
      const role = await runInCommunity(app, scope, (tx) =>
        createCustomRole(tx, {
          now: NOW,
          key: "viewer_app_only",
          name: "Viewer",
          description: "Views users",
          permissions: ["access.users.view"],
          actorUserId: owner,
        }),
      );
      const appOnly = await join(app, scope);
      const stranger = newId();

      for (const userId of [appOnly, stranger]) {
        await expect(grant(app, scope, owner, userId, "staff")).rejects.toThrow(NOT_MEMBER);
        await expect(grant(app, scope, owner, userId, "community_admin")).rejects.toThrow(
          NOT_MEMBER,
        );
        await expect(grant(app, scope, owner, userId, "org_admin")).rejects.toThrow(NOT_MEMBER);
        await expect(grantCustom(app, scope, owner, userId, role.customRoleId)).rejects.toThrow(
          NOT_MEMBER,
        );
      }
      expect(await rolesOf(app, scope, appOnly)).toEqual({ community: [], organisation: [] });
    });
  });

  it("accepting keeps the existing membership and contact link and adds only the role", async () => {
    await withTwoOrgs(async ({ app, kms, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = await ownerOf(app, scope);
      for (const source of ["mobile_app", "provision", "backfill"] as const) {
        const { adultId } = await runInCommunity(app, scope, (tx) => createAdultAndMinor(tx, kms));
        const userId = await join(app, scope, source);
        const before = await memberRows(app, scope, userId);
        expect(before).toEqual([{ source, status: "active", invitation_id: null }]);

        // The contact is linked after the invitation is sent, as enrolment in the app does: an
        // invitation cannot name a contact that is already linked.
        const first = await inviteAndAccept(
          app,
          scope,
          owner,
          userId,
          { roleKey: "staff", personId: adultId },
          () =>
            runInCommunity(app, scope, (tx) =>
              writeUserLink(tx, {
                userId,
                personId: adultId,
                actorUserId: owner,
                skipDuplicate: false,
              }),
            ),
        );
        expect(first.outcome, source).toBe("accepted");
        expect(await invitationStatus(app, scope, first.invitationId), source).toBe("accepted");
        expect(await memberRows(app, scope, userId), source).toEqual(before);
        expect(await linksOf(app, scope, userId), source).toEqual([adultId]);
        const roles = await rolesOf(app, scope, userId);
        expect(
          roles.community.map((row) => row.role_key),
          source,
        ).toEqual(["staff"]);

        // Already holding the role: accepted, with no second grant.
        const again = await inviteAndAccept(app, scope, owner, userId, { roleKey: "staff" });
        expect(again.outcome, source).toBe("accepted");
        expect(await rolesOf(app, scope, userId), source).toEqual(roles);
      }
    });
  });

  it("an app-only member linked to one contact cannot accept an invitation that names another", async () => {
    await withTwoOrgs(async ({ app, kms, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = await ownerOf(app, scope);
      const linked = await runInCommunity(app, scope, (tx) => createAdultAndMinor(tx, kms));
      const named = await runInCommunity(app, scope, (tx) => createAdultAndMinor(tx, kms));
      const userId = await join(app, scope);
      await runInCommunity(app, scope, (tx) =>
        writeUserLink(tx, {
          userId,
          personId: linked.adultId,
          actorUserId: owner,
          skipDuplicate: false,
        }),
      );
      const before = await memberRows(app, scope, userId);

      const result = await inviteAndAccept(app, scope, owner, userId, {
        roleKey: "staff",
        personId: named.adultId,
      });

      expect(result.outcome).toBe("invitation_void");
      expect(await invitationStatus(app, scope, result.invitationId)).toBe("void");
      expect(await memberRows(app, scope, userId)).toEqual(before);
      expect(await linksOf(app, scope, userId)).toEqual([linked.adultId]);
      expect(await rolesOf(app, scope, userId)).toEqual({ community: [], organisation: [] });
    });
  });

  it("a direct grant is refused again after a contact-only invitation and after the last role is revoked", async () => {
    await withTwoOrgs(async ({ app, kms, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = await ownerOf(app, scope);
      const { adultId } = await runInCommunity(app, scope, (tx) => createAdultAndMinor(tx, kms));
      const userId = await join(app, scope);

      const contactOnly = await inviteAndAccept(app, scope, owner, userId, { personId: adultId });
      expect(contactOnly.outcome).toBe("accepted");
      await expect(grant(app, scope, owner, userId, "staff")).rejects.toThrow(NOT_MEMBER);

      await inviteAndAccept(app, scope, owner, userId, { roleKey: "staff" });
      // With a role, another can be given directly.
      await grant(app, scope, owner, userId, "content_editor");
      const held = await rolesOf(app, scope, userId);
      expect(held.community.map((row) => row.role_key)).toEqual(["content_editor", "staff"]);

      for (const row of held.community) {
        await runInCommunity(app, scope, (tx) =>
          revokeRole(tx, {
            now: NOW,
            grantId: row.grant_id,
            scope: "community",
            actorUserId: owner,
          }),
        );
      }
      await expect(grant(app, scope, owner, userId, "staff")).rejects.toThrow(NOT_MEMBER);
    });
  });

  it("a member who came by a contact-only invitation is not app-only and can be given a role directly", async () => {
    await withTwoOrgs(async ({ app, kms, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = await ownerOf(app, scope);
      const { adultId } = await runInCommunity(app, scope, (tx) => createAdultAndMinor(tx, kms));
      const stranger = newId();

      const result = await inviteAndAccept(app, scope, owner, stranger, { personId: adultId });
      expect(result.outcome).toBe("accepted");
      expect(await memberRows(app, scope, stranger)).toEqual([
        { source: "invitation", status: "active", invitation_id: result.invitationId },
      ]);
      expect(await rolesOf(app, scope, stranger)).toEqual({ community: [], organisation: [] });

      // The users list takes `appOnly` from this reader.
      const appOnly = await runInCommunity(app, scope, (tx) => readAppOnlyMembers(tx, [stranger]));
      expect([...appOnly]).toEqual([]);

      await grant(app, scope, owner, stranger, "staff");
      const held = await rolesOf(app, scope, stranger);
      expect(held.community.map((row) => row.role_key)).toEqual(["staff"]);
    });
  });

  it("a blocked app-only member who accepts stays deactivated, with the role recorded", async () => {
    await withTwoOrgs(async ({ app, direct, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = await ownerOf(app, scope);
      const userId = await join(app, scope);
      await direct`
        update app.organisation_members set status = 'deactivated'
        where org_id = ${orgA.organisationId} and user_id = ${userId}
      `;

      const result = await inviteAndAccept(app, scope, owner, userId, { roleKey: "staff" });

      expect(result.outcome).toBe("accepted");
      expect(await memberRows(app, scope, userId)).toEqual([
        { source: "mobile_app", status: "deactivated", invitation_id: null },
      ]);
      const roles = await rolesOf(app, scope, userId);
      expect(roles.community.map((row) => row.role_key)).toEqual(["staff"]);
    });
  });

  it("accepting into a second community of the organisation gives the role there only, on the one membership", async () => {
    await withTwoOrgs(async ({ app, orgA }) => {
      const first = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const second = { orgId: orgA.organisationId, communityId: orgA.community2Id };
      const owner = await ownerOf(app, first);
      const userId = await join(app, first);

      const result = await inviteAndAccept(app, second, owner, userId, { roleKey: "staff" });

      expect(result.outcome).toBe("accepted");
      expect(await memberRows(app, first, userId)).toHaveLength(1);
      expect((await rolesOf(app, first, userId)).community).toEqual([]);
      expect((await rolesOf(app, second, userId)).community.map((row) => row.role_key)).toEqual([
        "staff",
      ]);
    });
  });

  it("a role in another organisation does not make someone staff here", async () => {
    await withTwoOrgs(async ({ app, orgA, orgB }) => {
      const scopeA = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const scopeB = { orgId: orgB.organisationId, communityId: orgB.communityId };
      const ownerA = await ownerOf(app, scopeA);
      const ownerB = await ownerOf(app, scopeB);
      const userId = await join(app, scopeA);
      await runInCommunity(app, scopeB, (tx) => addMember(tx, userId));
      await grant(app, scopeB, ownerB, userId, "staff");

      await expect(grant(app, scopeA, ownerA, userId, "staff")).rejects.toThrow(NOT_MEMBER);
    });
  });

  it("a contact can still be linked to an app-only member", async () => {
    await withTwoOrgs(async ({ app, kms, orgA }) => {
      const scope = { orgId: orgA.organisationId, communityId: orgA.community1Id };
      const owner = await ownerOf(app, scope);
      const { adultId } = await runInCommunity(app, scope, (tx) => createAdultAndMinor(tx, kms));
      const userId = await join(app, scope);

      await runInCommunity(app, scope, (tx) =>
        linkUser(tx, { now: NOW, userId, personId: adultId, actorUserId: owner }),
      );

      expect(await linksOf(app, scope, userId)).toEqual([adultId]);
    });
  });
});
