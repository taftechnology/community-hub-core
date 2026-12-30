import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";
import { createImplicitOrganisation } from "@community-hub/tenancy";
import type { Sql } from "postgres";

import {
  assignPlan,
  grantOverride,
  hasPlan,
  setOrganisationAddOns,
  upsertAddOn,
  upsertPlan,
} from "../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const NOW = new Date("2026-10-12T00:00:00.000Z");
const LATER = new Date("2026-11-12T00:00:00.000Z");

function token(prefix: string): string {
  return `${prefix}${newId().replaceAll("-", "").slice(-12)}`;
}

describe("hasPlan", () => {
  let sql: Sql;

  beforeAll(async () => {
    const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
    const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    const password = encodeURIComponent(runtime.passwords.platform);
    sql = createPlaintextPlatformSql(
      `postgres://platform:${password}@127.0.0.1:5432/hub_product_only`,
    );
  });

  afterAll(async () => {
    await sql.end({ timeout: 1 });
  });

  async function organisation(): Promise<string> {
    const slug = token("s");
    const created = await createImplicitOrganisation(sql, {
      organisationSlug: slug,
      communitySlug: slug,
    });
    return created.organisationId;
  }

  it("is false for an organisation with no plan, add-on or exception", async () => {
    expect(await hasPlan(sql, await organisation(), NOW)).toBe(false);
  });

  it("is true with a plan, even one that holds no module the admin lists", async () => {
    const organisationId = await organisation();
    const key = token("p");
    await upsertPlan(sql, { key, entitlements: [{ key: "communications.sms", limit: null }] });
    await assignPlan(sql, { organisationId, planKey: key, now: NOW });
    expect(await hasPlan(sql, organisationId, NOW)).toBe(true);
  });

  it("is true with an add-on alone", async () => {
    const organisationId = await organisation();
    const key = token("a");
    await upsertAddOn(sql, { key, entitlements: [{ key: "communications.sms", limit: null }] });
    await setOrganisationAddOns(sql, { organisationId, addOnKeys: [key], now: NOW });
    expect(await hasPlan(sql, organisationId, NOW)).toBe(true);
  });

  it("is true while an exception runs, and false once it has expired", async () => {
    const organisationId = await organisation();
    await grantOverride(sql, {
      organisationId,
      key: "module.giving",
      expiresAt: LATER,
      now: NOW,
    });
    expect(await hasPlan(sql, organisationId, NOW)).toBe(true);
    expect(await hasPlan(sql, organisationId, LATER)).toBe(false);
  });
});
