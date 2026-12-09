import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { VERTICAL_PACKS } from "../domain/packs.js";

const DRIZZLE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/drizzle",
);

function platformSql(): string {
  const files = readdirSync(DRIZZLE).filter((name) => name.endsWith(".sql"));
  const matches = files.filter((name) => {
    const text = readFileSync(path.join(DRIZZLE, name), "utf8");
    return text.includes('CREATE TABLE "platform"."organisations"');
  });
  expect(matches).toHaveLength(1);
  return readFileSync(path.join(DRIZZLE, matches[0] ?? ""), "utf8");
}

describe("platform organisation tables", () => {
  it("creates both tables without org_id or row level security", () => {
    const sql = platformSql();
    expect(sql).toContain('CREATE TABLE "platform"."organisations"');
    expect(sql).toContain('CREATE TABLE "platform"."communities"');
    expect(sql).toContain("organisations_slug_unique");
    expect(sql).toContain("communities_slug_unique");
    expect(sql).toContain("communities_organisation_id_idx");
    expect(sql).toContain("organisation_id");
    expect(sql.match(/\[a-z0-9\]\(\?:\[a-z0-9-\]\{0,61\}\[a-z0-9\]\)\?/g)).toHaveLength(2);
    expect(sql).toContain("'au'");
    expect(sql).toContain("'implicit'");
    expect(sql).toContain("'explicit'");
    expect(sql).not.toMatch(/\borg_id\b/);
    expect(sql).not.toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).not.toContain("FORCE ROW LEVEL SECURITY");
    expect(sql).not.toContain("ON DELETE CASCADE");
    expect(sql).not.toContain("DEFAULT");
  });
});

type Runtime = {
  productOnlyUrl: string;
  passwords: { platform: string };
};

const RUNTIME = path.resolve(DRIZZLE, "../test/.runtime.json");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function platformUrl(runtime: Runtime): string {
  const password = encodeURIComponent(runtime.passwords.platform);
  return `postgres://platform:${password}@127.0.0.1:5432/hub_product_only`;
}

function slug(prefix: string): string {
  return `${prefix}-${newId().replaceAll("-", "").slice(0, 12)}`;
}

