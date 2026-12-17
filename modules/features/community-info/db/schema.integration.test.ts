import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  withUnscopedAppTransaction,
} from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function appUrl(runtime: Runtime): string {
  const password = encodeURIComponent(runtime.passwords.app);
  return `postgres://app:${password}@127.0.0.1:5432/hub_product_only`;
}

type Direct = ReturnType<typeof createPlaintextDirectSql>;
type AppSql = ReturnType<typeof createPlaintextAppSql>;
type Scope = { orgId: string; communityId: string };

let direct: Direct;
let appSql: AppSql;

beforeAll(async () => {
  const runtime = loadRuntime();
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  appSql = createPlaintextAppSql(appUrl(runtime));
});

afterAll(async () => {
  await appSql.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

// Take names from the random end of an id, never its start.
function tail(): string {
  return newId().replaceAll("-", "").slice(-12);
}

async function makeScope(opts: { name?: string } = {}): Promise<Scope & { slug: string }> {
  const orgId = newId();
  const communityId = newId();
  const t = tail();
  const slug = `ci-c-${t}`;
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`ci-o-${t}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region, name) values (${communityId}, ${orgId}, ${slug}, 'au', ${opts.name ?? null})`;
  return { orgId, communityId, slug };
}

type Fields = Partial<{
  siteTitle: string;
  siteDescription: string | null;
  denomination: string | null;
  phone: string | null;
  generalEmail: string | null;
  website: string | null;
  missionStatement: string | null;
  timeZone: string;
}>;

async function insertProfile(scope: Scope, fields: Fields = {}): Promise<void> {
  await withAppTransaction(appSql, scope, async (tx) => {
    await tx`
      insert into app.community_profiles
        (org_id, community_id, site_title, site_description, denomination, mission_statement,
         phone, general_email, website, time_zone, version, updated_at, updated_by_user_id)
      values
        (${scope.orgId}, ${scope.communityId}, ${fields.siteTitle ?? "Synthetic Parish"},
         ${fields.siteDescription ?? null}, ${fields.denomination ?? null},
         ${fields.missionStatement ?? null}, ${fields.phone ?? null},
         ${fields.generalEmail ?? null}, ${fields.website ?? null},
         ${fields.timeZone ?? "Australia/Sydney"}, 1, now(), ${newId()})
    `;
  });
}

async function grantCommunityRole(scope: Scope, userId: string): Promise<void> {
  await withAppTransaction(direct, scope, async (tx) => {
    await tx`
      insert into app.organisation_members (org_id, user_id, source, created_at)
      values (${scope.orgId}, ${userId}, 'provision', now())
      on conflict do nothing
    `;
    await tx`
      insert into app.community_role_grants (id, org_id, community_id, user_id, role_key)
      values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${userId}, 'community_admin')
    `;
  });
}

async function callFunction(userId: string) {
  return withUnscopedAppTransaction(
    appSql,
    async (tx) =>
      tx<{ community_id: string; slug: string; site_title: string | null; name: string | null }[]>`
      select * from app.user_role_communities(${userId}::uuid)
    `,
  );
}

describe("community_profiles", () => {
  it("has RLS and FORCE RLS", async () => {
    const rows = await direct<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select c.relrowsecurity, c.relforcerowsecurity
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app' and c.relname = 'community_profiles'
    `;
    expect(rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  });

  it("binds the owning role too: migrator cannot write a profile outside the scope", async () => {
    const scope = await makeScope();
    const other = await makeScope();
    await expect(
      direct.begin(async (tx) => {
        await tx.unsafe("set local role migrator");
        await tx`select set_config('app.org_id', ${other.orgId}, true)`;
        await tx`select set_config('app.community_id', ${other.communityId}, true)`;
        await tx`
          insert into app.community_profiles
            (org_id, community_id, site_title, time_zone, version, updated_at, updated_by_user_id)
          values (${scope.orgId}, ${scope.communityId}, 'X', 'Australia/Perth', 1, now(), ${newId()})
        `;
      }),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("keeps another organisation and another community from reading or writing a profile", async () => {
    const first = await makeScope();
    const other = await makeScope();
    const sibling = {
      orgId: first.orgId,
      communityId: newId(),
    };
    await direct`insert into platform.communities (id, organisation_id, slug, region) values (${sibling.communityId}, ${first.orgId}, ${`ci-x-${tail()}`}, 'au')`;
    await insertProfile(first);

    for (const scope of [other, sibling]) {
      await withAppTransaction(appSql, scope, async (tx) => {
        expect(await tx`select 1 from app.community_profiles`).toHaveLength(0);
        const updated =
          await tx`update app.community_profiles set site_title = 'Taken' where community_id = ${first.communityId} returning 1`;
        expect(updated).toHaveLength(0);
      });
      await expect(
        withAppTransaction(appSql, scope, async (tx) => {
          await tx`
            insert into app.community_profiles
              (org_id, community_id, site_title, time_zone, version, updated_at, updated_by_user_id)
            values (${first.orgId}, ${first.communityId}, 'X', 'Australia/Perth', 1, now(), ${newId()})
          `;
        }),
      ).rejects.toMatchObject({ code: "42501" });
    }
  });

  it("allows one profile per community", async () => {
    const scope = await makeScope();
    await insertProfile(scope);
    await expect(insertProfile(scope)).rejects.toMatchObject({ code: "23505" });
  });

  it("has the definer read policy for the migrator role only", async () => {
    const rows = await direct<{ policyname: string; cmd: string; roles: string[]; qual: string }[]>`
      select policyname, cmd, roles::text[] as roles, qual
      from pg_policies
      where schemaname = 'app' and tablename = 'community_profiles'
      order by policyname
    `;
    const definer = rows.find((row) => row.policyname === "community_profiles_definer_read");
    expect(definer).toMatchObject({ cmd: "SELECT", roles: ["migrator"], qual: "true" });
    expect(rows.map((row) => row.policyname)).toContain("community_isolation");
  });

  it.each([
    ["an empty site title", { siteTitle: "" }],
    ["a 121 character site title", { siteTitle: "x".repeat(121) }],
    ["a site description of 501 characters", { siteDescription: "x".repeat(501) }],
    ["a mission statement of 1001 characters", { missionStatement: "x".repeat(1001) }],
    ["an unknown denomination", { denomination: "Pastafarian" }],
    ["a phone with letters", { phone: "0400 abc 000" }],
    ["a phone of 41 characters", { phone: "1".repeat(41) }],
    ["an email without an at sign", { generalEmail: "office.example.org" }],
    ["an email with a space", { generalEmail: "a b@example.org" }],
    ["a website with another scheme", { website: "ftp://example.org" }],
    ["a javascript website", { website: "javascript:alert(1)" }],
    ["an empty time zone", { timeZone: "" }],
  ] satisfies [string, Fields][])("refuses %s", async (_label, fields) => {
    const scope = await makeScope();
    await expect(insertProfile(scope, fields)).rejects.toMatchObject({ code: "23514" });
  });

  it("accepts the edges of each rule", async () => {
    const scope = await makeScope();
    await insertProfile(scope, {
      siteTitle: "x".repeat(120),
      siteDescription: "x".repeat(500),
      missionStatement: "x".repeat(1000),
      denomination: "Other",
      phone: "+61 (2) 9000-0000",
      generalEmail: "office@example.org",
      website: "http://example.org/path",
      timeZone: "Australia/Perth",
    });
  });
});

describe("custom role permission check", () => {
  it("accepts settings.manage and still refuses an unknown permission", async () => {
    const scope = await makeScope();
    const roleId = newId();
    await withAppTransaction(direct, scope, async (tx) => {
      await tx`
        insert into app.custom_roles (id, org_id, community_id, key, name)
        values (${roleId}, ${scope.orgId}, ${scope.communityId}, ${`r${tail().slice(0, 8)}`}, 'Role')
      `;
      await tx`
        insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
        values (${scope.orgId}, ${scope.communityId}, ${roleId}, 'settings.manage')
      `;
    });
    await expect(
      withAppTransaction(direct, scope, async (tx) => {
        await tx`
          insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
          values (${scope.orgId}, ${scope.communityId}, ${roleId}, 'settings.nonsense')
        `;
      }),
    ).rejects.toMatchObject({ code: "23514" });
  });
});

describe("files purpose and content type pairing", () => {
  async function insertFile(scope: Scope, purpose: string, contentType: string): Promise<void> {
    await withAppTransaction(direct, scope, async (tx) => {
      await tx`
        insert into app.files
          (org_id, community_id, id, purpose, content_type, size_bytes, status, etag, object_key,
           created_by, created_at, updated_at)
        values
          (${scope.orgId}, ${scope.communityId}, ${newId()}, ${purpose}, ${contentType}, 10,
           'pending', null, ${`k/${tail()}`}, ${newId()}, now(), now())
      `;
    });
  }

  it("accepts a bulletin PDF and a logo image", async () => {
    const scope = await makeScope();
    await insertFile(scope, "bulletin_pdf", "application/pdf");
    await insertFile(scope, "community_logo", "image/png");
    await insertFile(scope, "community_logo", "image/jpeg");
    await insertFile(scope, "community_logo", "image/webp");
  });

  it("refuses a bulletin_pdf with an image type and a community_logo with a PDF", async () => {
    const scope = await makeScope();
    await expect(insertFile(scope, "bulletin_pdf", "image/png")).rejects.toMatchObject({
      code: "23514",
      constraint_name: "files_purpose_content_type",
    });
    await expect(insertFile(scope, "community_logo", "application/pdf")).rejects.toMatchObject({
      code: "23514",
      constraint_name: "files_purpose_content_type",
    });
  });
});

describe("app.user_role_communities", () => {
  it("returns a set site title, the ops name and the slug, and nothing else", async () => {
    const scope = await makeScope({ name: "Ops Name" });
    const userId = newId();
    await insertProfile(scope, { siteTitle: "St Synthetic", missionStatement: "Secret mission" });
    await grantCommunityRole(scope, userId);
    const rows = await callFunction(userId);
    expect(rows).toEqual([
      {
        community_id: scope.communityId,
        slug: scope.slug,
        site_title: "St Synthetic",
        name: "Ops Name",
      },
    ]);
    expect(Object.keys(rows[0] ?? {})).toEqual(["community_id", "slug", "site_title", "name"]);
  });

  it("returns null for a title and a name that are not set", async () => {
    const scope = await makeScope();
    const userId = newId();
    await grantCommunityRole(scope, userId);
    expect(await callFunction(userId)).toEqual([
      { community_id: scope.communityId, slug: scope.slug, site_title: null, name: null },
    ]);
  });

  it("returns nothing for a community where the user holds no role, whatever its profile says", async () => {
    const mine = await makeScope();
    const theirs = await makeScope({ name: "Their Name" });
    const userId = newId();
    await insertProfile(theirs, { siteTitle: "Not Mine" });
    await grantCommunityRole(mine, userId);
    const rows = await callFunction(userId);
    expect(rows.map((row) => row.community_id)).toEqual([mine.communityId]);
    expect(JSON.stringify(rows)).not.toContain("Not Mine");
    expect(JSON.stringify(rows)).not.toContain("Their Name");
  });

  it("is owned by migrator, and PUBLIC and the other login roles cannot execute it", async () => {
    const rows = await direct<
      {
        owner: string;
        secdef: boolean;
        public_exec: boolean;
        app_exec: boolean;
        identity_exec: boolean;
        platform_exec: boolean;
      }[]
    >`
      select pg_get_userbyid(p.proowner) as owner,
             p.prosecdef as secdef,
             has_function_privilege('public', p.oid, 'EXECUTE') as public_exec,
             has_function_privilege('app', p.oid, 'EXECUTE') as app_exec,
             has_function_privilege('identity', p.oid, 'EXECUTE') as identity_exec,
             has_function_privilege('platform', p.oid, 'EXECUTE') as platform_exec
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'app' and p.proname = 'user_role_communities'
    `;
    expect(rows).toEqual([
      {
        owner: "migrator",
        secdef: true,
        public_exec: false,
        app_exec: true,
        identity_exec: false,
        platform_exec: false,
      },
    ]);
  });

  it("refuses to run inside a tenant scope", async () => {
    const scope = await makeScope();
    await expect(
      withAppTransaction(appSql, scope, async (tx) => {
        await tx`select * from app.user_role_communities(${newId()}::uuid)`;
      }),
    ).rejects.toThrow(/tenant scope must not be set/);
  });
});
