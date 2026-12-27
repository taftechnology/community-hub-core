import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { blindIndexColumn, encryptedColumn } from "@community-hub/db";
import { getTableColumns } from "drizzle-orm";
import { pgSchema, uuid } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";

import { lifeEventPhotoTables, peopleTables } from "./schema.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);
const SEALED = Buffer.from("synthetic");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

// The version byte, the key id in bytes 1 to 16, then filler: the minor triggers read only that.
function sealedUnder(keyId: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x01]),
    Buffer.from(keyId.replaceAll("-", ""), "hex"),
    Buffer.alloc(44, 7),
  ]);
}

type Scope = { orgId: string; communityId: string };
type Family = { id: string; keyId: string };

describe("life_event_photos", () => {
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;

  beforeAll(async () => {
    const runtime = loadRuntime();
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
  });

  afterAll(async () => {
    await app.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  // With `sameOrgAs`, a second community in that organisation.
  async function community(sameOrgAs?: Scope): Promise<Scope> {
    const orgId = sameOrgAs?.orgId ?? newId();
    const communityId = newId();
    await platform.begin(async (tx) => {
      if (sameOrgAs === undefined) {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgId}, ${`photos-o-${orgId}`}, 'au', 'implicit')
        `;
      }
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}, ${orgId}, ${`photos-c-${communityId}`}, 'au')
      `;
    });
    return { orgId, communityId };
  }

  async function family(s: Scope): Promise<Family> {
    const id = newId();
    const keyId = newId();
    await withAppTransaction(direct, s, async (tx) => {
      await tx`insert into app.households (id, org_id, community_id) values (${id}, ${s.orgId}, ${s.communityId})`;
      await tx`
        insert into app.household_keys (id, org_id, community_id, household_id, wrapped, key_version, parent_key_id)
        values (${keyId}, ${s.orgId}, ${s.communityId}, ${id}, ${SEALED}, '1', ${newId()})
      `;
    });
    return { id, keyId };
  }

  async function adult(s: Scope, householdId: string | null = null): Promise<string> {
    const id = newId();
    await withAppTransaction(direct, s, async (tx) => {
      await tx`
        insert into app.persons
          (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name, family_name)
        values (${id}, ${s.orgId}, ${s.communityId}, ${householdId}, 1, false, 'declared_adult', 'Synthetic', 'Adult')
      `;
    });
    return id;
  }

  async function child(s: Scope, home: Family): Promise<string> {
    const id = newId();
    await withAppTransaction(direct, s, async (tx) => {
      await tx`
        insert into app.persons
          (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name_restricted, family_name_restricted)
        values (${id}, ${s.orgId}, ${s.communityId}, ${home.id}, 1, true, 'unknown',
          ${sealedUnder(home.keyId)}, ${sealedUnder(home.keyId)})
      `;
    });
    return id;
  }

  async function event(
    s: Scope,
    subject: { personId?: string; householdId?: string },
    value: Buffer = SEALED,
  ): Promise<string> {
    const id = newId();
    await withAppTransaction(direct, s, async (tx) => {
      await tx`
        insert into app.life_events (id, org_id, community_id, person_id, household_id, version, event_type, event_date)
        values (${id}, ${s.orgId}, ${s.communityId}, ${subject.personId ?? null},
          ${subject.householdId ?? null}, 1, ${value}, ${value})
      `;
    });
    return id;
  }

  async function file(s: Scope, contentType = "image/jpeg"): Promise<string> {
    const id = newId();
    await withAppTransaction(direct, s, async (tx) => {
      await tx`
        insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
        values (${s.orgId}, ${s.communityId}, ${id}, 'life_event_photo', ${contentType}, 5, 'ready', ${`k/${id}`}, ${randomUUID()}, now() - interval '1 day', now() - interval '1 day')
      `;
    });
    return id;
  }

  type Over = {
    position?: number;
    fileId?: string;
    at?: Date | null;
    by?: string | null;
  };

  // Written as the app role, under FORCE RLS.
  async function photo(s: Scope, eventId: string, over: Over = {}) {
    const id = newId();
    const fileId = over.fileId ?? (await file(s));
    const at = over.at === undefined ? new Date() : over.at;
    const by = over.by === undefined ? randomUUID() : over.by;
    await withAppTransaction(app, s, async (tx) => {
      await tx`
        insert into app.life_event_photos
          (org_id, community_id, id, event_id, position, file_id, no_children_confirmed_at, no_children_confirmed_by_user_id, created_at)
        values (${s.orgId}, ${s.communityId}, ${id}, ${eventId}, ${over.position ?? 0}, ${fileId},
          ${at}, ${by}, now())
      `;
    });
    return { id, fileId };
  }

  // An adult's event with one photo, in a new community.
  async function withPhoto() {
    const s = await community();
    const eventId = await event(s, { personId: await adult(s) });
    return { s, eventId, ...(await photo(s, eventId)) };
  }

  async function status(fileId: string): Promise<string | undefined> {
    const rows = await direct<
      { status: string }[]
    >`select status from app.files where id = ${fileId}`;
    return rows[0]?.status;
  }

  async function photosOf(s: Scope): Promise<number> {
    const rows =
      await direct`select id from app.life_event_photos where community_id = ${s.communityId}`;
    return rows.length;
  }

  // Hides a row past its guard trigger.
  async function hide(
    table: "life_events" | "persons" | "households",
    s: Scope,
    id: string,
  ): Promise<void> {
    await withAppTransaction(direct, s, async (tx) => {
      await tx.unsafe(`ALTER TABLE app.${table} DISABLE TRIGGER USER`);
      await tx.unsafe(
        `update app.${table} set deleted_at = now() - interval '721 hours', deleted_by = gen_random_uuid() where id = '${id}'`,
      );
      await tx.unsafe(`ALTER TABLE app.${table} ENABLE TRIGGER USER`);
    });
  }

  const asApp = (s: Scope, call: string): Promise<unknown[]> =>
    withAppTransaction(app, s, async (tx) => [...(await tx.unsafe(call))]);

  it("has the spec's columns in order", () => {
    const app = pgSchema("app");
    const { lifeEvents } = peopleTables(app, { encryptedColumn, blindIndexColumn });
    const files = app.table("files", {
      orgId: uuid("org_id").notNull(),
      communityId: uuid("community_id").notNull(),
      id: uuid("id").notNull(),
    });
    const tables = lifeEventPhotoTables(app, { lifeEvents, files });
    expect(Object.values(getTableColumns(tables.lifeEventPhotos)).map((c) => c.name)).toEqual([
      "org_id",
      "community_id",
      "id",
      "event_id",
      "position",
      "file_id",
      "no_children_confirmed_at",
      "no_children_confirmed_by_user_id",
      "created_at",
    ]);
  });

  it("has RLS and FORCE RLS on the live table", async () => {
    const [rel] = await direct<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select c.relrowsecurity, c.relforcerowsecurity
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app' and c.relname = 'life_event_photos'
    `;
    expect(rel).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it("shows another community and another organisation nothing", async () => {
    const { s, fileId } = await withPhoto();
    const read = "select id from app.life_event_photos";
    const remove = "delete from app.life_event_photos returning id";
    expect(await asApp(s, read)).toHaveLength(1);
    for (const other of [await community(s), await community()]) {
      expect(await asApp(other, read)).toHaveLength(0);
      expect(await asApp(other, remove)).toHaveLength(0);
    }
    expect(await photosOf(s)).toBe(1);
    expect(await status(fileId)).toBe("ready");
  });

  it("refuses a row without a confirmation", async () => {
    const s = await community();
    const eventId = await event(s, { personId: await adult(s) });
    for (const over of [{ at: null }, { by: null }, { at: null, by: null }]) {
      await expect(photo(s, eventId, over), JSON.stringify(over)).rejects.toMatchObject({
        code: "23502",
      });
    }
  });

  it("takes positions 0 to 11 and refuses 12", async () => {
    const s = await community();
    const eventId = await event(s, { personId: await adult(s) });
    await photo(s, eventId, { position: 0 });
    await photo(s, eventId, { position: 11 });
    for (const position of [12, -1]) {
      await expect(photo(s, eventId, { position })).rejects.toMatchObject({ code: "23514" });
    }
  });

  it("holds a file once, and refuses another community's file and event", async () => {
    const { s, eventId, fileId } = await withPhoto();
    await expect(photo(s, eventId, { fileId, position: 1 })).rejects.toMatchObject({
      code: "23505",
    });
    const sibling = await community(s);
    await expect(photo(s, eventId, { fileId: await file(sibling) })).rejects.toMatchObject({
      code: "23503",
    });
    await expect(photo(sibling, eventId)).rejects.toMatchObject({ code: "23503" });
  });

  it("refuses a photo on a minor's event", async () => {
    const s = await community();
    const home = await family(s);
    const childEvent = await event(s, { personId: await child(s, home) }, sealedUnder(home.keyId));
    await expect(photo(s, childEvent)).rejects.toMatchObject({
      code: "23514",
      constraint_name: "life_event_photos_adult_only",
    });
    expect(await photosOf(s)).toBe(0);
    // The same family's adult and family events take one.
    await photo(s, await event(s, { personId: await adult(s, home.id) }));
    await photo(s, await event(s, { householdId: home.id }, sealedUnder(home.keyId)));
  });

  it("lets app change the position only", async () => {
    const { s, id } = await withPhoto();
    const set = (assignment: string) =>
      asApp(s, `update app.life_event_photos set ${assignment} where id = '${id}' returning id`);
    expect(await set("position = 3")).toHaveLength(1);
    for (const assignment of [
      "org_id = org_id",
      "community_id = community_id",
      "id = id",
      "event_id = event_id",
      "file_id = file_id",
      "no_children_confirmed_at = now()",
      "no_children_confirmed_by_user_id = gen_random_uuid()",
      "created_at = now()",
    ]) {
      await expect(set(assignment), assignment).rejects.toMatchObject({ code: "42501" });
    }
  });

  it("marks the file discarded when the app role deletes a photo, and only that file", async () => {
    const { s, eventId, id, fileId } = await withPhoto();
    const kept = await photo(s, eventId, { position: 1 });
    await asApp(s, `delete from app.life_event_photos where id = '${id}'`);
    expect(await status(fileId)).toBe("discarded");
    expect(await status(kept.fileId)).toBe("ready");
    const [row] = await direct<{ touched: boolean }[]>`
      select updated_at > now() - interval '1 hour' as touched from app.files where id = ${fileId}
    `;
    expect(row?.touched).toBe(true);
  });

  it("purge_deleted_life_events erases the photo and discards its file", async () => {
    const { s, eventId, fileId } = await withPhoto();
    await hide("life_events", s, eventId);
    expect(await asApp(s, "select app.purge_deleted_life_events(50)")).toHaveLength(1);
    expect(await photosOf(s)).toBe(0);
    expect(await status(fileId)).toBe("discarded");
  });

  it("purge_deleted_persons erases the photo and discards its file", async () => {
    const s = await community();
    const personId = await adult(s);
    const { fileId } = await photo(s, await event(s, { personId }));
    await hide("persons", s, personId);
    expect(await asApp(s, "select app.purge_deleted_persons(50)")).toHaveLength(1);
    expect(await photosOf(s)).toBe(0);
    expect(await status(fileId)).toBe("discarded");
  });

  it("purge_deleted_households erases the photo and discards its file", async () => {
    const s = await community();
    const home = await family(s);
    const { fileId } = await photo(s, await event(s, { householdId: home.id }));
    await hide("households", s, home.id);
    expect(await asApp(s, "select app.purge_deleted_households(50)")).toHaveLength(1);
    expect(await photosOf(s)).toBe(0);
    expect(await status(fileId)).toBe("discarded");
  });

  it("self_delete_member erases the member's and the family's photos and discards their files", async () => {
    const s = await community();
    const home = await family(s);
    const personId = await adult(s, home.id);
    const userId = newId();
    await withAppTransaction(direct, s, async (tx) => {
      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at)
        values (${s.orgId}, ${userId}, 'mobile_app', now())
      `;
      await tx`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (${newId()}, ${s.orgId}, ${s.communityId}, ${userId}, ${personId})
      `;
    });
    const own = await photo(s, await event(s, { personId }));
    const families = await photo(s, await event(s, { householdId: home.id }));

    await asApp(s, `select app.self_delete_member('${userId}'::uuid)`);

    expect(await photosOf(s)).toBe(0);
    expect(await status(own.fileId)).toBe("discarded");
    expect(await status(families.fileId)).toBe("discarded");
  });

  it("takes only a JPEG file row for the purpose", async () => {
    const s = await community();
    await file(s);
    for (const contentType of ["image/png", "image/webp", "application/pdf"]) {
      await expect(file(s, contentType), contentType).rejects.toMatchObject({ code: "23514" });
    }
  });
});
