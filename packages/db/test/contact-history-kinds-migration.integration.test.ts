import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Runtime = { directUrl: string };
type Sql = ReturnType<typeof createPlaintextDirectSql>;
type Scope = { orgId: string; communityId: string };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

describe("contact history kinds migration 0070", () => {
  let database: FreshDatabase;
  let sql: Sql;

  async function community(): Promise<Scope> {
    const orgId = newId();
    const communityId = newId();
    const t = communityId.replaceAll("-", "").slice(-12);
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`ck-o-${t}`}, 'au', 'implicit')
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`ck-c-${t}`}, 'au')`;
    return { orgId, communityId };
  }

  // One activity line of `kind` for a new adult, written as app under the community's scope.
  async function line(scope: Scope, kind: string): Promise<void> {
    await sql.begin(async (tx) => {
      await tx.unsafe("set local role app");
      await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
      await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
      const personId = newId();
      await tx`
        insert into app.persons
          (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
        values (${personId}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', 'Synthetic', 'Adult')
      `;
      await tx`
        insert into app.person_activity (id, org_id, community_id, person_id, kind, occurred_at)
        values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${personId}, ${kind}, now())
      `;
    });
  }

  beforeAll(async () => {
    database = await freshDatabase(loadRuntime().directUrl);
    sql = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
  }, 180_000);

  afterAll(async () => {
    await sql?.end({ timeout: 1 });
    await database?.drop();
  }, 120_000);

  it("accepts form_submission, newsletter_signed_up and an earlier kind", async () => {
    const scope = await community();
    for (const kind of ["form_submission", "newsletter_signed_up", "life_event_restored"]) {
      await expect(line(scope, kind)).resolves.toBeUndefined();
    }
  });

  it("still refuses an unknown kind", async () => {
    const scope = await community();
    await expect(line(scope, "form_submitted")).rejects.toMatchObject({
      code: "23514",
      constraint_name: "person_activity_kind",
    });
  });

  it("leaves the check validated", async () => {
    const rows = await sql<{ validated: boolean }[]>`
      select convalidated as validated from pg_constraint
      where conname = 'person_activity_kind' and conrelid = 'app.person_activity'::regclass
    `;
    expect(rows).toEqual([{ validated: true }]);
  });
});
