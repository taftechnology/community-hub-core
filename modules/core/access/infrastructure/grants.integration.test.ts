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

import { addMember } from "@community-hub/access/testing";

import { COMMUNITY_ROLE_KEYS } from "../domain/role.js";
import { allows, loadActor } from "./grants.js";
import {
  AccessError,
  bootstrapOwner,
  createCustomRole,
  findOwner,
  grantRole,
  isCommunityAdmin,
  linkUser,
  revokeRole,
  unlinkUser,
} from "../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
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

async function withParish(
  slug: string,
  run: (
    tx: AppTransaction,
    kms: ReturnType<typeof createLocalKmsPort>,
    scope: { organisationId: string; communityId: string },
    app: ReturnType<typeof createPlaintextAppSql>,
  ) => Promise<void>,
): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const organisationId = newId();
  const communityId = newId();
  const kms = createLocalKmsPort();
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
      withAppTransaction(app, { orgId: organisationId, communityId }, (tx) =>
        run(tx, kms, { organisationId, communityId }, app),
      ),
    );
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  }
}

async function withTwoParishes(
  run: (env: {
    app: ReturnType<typeof createPlaintextAppSql>;
    direct: ReturnType<typeof createPlaintextDirectSql>;
    kms: ReturnType<typeof createLocalKmsPort>;
    orgA: { organisationId: string; communityId: string };
    orgB: { organisationId: string; communityId: string };
  }) => Promise<void>,
): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const kms = createLocalKmsPort();
  const orgA = { organisationId: newId(), communityId: newId() };
  const orgB = { organisationId: newId(), communityId: newId() };
  try {
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values
          (${orgA.organisationId}, 'pin-org-a', 'au', 'implicit'),
          (${orgB.organisationId}, 'pin-org-b', 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${orgA.communityId}, ${orgA.organisationId}, 'pin-comm-a', 'au'),
          (${orgB.communityId}, ${orgB.organisationId}, 'pin-comm-b', 'au')
      `;
    });
    await run({ app, direct, kms, orgA, orgB });
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }
}

async function householdWithPeople(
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
    declaredAdult: false,
    householdId: household.householdId,
    dateOfBirth: "1990-01-01",
    givenName: "Ada",
    familyName: "Example",
    email: null,
    phone: null,
    actorUserId: null,
  });
  const minor = await createPerson(tx, kms, KEY_ARN, {
    now: NOW,
    declaredAdult: false,
    householdId: household.householdId,
    dateOfBirth: null,
    givenName: "Ned",
    familyName: "Example",
    email: null,
    phone: null,
    actorUserId: null,
  });
  return { adultId: adult.personId, minorId: minor.personId };
}

// Every role grant of the organisation and of this community, by id.
async function grantIds(tx: AppTransaction): Promise<{ id: string }[]> {
  return tx<{ id: string }[]>`
    select id::text as id from app.organisation_role_grants
    union all
    select id::text as id from app.community_role_grants
    order by id
  `;
}

async function lastAuditSeq(tx: AppTransaction): Promise<string> {
  const rows = await tx<{ seq: string }[]>`
    select coalesce(max(seq), 0)::text as seq from app.audit_events
  `;
  return rows[0]!.seq;
}

async function auditAfter(
  tx: AppTransaction,
  seq: string,
): Promise<{ action: string; purpose: string; target_ids: string[] }[]> {
  return tx<{ action: string; purpose: string; target_ids: string[] }[]>`
    select action, purpose, target_ids::text[] as target_ids
    from app.audit_events
    where seq > ${seq}::bigint
    order by seq
  `;
}

async function revokeInTransaction(
  runtime: Runtime,
  scope: { orgId: string; communityId: string },
  grantId: string,
  actorUserId: string,
): Promise<void> {
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  try {
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, (tx) =>
        revokeRole(tx, {
          now: NOW,
          grantId,
          scope: "organisation",
          actorUserId,
        }),
      ),
    );
  } finally {
    await app.end({ timeout: 1 });
  }
}

async function bootstrapInTransaction(
  runtime: Runtime,
  scope: { orgId: string; communityId: string },
  userId: string,
): Promise<void> {
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  try {
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, (tx) =>
        bootstrapOwner(tx, { now: NOW, userId, actorUserId: userId }),
      ),
    );
  } finally {
    await app.end({ timeout: 1 });
  }
}

describe("links, bootstrap, and grants", () => {
  it("creates one owner when two bootstraps run together", async () => {
    const runtime = loadRuntime();
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
      const organisationId = newId();
      const communityId = newId();
      const first = newId();
      const second = newId();
      const slug = `grant-boot-${attempt}`;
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
        const scope = { orgId: organisationId, communityId };
        await Promise.allSettled([
          bootstrapInTransaction(runtime, scope, first),
          bootstrapInTransaction(runtime, scope, second),
        ]);
        const app = createPlaintextAppSql(roleUrl(runtime, "app"));
        try {
          const counts = await withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(app, scope, async (tx) => {
              const owners = await tx<{ n: number }[]>`
                select count(*)::int as n
                from app.organisation_role_grants
                where role_key = 'org_owner'
              `;
              const community = await tx<{ n: number }[]>`
                select count(*)::int as n from app.community_role_grants
              `;
              return { owners: owners[0]?.n ?? 0, community: community[0]?.n ?? 0 };
            }),
          );
          expect(counts, slug).toEqual({ owners: 1, community: 1 });
        } finally {
          await app.end({ timeout: 1 });
        }
      } finally {
        await platform.end({ timeout: 1 });
      }
    }
  }, 20_000);

  it("bootstraps one owner and refuses a second bootstrap", async () => {
    await withParish("grant-bootstrap", async (tx) => {
      const owner = newId();
      const boot = await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      const audits = await tx<{ target_ids: string[] }[]>`
        select target_ids::text[] as target_ids
        from app.audit_events
        where action = 'access.owner.bootstrapped'
      `;
      expect(audits).toEqual([{ target_ids: [boot.organisationGrantId, boot.communityGrantId] }]);

      await expect(
        bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner }),
      ).rejects.toMatchObject({ code: "already_bootstrapped" });
      const grants = await tx<{ n: number }[]>`
        select count(*)::int as n from app.organisation_role_grants
      `;
      const community = await tx<{ n: number }[]>`
        select count(*)::int as n from app.community_role_grants
      `;
      const bootAudits = await tx<{ n: number }[]>`
        select count(*)::int as n
        from app.audit_events
        where action = 'access.owner.bootstrapped'
      `;
      expect(grants).toEqual([{ n: 1 }]);
      expect(community).toEqual([{ n: 1 }]);
      expect(bootAudits).toEqual([{ n: 1 }]);
    });
  });

  it("finds no owner before bootstrap and the bootstrapped owner after", async () => {
    await withParish("grant-find-owner", async (tx) => {
      expect(await findOwner(tx)).toBeNull();
      const owner = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      expect(await findOwner(tx)).toEqual({ userId: owner });
    });
  });

  it("finds the owner from an organisation-level grant alone", async () => {
    await withParish("grant-find-owner-org-only", async (tx) => {
      const owner = newId();
      await addMember(tx, owner);
      await tx`
        insert into app.organisation_role_grants (id, org_id, user_id, role_key)
        values (
          ${newId()}::uuid,
          current_setting('app.org_id')::uuid,
          ${owner}::uuid,
          'org_owner'
        )
      `;
      const community = await tx<{ n: number }[]>`
        select count(*)::int as n from app.community_role_grants
      `;
      expect(community).toEqual([{ n: 0 }]);
      expect(await findOwner(tx)).toEqual({ userId: owner });
    });
  });

  it("falls back to a community-level grant when no organisation-level grant exists", async () => {
    await withParish("grant-find-owner-community-only", async (tx) => {
      const owner = newId();
      await addMember(tx, owner);
      await tx`
        insert into app.community_role_grants (
          id, org_id, community_id, user_id, role_key, custom_role_id
        ) values (
          ${newId()}::uuid,
          current_setting('app.org_id')::uuid,
          current_setting('app.community_id')::uuid,
          ${owner}::uuid,
          'community_admin',
          null
        )
      `;
      const organisation = await tx<{ n: number }[]>`
        select count(*)::int as n from app.organisation_role_grants
      `;
      expect(organisation).toEqual([{ n: 0 }]);
      expect(await findOwner(tx)).toEqual({ userId: owner });
    });
  });

  it("b2b pin 34: findOwner still finds a deactivated owner", async () => {
    // findOwner answers "does this organisation already have anyone", which the ops
    // first-owner step relies on. It is not a permission question, so it must read every
    // grant whatever the member's status.
    await withParish("grant-find-owner-deactivated-org", async (tx) => {
      const owner = newId();
      await addMember(tx, owner);
      await tx`
        insert into app.organisation_role_grants (id, org_id, user_id, role_key)
        values (
          ${newId()}::uuid,
          current_setting('app.org_id')::uuid,
          ${owner}::uuid,
          'org_owner'
        )
      `;
      await tx`
        update app.organisation_members
        set status = 'deactivated'
        where org_id = current_setting('app.org_id')::uuid
          and user_id = ${owner}::uuid
      `;
      expect(await findOwner(tx)).toEqual({ userId: owner });
    });
    await withParish("grant-find-owner-deactivated-community", async (tx) => {
      const owner = newId();
      await addMember(tx, owner);
      await tx`
        insert into app.community_role_grants (
          id, org_id, community_id, user_id, role_key, custom_role_id
        ) values (
          ${newId()}::uuid,
          current_setting('app.org_id')::uuid,
          current_setting('app.community_id')::uuid,
          ${owner}::uuid,
          'community_admin',
          null
        )
      `;
      await tx`
        update app.organisation_members
        set status = 'deactivated'
        where org_id = current_setting('app.org_id')::uuid
          and user_id = ${owner}::uuid
      `;
      expect(await findOwner(tx)).toEqual({ userId: owner });
    });
  });

  it("does not find an owner bootstrapped in a different organisation", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const otherOrg = newId();
    const otherCommunity = newId();
    try {
      await platform.begin(async (platformTx) => {
        await platformTx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'grant-find-owner-tenant-a', 'au', 'implicit')
        `;
        await platformTx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'grant-find-owner-tenant-a', 'au')
        `;
        await platformTx`
          insert into platform.organisations (id, slug, region, kind)
          values (${otherOrg}, 'grant-find-owner-tenant-b', 'au', 'implicit')
        `;
        await platformTx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${otherCommunity}, ${otherOrg}, 'grant-find-owner-tenant-b', 'au')
        `;
      });
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const owner = newId();
          await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
          expect(await findOwner(tx)).toEqual({ userId: owner });
        }),
      );
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: otherOrg, communityId: otherCommunity }, async (tx) => {
          expect(await findOwner(tx)).toBeNull();
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("refuses a link and an unlink without users.manage", async () => {
    await withParish("grant-link-permission", async (tx, kms) => {
      const people = await householdWithPeople(tx, kms);
      const owner = newId();
      const stranger = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      await linkUser(tx, {
        now: NOW,
        userId: owner,
        personId: people.adultId,
        actorUserId: owner,
      });
      await expect(
        linkUser(tx, {
          now: NOW,
          userId: stranger,
          personId: people.adultId,
          actorUserId: stranger,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        unlinkUser(tx, { now: NOW, userId: owner, actorUserId: stranger }),
      ).rejects.toMatchObject({ code: "forbidden" });
      const links = await tx<{ user_id: string }[]>`
        select user_id::text as user_id from app.user_links
      `;
      expect(links).toEqual([{ user_id: owner }]);
    });
  });

  it("links an adult and refuses a minor", async () => {
    await withParish("grant-link", async (tx, kms) => {
      const people = await householdWithPeople(tx, kms);
      const owner = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      const linked = await linkUser(tx, {
        now: NOW,
        userId: owner,
        personId: people.adultId,
        actorUserId: owner,
      });
      const linkAudits = await tx<{ target_ids: string[] }[]>`
        select target_ids::text[] as target_ids
        from app.audit_events
        where action = 'access.user.linked'
      `;
      expect(linkAudits).toEqual([{ target_ids: [linked.linkId] }]);

      const minorSubject = newId();
      await addMember(tx, minorSubject);
      await expect(
        linkUser(tx, {
          now: NOW,
          userId: minorSubject,
          personId: people.minorId,
          actorUserId: owner,
        }),
      ).rejects.toMatchObject({ code: "minor_forbidden" });
      const links = await tx<{ n: number }[]>`
        select count(*)::int as n from app.user_links
      `;
      expect(links).toEqual([{ n: 1 }]);
    });
  });

  it("refuses an org_admin granting themselves org_owner", async () => {
    await withParish("grant-admin-rank", async (tx) => {
      const owner = newId();
      const admin = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      await addMember(tx, admin);
      await grantRole(tx, {
        now: NOW,
        userId: admin,
        roleKey: "org_admin",
        customRoleId: null,
        actorUserId: owner,
      });
      const before = await tx<{ n: number }[]>`
        select count(*)::int as n
        from app.organisation_role_grants
        where role_key = 'org_owner'
      `;
      await expect(
        grantRole(tx, {
          now: NOW,
          userId: admin,
          roleKey: "org_owner",
          customRoleId: null,
          actorUserId: admin,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      const after = await tx<{ n: number }[]>`
        select count(*)::int as n
        from app.organisation_role_grants
        where role_key = 'org_owner'
      `;
      expect(after).toEqual(before);
    });
  });

  it("lets an owner grant staff and refuses org_owner from a community admin", async () => {
    await withParish("grant-roles", async (tx) => {
      const owner = newId();
      const staffUser = newId();
      const adminUser = newId();
      const target = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      await addMember(tx, staffUser);
      await addMember(tx, adminUser);
      await addMember(tx, target);
      const staff = await grantRole(tx, {
        now: NOW,
        userId: staffUser,
        roleKey: "staff",
        customRoleId: null,
        actorUserId: owner,
      });
      expect(staff.scope).toBe("community");
      const granted = await tx<{ target_ids: string[] }[]>`
        select target_ids::text[] as target_ids
        from app.audit_events
        where action = 'access.role.granted'
          and ${staff.grantId}::uuid = any(target_ids)
      `;
      expect(granted).toEqual([{ target_ids: [staff.grantId] }]);

      await grantRole(tx, {
        now: NOW,
        userId: adminUser,
        roleKey: "community_admin",
        customRoleId: null,
        actorUserId: owner,
      });
      const before = await tx<{ n: number }[]>`
        select count(*)::int as n
        from app.organisation_role_grants
        where role_key = 'org_owner'
      `;
      await expect(
        grantRole(tx, {
          now: NOW,
          userId: target,
          roleKey: "org_owner",
          customRoleId: null,
          actorUserId: adminUser,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      const denied = await tx<{ purpose: string; target_ids: string[] }[]>`
        select purpose, target_ids::text[] as target_ids
        from app.audit_events
        where action = 'access.permission.denied'
      `;
      expect(denied).toEqual([{ purpose: "access.roles.manage", target_ids: [adminUser] }]);
      const after = await tx<{ n: number }[]>`
        select count(*)::int as n
        from app.organisation_role_grants
        where role_key = 'org_owner'
      `;
      expect(after).toEqual(before);
    });
  });

  it("refuses a community admin, a manage-only custom role, and an org admin revoking an owner", async () => {
    await withParish("grant-revoke-rank", async (tx) => {
      const owner = newId();
      const second = newId();
      const communityAdmin = newId();
      const customHolder = newId();
      const orgAdmin = newId();
      const boot = await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      await addMember(tx, second);
      await addMember(tx, communityAdmin);
      await addMember(tx, customHolder);
      await addMember(tx, orgAdmin);
      const other = await grantRole(tx, {
        now: NOW,
        userId: second,
        roleKey: "org_owner",
        customRoleId: null,
        actorUserId: owner,
      });
      await grantRole(tx, {
        now: NOW,
        userId: communityAdmin,
        roleKey: "community_admin",
        customRoleId: null,
        actorUserId: owner,
      });
      const custom = await createCustomRole(tx, {
        now: NOW,
        key: "desk",
        name: "Desk",
        description: "Desk role",
        permissions: ["access.roles.manage"],
        actorUserId: owner,
      });
      await grantRole(tx, {
        now: NOW,
        userId: customHolder,
        roleKey: null,
        customRoleId: custom.customRoleId,
        actorUserId: owner,
      });
      await grantRole(tx, {
        now: NOW,
        userId: orgAdmin,
        roleKey: "org_admin",
        customRoleId: null,
        actorUserId: owner,
      });

      for (const actorUserId of [communityAdmin, customHolder, orgAdmin]) {
        await expect(
          revokeRole(tx, {
            now: NOW,
            grantId: boot.organisationGrantId,
            scope: "organisation",
            actorUserId,
          }),
        ).rejects.toMatchObject({ code: "forbidden" });
      }

      const owners = await tx<{ id: string }[]>`
        select id::text as id
        from app.organisation_role_grants
        where role_key = 'org_owner'
        order by id
      `;
      expect(owners.map((row) => row.id).sort()).toEqual(
        [boot.organisationGrantId, other.grantId].sort(),
      );
    });
  });

  it("leaves one owner when two owner revokes run together", async () => {
    const runtime = loadRuntime();
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
      const app = createPlaintextAppSql(roleUrl(runtime, "app"));
      const organisationId = newId();
      const communityId = newId();
      const first = newId();
      const second = newId();
      const slug = `grant-lock-${attempt}`;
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
        const scope = { orgId: organisationId, communityId };
        const boot = await withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(app, scope, (tx) =>
            bootstrapOwner(tx, { now: NOW, userId: first, actorUserId: first }),
          ),
        );
        const other = await withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(app, scope, async (tx) => {
            await addMember(tx, second);
            return grantRole(tx, {
              now: NOW,
              userId: second,
              roleKey: "org_owner",
              customRoleId: null,
              actorUserId: first,
            });
          }),
        );
        await Promise.allSettled([
          revokeInTransaction(runtime, scope, other.grantId, first),
          revokeInTransaction(runtime, scope, boot.organisationGrantId, second),
        ]);
        const owners = await withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(app, scope, async (tx) => {
            const rows = await tx<{ n: number }[]>`
              select count(*)::int as n
              from app.organisation_role_grants
              where role_key = 'org_owner'
            `;
            return rows[0]?.n ?? 0;
          }),
        );
        expect(owners, slug).toBe(1);
      } finally {
        await platform.end({ timeout: 1 });
        await app.end({ timeout: 1 });
      }
    }
  }, 20_000);

  it("keeps the last organisation owner and revokes a second one", async () => {
    await withParish("grant-revoke", async (tx) => {
      const owner = newId();
      const secondUser = newId();
      const boot = await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      await expect(
        revokeRole(tx, {
          now: NOW,
          grantId: boot.organisationGrantId,
          scope: "organisation",
          actorUserId: owner,
        }),
      ).rejects.toMatchObject({ code: "last_owner" });
      const kept = await tx<{ id: string }[]>`
        select id::text as id
        from app.organisation_role_grants
        where id = ${boot.organisationGrantId}::uuid
      `;
      expect(kept).toEqual([{ id: boot.organisationGrantId }]);

      await addMember(tx, secondUser);
      const second = await grantRole(tx, {
        now: NOW,
        userId: secondUser,
        roleKey: "org_owner",
        customRoleId: null,
        actorUserId: owner,
      });
      await revokeRole(tx, {
        now: NOW,
        grantId: second.grantId,
        scope: "organisation",
        actorUserId: owner,
      });
      const owners = await tx<{ id: string }[]>`
        select id::text as id
        from app.organisation_role_grants
        where role_key = 'org_owner'
      `;
      expect(owners).toEqual([{ id: boot.organisationGrantId }]);
    });
  });

  it("hides links and organisation grants from another organisation", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const otherOrg = newId();
    const otherCommunity = newId();
    const kms = createLocalKmsPort();
    try {
      await platform.begin(async (platformTx) => {
        await platformTx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'grant-tenant-a', 'au', 'implicit')
        `;
        await platformTx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'grant-tenant-a', 'au')
        `;
        await platformTx`
          insert into platform.organisations (id, slug, region, kind)
          values (${otherOrg}, 'grant-tenant-b', 'au', 'implicit')
        `;
        await platformTx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${otherCommunity}, ${otherOrg}, 'grant-tenant-b', 'au')
        `;
      });
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const people = await householdWithPeople(tx, kms);
          const owner = newId();
          await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
          await linkUser(tx, {
            now: NOW,
            userId: owner,
            personId: people.adultId,
            actorUserId: owner,
          });
        }),
      );
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: otherOrg, communityId: otherCommunity }, async (tx) => {
          const links = await tx<{ id: string }[]>`select id::text as id from app.user_links`;
          const grants = await tx<{ id: string }[]>`
            select id::text as id from app.organisation_role_grants
          `;
          expect(links).toEqual([]);
          expect(grants).toEqual([]);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("refuses role changes from an actor who lacks access.roles.manage", async () => {
    await withParish("pin-manage", async (tx) => {
      const owner = newId();
      const coordinator = newId();
      const memberUser = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      await addMember(tx, coordinator);
      await addMember(tx, memberUser);
      await grantRole(tx, {
        now: NOW,
        userId: coordinator,
        roleKey: "volunteer_coordinator",
        customRoleId: null,
        actorUserId: owner,
      });
      const member = await grantRole(tx, {
        now: NOW,
        userId: memberUser,
        roleKey: "member",
        customRoleId: null,
        actorUserId: owner,
      });
      const viewers = await createCustomRole(tx, {
        now: NOW,
        key: "viewers",
        name: "Viewers",
        description: "Viewers role",
        permissions: ["access.users.view"],
        actorUserId: owner,
      });
      const target1 = newId();
      await addMember(tx, target1);
      await expect(
        grantRole(tx, {
          now: NOW,
          userId: target1,
          roleKey: "member",
          customRoleId: null,
          actorUserId: coordinator,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      const target2 = newId();
      await addMember(tx, target2);
      await expect(
        grantRole(tx, {
          now: NOW,
          userId: target2,
          roleKey: null,
          customRoleId: viewers.customRoleId,
          actorUserId: coordinator,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        createCustomRole(tx, {
          now: NOW,
          key: "desk",
          name: "Desk Coordinator",
          description: "Desk attempt",
          permissions: ["access.users.view"],
          actorUserId: coordinator,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        revokeRole(tx, {
          now: NOW,
          grantId: member.grantId,
          scope: "community",
          actorUserId: coordinator,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      const still = await tx<{ n: number }[]>`
        select count(*)::int as n
        from app.community_role_grants
        where id = ${member.grantId}::uuid
      `;
      expect(still).toEqual([{ n: 1 }]);
    });
  });

  it("refuses a role whose permissions the actor does not hold", async () => {
    await withParish("pin-hold", async (tx) => {
      const owner = newId();
      const holder = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      await addMember(tx, holder);
      const desk = await createCustomRole(tx, {
        now: NOW,
        key: "desk",
        name: "Desk",
        description: "Desk role",
        permissions: ["access.roles.manage"],
        actorUserId: owner,
      });
      const viewers = await createCustomRole(tx, {
        now: NOW,
        key: "viewers",
        name: "Viewers",
        description: "Viewers role",
        permissions: ["access.users.view"],
        actorUserId: owner,
      });
      await grantRole(tx, {
        now: NOW,
        userId: holder,
        roleKey: null,
        customRoleId: desk.customRoleId,
        actorUserId: owner,
      });
      const target3 = newId();
      await addMember(tx, target3);
      // Not community_admin: that one is refused to this actor whatever its bundle holds (plan
      // amendment A9), so it would not show that the bundle is checked.
      await expect(
        grantRole(tx, {
          now: NOW,
          userId: target3,
          roleKey: "safeguarding_officer",
          customRoleId: null,
          actorUserId: holder,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      const target4 = newId();
      await addMember(tx, target4);
      await expect(
        grantRole(tx, {
          now: NOW,
          userId: target4,
          roleKey: null,
          customRoleId: viewers.customRoleId,
          actorUserId: holder,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        createCustomRole(tx, {
          now: NOW,
          key: "readers",
          name: "Readers",
          description: "Readers role",
          permissions: ["access.users.view"],
          actorUserId: holder,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
    });
  });

  // Plan amendment A9. community_admin holds the same permissions as a custom role with the whole
  // catalogue, but it also opens a child's fields (ADR 0017). Holding them is not enough to give it.
  it("pin 143: a custom role holding the whole catalogue cannot grant community_admin to itself or to anyone else", async () => {
    await withParish("pin-143", async (tx) => {
      const owner = newId();
      const holder = newId();
      const other = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      await addMember(tx, holder);
      await addMember(tx, other);
      const everything = await createCustomRole(tx, {
        now: NOW,
        key: "everything",
        name: "Everything",
        description: "All catalogue permissions",
        permissions: [...catalogue()],
        actorUserId: owner,
      });
      await grantRole(tx, {
        now: NOW,
        userId: holder,
        roleKey: null,
        customRoleId: everything.customRoleId,
        actorUserId: owner,
      });

      const grantsBefore = await grantIds(tx);
      const auditBefore = await lastAuditSeq(tx);
      for (const userId of [holder, other]) {
        await expect(
          grantRole(tx, {
            now: NOW,
            userId,
            roleKey: "community_admin",
            customRoleId: null,
            actorUserId: holder,
          }),
        ).rejects.toMatchObject({ code: "forbidden" });
      }
      // Nothing was written but the existing denial row, one for each attempt.
      expect(await grantIds(tx)).toEqual(grantsBefore);
      const denial = {
        action: "access.permission.denied",
        purpose: "access.roles.manage",
        target_ids: [holder],
      };
      expect(await auditAfter(tx, auditBefore)).toEqual([denial, denial]);
      expect(await isCommunityAdmin(tx, holder)).toBe(false);
      expect(await isCommunityAdmin(tx, other)).toBe(false);

      // Every other community role is still theirs to give.
      for (const roleKey of COMMUNITY_ROLE_KEYS.filter((key) => key !== "community_admin")) {
        await expect(
          grantRole(tx, {
            now: NOW,
            userId: other,
            roleKey,
            customRoleId: null,
            actorUserId: holder,
          }),
        ).resolves.toMatchObject({ scope: "community" });
      }
    });
  });

  it("lets an org_owner, an org_admin and a community admin each grant community_admin, the owner and the admin to themselves too", async () => {
    await withParish("grant-ca-allowed", async (tx) => {
      const owner = newId();
      const orgAdmin = newId();
      const communityAdmin = newId();
      const [byOwner, byOrgAdmin, byCommunityAdmin] = [newId(), newId(), newId()];
      const boot = await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      for (const userId of [orgAdmin, communityAdmin, byOwner, byOrgAdmin, byCommunityAdmin]) {
        await addMember(tx, userId);
      }
      // Bootstrap gave the owner community_admin too. Without it only the organisation role is left.
      await revokeRole(tx, {
        now: NOW,
        grantId: boot.communityGrantId,
        scope: "community",
        actorUserId: owner,
      });
      await grantRole(tx, {
        now: NOW,
        userId: orgAdmin,
        roleKey: "org_admin",
        customRoleId: null,
        actorUserId: owner,
      });

      const give = async (actorUserId: string, userId: string): Promise<void> => {
        const auditBefore = await lastAuditSeq(tx);
        const granted = await grantRole(tx, {
          now: NOW,
          userId,
          roleKey: "community_admin",
          customRoleId: null,
          actorUserId,
        });
        expect(granted.scope).toBe("community");
        // The grant is audited as every grant is.
        expect(await auditAfter(tx, auditBefore)).toEqual([
          {
            action: "access.role.granted",
            purpose: "access.role.granted",
            target_ids: [granted.grantId],
          },
        ]);
        expect(await isCommunityAdmin(tx, userId)).toBe(true);
      };
      // Each gives it to another person first, so that the organisation role alone is shown to be
      // enough, and then to themselves.
      expect(await isCommunityAdmin(tx, owner)).toBe(false);
      await give(owner, byOwner);
      await give(owner, owner);
      expect(await isCommunityAdmin(tx, orgAdmin)).toBe(false);
      await give(orgAdmin, byOrgAdmin);
      await give(orgAdmin, orgAdmin);
      // A community admin with no organisation role.
      await give(owner, communityAdmin);
      await give(communityAdmin, byCommunityAdmin);
    });
  });

  it("refuses a grant to a user linked to a minor", async () => {
    await withParish("pin-minor", async (tx, kms) => {
      const owner = newId();
      const subject = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      await addMember(tx, subject);
      const people = await householdWithPeople(tx, kms);
      await tx`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (
          ${newId()}::uuid,
          current_setting('app.org_id')::uuid,
          current_setting('app.community_id')::uuid,
          ${subject}::uuid,
          ${people.minorId}::uuid
        )
      `;
      await expect(
        grantRole(tx, {
          now: NOW,
          userId: subject,
          roleKey: "member",
          customRoleId: null,
          actorUserId: owner,
        }),
      ).rejects.toMatchObject({ code: "minor_forbidden" });
    });
  });

  it("refuses a custom role grant to a user linked to a minor", async () => {
    await withParish("pin-custom-minor", async (tx, kms) => {
      const owner = newId();
      const subject = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      await addMember(tx, subject);
      const desk = await createCustomRole(tx, {
        now: NOW,
        key: "desk",
        name: "Desk",
        description: "Desk role",
        permissions: ["access.users.view"],
        actorUserId: owner,
      });
      const people = await householdWithPeople(tx, kms);
      await tx`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (
          ${newId()}::uuid,
          current_setting('app.org_id')::uuid,
          current_setting('app.community_id')::uuid,
          ${subject}::uuid,
          ${people.minorId}::uuid
        )
      `;
      await expect(
        grantRole(tx, {
          now: NOW,
          userId: subject,
          roleKey: null,
          customRoleId: desk.customRoleId,
          actorUserId: owner,
        }),
      ).rejects.toMatchObject({ code: "minor_forbidden" });
      const grants = await tx<{ n: number }[]>`
        select count(*)::int as n
        from app.community_role_grants
        where user_id = ${subject}::uuid
      `;
      expect(grants).toEqual([{ n: 0 }]);
    });
  });

  it("writes an audit row when a second owner is revoked", async () => {
    await withParish("pin-revoke-audit", async (tx) => {
      const owner = newId();
      const second = newId();
      await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
      await addMember(tx, second);
      const granted = await grantRole(tx, {
        now: NOW,
        userId: second,
        roleKey: "org_owner",
        customRoleId: null,
        actorUserId: owner,
      });
      await revokeRole(tx, {
        now: NOW,
        grantId: granted.grantId,
        scope: "organisation",
        actorUserId: owner,
      });
      const revoked = await tx<{ target_ids: string[] }[]>`
        select target_ids::text[] as target_ids
        from app.audit_events
        where action = 'access.role.revoked'
          and ${granted.grantId}::uuid = any(target_ids)
      `;
      expect(revoked).toEqual([{ target_ids: [granted.grantId] }]);
    });
  });

  describe("membership enforcement (pins 7 to 11)", () => {
    it("pins 7, 8, 9, 10: refuses non-members on grantRole, linkUser, grantCustomRole, and checks permission before membership", async () => {
      await withTwoParishes(async ({ app, direct, kms, orgA, orgB }) => {
        const ownerA = newId();
        const ownerB = newId();
        const memberB = newId();
        const randomUser = newId();
        const realUser = newId();

        // Seed real user in identity.users
        await direct`
          insert into identity.users (id, region, email, email_bidx)
          values (${realUser}, 'au', ${Buffer.from("real-user@example.test")}, ${Buffer.alloc(32)})
        `;

        // Bootstrap Org B and add memberB
        await withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(
            app,
            { orgId: orgB.organisationId, communityId: orgB.communityId },
            async (tx) => {
              await bootstrapOwner(tx, { now: NOW, userId: ownerB, actorUserId: ownerB });
              await addMember(tx, memberB);
            },
          ),
        );

        // Bootstrap Org A, create custom role and adult person
        let adultPersonA = "";
        let customRoleA = "";
        await withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(
            app,
            { orgId: orgA.organisationId, communityId: orgA.communityId },
            async (tx) => {
              await bootstrapOwner(tx, { now: NOW, userId: ownerA, actorUserId: ownerA });
              const people = await householdWithPeople(tx, kms);
              adultPersonA = people.adultId;
              const role = await createCustomRole(tx, {
                now: NOW,
                key: "choir_lead",
                name: "Choir Lead",
                description: "Choir lead role",
                permissions: ["access.users.view"],
                actorUserId: ownerA,
              });
              customRoleA = role.customRoleId;
            },
          ),
        );

        const candidates = [memberB, randomUser, realUser];

        await withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(
            app,
            { orgId: orgA.organisationId, communityId: orgA.communityId },
            async (tx) => {
              // Pin 7: built-in role grant refuses non-member
              for (const candidate of candidates) {
                const countBefore =
                  (
                    await tx<{ count: number }[]>`
                select count(*)::int as count from app.audit_events
                where action = 'access.permission.denied' and purpose = 'access.user.not_member'
              `
                  )[0]?.count ?? 0;

                let error: unknown;
                try {
                  await grantRole(tx, {
                    now: NOW,
                    userId: candidate,
                    roleKey: "member",
                    customRoleId: null,
                    actorUserId: ownerA,
                  });
                } catch (e) {
                  error = e;
                }
                expect(error).toBeInstanceOf(AccessError);
                expect((error as AccessError).code).toBe("not_member");

                const grantRows = await tx<{ count: number }[]>`
                select (
                  (select count(*)::int from app.organisation_role_grants where org_id = current_setting('app.org_id')::uuid and user_id = ${candidate}::uuid) +
                  (select count(*)::int from app.community_role_grants where org_id = current_setting('app.org_id')::uuid and user_id = ${candidate}::uuid)
                )::int as count
              `;
                expect(grantRows[0]?.count).toBe(0);

                const countAfter =
                  (
                    await tx<{ count: number }[]>`
                select count(*)::int as count from app.audit_events
                where action = 'access.permission.denied' and purpose = 'access.user.not_member'
              `
                  )[0]?.count ?? 0;
                expect(countAfter).toBe(countBefore + 1);
              }

              // Pin 8: linkUser refuses non-member
              for (const candidate of candidates) {
                const countBefore =
                  (
                    await tx<{ count: number }[]>`
                select count(*)::int as count from app.audit_events
                where action = 'access.permission.denied' and purpose = 'access.user.not_member'
              `
                  )[0]?.count ?? 0;

                let error: unknown;
                try {
                  await linkUser(tx, {
                    now: NOW,
                    userId: candidate,
                    personId: adultPersonA,
                    actorUserId: ownerA,
                  });
                } catch (e) {
                  error = e;
                }
                expect(error).toBeInstanceOf(AccessError);
                expect((error as AccessError).code).toBe("not_member");

                const linkRows = await tx<{ count: number }[]>`
                select count(*)::int as count from app.user_links
                where org_id = current_setting('app.org_id')::uuid and user_id = ${candidate}::uuid
              `;
                expect(linkRows[0]?.count).toBe(0);

                const countAfter =
                  (
                    await tx<{ count: number }[]>`
                select count(*)::int as count from app.audit_events
                where action = 'access.permission.denied' and purpose = 'access.user.not_member'
              `
                  )[0]?.count ?? 0;
                expect(countAfter).toBe(countBefore + 1);
              }

              // Pin 9: custom role grant refuses non-member
              for (const candidate of candidates) {
                const countBefore =
                  (
                    await tx<{ count: number }[]>`
                select count(*)::int as count from app.audit_events
                where action = 'access.permission.denied' and purpose = 'access.user.not_member'
              `
                  )[0]?.count ?? 0;

                let error: unknown;
                try {
                  await grantRole(tx, {
                    now: NOW,
                    userId: candidate,
                    roleKey: null,
                    customRoleId: customRoleA,
                    actorUserId: ownerA,
                  });
                } catch (e) {
                  error = e;
                }
                expect(error).toBeInstanceOf(AccessError);
                expect((error as AccessError).code).toBe("not_member");

                const customGrants = await tx<{ count: number }[]>`
                select count(*)::int as count from app.community_role_grants
                where org_id = current_setting('app.org_id')::uuid and user_id = ${candidate}::uuid
              `;
                expect(customGrants[0]?.count).toBe(0);

                const countAfter =
                  (
                    await tx<{ count: number }[]>`
                select count(*)::int as count from app.audit_events
                where action = 'access.permission.denied' and purpose = 'access.user.not_member'
              `
                  )[0]?.count ?? 0;
                expect(countAfter).toBe(countBefore + 1);
              }

              // Pin 10: permission check runs before membership check
              const stranger = newId();
              let error10a: unknown;
              try {
                await grantRole(tx, {
                  now: NOW,
                  userId: randomUser,
                  roleKey: "member",
                  customRoleId: null,
                  actorUserId: stranger,
                });
              } catch (e) {
                error10a = e;
              }
              expect(error10a).toBeInstanceOf(AccessError);
              expect((error10a as AccessError).code).toBe("forbidden");

              let error10b: unknown;
              try {
                await linkUser(tx, {
                  now: NOW,
                  userId: randomUser,
                  personId: adultPersonA,
                  actorUserId: stranger,
                });
              } catch (e) {
                error10b = e;
              }
              expect(error10b).toBeInstanceOf(AccessError);
              expect((error10b as AccessError).code).toBe("forbidden");
            },
          ),
        );
      });
    });

    it("pin 11: after bootstrapOwner, one provision membership exists for the owner, and granting that owner a second role succeeds", async () => {
      await withParish("pin-11-bootstrap", async (tx) => {
        const owner = newId();
        await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });

        const members = await tx<{ source: string; invitation_id: string | null }[]>`
          select source, invitation_id::text as invitation_id
          from app.organisation_members
          where org_id = current_setting('app.org_id')::uuid
            and user_id = ${owner}::uuid
        `;
        expect(members).toHaveLength(1);
        expect(members[0]?.source).toBe("provision");
        expect(members[0]?.invitation_id).toBeNull();

        const secondRole = await grantRole(tx, {
          now: NOW,
          userId: owner,
          roleKey: "org_admin",
          customRoleId: null,
          actorUserId: owner,
        });
        expect(secondRole.grantId).toBeDefined();
      });
    });
  });

  it("b2b pin 10a: loadActor ignores grants of a member deactivated in A while keeping their permissions in B", async () => {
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
            (${orgA}, ${`la-a-${prefix}`}, 'au', 'implicit'),
            (${orgB}, ${`la-b-${prefix}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${commA1}, ${orgA}, ${`la-a1-${prefix}`}, 'au'),
            (${commA2}, ${orgA}, ${`la-a2-${prefix}`}, 'au'),
            (${commB1}, ${orgB}, ${`la-b1-${prefix}`}, 'au')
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
            key: "custom_mgr",
            name: "Custom Manager",
            description: "Groups manager custom role",
            permissions: ["groups.manage"],
            actorUserId: ownerA,
          });
          await grantRole(tx, {
            now: NOW,
            userId: sharedUser,
            roleKey: null,
            customRoleId: customRole.customRoleId,
            actorUserId: ownerA,
          });

          const activeActor = await loadActor(tx, sharedUser);
          expect(activeActor.organisationRoleKeys).toEqual(["org_admin"]);
          expect(activeActor.communityRoleKeys).toEqual(["staff"]);
          expect(activeActor.customPermissions).toEqual(["groups.manage"]);
          expect(allows(activeActor, "access.roles.manage")).toBe(true);
          expect(allows(activeActor, "groups.manage")).toBe(true);
        });

        await withAppTransaction(app, { orgId: orgB, communityId: commB1 }, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: ownerB, actorUserId: ownerB });
          await addMember(tx, sharedUser);
          await grantRole(tx, {
            now: NOW,
            userId: sharedUser,
            roleKey: "org_admin",
            customRoleId: null,
            actorUserId: ownerB,
          });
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
          const deactivatedInA1 = await loadActor(tx, sharedUser);
          expect(deactivatedInA1).toEqual({
            organisationRoleKeys: [],
            communityRoleKeys: [],
            customPermissions: [],
          });
          expect(allows(deactivatedInA1, "access.roles.manage")).toBe(false);
          expect(allows(deactivatedInA1, "people.view")).toBe(false);
          expect(allows(deactivatedInA1, "groups.manage")).toBe(false);
        });

        await withAppTransaction(app, { orgId: orgA, communityId: commA2 }, async (tx) => {
          const deactivatedInA2 = await loadActor(tx, sharedUser);
          expect(deactivatedInA2).toEqual({
            organisationRoleKeys: [],
            communityRoleKeys: [],
            customPermissions: [],
          });
          expect(allows(deactivatedInA2, "access.roles.manage")).toBe(false);
        });

        await withAppTransaction(app, { orgId: orgB, communityId: commB1 }, async (tx) => {
          const activeInB = await loadActor(tx, sharedUser);
          expect(activeInB.organisationRoleKeys).toEqual(["org_admin"]);
          expect(activeInB.communityRoleKeys).toEqual(["staff"]);
          expect(allows(activeInB, "access.roles.manage")).toBe(true);
        });
      });
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("b2b pin 14: revokeRole last_owner counts active owners and the revoked holder's status", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const orgA = newId();
    const commA1 = newId();
    const commA2 = newId();
    const orgB = newId();
    const commB1 = newId();
    const owner1 = newId();
    const owner2 = newId();
    const owner3 = newId();
    const ownerB = newId();
    const prefix = newId().replaceAll("-", "").slice(0, 10);
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values
            (${orgA}, ${`lo-a-${prefix}`}, 'au', 'implicit'),
            (${orgB}, ${`lo-b-${prefix}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${commA1}, ${orgA}, ${`lo-a1-${prefix}`}, 'au'),
            (${commA2}, ${orgA}, ${`lo-a2-${prefix}`}, 'au'),
            (${commB1}, ${orgB}, ${`lo-b1-${prefix}`}, 'au')
        `;
      });

      let owner1GrantId = "";
      let owner2GrantId = "";
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
          const boot = await bootstrapOwner(tx, { now: NOW, userId: owner1, actorUserId: owner1 });
          owner1GrantId = boot.organisationGrantId;
          await addMember(tx, owner2);
          const granted2 = await grantRole(tx, {
            now: NOW,
            userId: owner2,
            roleKey: "org_owner",
            customRoleId: null,
            actorUserId: owner1,
          });
          owner2GrantId = granted2.grantId;
          await tx`
            update app.organisation_members
            set status = 'deactivated'
            where org_id = current_setting('app.org_id')::uuid
              and user_id = ${owner2}::uuid
          `;
        });

        await withAppTransaction(app, { orgId: orgB, communityId: commB1 }, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: ownerB, actorUserId: ownerB });
          await addMember(tx, owner2);
          await grantRole(tx, {
            now: NOW,
            userId: owner2,
            roleKey: "org_owner",
            customRoleId: null,
            actorUserId: ownerB,
          });
        });

        await withAppTransaction(app, { orgId: orgA, communityId: commA2 }, async (tx) => {
          // Owner 1 is the sole active owner while owner 2 is deactivated: revoking owner 1 fails.
          await expect(
            revokeRole(tx, {
              now: NOW,
              grantId: owner1GrantId,
              scope: "organisation",
              actorUserId: owner1,
            }),
          ).rejects.toMatchObject({ code: "last_owner" });

          // Revoking the deactivated owner 2 succeeds while active owner 1 remains.
          await revokeRole(tx, {
            now: NOW,
            grantId: owner2GrantId,
            scope: "organisation",
            actorUserId: owner1,
          });

          // With two active owners (owner 1 and owner 3), revoking owner 1 succeeds.
          await addMember(tx, owner3);
          await grantRole(tx, {
            now: NOW,
            userId: owner3,
            roleKey: "org_owner",
            customRoleId: null,
            actorUserId: owner1,
          });
          await revokeRole(tx, {
            now: NOW,
            grantId: owner1GrantId,
            scope: "organisation",
            actorUserId: owner3,
          });
        });

        await withAppTransaction(app, { orgId: orgB, communityId: commB1 }, async (tx) => {
          const bGrants = await tx<{ role_key: string }[]>`
            select role_key
            from app.organisation_role_grants
            where user_id = ${owner2}::uuid
          `;
          expect(bGrants).toEqual([{ role_key: "org_owner" }]);
        });
      });
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });
});