describe("communities, types and suspension history in the database", () => {
  const runtime = loadRuntime();
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const platform = createPlaintextPlatformSql(platformUrl(runtime));

  beforeAll(async () => {
    await applyProductMigrations(direct);
  });

  afterAll(async () => {
    await platform.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  async function organisation(): Promise<string> {
    const id = newId();
    await platform`
      insert into platform.organisations (id, slug, region, kind)
      values (${id}, ${slug("org")}, 'au', 'implicit')
    `;
    return id;
  }

  async function community(organisationId: string): Promise<string> {
    const id = newId();
    await platform`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${id}, ${organisationId}, ${slug("com")}, 'au')
    `;
    return id;
  }

  it("seeds the church type and gives today's insert shape its defaults", async () => {
    const [type] = await platform<
      { key: string; label: string; default_vertical_pack: string }[]
    >`select key, label, default_vertical_pack from platform.community_types where key = 'church'`;
    expect(type).toEqual({
      key: "church",
      label: "Parish / church",
      default_vertical_pack: "faith-church",
    });

    const id = await community(await organisation());
    const [row] = await platform<
      {
        name: string | null;
        type_key: string;
        vertical_pack: string;
        suspended_at: Date | null;
        suspended_reason: string | null;
      }[]
    >`select name, type_key, vertical_pack, suspended_at, suspended_reason
      from platform.communities where id = ${id}`;
    expect(row).toEqual({
      name: null,
      type_key: "church",
      vertical_pack: "faith-church",
      suspended_at: null,
      suspended_reason: null,
    });
    const [org] = await platform<{ name: string | null }[]>`
      select name from platform.organisations where id = (
        select organisation_id from platform.communities where id = ${id}
      )`;
    expect(org?.name).toBeNull();
  });

  it("refuses a community with an unknown type", async () => {
    const organisationId = await organisation();
    await expect(
      platform`
        insert into platform.communities (id, organisation_id, slug, region, type_key)
        values (${newId()}, ${organisationId}, ${slug("com")}, 'au', 'no-such-type')
      `,
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("limits organisation and community names to 1 to 120 characters", async () => {
    const organisationId = await organisation();
    const communityId = await community(organisationId);
    await platform`update platform.organisations set name = ${"a".repeat(120)} where id = ${organisationId}`;
    await platform`update platform.communities set name = 'A' where id = ${communityId}`;
    await expect(
      platform`update platform.organisations set name = '' where id = ${organisationId}`,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "organisations_name_length" });
    await expect(
      platform`update platform.organisations set name = ${"a".repeat(121)} where id = ${organisationId}`,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "organisations_name_length" });
    await expect(
      platform`update platform.communities set name = '' where id = ${communityId}`,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "communities_name_length" });
    await expect(
      platform`update platform.communities set name = ${"a".repeat(121)} where id = ${communityId}`,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "communities_name_length" });
  });

  it("refuses a suspension time without a reason, a reason without a time, and an unknown reason", async () => {
    const communityId = await community(await organisation());
    await expect(
      platform`update platform.communities set suspended_at = now() where id = ${communityId}`,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "communities_suspended_pair" });
    await expect(
      platform`update platform.communities set suspended_reason = 'abuse' where id = ${communityId}`,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "communities_suspended_pair" });
    await expect(
      platform`
        update platform.communities set suspended_at = now(), suspended_reason = 'because'
        where id = ${communityId}
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "communities_suspended_reason" });
    for (const reason of ["non_payment", "client_request", "abuse", "other"]) {
      await platform`
        update platform.communities set suspended_at = now(), suspended_reason = ${reason}
        where id = ${communityId}
      `;
    }
    await platform`
      update platform.communities set suspended_at = null, suspended_reason = null
      where id = ${communityId}
    `;
  });

  it("lists exactly the known vertical packs in every pack check", async () => {
    const rows = await direct<{ conname: string; def: string }[]>`
      select conname, pg_get_constraintdef(oid) as def
      from pg_constraint
      where conname in ('community_types_pack', 'communities_vertical_pack')
      order by conname
    `;
    expect(rows.map((row) => row.conname)).toEqual([
      "communities_vertical_pack",
      "community_types_pack",
    ]);
    for (const row of rows) {
      const listed = [...row.def.matchAll(/'([^']+)'::text/g)].map((match) => match[1]);
      expect(listed.sort(), row.conname).toEqual([...VERTICAL_PACKS].sort());
    }
    const organisationId = await organisation();
    await expect(
      platform`
        insert into platform.communities (id, organisation_id, slug, region, vertical_pack)
        values (${newId()}, ${organisationId}, ${slug("com")}, 'au', 'no-such-pack')
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "communities_vertical_pack" });
  });

  it("checks type keys, labels and packs, and keeps types add-only for the platform role", async () => {
    const key = slug("t").slice(0, 20);
    await platform`
      insert into platform.community_types (key, label, default_vertical_pack, created_at)
      values (${key}, 'A type', 'faith-church', now())
    `;
    for (const bad of ["A", "1abc", "a", `a${"b".repeat(32)}`, "a_b"]) {
      await expect(
        platform`
          insert into platform.community_types (key, label, default_vertical_pack, created_at)
          values (${bad}, 'A type', 'faith-church', now())
        `,
        bad,
      ).rejects.toMatchObject({ code: "23514", constraint_name: "community_types_key" });
    }
    await expect(
      platform`
        insert into platform.community_types (key, label, default_vertical_pack, created_at)
        values (${slug("t").slice(0, 20)}, '', 'faith-church', now())
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "community_types_label" });
    await expect(
      platform`
        insert into platform.community_types (key, label, default_vertical_pack, created_at)
        values (${slug("t").slice(0, 20)}, 'A type', 'no-such-pack', now())
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "community_types_pack" });

    await expect(
      platform`update platform.community_types set label = 'Renamed' where key = ${key}`,
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      platform`delete from platform.community_types where key = ${key}`,
    ).rejects.toMatchObject({ code: "42501" });
    await expect(platform`truncate platform.community_types`).rejects.toMatchObject({
      code: "42501",
    });
  });

  it("keeps the suspension history append-only for the platform role", async () => {
    const communityId = await community(await organisation());
    const suspendId = newId();
    await platform`
      insert into platform.community_suspension_events
        (id, community_id, action, reason, operator_user_id, occurred_at)
      values (${suspendId}, ${communityId}, 'suspend', 'abuse', ${newId()}, now())
    `;
    await platform`
      insert into platform.community_suspension_events
        (id, community_id, action, reason, operator_user_id, occurred_at)
      values (${newId()}, ${communityId}, 'unsuspend', null, ${newId()}, now())
    `;

    // reason is set exactly for suspend, and is one of the four keys
    await expect(
      platform`
        insert into platform.community_suspension_events
          (id, community_id, action, reason, operator_user_id, occurred_at)
        values (${newId()}, ${communityId}, 'suspend', null, ${newId()}, now())
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "community_suspension_events_reason",
    });
    await expect(
      platform`
        insert into platform.community_suspension_events
          (id, community_id, action, reason, operator_user_id, occurred_at)
        values (${newId()}, ${communityId}, 'unsuspend', 'abuse', ${newId()}, now())
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "community_suspension_events_reason",
    });
    await expect(
      platform`
        insert into platform.community_suspension_events
          (id, community_id, action, reason, operator_user_id, occurred_at)
        values (${newId()}, ${communityId}, 'suspend', 'because', ${newId()}, now())
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "community_suspension_events_reason",
    });
    await expect(
      platform`
        insert into platform.community_suspension_events
          (id, community_id, action, reason, operator_user_id, occurred_at)
        values (${newId()}, ${communityId}, 'pause', null, ${newId()}, now())
      `,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "community_suspension_events_action",
    });
    await expect(
      platform`
        insert into platform.community_suspension_events
          (id, community_id, action, reason, operator_user_id, occurred_at)
        values (${newId()}, ${newId()}, 'unsuspend', null, ${newId()}, now())
      `,
    ).rejects.toMatchObject({ code: "23503" });

    // must-fail: the platform role cannot rewrite or remove history
    await expect(
      platform`update platform.community_suspension_events set reason = 'other' where id = ${suspendId}`,
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      platform`delete from platform.community_suspension_events where id = ${suspendId}`,
    ).rejects.toMatchObject({ code: "42501" });
    await expect(platform`truncate platform.community_suspension_events`).rejects.toMatchObject({
      code: "42501",
    });
  });

  it("gives the new platform tables no org_id and no row level security", async () => {
    const columns = await direct<{ table_name: string; column_name: string }[]>`
      select table_name, column_name from information_schema.columns
      where table_schema = 'platform'
        and table_name in ('community_types', 'community_suspension_events')
        and column_name = 'org_id'
    `;
    expect(columns).toEqual([]);
    const rls = await direct<{ relname: string }[]>`
      select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'platform'
        and c.relname in ('community_types', 'community_suspension_events')
        and (c.relrowsecurity or c.relforcerowsecurity)
    `;
    expect(rls).toEqual([]);
  });
});
