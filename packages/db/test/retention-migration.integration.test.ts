import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Sql = ReturnType<typeof createPlaintextDirectSql>;
type Tx = Parameters<Parameters<Sql["begin"]>[1]>[0];
type Scope = { orgId: string; communityId: string };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");
const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");

// The two sides of each edge: one hour younger than its time, and one hour older.
const HIDDEN_NOT_YET = "now() - interval '719 hours'";
const HIDDEN_DUE = "now() - interval '721 hours'";
const YEARS_NOT_YET = "now() - interval '24 months' + interval '1 hour'";
const YEARS_DUE = "now() - interval '24 months' - interval '1 hour'";

function loadRuntime(): { directUrl: string } {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as {
    directUrl: string;
  };
}

async function asRole<T>(
  sql: Sql,
  role: "app" | "identity",
  scope: Scope | null,
  work: (tx: Tx) => Promise<T>,
): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe(`set local role ${role}`);
    if (scope !== null) {
      await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
      await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
    }
    return work(tx);
  })) as T;
}

async function failureOf(work: () => Promise<unknown>) {
  let caught: unknown = null;
  try {
    await work();
  } catch (error) {
    caught = error;
  }
  expect(caught, "the statement was expected to be refused").not.toBeNull();
  return caught as { code?: string; message: string };
}

