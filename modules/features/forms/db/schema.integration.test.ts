import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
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

const TABLES = [
  "forms",
  "form_versions",
  "form_submissions",
  "form_submission_keys",
  "form_recipients",
  "public_site_origins",
  "public_rate_limits",
] as const;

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

async function makeScope(): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  const t = tail();
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`frm-o-${t}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`frm-c-${t}`}, 'au')`;
  return { orgId, communityId };
}

async function makeCommunity(orgId: string): Promise<Scope> {
  const communityId = newId();
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`frm-x-${tail()}`}, 'au')`;
  return { orgId, communityId };
}

const DEFINITION = JSON.stringify({ fields: [] });
const SETTINGS = JSON.stringify({ saveContacts: true });

async function insertForm(scope: Scope, slug = `form-${tail()}`): Promise<string> {
  const id = newId();
  await withAppTransaction(appSql, scope, async (tx) => {
    await tx`
      insert into app.forms (org_id, community_id, id, slug, title, status, created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${id}, ${slug}, 'Contact us', 'draft', ${newId()}, now(), now())
    `;
  });
  return id;
}

async function insertVersion(
  scope: Scope,
  formId: string,
  number: number,
  state: "draft" | "published" | "retired",
  sql: AppSql | Direct = appSql,
): Promise<string> {
  const id = newId();
  await withAppTransaction(sql, scope, async (tx) => {
    await tx`
      insert into app.form_versions (org_id, community_id, id, form_id, number, state, definition, settings, created_at)
      values (${scope.orgId}, ${scope.communityId}, ${id}, ${formId}, ${number}, ${state},
              ${DEFINITION}::jsonb, ${SETTINGS}::jsonb, now())
    `;
  });
  return id;
}

const SEALED = Buffer.alloc(40, 7);

async function insertSubmission(
  scope: Scope,
  formId: string,
  versionId: string,
  opts: {
    reference?: string;
    token?: string;
    minor?: boolean;
    personId?: string | null;
    sql?: Direct;
  } = {},
): Promise<string> {
  const id = newId();
  const minor = opts.minor === true;
  await withAppTransaction(opts.sql ?? appSql, scope, async (tx) => {
    await tx`
      insert into app.form_submissions
        (org_id, community_id, id, form_id, version_id, reference, token, is_minor, submitted_at,
         person_id, answers, child_answers)
      values
        (${scope.orgId}, ${scope.communityId}, ${id}, ${formId}, ${versionId},
         ${opts.reference ?? `20261215-${tail().slice(0, 6).toUpperCase()}`}, ${opts.token ?? newId()},
         ${minor}, now(), ${opts.personId ?? null}, ${minor ? null : SEALED}, ${minor ? SEALED : null})
    `;
  });
  return id;
}

async function insertAdult(scope: Scope): Promise<string> {
  const id = newId();
  await withAppTransaction(direct, scope, async (tx) => {
    await tx`
      insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
      values (${id}, ${scope.orgId}, ${scope.communityId}, 1, false, 'declared_adult', 'Sentinel', 'Alpha')
    `;
  });
  return id;
}

async function seedForm(scope: Scope): Promise<{ formId: string; versionId: string }> {
  const formId = await insertForm(scope);
  const versionId = await insertVersion(scope, formId, 1, "published");
  return { formId, versionId };
}

describe("forms tables", () => {
  it("has RLS and FORCE RLS on every forms table", async () => {
    const rows = await direct<
      { relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]
    >`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app' and c.relname in ${direct([...TABLES])}
      order by c.relname
    `;
    expect(rows.map((row) => row.relname).sort()).toEqual([...TABLES].sort());
    for (const row of rows) {
      expect(row, row.relname).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
    }
  });

  it("keeps another organisation and another community from reading or writing a form", async () => {
    const first = await makeScope();
    const other = await makeScope();
    const sibling = await makeCommunity(first.orgId);
    const { formId, versionId } = await seedForm(first);
    await insertSubmission(first, formId, versionId);

    for (const scope of [other, sibling]) {
      await withAppTransaction(appSql, scope, async (tx) => {
        for (const table of ["forms", "form_versions", "form_submissions"]) {
          expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(0);
        }
        const updated =
          await tx`update app.forms set title = 'Taken' where id = ${formId} returning id`;
        expect(updated).toHaveLength(0);
      });
      await expect(
        withAppTransaction(appSql, scope, async (tx) => {
          await tx`
            insert into app.forms (org_id, community_id, id, slug, title, status, created_by, created_at, updated_at)
            values (${first.orgId}, ${first.communityId}, ${newId()}, 'x', 'X', 'draft', ${newId()}, now(), now())
          `;
        }),
      ).rejects.toMatchObject({ code: "42501" });
    }
  });

  it("starts every named unique key with org_id: the same slug, reference and token in two organisations", async () => {
    // A unique index, not a constraint, keeps the address: it leaves deleted forms out.
    const keys = await direct<{ name: string; first: string }[]>`
      select i.relname as name, a.attname as first
      from pg_index x
      join pg_class i on i.oid = x.indexrelid
      join pg_attribute a on a.attrelid = x.indrelid and a.attnum = x.indkey[0]
      where x.indisunique and i.relname in (
        'forms_slug_unique', 'form_submissions_token_unique',
        'form_submissions_reference_unique', 'public_site_origins_origin_unique')
      order by i.relname
    `;
    expect(keys).toEqual([
      { name: "form_submissions_reference_unique", first: "org_id" },
      { name: "form_submissions_token_unique", first: "org_id" },
      { name: "forms_slug_unique", first: "org_id" },
      { name: "public_site_origins_origin_unique", first: "org_id" },
    ]);

    const one = await makeScope();
    const two = await makeScope();
    const token = newId();
    const reference = `20261215-${tail().slice(0, 6).toUpperCase()}`;
    for (const scope of [one, two]) {
      const formId = await insertForm(scope, "contact");
      const versionId = await insertVersion(scope, formId, 1, "published");
      await insertSubmission(scope, formId, versionId, { reference, token });
      await withAppTransaction(appSql, scope, async (tx) => {
        await tx`
          insert into app.public_site_origins (org_id, community_id, id, origin, created_at)
          values (${scope.orgId}, ${scope.communityId}, ${newId()}, 'https://parish.example.org', now())
        `;
      });
    }
  });

  it("refuses a duplicate slug, reference, token and origin inside one community", async () => {
    const scope = await makeScope();
    const formId = await insertForm(scope, "contact");
    const versionId = await insertVersion(scope, formId, 1, "published");
    await expect(insertForm(scope, "contact")).rejects.toMatchObject({
      code: "23505",
      constraint_name: "forms_slug_unique",
    });
    const token = newId();
    const reference = "20261215-ABCDEF";
    await insertSubmission(scope, formId, versionId, { reference, token });
    await expect(
      insertSubmission(scope, formId, versionId, { reference: "20261215-GHJKLM", token }),
    ).rejects.toMatchObject({ code: "23505", constraint_name: "form_submissions_token_unique" });
    await expect(insertSubmission(scope, formId, versionId, { reference })).rejects.toMatchObject({
      code: "23505",
      constraint_name: "form_submissions_reference_unique",
    });
    const insertOrigin = () =>
      withAppTransaction(appSql, scope, async (tx) => {
        await tx`
          insert into app.public_site_origins (org_id, community_id, id, origin, created_at)
          values (${scope.orgId}, ${scope.communityId}, ${newId()}, 'https://parish.example.org', now())
        `;
      });
    await insertOrigin();
    await expect(insertOrigin()).rejects.toMatchObject({
      code: "23505",
      constraint_name: "public_site_origins_origin_unique",
    });
  });

  it("refuses a submission, version or recipient that names another community's form", async () => {
    const org = await makeScope();
    const sibling = await makeCommunity(org.orgId);
    const mine = await seedForm(org);
    const theirs = await seedForm(sibling);

    // Another community's form cannot be seen by the row rule for deleted items either, which
    // answers before the foreign key (0083). A version of another form is still the key's to refuse.
    await expect(insertSubmission(sibling, mine.formId, theirs.versionId)).rejects.toMatchObject({
      code: "42501",
    });
    await expect(insertSubmission(sibling, theirs.formId, mine.versionId)).rejects.toMatchObject({
      code: "23503",
      constraint_name: "form_submissions_version_fk",
    });
    await expect(insertVersion(sibling, mine.formId, 2, "draft")).rejects.toMatchObject({
      code: "42501",
    });
    const recipient = (sql: AppSql | Direct) =>
      withAppTransaction(sql, sibling, async (tx) => {
        await tx`
          insert into app.form_recipients (org_id, community_id, id, form_id, user_id, created_at)
          values (${sibling.orgId}, ${sibling.communityId}, ${newId()}, ${mine.formId}, ${newId()}, now())
        `;
      });
    await expect(recipient(appSql)).rejects.toMatchObject({ code: "42501" });
    await expect(recipient(direct)).rejects.toMatchObject({
      code: "23503",
      constraint_name: "form_recipients_form_fk",
    });
    await expect(
      insertSubmission(sibling, mine.formId, theirs.versionId, { sql: direct }),
    ).rejects.toMatchObject({ code: "23503", constraint_name: "form_submissions_form_fk" });
    await expect(insertVersion(sibling, mine.formId, 2, "draft", direct)).rejects.toMatchObject({
      code: "23503",
      constraint_name: "form_versions_form_fk",
    });
    // The control: the same insert against its own community's form is accepted.
    await insertSubmission(sibling, theirs.formId, theirs.versionId);
  });

  it("allows one draft and one published version per form and unlimited retired ones", async () => {
    const scope = await makeScope();
    const formId = await insertForm(scope);
    const first = await insertVersion(scope, formId, 1, "published");
    await expect(insertVersion(scope, formId, 2, "published")).rejects.toMatchObject({
      code: "23505",
      constraint_name: "form_versions_one_per_state",
    });
    await insertVersion(scope, formId, 2, "draft");
    await expect(insertVersion(scope, formId, 3, "draft")).rejects.toMatchObject({
      code: "23505",
      constraint_name: "form_versions_one_per_state",
    });
    await expect(insertVersion(scope, formId, 2, "retired")).rejects.toMatchObject({
      code: "23505",
      constraint_name: "form_versions_number_unique",
    });
    // Publish retires the previous version, which frees the slot.
    await withAppTransaction(appSql, scope, async (tx) => {
      await tx`update app.form_versions set state = 'retired' where id = ${first}`;
    });
    await insertVersion(scope, formId, 3, "published");
    await insertVersion(scope, formId, 4, "retired");
    await insertVersion(scope, formId, 5, "retired");
  });

  it("holds a child's answers in one blob and nothing else about the child", async () => {
    const scope = await makeScope();
    const { formId, versionId } = await seedForm(scope);
    const insert = (columns: {
      isMinor: boolean;
      answers?: Buffer | null;
      restricted?: Buffer | null;
      child?: Buffer | null;
      email?: Buffer | null;
      phone?: Buffer | null;
      personId?: string | null;
    }) =>
      withAppTransaction(appSql, scope, async (tx) => {
        await tx`
          insert into app.form_submissions
            (org_id, community_id, id, form_id, version_id, reference, token, is_minor, submitted_at,
             person_id, answers, answers_restricted, child_answers, submitter_email_bidx, submitter_phone_bidx)
          values
            (${scope.orgId}, ${scope.communityId}, ${newId()}, ${formId}, ${versionId},
             ${`20261215-${tail().slice(0, 6).toUpperCase()}`}, ${newId()}, ${columns.isMinor}, now(),
             ${columns.personId ?? null}, ${columns.answers ?? null}, ${columns.restricted ?? null},
             ${columns.child ?? null}, ${columns.email ?? null}, ${columns.phone ?? null})
        `;
      });

    await expect(insert({ isMinor: true })).rejects.toMatchObject({
      code: "23514",
      constraint_name: "form_submissions_child_blob",
    });
    await expect(insert({ isMinor: false, answers: SEALED, child: SEALED })).rejects.toMatchObject({
      code: "23514",
      constraint_name: "form_submissions_child_blob",
    });
    for (const extra of [
      { answers: SEALED },
      { restricted: SEALED },
      { email: SEALED },
      { phone: SEALED },
      { personId: newId() },
    ]) {
      await expect(insert({ isMinor: true, child: SEALED, ...extra })).rejects.toMatchObject({
        code: "23514",
        constraint_name: "form_submissions_minor_clear",
      });
    }
    await expect(insert({ isMinor: false })).rejects.toMatchObject({
      code: "23514",
      constraint_name: "form_submissions_adult_answers",
    });
    await insert({ isMinor: true, child: SEALED });
    await insert({ isMinor: false, answers: SEALED, email: SEALED, phone: SEALED });
  });

  it("destroys a submission's key when the submission is deleted (cascade)", async () => {
    const scope = await makeScope();
    const sibling = await makeCommunity(scope.orgId);
    const { formId, versionId } = await seedForm(scope);
    const submissionId = await insertSubmission(scope, formId, versionId, { minor: true });
    const keyId = newId();
    const insertKey = (target: Scope, submission: string, sql: AppSql | Direct = appSql) =>
      withAppTransaction(sql, target, async (tx) => {
        await tx`
          insert into app.form_submission_keys
            (org_id, community_id, id, submission_id, wrapped, key_version, parent_key_id)
          values (${target.orgId}, ${target.communityId}, ${keyId}, ${submission}, ${SEALED}, '1', ${newId()})
        `;
      });
    // A key row cannot point at another community's submission: the row rule for deleted items
    // cannot see it and answers first (0083), and the foreign key refuses it without that rule.
    await expect(insertKey(sibling, submissionId)).rejects.toMatchObject({ code: "42501" });
    await expect(insertKey(sibling, submissionId, direct)).rejects.toMatchObject({
      code: "23503",
      constraint_name: "form_submission_keys_submission_fk",
    });
    await insertKey(scope, submissionId);

    const [fk] = await direct<{ confdeltype: string }[]>`
      select confdeltype from pg_constraint where conname = 'form_submission_keys_submission_fk'
    `;
    expect(fk?.confdeltype).toBe("c");

    await withAppTransaction(appSql, scope, async (tx) => {
      const deleted =
        await tx`delete from app.form_submissions where id = ${submissionId} returning id`;
      expect(deleted).toHaveLength(1);
      const keys =
        await tx`select 1 from app.form_submission_keys where submission_id = ${submissionId}`;
      expect(keys).toHaveLength(0);
    });
  });

  it("keeps the person foreign key NOT VALID and restrict, and refuses to delete a linked contact", async () => {
    const [fk] = await direct<{ convalidated: boolean; confdeltype: string }[]>`
      select convalidated, confdeltype from pg_constraint where conname = 'form_submissions_person_fk'
    `;
    expect(fk).toEqual({ convalidated: false, confdeltype: "r" });

    const scope = await makeScope();
    const { formId, versionId } = await seedForm(scope);
    const personId = await insertAdult(scope);
    await insertSubmission(scope, formId, versionId, { personId });
    await expect(
      withAppTransaction(direct, scope, async (tx) => {
        await tx`delete from app.persons where id = ${personId}`;
      }),
    ).rejects.toMatchObject({ code: "23503", constraint_name: "form_submissions_person_fk" });
  });

  it("checks the shapes of slug, status, origin and rate-limit rows", async () => {
    const scope = await makeScope();
    const bad = (slug: string, status = "draft") =>
      withAppTransaction(appSql, scope, async (tx) => {
        await tx`
          insert into app.forms (org_id, community_id, id, slug, title, status, created_by, created_at, updated_at)
          values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${slug}, 'T', ${status}, ${newId()}, now(), now())
        `;
      });
    await expect(bad("Upper")).rejects.toMatchObject({ constraint_name: "forms_slug_shape" });
    await expect(bad("two--dashes")).rejects.toMatchObject({ constraint_name: "forms_slug_shape" });
    await expect(bad("ok-slug", "paused")).rejects.toMatchObject({
      constraint_name: "forms_status",
    });
    for (const origin of [
      "http://parish.example.org",
      "https://parish.example.org/path",
      "https://UPPER.example.org",
    ]) {
      await expect(
        withAppTransaction(appSql, scope, async (tx) => {
          await tx`
            insert into app.public_site_origins (org_id, community_id, id, origin, created_at)
            values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${origin}, now())
          `;
        }),
      ).rejects.toMatchObject({ constraint_name: "public_site_origins_shape" });
    }
    const limit = (hash: Buffer, count: number) =>
      withAppTransaction(appSql, scope, async (tx) => {
        await tx`
          insert into app.public_rate_limits (org_id, community_id, scope, key_hash, window_start, count)
          values (${scope.orgId}, ${scope.communityId}, 'forms.submit', ${hash}, now(), ${count})
        `;
      });
    await expect(limit(Buffer.alloc(31, 1), 1)).rejects.toMatchObject({
      constraint_name: "public_rate_limits_key_hash_len",
    });
    await expect(limit(Buffer.alloc(32, 1), 0)).rejects.toMatchObject({
      constraint_name: "public_rate_limits_count",
    });
    await limit(Buffer.alloc(32, 1), 1);
  });
});

async function insertAttachment(scope: Scope): Promise<string> {
  const id = newId();
  await withAppTransaction(appSql, scope, async (tx) => {
    await tx`
      insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${id}, 'form_attachment', 'application/pdf', 10, 'pending', ${`k-${id}`}, null, now(), now())
    `;
  });
  return id;
}

type LinkOpts = {
  fieldKey?: string;
  submissionId?: string | null;
  claimed?: boolean;
};

async function insertLink(
  scope: Scope,
  formId: string,
  versionId: string,
  fileId: string,
  opts: LinkOpts = {},
): Promise<string> {
  const id = newId();
  const claimedAt = opts.claimed === true ? new Date() : null;
  await withAppTransaction(appSql, scope, async (tx) => {
    await tx`
      insert into app.form_submission_files
        (org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id,
         created_at, expires_at, claimed_at)
      values
        (${scope.orgId}, ${scope.communityId}, ${id}, ${formId}, ${versionId},
         ${opts.fieldKey ?? newId()}, ${fileId}, ${opts.submissionId ?? null},
         now(), now() + interval '1 hour', ${claimedAt})
    `;
  });
  return id;
}

describe("form_submission_files (the upload token and link table)", () => {
  it("FU-59 has RLS and FORCE RLS on the link table", async () => {
    const rows = await direct<
      { relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]
    >`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app' and c.relname = 'form_submission_files'
    `;
    expect(rows).toEqual([
      { relname: "form_submission_files", relrowsecurity: true, relforcerowsecurity: true },
    ]);
  });

  it("FU-A27-M3 every primary key, unique constraint and unique index on form_submission_files begins with org_id", async () => {
    const constraints = await direct<{ conname: string; contype: string; first_column: string }[]>`
      select c.conname, c.contype::text as contype, a.attname as first_column
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
      where c.conrelid = 'app.form_submission_files'::regclass and c.contype in ('p', 'u')
      order by c.conname
    `;
    expect(constraints.map((row) => row.conname)).toEqual(
      expect.arrayContaining([
        "form_submission_files_org_id_id_pk",
        "form_submission_files_file_unique",
      ]),
    );
    for (const row of constraints) {
      expect(row.first_column, row.conname).toBe("org_id");
    }

    const indexes = await direct<{ indexname: string; first_column: string }[]>`
      select i.relname as indexname, a.attname as first_column
      from pg_index x
      join pg_class i on i.oid = x.indexrelid
      join pg_attribute a on a.attrelid = x.indrelid and a.attnum = x.indkey[0]
      where x.indrelid = 'app.form_submission_files'::regclass and x.indisunique
    `;
    expect(indexes.map((row) => row.indexname)).toContain("form_submission_files_one_per_field");
    for (const row of indexes) {
      expect(row.first_column, row.indexname).toBe("org_id");
    }
  });

  it("FU-82 the set-null foreign key names exactly submission_id in its column list", async () => {
    const rows = await direct<{ confdeltype: string; cols: string[] }[]>`
      select c.confdeltype, array_agg(a.attname::text order by a.attname) as cols
      from pg_constraint c
      cross join lateral unnest(c.confdelsetcols) as k(attnum)
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
      where c.conname = 'form_submission_files_submission_fk'
      group by c.confdeltype
    `;
    expect(rows).toEqual([{ confdeltype: "n", cols: ["submission_id"] }]);
  });

  it("FU-82 deleting a submission keeps its claimed link row and nulls only submission_id", async () => {
    const scope = await makeScope();
    const { formId, versionId } = await seedForm(scope);
    const submissionId = await insertSubmission(scope, formId, versionId);
    const fileId = await insertAttachment(scope);
    const linkId = await insertLink(scope, formId, versionId, fileId, {
      submissionId,
      claimed: true,
    });
    await withAppTransaction(appSql, scope, async (tx) => {
      await tx`delete from app.form_submissions where id = ${submissionId}`;
    });
    const rows = await withAppTransaction(
      appSql,
      scope,
      (tx) =>
        tx<
          {
            org_id: string;
            community_id: string;
            submission_id: string | null;
            claimed_at: Date | null;
          }[]
        >`select org_id, community_id, submission_id, claimed_at from app.form_submission_files where id = ${linkId}`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      org_id: scope.orgId,
      community_id: scope.communityId,
      submission_id: null,
    });
    expect(rows[0]!.claimed_at).toBeInstanceOf(Date);
  });

  it("removes a link row when its file is deleted (cascade)", async () => {
    const scope = await makeScope();
    const { formId, versionId } = await seedForm(scope);
    const fileId = await insertAttachment(scope);
    const linkId = await insertLink(scope, formId, versionId, fileId);
    const linkRows = () =>
      withAppTransaction(
        appSql,
        scope,
        (tx) => tx`select 1 from app.form_submission_files where id = ${linkId}`,
      );
    expect(await linkRows()).toHaveLength(1);
    await withAppTransaction(appSql, scope, async (tx) => {
      await tx`delete from app.files where id = ${fileId}`;
    });
    expect(await linkRows()).toHaveLength(0);
  });

  it("refuses a second link for one file, and a second claimed link for one field of one submission", async () => {
    const scope = await makeScope();
    const { formId, versionId } = await seedForm(scope);
    const submissionId = await insertSubmission(scope, formId, versionId);
    const fileA = await insertAttachment(scope);
    const fileB = await insertAttachment(scope);
    const field = newId();
    await insertLink(scope, formId, versionId, fileA, {
      submissionId,
      fieldKey: field,
      claimed: true,
    });
    await expect(
      insertLink(scope, formId, versionId, fileA, { fieldKey: newId() }),
    ).rejects.toMatchObject({ code: "23505" });
    await expect(
      insertLink(scope, formId, versionId, fileB, {
        submissionId,
        fieldKey: field,
        claimed: true,
      }),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("allows unclaimed rows to share a field key, and refuses a submission without a claim time", async () => {
    const scope = await makeScope();
    const { formId, versionId } = await seedForm(scope);
    const submissionId = await insertSubmission(scope, formId, versionId);
    const field = newId();
    await insertLink(scope, formId, versionId, await insertAttachment(scope), { fieldKey: field });
    await insertLink(scope, formId, versionId, await insertAttachment(scope), { fieldKey: field });
    await expect(
      insertLink(scope, formId, versionId, await insertAttachment(scope), {
        submissionId,
        fieldKey: newId(),
        claimed: false,
      }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("refuses a link that names another community's file", async () => {
    const first = await makeScope();
    const sibling = await makeCommunity(first.orgId);
    const { formId, versionId } = await seedForm(sibling);
    const foreignFile = await insertAttachment(first);
    await expect(insertLink(sibling, formId, versionId, foreignFile)).rejects.toMatchObject({
      code: "23503",
    });
  });
});
