import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";

import {
  findCommunityOrganisationId,
  getOrganisation,
  resolveOrCreateCommunity,
  updateOrganisation,
} from "../public/index.js";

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
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("organisations", () => {
  it("reads an organisation with its communities, type label and pack, and nothing else", async () => {
    const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      const slug = `det-${newId().replaceAll("-", "").slice(-10)}`;
      const created = await resolveOrCreateCommunity(sql, {
        organisation: { new: { id: newId(), name: "Detail Org", slug, several: true } },
        community: { id: newId(), name: "Detail Com", slug: `${slug}-c`, typeKey: "church" },
      });
      if (!created.ok) throw new Error("create failed");
      const org = await getOrganisation(sql, created.organisationId);
      expect(org).toEqual({
        id: created.organisationId,
        slug,
        name: "Detail Org",
        kind: "explicit",
        region: "au",
        // A new organisation gets its creation time from the column default.
        createdAt: expect.any(Date),
        communities: [
          {
            id: created.communityId,
            slug: `${slug}-c`,
            name: "Detail Com",
            typeKey: "church",
            typeLabel: "Parish / church",
            verticalPack: "faith-church",
            suspendedAt: null,
            suspendedReason: null,
          },
        ],
      });
      expect(await getOrganisation(sql, newId())).toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("finds the organisation a community belongs to, and nothing for a missing or malformed id", async () => {
    const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      const slug = `fco-${newId().replaceAll("-", "").slice(-10)}`;
      const created = await resolveOrCreateCommunity(sql, {
        organisation: { new: { id: newId(), name: "Find Org", slug, several: false } },
        community: { id: newId(), name: "Find Com", slug: `${slug}-c`, typeKey: "church" },
      });
      if (!created.ok) throw new Error("create failed");
      expect(await findCommunityOrganisationId(sql, created.communityId)).toBe(
        created.organisationId,
      );
      expect(await findCommunityOrganisationId(sql, newId())).toBeNull();
      expect(await findCommunityOrganisationId(sql, "not-a-uuid")).toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("renames an organisation, refuses a bad name, and answers not_found for a missing one", async () => {
    const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      const slug = `ren-${newId().replaceAll("-", "").slice(-10)}`;
      const created = await resolveOrCreateCommunity(sql, {
        organisation: { new: { id: newId(), name: "Before", slug, several: false } },
        community: { id: newId(), name: "Com", slug: `${slug}-c`, typeKey: "church" },
      });
      if (!created.ok) throw new Error("create failed");
      expect(
        await updateOrganisation(sql, { organisationId: created.organisationId, name: "After" }),
      ).toEqual({ ok: true });
      expect((await getOrganisation(sql, created.organisationId))?.name).toBe("After");
      expect(
        await updateOrganisation(sql, { organisationId: created.organisationId, name: "" }),
      ).toEqual({ ok: false, error: "name_invalid" });
      expect((await getOrganisation(sql, created.organisationId))?.name).toBe("After");
      expect(await updateOrganisation(sql, { organisationId: newId(), name: "Ghost" })).toEqual({
        ok: false,
        error: "not_found",
      });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });
});
