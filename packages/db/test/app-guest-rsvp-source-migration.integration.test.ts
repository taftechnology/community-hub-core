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
type Tx = Parameters<Parameters<Sql["begin"]>[1]>[0];
type Scope = { orgId: string; communityId: string };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");
const NOW = "2026-12-22T00:00:00.000Z";

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

// Statements as the app role under one scope, in one transaction, as the service runs them.
async function asApp<T>(sql: Sql, scope: Scope, work: (tx: Tx) => Promise<T>): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe("set local role app");
    await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
    await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
    return work(tx);
  })) as T;
}

function findPostgresError(error: unknown): { code?: string; constraint_name?: string } | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && typeof (current as { code?: unknown }).code === "string") {
      return current as { code?: string; constraint_name?: string };
    }
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

async function failureOf(work: () => Promise<unknown>) {
  let caught: unknown = null;
  try {
    await work();
  } catch (error) {
    caught = error;
  }
  const found = findPostgresError(caught);
  expect(found, "the statement was expected to be refused").not.toBeNull();
  return found ?? {};
}

describe("app guest RSVP source migration 0059", () => {
  let database: FreshDatabase;
  let sql: Sql;
  const scope: Scope = { orgId: newId(), communityId: newId() };
  let eventId: string;

  async function adult(): Promise<string> {
    const personId = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
        values (${personId}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', 'Sentinel', 'Alpha')
      `;
    });
    return personId;
  }

  function insertRsvp(person: string, source: string, addedBy: string | null): Promise<unknown> {
    return asApp(
      sql,
      scope,
      (tx) => tx`
        insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, source, added_by_user_id, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${eventId}, ${person}, 'attending',
          ${source}, ${addedBy}, ${NOW}::timestamptz)
      `,
    );
  }

  beforeAll(async () => {
    database = await freshDatabase(loadRuntime().directUrl);
    sql = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
    await sql.unsafe("set role migrator");
    await sql`insert into platform.organisations (id, slug, region, kind) values (${scope.orgId}, ${`mr-o-${scope.orgId}`}, 'au', 'implicit')`;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${scope.communityId}, ${scope.orgId}, ${`mr-c-${scope.communityId}`}, 'au')`;
    await sql.unsafe("reset role");
    eventId = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.events (org_id, community_id, id, title, categories, tags, location_type,
          require_rsvp, status, views, author_user_id, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${eventId}, 'Synthetic event', ${[]}, ${[]},
          'physical', true, 'draft', 0, ${newId()}, ${NOW}::timestamptz, ${NOW}::timestamptz)
      `;
    });
  }, 120_000);

  afterAll(async () => {
    await sql.end({ timeout: 1 });
    await database.drop();
  });

  it("accepts an app guest RSVP with no adding user", async () => {
    await insertRsvp(await adult(), "app_guest", null);
    const rows = await asApp(
      sql,
      scope,
      (tx) => tx<{ source: string }[]>`select source from app.event_rsvps`,
    );
    expect(rows).toEqual([{ source: "app_guest" }]);
  });

  it("refuses an app guest RSVP with an adding user", async () => {
    const refused = await failureOf(async () => insertRsvp(await adult(), "app_guest", newId()));
    expect(refused.code).toBe("23514");
    expect(refused.constraint_name).toBe("event_rsvps_source_actor");
  });

  it.each(["guest", "app"])("refuses the unknown source %s", async (source) => {
    const refused = await failureOf(async () => insertRsvp(await adult(), source, null));
    expect(refused.code).toBe("23514");
    expect(refused.constraint_name).toBe("event_rsvps_source");
  });

  it("still accepts the staff, public and member shapes", async () => {
    await insertRsvp(await adult(), "staff", newId());
    await insertRsvp(await adult(), "public", null);
    await insertRsvp(await adult(), "member", null);
  });
});
