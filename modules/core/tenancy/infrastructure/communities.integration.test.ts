import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";

import type { Sql } from "postgres";

import {
  createCommunityType,
  createImplicitOrganisation,
  listCommunityIds,
  resolveOrCreateCommunity,
  updateCommunity,
} from "../public/index.js";
import { lockSlugs, type ResolveCommunityInput } from "./community-writes.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function platformUrl(runtime: Runtime): string {
  const password = encodeURIComponent(runtime.passwords.platform);
  return `postgres://platform:${password}@127.0.0.1:5432/hub_product_only`;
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

describe("listCommunityIds", () => {
  it("returns the community id of an implicit organisation and nothing else", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextPlatformSql(platformUrl(runtime));
    const slug = `ids-${newId().replaceAll("-", "").slice(-12)}`;
    try {
      const created = await createImplicitOrganisation(sql, {
        organisationSlug: slug,
        communitySlug: slug,
      });
      const ids = await listCommunityIds(sql, created.organisationId);
      expect(ids).toEqual([created.communityId]);
      expect(ids).not.toHaveProperty("slug");
      expect(await listCommunityIds(sql, newId())).toEqual([]);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });
});

function slugOf(prefix: string): string {
  return `${prefix}-${newId().replaceAll("-", "").slice(-12)}`;
}

function newOrgInput(
  overrides: {
    several?: boolean;
    orgName?: string;
    name?: string;
    typeKey?: string;
    orgSlug?: string;
    slug?: string;
  } = {},
): ResolveCommunityInput {
  return {
    organisation: {
      new: {
        id: newId(),
        name: overrides.orgName ?? "St Example Parish",
        slug: overrides.orgSlug ?? slugOf("org"),
        several: overrides.several ?? false,
      },
    },
    community: {
      id: newId(),
      name: overrides.name ?? "St Example",
      slug: overrides.slug ?? slugOf("com"),
      typeKey: overrides.typeKey ?? "church",
    },
  };
}

async function withPlatform<T>(fn: (sql: Sql) => Promise<T>): Promise<T> {
  const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 1 });
  }
}

async function ensureType(sql: Sql, key: string): Promise<void> {
  const result = await createCommunityType(sql, {
    key,
    label: `Type ${key}`,
    defaultVerticalPack: "faith-church",
  });
  expect(result.ok || result.error === "key_taken").toBe(true);
}

