import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";

import {
  createCommunityType,
  listCommunityTypes,
  resolveOrCreateCommunity,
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

function suffix(): string {
  return newId().replaceAll("-", "").slice(-8);
}

describe("community types", () => {
  it("lists the seeded church type, and counts communities per type", async () => {
    const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      const key = `kind-${suffix()}`;
      expect(
        await createCommunityType(sql, {
          key,
          label: "Test kind",
          defaultVerticalPack: "faith-church",
        }),
      ).toEqual({ ok: true });
      const before = await listCommunityTypes(sql);
      const church = before.find((type) => type.key === "church");
      expect(church).toMatchObject({
        key: "church",
        label: "Parish / church",
        defaultVerticalPack: "faith-church",
      });
      expect(before.find((type) => type.key === key)).toEqual({
        key,
        label: "Test kind",
        defaultVerticalPack: "faith-church",
        communityCount: 0,
      });

      for (let i = 0; i < 2; i += 1) {
        const slug = `cnt-${suffix()}`;
        const made = await resolveOrCreateCommunity(sql, {
          organisation: { new: { id: newId(), name: "Org", slug, several: false } },
          community: { id: newId(), name: "Com", slug: `${slug}-c`, typeKey: key },
        });
        expect(made.ok).toBe(true);
      }
      const after = await listCommunityTypes(sql);
      expect(after.find((type) => type.key === key)?.communityCount).toBe(2);
      expect(after.find((type) => type.key === "church")?.communityCount).toBe(
        church?.communityCount ?? 0,
      );
      expect(after.map((type) => type.key)).toEqual([...after.map((type) => type.key)].sort());
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("refuses a duplicate key, including the seeded one, and leaves the first untouched", async () => {
    const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      const key = `dup-${suffix()}`;
      const type = { key, label: "First", defaultVerticalPack: "faith-church" };
      expect(await createCommunityType(sql, type)).toEqual({ ok: true });
      expect(await createCommunityType(sql, { ...type, label: "Second" })).toEqual({
        ok: false,
        error: "key_taken",
      });
      expect(await createCommunityType(sql, { ...type, key: "church" })).toEqual({
        ok: false,
        error: "key_taken",
      });
      const listed = await listCommunityTypes(sql);
      expect(listed.find((entry) => entry.key === key)?.label).toBe("First");
      expect(listed.find((entry) => entry.key === "church")?.label).toBe("Parish / church");
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("two creates of one new key at once end with one row and one key_taken", async () => {
    const url = platformUrl(loadRuntime());
    const a = createPlaintextPlatformSql(url);
    const b = createPlaintextPlatformSql(url);
    try {
      for (let round = 0; round < 5; round += 1) {
        const key = `race-${suffix()}`;
        const results = await Promise.all([
          createCommunityType(a, { key, label: "A", defaultVerticalPack: "faith-church" }),
          createCommunityType(b, { key, label: "B", defaultVerticalPack: "faith-church" }),
        ]);
        expect(results.filter((result) => result.ok)).toHaveLength(1);
        expect(results.filter((result) => !result.ok && result.error === "key_taken")).toHaveLength(
          1,
        );
      }
    } finally {
      await Promise.all([a.end({ timeout: 1 }), b.end({ timeout: 1 })]);
    }
  });

  it("refuses a bad key, label or pack with a typed error and writes nothing", async () => {
    const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      const ok = { key: `fine-${suffix()}`, label: "Fine", defaultVerticalPack: "faith-church" };
      expect(await createCommunityType(sql, { ...ok, key: "Bad Key" })).toEqual({
        ok: false,
        error: "key_invalid",
      });
      expect(await createCommunityType(sql, { ...ok, label: "" })).toEqual({
        ok: false,
        error: "label_invalid",
      });
      expect(await createCommunityType(sql, { ...ok, label: "x".repeat(61) })).toEqual({
        ok: false,
        error: "label_invalid",
      });
      expect(await createCommunityType(sql, { ...ok, defaultVerticalPack: "nope" })).toEqual({
        ok: false,
        error: "pack_unknown",
      });
      expect((await listCommunityTypes(sql)).find((type) => type.key === ok.key)).toBeUndefined();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });
});
