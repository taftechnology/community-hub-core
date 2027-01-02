import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { withAppTransaction } from "../src/app-transaction.js";
import { pastRestoring, stillRestorable } from "../src/deleted-items.js";
import { withDeletedItemsTransaction } from "../src/deleted-transaction.js";
import { newId } from "../src/ids.js";
import { applyMigrations } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Sql = ReturnType<typeof createPlaintextDirectSql>;
type Scope = { orgId: string; communityId: string };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");
const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");
const NIL = "00000000-0000-0000-0000-000000000000";

function loadRuntime(): { directUrl: string; passwords: { app: string } } {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as {
    directUrl: string;
    passwords: { app: string };
  };
}

async function codeOf(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
  } catch (error) {
    return (error as { code?: string }).code ?? "no code";
  }
  return "not refused";
}

const ITEMS = ["notices", "bulletins", "events", "records", "volunteers", "forms"] as const;
type Item = (typeof ITEMS)[number];

/** Each table that belongs to one of the six, with its item and a column `app` may update. */
const PARTS = {
  event_rsvps: { item: "events", update: "status" },
  event_pictures: { item: "events", update: "alt" },
  record_documents: { item: "records", update: null },
  volunteer_checks: { item: "volunteers", update: "reminder_attempts" },
  volunteer_documents: { item: "volunteers", update: null },
  form_versions: { item: "forms", update: "settings" },
  form_submissions: { item: "forms", update: "person_id" },
  form_submission_keys: { item: "forms", update: "wrapped" },
  form_submission_files: { item: "forms", update: "expires_at" },
  form_recipients: { item: "forms", update: "created_at" },
} as const satisfies Record<string, { item: Item; update: string | null }>;
type Part = keyof typeof PARTS;

const UPDATE_OF: Record<Item, string> = {
  notices: "title",
  bulletins: "title",
  events: "title",
  records: "title",
  volunteers: "version",
  forms: "title",
};

const TABLES: readonly (Item | Part)[] = [...ITEMS, ...(Object.keys(PARTS) as Part[])];
const itemOf = (table: Item | Part): Item =>
  table in PARTS ? PARTS[table as Part].item : (table as Item);
const updateOf = (table: Item | Part): string | null =>
  table in PARTS ? PARTS[table as Part].update : UPDATE_OF[table as Item];

