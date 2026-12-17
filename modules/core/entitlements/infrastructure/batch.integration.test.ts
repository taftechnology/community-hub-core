import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";
import { evaluate } from "@community-hub/entitlements-eval";
import { createImplicitOrganisation } from "@community-hub/tenancy";
import type { Sql } from "postgres";

import {
  assignPlan,
  grantOverride,
  listEntitledCommunities,
  setFeatureFlag,
  setToggle,
  upsertPlan,
} from "../public/index.js";
import { loadSnapshot } from "./snapshot.js";

type Runtime = { productOnlyUrl: string; passwords: { platform: string } };

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const KEY = "mobile.listing";
const now = new Date("2026-12-16T00:00:00.000Z");

function token(prefix: string): string {
  return `${prefix}${newId().replaceAll("-", "").slice(-12)}`;
}

describe("listEntitledCommunities", () => {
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

  async function make(plan: string | null) {
    const slug = token("b");
    const created = await createImplicitOrganisation(sql, {
      organisationSlug: slug,
      communitySlug: slug,
    });
    if (plan !== null) {
      await assignPlan(sql, { organisationId: created.organisationId, planKey: plan, now });
    }
    return { organisationId: created.organisationId, communityId: created.communityId };
  }

  async function oneAtATime(pair: { organisationId: string; communityId: string }) {
    const snapshot = await loadSnapshot(sql, { ...pair, now });
    return evaluate(snapshot, KEY, now).ok;
  }

  it("answers as loadSnapshot and evaluate do, for each way a key is held or lost", async () => {
    const withKey = token("p");
    const without = token("p");
    await upsertPlan(sql, { key: withKey, entitlements: [{ key: KEY, limit: null }] });
    await upsertPlan(sql, {
      key: without,
      entitlements: [{ key: "people.directory", limit: null }],
    });

    const entitled = await make(withKey);
    const noPlan = await make(null);
    const wrongPlan = await make(without);
    const overridden = await make(without);
    await grantOverride(sql, {
      organisationId: overridden.organisationId,
      key: KEY,
      expiresAt: new Date(now.getTime() + 86_400_000),
      now,
    });
    const flagged = await make(withKey);
    await setFeatureFlag(sql, {
      key: KEY,
      enabled: false,
      organisationId: null,
      communityId: flagged.communityId,
      planKey: null,
      region: null,
    });
    const toggledOff = await make(withKey);
    await setToggle(sql, {
      organisationId: toggledOff.organisationId,
      communityId: toggledOff.communityId,
      key: KEY,
      enabled: false,
      now,
    });

    const all = [entitled, noPlan, wrongPlan, overridden, flagged, toggledOff];
    const batch = await listEntitledCommunities(sql, { communities: all, key: KEY, now });
    for (const pair of all) {
      expect(batch.has(pair.communityId), pair.communityId).toBe(await oneAtATime(pair));
    }
    expect(batch.has(entitled.communityId)).toBe(true);
    expect(batch.has(overridden.communityId)).toBe(true);
    expect(batch.has(noPlan.communityId)).toBe(false);
    expect(batch.has(wrongPlan.communityId)).toBe(false);
    expect(batch.has(flagged.communityId)).toBe(false);
    expect(batch.has(toggledOff.communityId)).toBe(false);
  });

  it("runs the same number of statements whatever the list's length", async () => {
    const plan = token("p");
    await upsertPlan(sql, { key: plan, entitlements: [{ key: KEY, limit: null }] });
    const pairs = [await make(plan), await make(plan), await make(plan), await make(plan)];

    let count = 0;
    const counted = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      count += 1;
      return (sql as unknown as (s: TemplateStringsArray, ...v: unknown[]) => unknown)(
        strings,
        ...values,
      );
    }) as unknown as Sql;

    await listEntitledCommunities(counted, { communities: pairs.slice(0, 1), key: KEY, now });
    const one = count;
    count = 0;
    await listEntitledCommunities(counted, { communities: pairs, key: KEY, now });
    expect(count).toBe(one);
    expect(one).toBe(6);
  });

  it("returns nothing and runs nothing for an empty list", async () => {
    let count = 0;
    const counted = (() => {
      count += 1;
    }) as unknown as Sql;
    expect((await listEntitledCommunities(counted, { communities: [], key: KEY, now })).size).toBe(
      0,
    );
    expect(count).toBe(0);
  });

  it("throws when a read fails, and never answers no for an error", async () => {
    const failing = (() => Promise.reject(new Error("synthetic failure"))) as unknown as Sql;
    await expect(
      listEntitledCommunities(failing, {
        communities: [{ organisationId: newId(), communityId: newId() }],
        key: KEY,
        now,
      }),
    ).rejects.toThrow("synthetic failure");
  });
});