describe("findOwner source", () => {
  const GRANTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "grants.ts");

  /** Isolates a top-level function body, whose closing brace is the first `\n}` after it. */
  function functionBody(src: string, signature: string): string {
    const start = src.indexOf(signature);
    if (start < 0) {
      throw new Error(`${signature} not found`);
    }
    const end = src.indexOf("\n}", start);
    if (end < 0) {
      throw new Error(`end of ${signature} not found`);
    }
    return src.slice(start, end + 2);
  }

  it("filters both the organisation and community lookups by current_setting('app.org_id')", () => {
    // Behavioural isolation here cannot prove this: FORCE ROW LEVEL SECURITY on the
    // grant tables would mask a dropped org_id predicate and the tests above would
    // still pass. Pin findOwner's own SQL as source text so the tenant filter on both
    // queries cannot be removed silently.
    const body = functionBody(readFileSync(GRANTS, "utf8"), "export async function findOwner(");
    const orgTable = body.indexOf("organisation_role_grants");
    const communityTable = body.indexOf("community_role_grants");
    expect(orgTable).toBeGreaterThanOrEqual(0);
    expect(communityTable).toBeGreaterThan(orgTable);
    const orgQuery = body.slice(orgTable, communityTable);
    const communityQuery = body.slice(communityTable);
    expect(orgQuery).toMatch(/current_setting\(\s*'app\.org_id'\s*\)/);
    expect(communityQuery).toMatch(/current_setting\(\s*'app\.org_id'\s*\)/);
    // The community lookup additionally narrows to the community.
    expect(communityQuery).toMatch(/current_setting\(\s*'app\.community_id'\s*\)/);
  });
});