describe("resolveOrCreateCommunity: new organisation", () => {
  it("creates both rows, then the same input again resumes with the same ids", async () => {
    await withPlatform(async (sql) => {
      const input = newOrgInput();
      const first = await resolveOrCreateCommunity(sql, input);
      expect(first).toMatchObject({ ok: true, resumed: false, organisationKind: "implicit" });
      if (!first.ok || !("new" in input.organisation)) throw new Error("unreachable");
      expect(first.organisationId).toBe(input.organisation.new.id);
      expect(first.communityId).toBe(input.community.id);

      const again = await resolveOrCreateCommunity(sql, {
        organisation: { new: { ...input.organisation.new, id: newId() } },
        community: { ...input.community, id: newId() },
      });
      expect(again).toEqual({ ...first, resumed: true });

      const rows = await sql<{ name: string | null; type_key: string; vertical_pack: string }[]>`
        select name, type_key, vertical_pack from platform.communities
        where id = ${first.communityId}::uuid
      `;
      expect(rows).toEqual([
        { name: "St Example", type_key: "church", vertical_pack: "faith-church" },
      ]);
    });
  });

  it("creates a single organisation implicit and one with several communities explicit", async () => {
    await withPlatform(async (sql) => {
      const single = await resolveOrCreateCommunity(sql, newOrgInput());
      const several = await resolveOrCreateCommunity(sql, newOrgInput({ several: true }));
      if (!single.ok || !several.ok) throw new Error("create failed");
      expect(single.organisationKind).toBe("implicit");
      expect(several.organisationKind).toBe("explicit");
      const rows = await sql<{ id: string; kind: string; region: string }[]>`
        select id, kind, region from platform.organisations
        where id in (${single.organisationId}::uuid, ${several.organisationId}::uuid)
      `;
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(single.organisationId)).toMatchObject({ kind: "implicit", region: "au" });
      expect(byId.get(several.organisationId)).toMatchObject({ kind: "explicit", region: "au" });
    });
  });

  it("refuses a used slug when anything else differs: name, type, kind or organisation", async () => {
    await withPlatform(async (sql) => {
      await ensureType(sql, "chapel");
      const base = newOrgInput();
      if (!("new" in base.organisation)) throw new Error("unreachable");
      expect((await resolveOrCreateCommunity(sql, base)).ok).toBe(true);
      const org = base.organisation.new;
      const com = base.community;
      const retry = (
        orgOverride: Partial<typeof org>,
        comOverride: Partial<typeof com>,
      ): Promise<unknown> =>
        resolveOrCreateCommunity(sql, {
          organisation: { new: { ...org, id: newId(), ...orgOverride } },
          community: { ...com, id: newId(), ...comOverride },
        });

      const taken = { ok: false, error: "slug_taken" };
      expect(await retry({}, { name: "Other name" })).toEqual(taken);
      expect(await retry({ name: "Other organisation name" }, {})).toEqual(taken);
      expect(await retry({}, { typeKey: "chapel" })).toEqual(taken);
      expect(await retry({ several: true }, {})).toEqual(taken);
      // The organisation slug is free but the community slug is used, and the reverse.
      expect(await retry({ slug: slugOf("fresh") }, {})).toEqual(taken);
      expect(await retry({}, { slug: slugOf("fresh") })).toEqual(taken);
      // Same community slug, but it belongs to a different organisation.
      const other = newOrgInput();
      if (!("new" in other.organisation)) throw new Error("unreachable");
      expect((await resolveOrCreateCommunity(sql, other)).ok).toBe(true);
      expect(
        await resolveOrCreateCommunity(sql, {
          organisation: { new: { ...other.organisation.new, id: newId() } },
          community: { ...com, id: newId() },
        }),
      ).toEqual(taken);
    });
  });

  it("returns typed errors for a bad slug, an unknown type and a bad name", async () => {
    await withPlatform(async (sql) => {
      expect(await resolveOrCreateCommunity(sql, newOrgInput({ slug: "ab" }))).toEqual({
        ok: false,
        error: "slug_invalid",
      });
      expect(await resolveOrCreateCommunity(sql, newOrgInput({ orgSlug: "admin" }))).toEqual({
        ok: false,
        error: "slug_invalid",
      });
      expect(await resolveOrCreateCommunity(sql, newOrgInput({ slug: "Not-Valid" }))).toEqual({
        ok: false,
        error: "slug_invalid",
      });
      expect(await resolveOrCreateCommunity(sql, newOrgInput({ typeKey: "nope" }))).toEqual({
        ok: false,
        error: "type_unknown",
      });
      expect(await resolveOrCreateCommunity(sql, newOrgInput({ name: "" }))).toEqual({
        ok: false,
        error: "name_invalid",
      });
      expect(
        await resolveOrCreateCommunity(sql, newOrgInput({ orgName: "x".repeat(121) })),
      ).toEqual({
        ok: false,
        error: "name_invalid",
      });
    });
  });

  it("writes nothing when a later check fails", async () => {
    await withPlatform(async (sql) => {
      const input = newOrgInput({ typeKey: "nope" });
      if (!("new" in input.organisation)) throw new Error("unreachable");
      await resolveOrCreateCommunity(sql, input);
      const rows = await sql`
        select 1 from platform.organisations where slug = ${input.organisation.new.slug}
      `;
      expect(rows).toHaveLength(0);
    });
  });
});

