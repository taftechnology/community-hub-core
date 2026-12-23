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

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

// Statements as the app role under one scope, in one transaction, as the service runs them. The
// migrator has FORCE RLS and no BYPASSRLS, so a migrator control would prove nothing.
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

describe("mobile home migration 0051", () => {
  let database: FreshDatabase;
  let sql: Sql;

  async function community(): Promise<Scope> {
    const orgId = newId();
    const communityId = newId();
    const t = communityId.replaceAll("-", "").slice(-12);
    await sql`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`mh-o-${t}`}, 'au', 'implicit')`;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`mh-c-${t}`}, 'au')`;
    return { orgId, communityId };
  }

  async function file(
    scope: Scope,
    purpose = "mobile_home_picture",
    contentType = "image/png",
  ): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.files
          (org_id, community_id, id, purpose, content_type, size_bytes, status, etag, object_key,
           created_by, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${purpose}, ${contentType}, 10,
          'pending', null, ${`k/${id}`}, ${newId()}, now(), now())
      `;
    });
    return id;
  }

  type Home = Partial<{
    style: string;
    title: string | null;
    description: string | null;
    tiles: unknown;
    navigation: unknown;
    version: number;
    logoFileId: string | null;
    logoKey: string | null;
    pictureFileId: string | null;
    pictureKey: string | null;
  }>;

  async function insertHome(scope: Scope, over: Home = {}, as: Scope = scope): Promise<void> {
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.mobile_home
          (org_id, community_id, logo_file_id, logo_public_key, welcome_style, welcome_title,
           welcome_description, welcome_picture_file_id, welcome_picture_public_key, tiles,
           navigation, version, updated_at, updated_by_user_id)
        values (${scope.orgId}, ${scope.communityId}, ${over.logoFileId ?? null},
          ${over.logoKey ?? null}, ${over.style ?? "text"}, ${over.title ?? null},
          ${over.description ?? null}, ${over.pictureFileId ?? null}, ${over.pictureKey ?? null},
          ${JSON.stringify(over.tiles ?? [])}::jsonb, ${JSON.stringify(over.navigation ?? [])}::jsonb,
          ${over.version ?? 1}, now(), ${newId()})
      `;
    });
  }

  type Post = Partial<{
    title: string;
    text: string;
    pictureFileId: string | null;
    pictureKey: string | null;
  }>;

  async function insertPost(scope: Scope, over: Post = {}, as: Scope = scope): Promise<string> {
    const id = newId();
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.mobile_home_posts
          (id, org_id, community_id, title, text, picture_file_id, picture_public_key, created_at,
           updated_at, created_by_user_id)
        values (${id}, ${scope.orgId}, ${scope.communityId}, ${over.title ?? "A synthetic post"},
          ${over.text ?? "Synthetic text."}, ${over.pictureFileId ?? null},
          ${over.pictureKey ?? null}, now(), now(), ${newId()})
      `;
    });
    return id;
  }

  beforeAll(async () => {
    database = await freshDatabase(loadRuntime().directUrl);
    sql = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
  }, 60_000);

  afterAll(async () => {
    await sql.end({ timeout: 1 });
    await database.drop();
  });

  it("has org_id, community_id, RLS and FORCE RLS on both tables", async () => {
    const rows = await sql<{ relname: string; rls: boolean; forced: boolean }[]>`
      select c.relname, c.relrowsecurity as rls, c.relforcerowsecurity as forced
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app' and c.relname in ('mobile_home', 'mobile_home_posts')
      order by c.relname
    `;
    expect(rows).toEqual([
      { relname: "mobile_home", rls: true, forced: true },
      { relname: "mobile_home_posts", rls: true, forced: true },
    ]);
    const columns = await sql<{ table_name: string; column_name: string }[]>`
      select table_name, column_name from information_schema.columns
      where table_schema = 'app' and table_name in ('mobile_home', 'mobile_home_posts')
        and column_name in ('org_id', 'community_id')
    `;
    expect(columns).toHaveLength(4);
  });

  it("has the standard community policy on each table and the app role's grants", async () => {
    for (const table of ["mobile_home", "mobile_home_posts"]) {
      const policies = await sql<{ policyname: string; cmd: string; qual: string }[]>`
        select policyname, cmd, qual from pg_policies
        where schemaname = 'app' and tablename = ${table}
      `;
      expect(policies, table).toHaveLength(1);
      expect(policies[0]?.policyname).toBe("community_isolation");
      expect(policies[0]?.cmd).toBe("ALL");
      expect(policies[0]?.qual).toContain("app.org_id");
      expect(policies[0]?.qual).toContain("app.community_id");
      const grants = await sql<{ ok: boolean }[]>`
        select has_table_privilege('app', ${`app.${table}`}, 'select, insert, update, delete') as ok
      `;
      expect(grants[0]?.ok, table).toBe(true);
    }
  });

  it("keeps another organisation and another community from reading or writing a row", async () => {
    const first = await community();
    const other = await community();
    const sibling = { orgId: first.orgId, communityId: newId() };
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${sibling.communityId}, ${first.orgId}, ${`mh-x-${sibling.communityId.slice(-12)}`}, 'au')`;
    await insertHome(first, { title: "Ours" });
    const postId = await insertPost(first);

    for (const scope of [other, sibling]) {
      await asApp(sql, scope, async (tx) => {
        expect(await tx`select 1 from app.mobile_home`).toHaveLength(0);
        expect(await tx`select 1 from app.mobile_home_posts`).toHaveLength(0);
        expect(
          await tx`update app.mobile_home set welcome_title = 'Taken' where community_id = ${first.communityId} returning 1`,
        ).toHaveLength(0);
        expect(
          await tx`delete from app.mobile_home_posts where id = ${postId} returning 1`,
        ).toHaveLength(0);
      });
      expect((await failureOf(() => insertHome(first, {}, scope))).code).toBe("42501");
      expect((await failureOf(() => insertPost(first, {}, scope))).code).toBe("42501");
    }
    await asApp(sql, first, async (tx) => {
      expect(await tx`select 1 from app.mobile_home`).toHaveLength(1);
      expect(await tx`select 1 from app.mobile_home_posts`).toHaveLength(1);
    });
  });

  it("allows one row per community", async () => {
    const scope = await community();
    await insertHome(scope);
    expect((await failureOf(() => insertHome(scope))).code).toBe("23505");
  });

  it.each([
    ["an unknown welcome style", { style: "video" }, "mobile_home_welcome_style"],
    [
      "a welcome title of 81 characters",
      { title: "x".repeat(81) },
      "mobile_home_welcome_title_len",
    ],
    [
      "a welcome description of 301 characters",
      { description: "x".repeat(301) },
      "mobile_home_welcome_description_len",
    ],
    ["tiles that are an object", { tiles: { a: 1 } }, "mobile_home_tiles_array"],
    ["41 tiles", { tiles: Array.from({ length: 41 }, () => ({})) }, "mobile_home_tiles_array"],
    ["navigation that is a string", { navigation: "home" }, "mobile_home_navigation_array"],
    [
      "7 navigation items",
      { navigation: Array.from({ length: 7 }, () => ({})) },
      "mobile_home_navigation_array",
    ],
    ["a version of 0", { version: 0 }, "mobile_home_version"],
  ] satisfies [string, Home, string][])("refuses %s", async (_label, over, constraint) => {
    const scope = await community();
    const failure = await failureOf(() => insertHome(scope, over));
    expect(failure.code).toBe("23514");
    expect(failure.constraint_name).toBe(constraint);
  });

  it("accepts the edges of each rule", async () => {
    const scope = await community();
    await insertHome(scope, {
      style: "picture",
      title: "x".repeat(80),
      description: "x".repeat(300),
      tiles: Array.from({ length: 40 }, () => ({})),
      navigation: Array.from({ length: 6 }, () => ({})),
    });
  });

  it("refuses a public key without a file id, on the row and on a post", async () => {
    const scope = await community();
    const logo = await failureOf(() => insertHome(scope, { logoKey: "public/a.png" }));
    expect(logo.constraint_name).toBe("mobile_home_logo_pair");
    const banner = await failureOf(() => insertHome(scope, { pictureKey: "public/b.png" }));
    expect(banner.constraint_name).toBe("mobile_home_welcome_picture_pair");
    const post = await failureOf(() => insertPost(scope, { pictureKey: "public/c.png" }));
    expect(post.constraint_name).toBe("mobile_home_posts_picture_pair");
  });

  it("refuses a file of another community through the composite foreign keys", async () => {
    const scope = await community();
    const other = await community();
    const foreign = await file(other);
    expect(
      (await failureOf(() => insertHome(scope, { logoFileId: foreign, logoKey: "public/a.png" })))
        .constraint_name,
    ).toBe("mobile_home_logo_file_fk");
    expect(
      (await failureOf(() => insertHome(scope, { pictureFileId: foreign }))).constraint_name,
    ).toBe("mobile_home_welcome_picture_file_fk");
    expect(
      (await failureOf(() => insertPost(scope, { pictureFileId: foreign }))).constraint_name,
    ).toBe("mobile_home_posts_picture_file_fk");

    const own = await file(scope);
    await insertHome(scope, { logoFileId: own, logoKey: "public/own.png" });
    await insertPost(scope, { pictureFileId: own, pictureKey: "public/own.png" });
  });

  it("restricts deleting a file a row still uses", async () => {
    const scope = await community();
    const own = await file(scope);
    await insertPost(scope, { pictureFileId: own });
    expect(
      (
        await failureOf(() =>
          asApp(sql, scope, async (tx) => {
            await tx`delete from app.files where id = ${own}`;
          }),
        )
      ).code,
    ).toBe("23503");
  });

  it.each([
    ["an empty post title", { title: "" }, "mobile_home_posts_title_len"],
    ["a post title of 121 characters", { title: "x".repeat(121) }, "mobile_home_posts_title_len"],
    ["empty post text", { text: "" }, "mobile_home_posts_text_len"],
    ["post text of 5001 characters", { text: "x".repeat(5001) }, "mobile_home_posts_text_len"],
  ] satisfies [string, Post, string][])("refuses %s", async (_label, over, constraint) => {
    const scope = await community();
    expect((await failureOf(() => insertPost(scope, over))).constraint_name).toBe(constraint);
  });

  it("accepts the edges of the post rules", async () => {
    const scope = await community();
    await insertPost(scope, { title: "x", text: "y" });
    await insertPost(scope, { title: "x".repeat(120), text: "y".repeat(5000) });
  });

  it("pairs mobile_home_picture with the three image types and no other", async () => {
    const scope = await community();
    await file(scope, "mobile_home_picture", "image/png");
    await file(scope, "mobile_home_picture", "image/jpeg");
    await file(scope, "mobile_home_picture", "image/webp");
    await file(scope, "community_logo", "image/png");
    await file(scope, "bulletin_pdf", "application/pdf");
    const pdf = await failureOf(() => file(scope, "mobile_home_picture", "application/pdf"));
    expect(pdf.constraint_name).toBe("files_purpose_content_type");
    const gif = await failureOf(() => file(scope, "mobile_home_picture", "image/gif"));
    expect(gif.constraint_name).toBe("files_purpose_content_type");
    const svg = await failureOf(() => file(scope, "mobile_home_picture", "image/svg+xml"));
    expect(svg.constraint_name).toBe("files_content_type");
    const bulletin = await failureOf(() => file(scope, "bulletin_pdf", "image/png"));
    expect(bulletin.constraint_name).toBe("files_purpose_content_type");
    const unknown = await failureOf(() => file(scope, "mobile_home_banner", "image/png"));
    expect(unknown.constraint_name).toBe("files_purpose");
  });

  it("is expand only and ends with a recovery note", () => {
    const text = readFileSync(path.join(DRIZZLE, "0051_mobile_home.sql"), "utf8");
    expect(text).not.toMatch(/DROP TABLE|DROP COLUMN/);
    expect(text.trimEnd().split("\n").at(-1)).toMatch(/^-- Recovery note: expand only\./);
  });
});
