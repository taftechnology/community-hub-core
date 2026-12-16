import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";

import { listDirectory } from "../public/index.js";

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

describe("listDirectory", () => {
  it("listDirectory returns only the directory fields", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextPlatformSql(platformUrl(runtime));
    const prefix = `dir-${newId().replaceAll("-", "").slice(-10)}`;
    const org1Id = newId();
    const org2Id = newId();
    const comm1Id = newId();
    const comm2Id = newId();
    const comm3Id = newId();

    try {
      const sentinel = new Error("rollback-sentinel");
      try {
        await sql.begin(async (tx) => {
          await tx`
            insert into platform.organisations (id, slug, region, kind, created_at) values
              (${org1Id}, ${`${prefix}-b`}, 'au', 'explicit', '2026-12-03T01:00:00Z'),
              (${org2Id}, ${`${prefix}-a`}, 'au', 'implicit', null)
          `;
          await tx`update platform.organisations set name = 'Org B' where id = ${org1Id}`;
          await tx`
            insert into platform.communities (id, organisation_id, slug, region, name) values
              (${comm1Id}, ${org1Id}, ${`${prefix}-b-2`}, 'au', 'Second'),
              (${comm2Id}, ${org1Id}, ${`${prefix}-b-1`}, 'au', null),
              (${comm3Id}, ${org2Id}, ${`${prefix}-a-1`}, 'au', null)
          `;

          await tx`
            update platform.communities
            set suspended_at = now(), suspended_reason = 'other'
            where id = ${comm1Id}
          `;

          const result = await listDirectory(tx);
          const orgs = result.organisations.filter((o) => o.slug.startsWith(prefix));

          expect(orgs).toHaveLength(2);
          expect(orgs[0]?.slug).toBe(`${prefix}-a`);
          expect(orgs[1]?.slug).toBe(`${prefix}-b`);

          for (const org of orgs) {
            expect(Object.keys(org)).toEqual([
              "id",
              "slug",
              "name",
              "kind",
              "region",
              "createdAt",
              "communities",
            ]);
          }

          // An organisation from before creation dates were kept has none; a dated one has an ISO time.
          expect(orgs[0]?.createdAt).toBeNull();
          expect(orgs[1]?.createdAt).toBe("2026-12-03T01:00:00.000Z");

          // A name of null is a community or organisation from before names existed.
          expect(orgs[0]?.name).toBeNull();
          expect(orgs[1]?.name).toBe("Org B");
          expect(orgs[0]?.communities).toHaveLength(1);
          expect(orgs[0]?.communities[0]?.slug).toBe(`${prefix}-a-1`);
          expect(Object.keys(orgs[0]!.communities[0]!)).toEqual([
            "id",
            "slug",
            "name",
            "typeKey",
            "typeLabel",
            "suspended",
          ]);

          expect(orgs[1]?.communities).toHaveLength(2);
          expect(orgs[1]?.communities[0]?.slug).toBe(`${prefix}-b-1`);
          expect(orgs[1]?.communities[1]?.slug).toBe(`${prefix}-b-2`);
          expect(Object.keys(orgs[1]!.communities[0]!)).toEqual([
            "id",
            "slug",
            "name",
            "typeKey",
            "typeLabel",
            "suspended",
          ]);
          expect(Object.keys(orgs[1]!.communities[1]!)).toEqual([
            "id",
            "slug",
            "name",
            "typeKey",
            "typeLabel",
            "suspended",
          ]);
          // The type label comes from the type list; a community made today has the default type.
          expect(orgs[1]?.communities[0]).toMatchObject({
            name: null,
            typeKey: "church",
            typeLabel: "Parish / church",
            suspended: false,
          });
          // Only the community with a suspension time is marked.
          expect(orgs[1]?.communities[1]).toMatchObject({ name: "Second", suspended: true });
          expect(orgs[0]?.communities[0]?.suspended).toBe(false);

          throw sentinel;
        });
      } catch (error) {
        if (error !== sentinel) {
          throw error;
        }
      }

      const capSentinel = new Error("rollback-sentinel");
      const capPrefix = `cap-${newId().replaceAll("-", "").slice(-10)}`;
      try {
        await sql.begin(async (tx) => {
          const ids = Array.from({ length: 501 }, () => newId());
          const slugs = Array.from(
            { length: 501 },
            (_, i) => `${capPrefix}-${i.toString(36).padStart(4, "0")}`,
          );
          await tx`
            insert into platform.organisations (id, slug, region, kind)
            select u.id, u.slug, 'au', 'implicit'
            from unnest(${ids}::uuid[], ${slugs}::text[]) as u(id, slug)
          `;
          const capResult = await listDirectory(tx);
          expect(capResult.organisations).toHaveLength(500);
          expect(capResult.truncated).toBe(true);
          throw capSentinel;
        });
      } catch (error) {
        if (error !== capSentinel) {
          throw error;
        }
      }
    } finally {
      await sql.end({ timeout: 1 });
    }
  });
});