describe("resolveOrCreateCommunity: existing organisation", () => {
  it("adds a community, and an implicit organisation becomes explicit in the same step", async () => {
    await withPlatform(async (sql) => {
      const created = await resolveOrCreateCommunity(sql, newOrgInput());
      if (!created.ok) throw new Error("create failed");
      expect(created.organisationKind).toBe("implicit");
      const input: ResolveCommunityInput = {
        organisation: { existingId: created.organisationId },
        community: { id: newId(), name: "Second", slug: slugOf("two"), typeKey: "church" },
      };
      const added = await resolveOrCreateCommunity(sql, input);
      expect(added).toEqual({
        ok: true,
        resumed: false,
        organisationId: created.organisationId,
        communityId: input.community.id,
        organisationKind: "explicit",
      });
      const kinds = await sql<{ kind: string }[]>`
        select kind from platform.organisations where id = ${created.organisationId}::uuid
      `;
      expect(kinds).toEqual([{ kind: "explicit" }]);
      expect(await listCommunityIds(sql, created.organisationId)).toHaveLength(2);
    });
  });

  it("resumes an exact repeat and refuses the same slug with a different name, type or organisation", async () => {
    await withPlatform(async (sql) => {
      await ensureType(sql, "chapel");
      const created = await resolveOrCreateCommunity(sql, newOrgInput({ several: true }));
      const elsewhere = await resolveOrCreateCommunity(sql, newOrgInput());
      if (!created.ok || !elsewhere.ok) throw new Error("create failed");
      const slug = slugOf("add");
      const make = (
        organisationId: string,
        override: { name?: string; typeKey?: string } = {},
      ): ResolveCommunityInput => ({
        organisation: { existingId: organisationId },
        community: {
          id: newId(),
          name: override.name ?? "Added",
          slug,
          typeKey: override.typeKey ?? "church",
        },
      });
      const first = await resolveOrCreateCommunity(sql, make(created.organisationId));
      if (!first.ok) throw new Error("add failed");
      expect(await resolveOrCreateCommunity(sql, make(created.organisationId))).toEqual({
        ...first,
        resumed: true,
      });
      const taken = { ok: false, error: "slug_taken" };
      expect(
        await resolveOrCreateCommunity(sql, make(created.organisationId, { name: "Else" })),
      ).toEqual(taken);
      expect(
        await resolveOrCreateCommunity(sql, make(created.organisationId, { typeKey: "chapel" })),
      ).toEqual(taken);
      expect(await resolveOrCreateCommunity(sql, make(elsewhere.organisationId))).toEqual(taken);
    });
  });

  it("answers not_found for a missing organisation and writes nothing", async () => {
    await withPlatform(async (sql) => {
      const input: ResolveCommunityInput = {
        organisation: { existingId: newId() },
        community: { id: newId(), name: "Orphan", slug: slugOf("orphan"), typeKey: "church" },
      };
      expect(await resolveOrCreateCommunity(sql, input)).toEqual({ ok: false, error: "not_found" });
      const rows =
        await sql`select 1 from platform.communities where id = ${input.community.id}::uuid`;
      expect(rows).toHaveLength(0);
    });
  });
});

async function waitForLockWaiters(sql: Sql, count: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const rows = await sql<{ n: number }[]>`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'
    `;
    if ((rows[0]?.n ?? 0) >= count) return;
    if (Date.now() > deadline) throw new Error("the two creates never reached the slug lock");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// Holds the slug lock on a third connection until both creates are waiting on it, so the two
// transactions genuinely overlap whatever the scheduler does.
async function raceCreates(
  inputs: [ResolveCommunityInput, ResolveCommunityInput],
  slugs: string[],
): Promise<
  [
    Awaited<ReturnType<typeof resolveOrCreateCommunity>>,
    Awaited<ReturnType<typeof resolveOrCreateCommunity>>,
  ]
> {
  const url = platformUrl(loadRuntime());
  const holder = createPlaintextPlatformSql(url);
  const first = createPlaintextPlatformSql(url);
  const second = createPlaintextPlatformSql(url);
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const held = holder.begin(async (tx) => {
      await lockSlugs(tx, slugs);
      locked();
      await gate;
    });
    await lockTaken;
    const a = resolveOrCreateCommunity(first, inputs[0]);
    const b = resolveOrCreateCommunity(second, inputs[1]);
    await waitForLockWaiters(holder, 2);
    release();
    await held;
    return [await a, await b];
  } finally {
    await Promise.all([holder, first, second].map((sql) => sql.end({ timeout: 1 })));
  }
}

describe("resolveOrCreateCommunity: concurrent creates", () => {
  it("two creates of one slug with different input end with one row and one slug_taken", async () => {
    for (let round = 0; round < 5; round += 1) {
      const a = newOrgInput();
      if (!("new" in a.organisation)) throw new Error("unreachable");
      const b: ResolveCommunityInput = {
        organisation: { new: { ...a.organisation.new, id: newId(), name: "Another name" } },
        community: { ...a.community, id: newId() },
      };
      const orgSlug = a.organisation.new.slug;
      const results = await raceCreates([a, b], [orgSlug, a.community.slug]);
      const oks = results.filter((result) => result.ok);
      const taken = results.filter((result) => !result.ok && result.error === "slug_taken");
      expect(oks).toHaveLength(1);
      expect(taken).toHaveLength(1);
      await withPlatform(async (sql) => {
        const orgs = await sql`
          select 1 from platform.organisations where slug = ${orgSlug}`;
        const coms = await sql`
          select 1 from platform.communities where slug = ${a.community.slug}`;
        expect(orgs).toHaveLength(1);
        expect(coms).toHaveLength(1);
      });
    }
  });

  it("two creates of one slug with identical input both answer the same ids", async () => {
    for (let round = 0; round < 5; round += 1) {
      const a = newOrgInput();
      if (!("new" in a.organisation)) throw new Error("unreachable");
      const b: ResolveCommunityInput = {
        organisation: { new: { ...a.organisation.new, id: newId() } },
        community: { ...a.community, id: newId() },
      };
      const [x, y] = await raceCreates([a, b], [a.organisation.new.slug, a.community.slug]);
      if (!x.ok || !y.ok) throw new Error(`expected both to succeed: ${JSON.stringify([x, y])}`);
      expect(x.organisationId).toBe(y.organisationId);
      expect(x.communityId).toBe(y.communityId);
      expect([x.resumed, y.resumed].sort()).toEqual([false, true]);
    }
  });

  it("two adds of different communities to one implicit organisation both succeed and it ends explicit", async () => {
    await withPlatform(async (sql) => {
      const created = await resolveOrCreateCommunity(sql, newOrgInput());
      if (!created.ok) throw new Error("create failed");
      const make = (slug: string): ResolveCommunityInput => ({
        organisation: { existingId: created.organisationId },
        community: { id: newId(), name: slug, slug, typeKey: "church" },
      });
      const s1 = slugOf("p1");
      const s2 = slugOf("p2");
      const [x, y] = await raceCreates([make(s1), make(s2)], [s1, s2]);
      expect(x.ok && y.ok).toBe(true);
      expect(await listCommunityIds(sql, created.organisationId)).toHaveLength(3);
      const kinds = await sql<{ kind: string }[]>`
        select kind from platform.organisations where id = ${created.organisationId}::uuid`;
      expect(kinds).toEqual([{ kind: "explicit" }]);
    });
  });
});