describe("retention migration 0081", () => {
  let database: FreshDatabase;
  let sql: Sql;
  let made = 0;

  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  /** Community ids rise in the order they are made, so pages have a known order. */
  async function community(orgId = newId()): Promise<Scope> {
    made += 1;
    const scope = { orgId, communityId: id(made) };
    const t = scope.orgId.replaceAll("-", "").slice(-12);
    await sql`insert into platform.organisations (id, slug, region, kind) values (${scope.orgId}, ${`rt-o-${t}`}, 'au', 'implicit') on conflict (id) do nothing`;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${scope.communityId}, ${scope.orgId}, ${`rt-c-${made}`}, 'au')`;
    return scope;
  }

  /** Sets a time on a row without the triggers that hold it to now(). */
  async function setTime(table: string, rowId: string, column: string, when: string) {
    await sql.begin(async (tx) => {
      await tx.unsafe(`alter table app.${table} disable trigger user`);
      await tx.unsafe(`update app.${table} set ${column} = ${when} where id = '${rowId}'`);
      await tx.unsafe(`alter table app.${table} enable trigger user`);
    });
  }

  async function adult(scope: Scope, hidden: string | null = null): Promise<string> {
    const personId = newId();
    await sql`
      insert into app.persons
        (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
      values (${personId}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult',
        'Synthetic', 'Adult')
    `;
    if (hidden !== null) {
      await setTime("persons", personId, "deleted_at", hidden);
    }
    return personId;
  }

  async function household(scope: Scope, hidden: string | null = null): Promise<string> {
    const householdId = newId();
    await sql`insert into app.households (id, org_id, community_id) values (${householdId}, ${scope.orgId}, ${scope.communityId})`;
    if (hidden !== null) {
      await setTime("households", householdId, "deleted_at", hidden);
    }
    return householdId;
  }

  async function minor(scope: Scope, householdId: string): Promise<string> {
    const personId = newId();
    const sealed = Buffer.concat([Buffer.from([0x01]), Buffer.alloc(60, 1)]);
    await sql.begin(async (tx) => {
      await tx.unsafe("alter table app.persons disable trigger user");
      await tx`
        insert into app.persons
          (id, org_id, community_id, household_id, version, is_minor, age_basis,
           given_name_restricted, family_name_restricted)
        values (${personId}, ${scope.orgId}, ${scope.communityId}, ${householdId}, 1, true,
          'unknown', ${sealed}, ${sealed})
      `;
      await tx.unsafe("alter table app.persons enable trigger user");
    });
    return personId;
  }

  async function guardian(scope: Scope, householdId: string, adultId: string, childId: string) {
    await sql`
      insert into app.guardian_links
        (id, org_id, community_id, household_id, guardian_person_id, child_person_id,
         consent, pickup, view, manage)
      values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${householdId}, ${adultId},
        ${childId}, true, false, false, false)
    `;
  }

  async function lifeEvent(scope: Scope, personId: string, hidden: string): Promise<void> {
    const eventId = newId();
    await sql`
      insert into app.life_events (id, org_id, community_id, person_id, event_type, event_date)
      values (${eventId}, ${scope.orgId}, ${scope.communityId}, ${personId}, ${BLOB}, ${BLOB})
    `;
    await setTime("life_events", eventId, "deleted_at", hidden);
  }

  /** One of the six things of a Deleted list: live, and old, or deleted `when`. */
  async function item(
    table: "notices" | "bulletins" | "events" | "records" | "volunteers" | "forms",
    scope: Scope,
    when: string | null,
  ): Promise<string> {
    const itemId = newId();
    const { orgId: o, communityId: c } = scope;
    const old = sql.unsafe("now() - interval '5 years'");
    if (table === "notices") {
      await sql`
        insert into app.notices (org_id, community_id, id, title, body_html, category, priority,
          publish_date, is_active, approval_status, author_user_id, created_at, updated_at)
        values (${o}, ${c}, ${itemId}, 'Synthetic', '<p>x</p>', 'general', 'low', current_date,
          true, 'pending', ${newId()}, ${old}, ${old})
      `;
    } else if (table === "bulletins") {
      await sql`
        insert into app.bulletins (org_id, community_id, id, title, kind, body_html, status,
          publish_date, author_user_id, created_at, updated_at)
        values (${o}, ${c}, ${itemId}, 'Synthetic', 'text', '<p>x</p>', 'draft', current_date,
          ${newId()}, ${old}, ${old})
      `;
    } else if (table === "events") {
      await sql`
        insert into app.events (org_id, community_id, id, title, status, author_user_id,
          created_at, updated_at)
        values (${o}, ${c}, ${itemId}, 'Synthetic', 'draft', ${newId()}, ${old}, ${old})
      `;
    } else if (table === "records") {
      await sql`
        insert into app.records (org_id, community_id, id, version, title, due_date,
          notify_before_days, auto_renewal, created_by, created_at, updated_at)
        values (${o}, ${c}, ${itemId}, 1, 'Synthetic', current_date, 7, false, ${newId()},
          ${old}, ${old})
      `;
    } else if (table === "volunteers") {
      const personId = await adult(scope);
      await sql.begin(async (tx) => {
        await tx.unsafe("alter table app.volunteers disable trigger user");
        await tx`
          insert into app.volunteers (org_id, community_id, id, version, person_id, role_title,
            ministry_areas, works_with_children, status, created_by, created_at, updated_at)
          values (${o}, ${c}, ${itemId}, 1, ${personId}, ${BLOB}, ${["hospitality"]}, false,
            'pending_review', ${newId()}, ${old}, ${old})
        `;
        await tx.unsafe("alter table app.volunteers enable trigger user");
      });
    } else {
      await sql`
        insert into app.forms (org_id, community_id, id, slug, title, status, created_by,
          created_at, updated_at)
        values (${o}, ${c}, ${itemId}, ${`i-${itemId.slice(-12)}`}, 'Synthetic form', 'active',
          ${newId()}, ${old}, ${old})
      `;
    }
    if (when !== null) {
      await sql.begin(async (tx) => {
        await tx.unsafe(`alter table app.${table} disable trigger user`);
        await tx.unsafe(
          `update app.${table} set deleted_at = ${when}, deleted_by = '${newId()}' where id = '${itemId}'`,
        );
        await tx.unsafe(`alter table app.${table} enable trigger user`);
      });
    }
    return itemId;
  }

  async function submission(scope: Scope, submittedAt: string): Promise<string> {
    const formId = newId();
    const versionId = newId();
    const submissionId = newId();
    const tag = submissionId.replaceAll("-", "").slice(-12);
    await sql`
      insert into app.forms (org_id, community_id, id, slug, title, status, created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${formId}, ${`f-${tag}`}, 'Synthetic form',
        'active', ${newId()}, now(), now())
    `;
    await sql`
      insert into app.form_versions (org_id, community_id, id, form_id, number, state, definition, settings, created_at)
      values (${scope.orgId}, ${scope.communityId}, ${versionId}, ${formId}, 1, 'published', '{}', '{}', now())
    `;
    await sql`
      insert into app.form_submissions
        (org_id, community_id, id, form_id, version_id, reference, token, is_minor, submitted_at, answers)
      values (${scope.orgId}, ${scope.communityId}, ${submissionId}, ${formId}, ${versionId},
        ${tag}, ${newId()}, false, now(), ${BLOB})
    `;
    await setTime("form_submissions", submissionId, "submitted_at", submittedAt);
    return submissionId;
  }

  async function supportRequest(
    scope: Scope,
    status: "open" | "answered" | "closed",
    when: string,
  ): Promise<string> {
    const requestId = newId();
    const tag = [...requestId.replaceAll("-", "").slice(-12)]
      .map((c) => "0123456789ABCDEF"[Number.parseInt(c, 16)])
      .join("");
    await sql`
      insert into app.support_requests
        (org_id, community_id, id, reference, created_by_user_id, category, status, subject,
         created_at, updated_at, closed_at)
      values (${scope.orgId}, ${scope.communityId}, ${requestId},
        ${`SR-${tag.slice(0, 4)}-${tag.slice(4, 8)}-${tag.slice(8, 12)}`}, ${newId()}, 'question',
        ${status}, ${BLOB}, ${sql.unsafe(when)}, ${sql.unsafe(when)},
        ${status === "closed" ? sql.unsafe(when) : null})
    `;
    for (let i = 0; i < 2; i += 1) {
      await sql`
        insert into app.support_request_messages
          (org_id, community_id, id, request_id, author_kind, author_user_id, body, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${requestId}, 'staff', ${newId()},
          ${BLOB}, ${sql.unsafe(when)})
      `;
    }
    return requestId;
  }

  async function file(
    scope: Scope,
    status: "pending" | "checked" | "ready" | "discarded",
    createdAt = "now()",
  ): Promise<string> {
    const fileId = newId();
    await sql`
      insert into app.files
        (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key,
         created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${fileId}, 'certificate_pdf', 'application/pdf',
        10, ${status}, ${`synthetic/${fileId}`}, ${newId()}, ${sql.unsafe(createdAt)}, now())
    `;
    return fileId;
  }

  async function certificate(
    scope: Scope,
    status: "PENDING" | "PROCESSING" | "COMPLETED" | "CANCELLED" | "REJECTED",
    updatedAt: string,
  ): Promise<string> {
    const requestId = newId();
    const contact = await adult(scope);
    const fileId = status === "COMPLETED" ? await file(scope, "ready") : null;
    const reference = `REQ-${requestId.replaceAll("-", "").slice(-6).toUpperCase()}`;
    await sql`
      insert into app.certificate_requests
        (org_id, community_id, id, reference_no, contact_id, user_id, is_child, document_type,
         details, delivery_method, status, estimated_days, file_id, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${requestId}, ${reference}, ${contact},
        ${newId()}, false, 'Baptismal Certificate', ${BLOB}, 'EMAIL', ${status}, 5, ${fileId},
        ${sql.unsafe(updatedAt)}, ${sql.unsafe(updatedAt)})
    `;
    return requestId;
  }

  /** An attachment row: claimed with no submission is released; unclaimed waits for its token. */
  async function attachment(
    scope: Scope,
    state: { claimed: boolean; expiresAt: string },
  ): Promise<void> {
    const formId = newId();
    const versionId = newId();
    const fileId = newId();
    await sql`
      insert into app.forms (org_id, community_id, id, slug, title, status, created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${formId}, ${`a-${formId.slice(-12)}`},
        'Synthetic form', 'active', ${newId()}, now(), now())
    `;
    await sql`
      insert into app.form_versions (org_id, community_id, id, form_id, number, state, definition, settings, created_at)
      values (${scope.orgId}, ${scope.communityId}, ${versionId}, ${formId}, 1, 'published', '{}', '{}', now())
    `;
    await sql`
      insert into app.files
        (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${fileId}, 'form_attachment', 'application/pdf',
        10, 'ready', ${`synthetic/${fileId}`}, now(), now())
    `;
    await sql`
      insert into app.form_submission_files
        (org_id, community_id, id, form_id, version_id, field_key, file_id, created_at, expires_at, claimed_at)
      values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${formId}, ${versionId}, ${newId()},
        ${fileId}, now(), ${sql.unsafe(state.expiresAt)}, ${state.claimed ? sql.unsafe("now()") : null})
    `;
  }

  const due = async (limit = 500, after: string | null = null) => [
    ...(await asRole(
      sql,
      "app",
      null,
      (tx) => tx`select * from app.due_retention_communities(${limit}, ${after})`,
    )),
  ];
  const rows = (...scopes: Scope[]) =>
    scopes.map((s) => ({ org_id: s.orgId, community_id: s.communityId }));

  const purgeSupport = async (scope: Scope, limit = 50): Promise<string[]> =>
    (
      await asRole(
        sql,
        "app",
        scope,
        (tx) =>
          tx<{ id: string }[]>`select app.purge_closed_support_requests(${limit})::text as id`,
      )
    ).map((r) => r.id);

  const requestsLeft = async (scope: Scope) =>
    (
      await sql<{ id: string }[]>`
        select id::text as id from app.support_requests where community_id = ${scope.communityId}
      `
    )
      .map((r) => r.id)
      .sort();

  const messagesLeft = async (scope: Scope) => {
    const [row] = await sql<{ n: number }[]>`
      select count(*)::int as n from app.support_request_messages where community_id = ${scope.communityId}
    `;
    return row!.n;
  };

  beforeAll(async () => {
    database = await freshDatabase(loadRuntime().directUrl);
    sql = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
  }, 60_000);

  afterAll(async () => {
    await sql.end({ timeout: 1 });
    await database.drop();
  });

  it("gives both functions to app only, owned by migrator with a fixed search path", async () => {
    const found = await sql`
      select p.proname as name, r.rolname as owner, p.prosecdef as definer, p.proconfig as config,
        has_function_privilege('app', p.oid, 'EXECUTE') as app,
        has_function_privilege('identity', p.oid, 'EXECUTE') as identity,
        has_function_privilege('platform', p.oid, 'EXECUTE') as platform,
        has_function_privilege('public', p.oid, 'EXECUTE') as pub
      from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        join pg_roles r on r.oid = p.proowner
      where n.nspname = 'app'
        and p.proname in ('due_retention_communities', 'purge_closed_support_requests')
      order by p.proname
    `;
    const shape = {
      owner: "migrator",
      definer: true,
      config: ["search_path=pg_catalog, app"],
      app: true,
      identity: false,
      platform: false,
      pub: false,
    };
    expect([...found]).toEqual([
      { name: "due_retention_communities", ...shape },
      { name: "purge_closed_support_requests", ...shape },
    ]);
  });

  describe("app.due_retention_communities", () => {
    beforeEach(async () => {
      await sql.unsafe("truncate platform.organisations cascade");
      const tables = await sql<{ name: string }[]>`
        select tablename as name from pg_tables where schemaname = 'app'
      `;
      await sql.unsafe(`truncate ${tables.map((t) => `app."${t.name}"`).join(", ")} cascade`);
    });

    it("refuses a tenant scope and a limit outside 1 to 500", async () => {
      const scope = await community();
      for (const setting of ["app.org_id", "app.community_id"]) {
        const failure = await failureOf(() =>
          asRole(sql, "app", null, async (tx) => {
            await tx`select set_config(${setting}, ${scope.orgId}, true)`;
            await tx`select * from app.due_retention_communities(10, null)`;
          }),
        );
        expect(failure.message).toContain("tenant scope must not be set");
      }
      for (const limit of ["0", "501", "null"]) {
        const failure = await failureOf(() =>
          asRole(sql, "app", null, (tx) =>
            tx.unsafe(`select * from app.due_retention_communities(${limit}, null)`),
          ),
        );
        expect(failure.message, limit).toContain("limit must be between");
      }
    });

    it("leaves no scan scope behind it in the caller's transaction", async () => {
      const scope = await community();
      await file(scope, "discarded");
      await asRole(sql, "app", null, async (tx) => {
        await tx`select * from app.due_retention_communities(10, null)`;
        const [after] = await tx<{ org: string; community: string }[]>`
          select current_setting('app.org_id') as org, current_setting('app.community_id') as community
        `;
        expect(after).toEqual({ org: "", community: "" });
        // It can be called again, and the next page is as the first.
        expect([...(await tx`select * from app.due_retention_communities(10, null)`)]).toEqual(
          rows(scope),
        );
      });
    });

    const kinds: [
      string,
      (scope: Scope) => Promise<unknown>,
      (scope: Scope) => Promise<unknown>,
    ][] = [
      ["a hidden contact", (s) => adult(s, HIDDEN_NOT_YET), (s) => adult(s, HIDDEN_DUE)],
      ["a hidden family", (s) => household(s, HIDDEN_NOT_YET), (s) => household(s, HIDDEN_DUE)],
      [
        "a hidden life event",
        async (s) => lifeEvent(s, await adult(s), HIDDEN_NOT_YET),
        async (s) => lifeEvent(s, await adult(s), HIDDEN_DUE),
      ],
      ["an enquiry", (s) => submission(s, YEARS_NOT_YET), (s) => submission(s, YEARS_DUE)],
      [
        "a closed support request",
        (s) => supportRequest(s, "closed", YEARS_NOT_YET),
        (s) => supportRequest(s, "closed", YEARS_DUE),
      ],
      [
        "a completed certificate request",
        (s) => certificate(s, "COMPLETED", YEARS_NOT_YET),
        (s) => certificate(s, "COMPLETED", YEARS_DUE),
      ],
      [
        "a cancelled certificate request",
        (s) => certificate(s, "CANCELLED", YEARS_NOT_YET),
        (s) => certificate(s, "CANCELLED", YEARS_DUE),
      ],
      [
        "a rejected certificate request",
        (s) => certificate(s, "REJECTED", YEARS_NOT_YET),
        (s) => certificate(s, "REJECTED", YEARS_DUE),
      ],
      [
        "an upload never checked",
        (s) => file(s, "pending", "now() - interval '23 hours'"),
        (s) => file(s, "pending", "now() - interval '25 hours'"),
      ],
      [
        "an upload never used",
        (s) => file(s, "checked", "now() - interval '23 hours'"),
        (s) => file(s, "checked", "now() - interval '25 hours'"),
      ],
      [
        "an expired upload token",
        (s) => attachment(s, { claimed: false, expiresAt: "now() + interval '1 hour'" }),
        (s) => attachment(s, { claimed: false, expiresAt: "now() - interval '1 hour'" }),
      ],
      ...(["notices", "bulletins", "events", "records", "volunteers", "forms"] as const).map(
        (table): (typeof kinds)[number] => [
          `a deleted one of ${table}`,
          (s) => item(table, s, HIDDEN_NOT_YET),
          (s) => item(table, s, HIDDEN_DUE),
        ],
      ),
    ];

    it.each(kinds)("names %s only once its time has passed", async (_name, young, old) => {
      await young(await community());
      const scope = await community();
      await old(scope);
      expect(await due()).toEqual(rows(scope));
    });

    it("names a discarded file and a released attachment at once, and never a used file", async () => {
      await file(await community(), "ready", "now() - interval '5 years'");
      const discarded = await community();
      await file(discarded, "discarded");
      const released = await community();
      await attachment(released, { claimed: true, expiresAt: "now() + interval '1 hour'" });
      expect(await due()).toEqual(rows(discarded, released));
    });

    it("leaves open, answered and reopened support requests, and unfinished certificates", async () => {
      const old = "now() - interval '5 years'";
      await supportRequest(await community(), "open", old);
      await supportRequest(await community(), "answered", old);
      await certificate(await community(), "PENDING", old);
      await certificate(await community(), "PROCESSING", old);
      expect(await due()).toEqual([]);
    });

    it("does not name a community with only live items, however old", async () => {
      const scope = await community();
      for (const table of [
        "notices",
        "bulletins",
        "events",
        "records",
        "volunteers",
        "forms",
      ] as const) {
        await item(table, scope, null);
      }
      expect(await due()).toEqual([]);
    });

    it("names a deleted item from the very moment it is 720 hours old, and not before", async () => {
      const scope = await community();
      const recordId = await item("records", scope, "now()");
      const named = async (ago: string) =>
        sql.begin(async (tx) => {
          await tx.unsafe("alter table app.records disable trigger user");
          await tx.unsafe(
            `update app.records set deleted_at = now() - ${ago} where id = '${recordId}'`,
          );
          await tx.unsafe("set local role app");
          const found = await tx`select * from app.due_retention_communities(10, null)`;
          await tx.unsafe("reset role");
          await tx.unsafe("alter table app.records enable trigger user");
          return found.length;
        });
      expect(await named("interval '720 hours' + interval '1 microsecond'")).toBe(0);
      expect(await named("interval '720 hours'")).toBe(1);
    });

    it("names an old enquiry of a deleted form, which may still be restored", async () => {
      const scope = await community();
      const submissionId = await submission(scope, YEARS_DUE);
      await sql.begin(async (tx) => {
        await tx.unsafe("alter table app.forms disable trigger user");
        await tx`
          update app.forms set deleted_at = now(), deleted_by = ${newId()}
          where id = (select form_id from app.form_submissions where id = ${submissionId})
        `;
        await tx.unsafe("alter table app.forms enable trigger user");
      });
      expect(await due()).toEqual(rows(scope));
    });

    it("does not name a community that holds only what the purges skip", async () => {
      // A contact with a sign-in.
      const signedIn = await community();
      const withSignIn = await adult(signedIn, HIDDEN_DUE);
      const userId = newId();
      await sql`
        insert into app.organisation_members (org_id, user_id, source, created_at)
        values (${signedIn.orgId}, ${userId}, 'mobile_app', now())
      `;
      await sql`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (${newId()}, ${signedIn.orgId}, ${signedIn.communityId}, ${userId}, ${withSignIn})
      `;
      // A contact with a live invitation.
      const invited = await community();
      const withInvitation = await adult(invited, HIDDEN_DUE);
      await sql`
        insert into app.invitations
          (org_id, community_id, id, person_id, invited_by, token_hash, status, expires_at,
           resend_count, last_sent_at, created_at)
        values (${invited.orgId}, ${invited.communityId}, ${newId()}, ${withInvitation}, ${newId()},
          ${BLOB}, 'pending', now() + interval '1 day', 0, now(), now())
      `;
      // A child's only guardian, and a family with a child.
      const family = await community();
      const home = await household(family, HIDDEN_DUE);
      await guardian(family, home, await adult(family, HIDDEN_DUE), await minor(family, home));
      expect(await due()).toEqual([]);
    });

    it("names a contact whose invitation has expired, and one who is not the only guardian", async () => {
      const expired = await community();
      const person = await adult(expired, HIDDEN_DUE);
      await sql`
        insert into app.invitations
          (org_id, community_id, id, person_id, invited_by, token_hash, status, expires_at,
           resend_count, last_sent_at, created_at)
        values (${expired.orgId}, ${expired.communityId}, ${newId()}, ${person}, ${newId()},
          ${BLOB}, 'pending', now() - interval '1 hour', 0, now(), now())
      `;
      const two = await community();
      const home = await household(two);
      const child = await minor(two, home);
      await guardian(two, home, await adult(two, HIDDEN_DUE), child);
      await guardian(two, home, await adult(two), child);
      expect(await due()).toEqual(rows(expired, two));
    });

    it("gives each community once, in pages without a gap or a repeat", async () => {
      const scopes: Scope[] = [];
      for (let i = 0; i < 5; i += 1) {
        const scope = await community();
        await file(scope, "discarded");
        await file(scope, "discarded");
        await adult(scope, HIDDEN_DUE);
        scopes.push(scope);
      }
      const seen: unknown[] = [];
      let after: string | null = null;
      for (;;) {
        const page = await due(2, after);
        seen.push(...page);
        const last = page.at(-1);
        if (page.length < 2 || last === undefined) break;
        after = last.community_id as string;
      }
      expect(seen).toEqual(rows(...scopes));
    });
  });

  describe("app.purge_closed_support_requests", () => {
    it("deletes requests closed for 24 months with their messages, and returns their ids", async () => {
      const scope = await community();
      const old = await supportRequest(scope, "closed", YEARS_DUE);
      const young = await supportRequest(scope, "closed", YEARS_NOT_YET);
      const open = await supportRequest(scope, "open", "now() - interval '5 years'");
      const answered = await supportRequest(scope, "answered", "now() - interval '5 years'");
      expect(await purgeSupport(scope)).toEqual([old]);
      expect(await requestsLeft(scope)).toEqual([young, open, answered].sort());
      expect(await messagesLeft(scope)).toBe(6);
    });

    it("leaves another community's rows, also where row level security does not apply", async () => {
      const scope = await community();
      // The same organisation, so only the community condition keeps the two apart.
      const other = await community(scope.orgId);
      await supportRequest(scope, "closed", YEARS_DUE);
      const theirs = await supportRequest(other, "closed", YEARS_DUE);
      // Owned by the superuser, the function runs past RLS: its own conditions are all that hold it.
      await sql.unsafe("alter function app.purge_closed_support_requests(integer) owner to hub");
      try {
        expect(await purgeSupport(scope)).toHaveLength(1);
      } finally {
        await sql.unsafe(
          "alter function app.purge_closed_support_requests(integer) owner to migrator",
        );
      }
      expect(await requestsLeft(other)).toEqual([theirs]);
      expect(await messagesLeft(other)).toBe(2);
    });

    it("takes at most the limit, the longest closed first", async () => {
      const scope = await community();
      const newer = await supportRequest(scope, "closed", YEARS_DUE);
      const older = await supportRequest(scope, "closed", "now() - interval '3 years'");
      expect(await purgeSupport(scope, 1)).toEqual([older]);
      expect(await requestsLeft(scope)).toEqual([newer]);
    });

    it("skips a request another transaction holds", async () => {
      const scope = await community();
      const held = await supportRequest(scope, "closed", "now() - interval '3 years'");
      const free = await supportRequest(scope, "closed", YEARS_DUE);
      const other = createPlaintextDirectSql(database.url);
      try {
        await other.begin(async (tx) => {
          await tx`select id from app.support_requests where id = ${held} for update`;
          expect(await purgeSupport(scope)).toEqual([free]);
        });
      } finally {
        await other.end({ timeout: 1 });
      }
      expect(await requestsLeft(scope)).toEqual([held]);
    });

    it("refuses a missing scope and a limit outside 1 to 50", async () => {
      const scope = await community();
      for (const missing of [null, "app.org_id", "app.community_id"]) {
        const failure = await failureOf(() =>
          asRole(sql, "app", null, async (tx) => {
            if (missing !== null) await tx`select set_config(${missing}, ${scope.orgId}, true)`;
            await tx`select app.purge_closed_support_requests(10)`;
          }),
        );
        expect(failure.message).toContain("tenant scope required");
      }
      for (const limit of ["0", "51", "null"]) {
        const failure = await failureOf(() =>
          asRole(sql, "app", scope, (tx) =>
            tx.unsafe(`select app.purge_closed_support_requests(${limit})`),
          ),
        );
        expect(failure.message, limit).toContain("limit must be between");
      }
    });

    it("leaves app with no DELETE of its own on the two tables", async () => {
      const scope = await community();
      await supportRequest(scope, "closed", YEARS_DUE);
      for (const table of ["support_requests", "support_request_messages"]) {
        const failure = await failureOf(() =>
          asRole(sql, "app", scope, (tx) => tx.unsafe(`delete from app.${table}`)),
        );
        expect(failure.code, table).toBe("42501");
      }
    });
  });

  it("lets migrator read across communities in the scan scope only", async () => {
    const scope = await community();
    const other = await community();
    await adult(scope);
    await adult(other);
    const seen = async (orgId: string, communityId: string) =>
      (await sql.begin(async (tx) => {
        await tx.unsafe("set local role migrator");
        await tx`select set_config('app.org_id', ${orgId}, true), set_config('app.community_id', ${communityId}, true)`;
        const found = await tx<{ id: string }[]>`
          select community_id::text as id from app.persons
          where community_id in (${scope.communityId}, ${other.communityId})
        `;
        return found.map((r) => r.id).sort();
      })) as string[];
    expect(await seen(scope.orgId, scope.communityId)).toEqual([scope.communityId]);
    const nil = "00000000-0000-0000-0000-000000000000";
    expect(await seen(nil, nil)).toEqual([scope.communityId, other.communityId].sort());
  });

  it("lets the identity role delete an email change, and changes nothing else it may do", async () => {
    const privileges = await sql`
      select r.role, p.privilege,
        has_table_privilege(r.role, 'identity.email_changes', p.privilege) as held
      from (values ('identity'), ('app'), ('platform')) r(role),
        (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) p(privilege)
    `;
    const held = privileges
      .filter((row) => row.held)
      .map((row) => `${row.role as string} ${row.privilege as string}`)
      .sort();
    expect(held).toEqual(
      ["identity DELETE", "identity INSERT", "identity SELECT", "identity UPDATE"].sort(),
    );
    await asRole(sql, "identity", null, (tx) => tx`delete from identity.email_changes`);
  });
});