describe("deleted lists migration 0083", () => {
  let database: FreshDatabase;
  /** The superuser: it seeds rows and reads what is really stored. */
  let owner: Sql;
  /** The real `app` login, on one connection. */
  let app: Sql;

  async function community(orgId = newId()): Promise<Scope> {
    const scope = { orgId, communityId: newId() };
    const t = scope.communityId.replaceAll("-", "").slice(-12);
    await owner`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`dl-o-${orgId.slice(-12)}`}, 'au', 'implicit') on conflict (id) do nothing`;
    await owner`insert into platform.communities (id, organisation_id, slug, region) values (${scope.communityId}, ${orgId}, ${`dl-c-${t}`}, 'au')`;
    return scope;
  }

  async function adult(scope: Scope): Promise<string> {
    const id = newId();
    await owner`
      insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
      values (${id}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', 'Synthetic', 'Adult')
    `;
    return id;
  }

  async function file(scope: Scope, purpose: string, contentType: string): Promise<string> {
    const id = newId();
    await owner`
      insert into app.files
        (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${id}, ${purpose}, ${contentType}, 10, 'ready',
        ${`synthetic/${id}`}, ${newId()}, now(), now())
    `;
    return id;
  }

  type Seeded = Record<Item | Part, string>;

  /** One live row of every table, each part belonging to the item of the same seeding. */
  async function seed(scope: Scope): Promise<Seeded> {
    const ids = Object.fromEntries(TABLES.map((t) => [t, newId()])) as Seeded;
    const { orgId: o, communityId: c } = scope;
    await owner`
      insert into app.notices (org_id, community_id, id, title, body_html, category, priority, publish_date,
        is_active, approval_status, author_user_id, created_at, updated_at)
      values (${o}, ${c}, ${ids.notices}, 'Synthetic', '<p>x</p>', 'general', 'low', current_date, true,
        'pending', ${newId()}, now(), now())
    `;
    await owner`
      insert into app.bulletins (org_id, community_id, id, title, kind, body_html, status, publish_date,
        author_user_id, created_at, updated_at)
      values (${o}, ${c}, ${ids.bulletins}, 'Synthetic', 'text', '<p>x</p>', 'draft', current_date,
        ${newId()}, now(), now())
    `;
    await owner`
      insert into app.events (org_id, community_id, id, title, status, author_user_id, created_at, updated_at)
      values (${o}, ${c}, ${ids.events}, 'Synthetic', 'draft', ${newId()}, now(), now())
    `;
    await owner`
      insert into app.records (org_id, community_id, id, version, title, due_date, notify_before_days,
        auto_renewal, created_by, created_at, updated_at)
      values (${o}, ${c}, ${ids.records}, 1, 'Synthetic', current_date, 7, false, ${newId()}, now(), now())
    `;
    await volunteer(scope, ids.volunteers, await adult(scope));
    await form(scope, ids.forms, `f-${ids.forms.slice(-12)}`);
    for (const part of Object.keys(PARTS) as Part[]) {
      await insertPart(owner, scope, part, ids, ids[part]);
    }
    return ids;
  }

  async function volunteer(scope: Scope, id: string, personId: string, sql: Sql = owner) {
    await sql`
      insert into app.volunteers (org_id, community_id, id, version, person_id, role_title, ministry_areas,
        works_with_children, status, created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${id}, 1, ${personId}, ${BLOB}, array['other'], false,
        'pending_review', ${newId()}, now(), now())
    `;
  }

  async function form(scope: Scope, id: string, slug: string, sql: Sql = owner) {
    await sql`
      insert into app.forms (org_id, community_id, id, slug, title, status, created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${id}, ${slug}, 'Synthetic', 'active', ${newId()},
        now(), now())
    `;
  }

  /** One row of a part, belonging to the items and parts named in `parents`. */
  async function insertPart(
    sql: Sql,
    scope: Scope,
    part: Part,
    parents: Seeded,
    id: string = newId(),
  ): Promise<void> {
    const { orgId: o, communityId: c } = scope;
    const columns: Record<Part, () => Promise<Record<string, unknown>>> = {
      event_rsvps: async () => ({
        event_id: parents.events,
        person_id: await adult(scope),
        status: "attending",
        source: "public",
        created_at: new Date(),
      }),
      event_pictures: async () => ({
        event_id: parents.events,
        role: "gallery",
        position: 1,
        file_id: await file(scope, "event_picture", "image/jpeg"),
        created_at: new Date(),
      }),
      record_documents: async () => ({
        record_id: parents.records,
        file_id: await file(scope, "record_document", "application/pdf"),
        name: BLOB,
        created_by: newId(),
        created_at: new Date(),
      }),
      volunteer_checks: async () => ({
        volunteer_id: parents.volunteers,
        kind: "police",
        checked_person: BLOB,
        result: "cleared",
        checked_on: "2026-01-01",
        recorded_by: newId(),
        created_at: new Date(),
      }),
      volunteer_documents: async () => ({
        volunteer_id: parents.volunteers,
        file_id: await file(scope, "volunteer_document", "application/pdf"),
        name: BLOB,
        created_by: newId(),
        created_at: new Date(),
      }),
      form_versions: async () => ({
        form_id: parents.forms,
        number: Math.floor(Math.random() * 1e6) + 2,
        state: "retired",
        definition: {},
        settings: {},
        created_at: new Date(),
      }),
      form_submissions: async () => ({
        form_id: parents.forms,
        version_id: parents.form_versions,
        reference: id.slice(-12),
        token: newId(),
        is_minor: false,
        submitted_at: new Date(),
        answers: BLOB,
      }),
      form_submission_keys: async () => {
        // A submission of its own: one submission has one key.
        const submission = newId();
        await insertPart(owner, scope, "form_submissions", parents, submission);
        return {
          submission_id: submission,
          wrapped: BLOB,
          key_version: "1",
          parent_key_id: newId(),
        };
      },
      form_submission_files: async () => ({
        form_id: parents.forms,
        version_id: parents.form_versions,
        field_key: newId(),
        file_id: await file(scope, "form_attachment", "application/pdf"),
        created_at: new Date(),
        expires_at: new Date(Date.now() + 3_600_000),
      }),
      form_recipients: async () => ({
        form_id: parents.forms,
        user_id: newId(),
        created_at: new Date(),
      }),
    };
    const row = { org_id: o, community_id: c, id, ...(await columns[part]()) };
    await sql`insert into ${sql(`app.${part}`)} ${sql(row as Record<string, string>)}`;
  }

  /** Deletes an item as the service will: as `app`, through the helper. */
  async function hide(scope: Scope, item: Item, id: string): Promise<void> {
    await withDeletedItemsTransaction(app, scope, async (tx) => {
      const done = await tx`
        update ${tx(`app.${item}`)} set deleted_at = now(), deleted_by = ${newId()} where id = ${id}
      `;
      expect(done.count).toBe(1);
    });
  }

  const idsSeen = async (scope: Scope, table: string, deleted = false): Promise<string[]> => {
    const run = deleted ? withDeletedItemsTransaction : withAppTransaction;
    return run(app, scope, async (tx) =>
      (await tx<{ id: string }[]>`select id::text as id from ${tx(`app.${table}`)}`).map(
        (r) => r.id,
      ),
    );
  };

  const stored = async (table: string, id: string) => {
    const [row] = await owner`select * from ${owner(`app.${table}`)} where id = ${id}`;
    return row;
  };

  beforeAll(async () => {
    const runtime = loadRuntime();
    database = await freshDatabase(runtime.directUrl);
    // Applying migrations changes how its connection writes dates, so it gets one of its own.
    const migrate = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql: migrate, folder: DRIZZLE, table: "__drizzle_migrations" });
    await migrate.end({ timeout: 1 });
    owner = createPlaintextDirectSql(database.url);
    const url = new URL(database.url);
    url.username = "app";
    url.password = runtime.passwords.app;
    app = createPlaintextDirectSql(url.toString());
  }, 60_000);

  afterAll(async () => {
    await app.end({ timeout: 1 });
    await owner.end({ timeout: 1 });
    await database.drop();
  });

  it("puts one restrictive rule for app on every command of the sixteen tables", async () => {
    const found = await owner<
      { table: string; permissive: string; roles: string[]; cmd: string; same: boolean }[]
    >`
      select tablename as table, permissive, roles::text[] as roles, cmd, qual = with_check as same
      from pg_policies
      where schemaname = 'app' and policyname = 'hide_deleted'
    `;
    expect([...found].sort((a, b) => a.table.localeCompare(b.table))).toEqual(
      [...TABLES]
        .sort((a, b) => a.localeCompare(b))
        .map((table) => ({
          table,
          permissive: "RESTRICTIVE",
          roles: ["app"],
          cmd: "ALL",
          same: true,
        })),
    );
  });

  describe.each(TABLES)("%s of a deleted item", (table) => {
    let scope: Scope;
    let gone: Seeded;
    let live: Seeded;

    beforeAll(async () => {
      scope = await community();
      gone = await seed(scope);
      live = await seed(scope);
      await hide(scope, itemOf(table), gone[itemOf(table)]);
    });

    it("is hidden, and shown to a transaction that asks", async () => {
      const seen = await idsSeen(scope, table);
      expect(seen).not.toContain(gone[table]);
      expect(seen).toContain(live[table]);
      expect(await idsSeen(scope, table, true)).toEqual(
        expect.arrayContaining([gone[table], live[table]]),
      );
    });

    it("is not changed or deleted without asking", async () => {
      const before = await stored(table, gone[table]);
      const column = updateOf(table);
      await withAppTransaction(app, scope, async (tx) => {
        if (column !== null) {
          const named = await tx`
            update ${tx(`app.${table}`)} set ${tx(column)} = ${tx(column)} where id = ${gone[table]}
          `;
          expect(named.count).toBe(0);
        }
        const removed = await tx`delete from ${tx(`app.${table}`)} where id = ${gone[table]}`;
        expect(removed.count).toBe(0);
      });
      expect(await stored(table, gone[table])).toEqual(before);
    });
  });

  // A statement that reads no column is checked against the rules for writing alone.
  it.each(ITEMS)("leaves a deleted one of %s to a delete and an update of all", async (item) => {
    const scope = await community();
    const gone = await seed(scope);
    await hide(scope, item, gone[item]);
    const before = await stored(item, gone[item]);
    const rollback = new Error("rollback");
    await withAppTransaction(app, scope, async (tx) => {
      const column = item === "volunteers" ? "version" : "title";
      const value = item === "volunteers" ? 7 : "Changed";
      const changed = await tx`update ${tx(`app.${item}`)} set ${tx(column)} = ${value}`;
      expect(changed.count).toBe(0);
      throw rollback;
    }).catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
    expect(await stored(item, gone[item])).toEqual(before);
  });

  it("deletes none of the deleted notices with a delete of all", async () => {
    const scope = await community();
    const gone = await seed(scope);
    await hide(scope, "notices", gone.notices);
    await withAppTransaction(app, scope, (tx) => tx`delete from app.notices`);
    expect(await stored("notices", gone.notices)).toBeDefined();
  });

  it.each(Object.keys(PARTS) as Part[])(
    "refuses a new row of %s of a deleted item",
    async (part) => {
      const scope = await community();
      const gone = await seed(scope);
      await hide(scope, PARTS[part].item, gone[PARTS[part].item]);
      await withDeletedItemsTransaction(app, scope, (tx) => insertPart(tx, scope, part, gone));
      expect(
        await codeOf(() =>
          withAppTransaction(app, scope, (tx) => insertPart(tx, scope, part, gone)),
        ),
      ).toBe("42501");
    },
  );

  it.each(ITEMS)("deletes one of %s only through the helper", async (item) => {
    const scope = await community();
    const ids = await seed(scope);
    const by = newId();
    expect(
      await codeOf(() =>
        withAppTransaction(
          app,
          scope,
          (tx) =>
            tx`update ${tx(`app.${item}`)} set deleted_at = now(), deleted_by = ${by} where id = ${ids[item]}`,
        ),
      ),
    ).toBe("42501");
    expect((await stored(item, ids[item]))?.deleted_at).toBeNull();

    await hide(scope, item, ids[item]);
    expect((await stored(item, ids[item]))?.deleted_at).toBeInstanceOf(Date);

    await withDeletedItemsTransaction(app, scope, async (tx) => {
      const restored = await tx`
        update ${tx(`app.${item}`)} set deleted_at = null, deleted_by = null where id = ${ids[item]}
      `;
      expect(restored.count).toBe(1);
    });
    expect(await idsSeen(scope, item)).toEqual([ids[item]]);
  });

  it.each(ITEMS)("takes only the present moment on %s, with who, and clears both", async (item) => {
    const scope = await community();
    const ids = await seed(scope);
    const by = newId();
    const refused = (set: string) =>
      codeOf(() =>
        withDeletedItemsTransaction(app, scope, (tx) =>
          tx.unsafe(`update app.${item} set ${set} where id = '${ids[item]}'`),
        ),
      );
    expect(await refused(`deleted_at = now() - interval '1 second', deleted_by = '${by}'`)).toBe(
      "P0001",
    );
    expect(await refused("deleted_at = now()")).toBe("P0001");
    expect(await refused(`deleted_by = '${by}'`)).toBe("P0001");
    await hide(scope, item, ids[item]);
    expect(await refused("deleted_at = now()")).toBe("P0001");
    expect(await refused(`deleted_by = '${newId()}'`)).toBe("P0001");
    expect(await refused("deleted_at = null")).toBe("P0001");
    // The pair check holds even where no trigger does.
    await owner.unsafe(`alter table app.${item} disable trigger user`);
    try {
      expect(
        await codeOf(() =>
          owner.unsafe(`update app.${item} set deleted_by = null where id = '${ids[item]}'`),
        ),
      ).toBe("23514");
    } finally {
      await owner.unsafe(`alter table app.${item} enable trigger user`);
    }
  });

  it("has every deleted row restorable or due at every instant, never both or neither", async () => {
    const scope = await community();
    const ids = await seed(scope);
    // What deleted_at is set to, relative to the transaction's own now().
    const sides: [string, [boolean, boolean]][] = [
      ["now() - interval '720 hours' + interval '1 microsecond'", [true, false]],
      ["now() - interval '720 hours'", [false, true]],
      ["now() - interval '720 hours' - interval '1 microsecond'", [false, true]],
    ];
    await owner.begin(async (tx) => {
      await tx.unsafe("alter table app.records disable trigger user");
      for (const [ago, [restorable, due]] of sides) {
        await tx.unsafe(
          `update app.records set deleted_at = ${ago}, deleted_by = '${newId()}' where id = '${ids.records}'`,
        );
        const [row] = await tx<{ restorable: boolean; due: boolean }[]>`
          select (${stillRestorable(tx as never)}) as restorable, (${pastRestoring(tx as never)}) as due
          from app.records where id = ${ids.records}
        `;
        expect([row?.restorable, row?.due], ago).toEqual([restorable, due]);
      }
      // A live row is neither.
      await tx`update app.records set deleted_at = null, deleted_by = null where id = ${ids.records}`;
      const [live] = await tx<{ restorable: boolean; due: boolean }[]>`
        select (${stillRestorable(tx as never)}) as restorable, (${pastRestoring(tx as never)}) as due
        from app.records where id = ${ids.records}
      `;
      expect([live?.restorable, live?.due]).toEqual([false, false]);
      await tx.unsafe("alter table app.records enable trigger user");
    });
  });

  it("refuses an item inserted as deleted", async () => {
    const scope = await community();
    for (const item of ITEMS) {
      const ids = await seed(scope);
      const [row] = await owner`select * from ${owner(`app.${item}`)} where id = ${ids[item]}`;
      const copy = { ...row, id: newId(), deleted_at: new Date(), deleted_by: newId() } as Record<
        string,
        unknown
      >;
      delete copy.remind_on;
      if (copy.slug !== undefined) copy.slug = `copy-${newId().slice(-12)}`;
      if (copy.person_id !== undefined) copy.person_id = await adult(scope);
      expect(
        await codeOf(() =>
          withDeletedItemsTransaction(
            app,
            scope,
            (tx) => tx`insert into ${tx(`app.${item}`)} ${tx(copy as Record<string, string>)}`,
          ),
        ),
        item,
      ).toBe("P0001");
    }
  });

  it("shows a transaction that asks its own community only", async () => {
    const scope = await community();
    // The same organisation, so only the community condition keeps the two apart.
    const other = await community(scope.orgId);
    const mine = await seed(scope);
    const theirs = await seed(other);
    for (const item of ITEMS) {
      await hide(scope, item, mine[item]);
      await hide(other, item, theirs[item]);
    }
    for (const table of TABLES) {
      expect(await idsSeen(scope, table, true), table).not.toContain(theirs[table]);
      expect(await idsSeen(scope, table, true), table).toContain(mine[table]);
    }
  });

  it("keeps another community's live rows from a transaction that does not ask", async () => {
    const scope = await community();
    const theirs = await seed(await community(scope.orgId));
    for (const table of TABLES) {
      expect(await idsSeen(scope, table), table).not.toContain(theirs[table]);
    }
  });

  it("forgets that it asked in the next transaction on the same connection", async () => {
    const scope = await community();
    const ids = await seed(scope);
    await hide(scope, "notices", ids.notices);
    const pid = (tx: Sql) => tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
    const asked = await withDeletedItemsTransaction(app, scope, async (tx) => {
      expect(await tx`select current_setting('app.show_deleted') as v`).toEqual([{ v: "on" }]);
      return (await pid(tx))[0]?.pid;
    });
    await withAppTransaction(app, scope, async (tx) => {
      expect((await pid(tx))[0]?.pid).toBe(asked);
      expect(await tx`select current_setting('app.show_deleted') as v`).toEqual([{ v: "" }]);
      expect(await tx`select id from app.notices`).toEqual([]);
    });
  });

  it("lets the address of a deleted form and the contact of a deleted volunteer be used again", async () => {
    const scope = await community();
    const ids = await seed(scope);
    const slug = (await stored("forms", ids.forms))?.slug as string;
    const personId = (await stored("volunteers", ids.volunteers))?.person_id as string;
    const clash = (work: () => Promise<unknown>) =>
      work().then(
        () => "not refused",
        (error: { constraint_name?: string }) => error.constraint_name,
      );
    const again = () =>
      withAppTransaction(app, scope, async (tx) => {
        await form(scope, newId(), slug, tx);
        await volunteer(scope, newId(), personId, tx);
      });
    expect(await clash(() => form(scope, newId(), slug))).toBe("forms_slug_unique");
    expect(await clash(() => volunteer(scope, newId(), personId))).toBe("volunteers_person_unique");
    await hide(scope, "forms", ids.forms);
    await hide(scope, "volunteers", ids.volunteers);
    await again();
    // The old ones can't come back over the new ones.
    for (const [item, constraint] of [
      ["forms", "forms_slug_unique"],
      ["volunteers", "volunteers_person_unique"],
    ] as const) {
      expect(
        await clash(() =>
          withDeletedItemsTransaction(
            app,
            scope,
            (tx) =>
              tx`update ${tx(`app.${item}`)} set deleted_at = null, deleted_by = null where id = ${ids[item]}`,
          ),
        ),
      ).toBe(constraint);
    }
  });

  it("leaves deleted rows out of the three lists of communities with something due", async () => {
    const kinds = [
      {
        item: "bulletins" as const,
        fn: "due_bulletin_communities(500)",
        due: (id: string) =>
          owner`update app.bulletins set status = 'scheduled', publish_at = now() where id = ${id}`,
      },
      {
        item: "records" as const,
        fn: "due_record_communities(500, null)",
        due: () => Promise.resolve(),
      },
      {
        item: "volunteers" as const,
        fn: "due_volunteer_communities(500, null)",
        due: async (id: string) => {
          await owner`update app.volunteers set status = 'approved', works_with_children = true where id = ${id}`;
          await owner`
            update app.volunteer_checks
            set kind = 'working_with_children', state = 'NSW', expires_on = current_date
            where volunteer_id = ${id}
          `;
        },
      },
    ];
    for (const kind of kinds) {
      const scope = await community();
      const ids = await seed(scope);
      await kind.due(ids[kind.item]);
      const named = () =>
        app.begin(async (tx) => {
          const found = await tx.unsafe(`select community_id::text as c from app.${kind.fn}`);
          return found.map((r) => r.c as string);
        });
      expect(await named(), kind.item).toContain(scope.communityId);
      await hide(scope, kind.item, ids[kind.item]);
      expect(await named(), kind.item).not.toContain(scope.communityId);
    }
  });

  it("lets migrator read deleted notices, events and forms across communities in the scan scope only", async () => {
    const scope = await community();
    const other = await community();
    const mine = await seed(scope);
    const theirs = await seed(other);
    for (const item of ["notices", "events", "forms"] as const) {
      await hide(other, item, theirs[item]);
      const seen = (orgId: string, communityId: string) =>
        owner.begin(async (tx) => {
          await tx.unsafe("set local role migrator");
          await tx`select set_config('app.org_id', ${orgId}, true), set_config('app.community_id', ${communityId}, true)`;
          const found = await tx<{ id: string }[]>`
            select id::text as id from ${tx(`app.${item}`)} where id in (${mine[item]}, ${theirs[item]})
          `;
          return found.map((r) => r.id).sort();
        });
      expect(await seen(scope.orgId, scope.communityId), item).toEqual([mine[item]]);
      expect(await seen(NIL, NIL), item).toEqual([mine[item], theirs[item]].sort());
    }
  });

  it("erases a contact whose volunteer papers, RSVPs and enquiries belong to deleted items", async () => {
    const scope = await community();
    const checked = await seed(scope);
    const unchecked = await seed(scope);
    const personOf = async (id: string) => (await stored("volunteers", id))?.person_id as string;
    const checkedPerson = await personOf(checked.volunteers);
    const uncheckedPerson = await personOf(unchecked.volunteers);
    await owner`delete from app.volunteer_checks where volunteer_id = ${unchecked.volunteers}`;
    await owner`update app.event_rsvps set person_id = ${checkedPerson} where id = ${checked.event_rsvps}`;
    await owner`update app.form_submissions set person_id = ${checkedPerson} where id = ${checked.form_submissions}`;
    for (const item of ITEMS) {
      await hide(scope, item, checked[item]);
    }
    await hide(scope, "volunteers", unchecked.volunteers);
    await owner.unsafe("alter table app.persons disable trigger user");
    await owner`
      update app.persons set deleted_at = now() - interval '721 hours', deleted_by = ${newId()}
      where id in (${checkedPerson}, ${uncheckedPerson})
    `;
    await owner.unsafe("alter table app.persons enable trigger user");

    await withAppTransaction(app, scope, (tx) => tx`select app.purge_deleted_persons(50)`);

    const kept = await stored("volunteers", checked.volunteers);
    expect(kept).toMatchObject({ person_id: null, status: "archived" });
    expect(kept?.deleted_at).toBeInstanceOf(Date);
    expect(await stored("volunteers", unchecked.volunteers)).toBeUndefined();
    expect(await stored("event_rsvps", checked.event_rsvps)).toBeUndefined();
    expect(await stored("form_submissions", checked.form_submissions)).toBeUndefined();
  });
});