describe("updateCommunity", () => {
  it("changes the name and the type, and a type change leaves the pack as it was (D4)", async () => {
    await withPlatform(async (sql) => {
      await ensureType(sql, "chapel");
      const created = await resolveOrCreateCommunity(sql, newOrgInput());
      if (!created.ok) throw new Error("create failed");
      expect(
        await updateCommunity(sql, {
          communityId: created.communityId,
          name: "Renamed",
          typeKey: "chapel",
        }),
      ).toEqual({ ok: true });
      const rows = await sql<{ name: string; type_key: string; vertical_pack: string }[]>`
        select name, type_key, vertical_pack from platform.communities
        where id = ${created.communityId}::uuid`;
      expect(rows).toEqual([
        { name: "Renamed", type_key: "chapel", vertical_pack: "faith-church" },
      ]);
    });
  });

  it("does not copy the new type's default pack onto the community", async () => {
    // Only one pack exists, so the two cannot differ in a normal database. Inside a rolled-back
    // transaction, as the table owner, the pack checks are dropped and a second pack is made, so
    // a type change that also set the pack would show.
    const runtime = loadRuntime();
    const owner = createPlaintextDirectSql(runtime.productOnlyUrl);
    const rollback = new Error("rollback");
    try {
      await owner
        .begin(async (tx) => {
          await tx`alter table platform.community_types drop constraint community_types_pack`;
          await tx`alter table platform.communities drop constraint communities_vertical_pack`;
          await tx`insert into platform.community_types (key, label, default_vertical_pack, created_at)
            values ('other-pack-type', 'Other', 'other-pack', now())`;
          const created = await resolveOrCreateCommunity(tx, newOrgInput());
          if (!created.ok) throw new Error("create failed");
          expect(
            await updateCommunity(tx, {
              communityId: created.communityId,
              typeKey: "other-pack-type",
            }),
          ).toEqual({ ok: true });
          const rows = await tx<{ type_key: string; vertical_pack: string }[]>`
            select type_key, vertical_pack from platform.communities
            where id = ${created.communityId}::uuid`;
          expect(rows).toEqual([{ type_key: "other-pack-type", vertical_pack: "faith-church" }]);
          throw rollback;
        })
        .catch((error: unknown) => {
          if (error !== rollback) throw error;
        });
    } finally {
      await owner.end({ timeout: 1 });
    }
  });

  it("sets the pack only when asked, and refuses an unknown type, pack or name", async () => {
    await withPlatform(async (sql) => {
      const created = await resolveOrCreateCommunity(sql, newOrgInput());
      if (!created.ok) throw new Error("create failed");
      const id = created.communityId;
      expect(await updateCommunity(sql, { communityId: id, verticalPack: "faith-church" })).toEqual(
        {
          ok: true,
        },
      );
      expect(await updateCommunity(sql, { communityId: id, typeKey: "nope" })).toEqual({
        ok: false,
        error: "type_unknown",
      });
      expect(await updateCommunity(sql, { communityId: id, verticalPack: "faith-mosque" })).toEqual(
        { ok: false, error: "pack_unknown" },
      );
      expect(await updateCommunity(sql, { communityId: id, name: "" })).toEqual({
        ok: false,
        error: "name_invalid",
      });
      expect(await updateCommunity(sql, { communityId: newId(), name: "Ghost" })).toEqual({
        ok: false,
        error: "not_found",
      });
    });
  });
});
