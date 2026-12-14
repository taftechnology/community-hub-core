import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";
import type { Sql } from "postgres";

import {
  allocateAll,
  allocateNewCommunity,
  assignPlan,
  entitledKeys,
  grantOverride,
  revokeOverride,
  setAllocation,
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

const NOW = new Date("2026-12-14T00:00:00.000Z");
const LATER = new Date("2027-12-14T00:00:00.000Z");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function platformUrl(runtime: Runtime): string {
  const password = encodeURIComponent(runtime.passwords.platform);
  return `postgres://platform:${password}@127.0.0.1:5432/hub_product_only`;
}

function token(prefix: string): string {
  return `${prefix}${newId().replaceAll("-", "").slice(-12)}`;
}

let sql: Sql;
let second: Sql;

async function organisation(communities: number): Promise<{ orgId: string; ids: string[] }> {
  const orgId = newId();
  await sql`
    insert into platform.organisations (id, slug, region, kind)
    values (${orgId}::uuid, ${token("org-")}, 'au', 'explicit')
  `;
  const ids: string[] = [];
  for (let i = 0; i < communities; i += 1) {
    const id = newId();
    await sql`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${id}::uuid, ${orgId}::uuid, ${token("c-")}, 'au')
    `;
    ids.push(id);
  }
  return { orgId, ids };
}

async function allocations(communityId: string): Promise<string[]> {
  const rows = await sql<{ entitlement_key: string }[]>`
    select entitlement_key from platform.community_allocations
    where community_id = ${communityId}::uuid order by entitlement_key
  `;
  return rows.map((row) => row.entitlement_key);
}

async function plan(entitlements: string[]): Promise<string> {
  const key = token("p");
  await upsertPlan(sql, { key, entitlements: entitlements.map((k) => ({ key: k, limit: null })) });
  return key;
}

async function addOn(entitlements: string[]): Promise<string> {
  const key = token("o");
  await upsertAddOn(sql, { key, entitlements: entitlements.map((k) => ({ key: k, limit: null })) });
  return key;
}

describe("entitlement writes keep operator choices", () => {
  beforeAll(async () => {
    const runtime = loadRuntime();
    const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    sql = createPlaintextPlatformSql(platformUrl(runtime));
    second = createPlaintextPlatformSql(platformUrl(runtime));
  });

  afterAll(async () => {
    await sql.end({ timeout: 1 });
    await second.end({ timeout: 1 });
  });

  it("keeps a removal across a plan change, adds new keys everywhere and drops lost keys", async () => {
    const { orgId, ids } = await organisation(2);
    const [c1, c2] = ids as [string, string];
    const starter = await plan(["a.one", "a.two"]);
    const growth = await plan(["a.two", "a.three", "a.four"]);
    await assignPlan(sql, { organisationId: orgId, planKey: starter, now: NOW });
    expect(await allocations(c1)).toEqual(["a.one", "a.two"]);
    await setAllocation(sql, {
      organisationId: orgId,
      communityId: c1,
      entitlementKey: "a.two",
      allocated: false,
      now: NOW,
    });

    const affected = await assignPlan(sql, { organisationId: orgId, planKey: growth, now: NOW });

    expect([...affected].sort()).toEqual([c1, c2].sort());
    expect(await allocations(c1)).toEqual(["a.four", "a.three"]);
    expect(await allocations(c2)).toEqual(["a.four", "a.three", "a.two"]);
  });

  it("gives every community a key it regains after losing it", async () => {
    const { orgId, ids } = await organisation(2);
    const [c1, c2] = ids as [string, string];
    const has = await plan(["b.one", "b.two"]);
    const lacks = await plan(["b.two"]);
    await assignPlan(sql, { organisationId: orgId, planKey: has, now: NOW });
    await setAllocation(sql, {
      organisationId: orgId,
      communityId: c1,
      entitlementKey: "b.one",
      allocated: false,
      now: NOW,
    });
    await assignPlan(sql, { organisationId: orgId, planKey: lacks, now: NOW });
    expect(await allocations(c2)).toEqual(["b.two"]);
    await assignPlan(sql, { organisationId: orgId, planKey: has, now: NOW });
    expect(await allocations(c1)).toEqual(["b.one", "b.two"]);
    expect(await allocations(c2)).toEqual(["b.one", "b.two"]);
  });

  it("sets and clears add-ons, changing only the keys that change", async () => {
    const { orgId, ids } = await organisation(2);
    const [c1, c2] = ids as [string, string];
    const base = await plan(["c.base"]);
    const extra = await addOn(["c.extra"]);
    const other = await addOn(["c.other"]);
    await assignPlan(sql, { organisationId: orgId, planKey: base, now: NOW });
    await setAllocation(sql, {
      organisationId: orgId,
      communityId: c1,
      entitlementKey: "c.base",
      allocated: false,
      now: NOW,
    });

    await setOrganisationAddOns(sql, {
      organisationId: orgId,
      addOnKeys: [extra, other],
      now: NOW,
    });
    expect(await allocations(c1)).toEqual(["c.extra", "c.other"]);
    expect(await allocations(c2)).toEqual(["c.base", "c.extra", "c.other"]);

    await setOrganisationAddOns(sql, { organisationId: orgId, addOnKeys: [other], now: NOW });
    expect(await allocations(c2)).toEqual(["c.base", "c.other"]);

    await setOrganisationAddOns(sql, { organisationId: orgId, addOnKeys: [], now: NOW });
    expect(await allocations(c1)).toEqual([]);
    expect(await allocations(c2)).toEqual(["c.base"]);
    expect([...(await entitledKeys(sql, orgId, NOW))]).toEqual(["c.base"]);
  });

  it("refuses an unknown add-on and changes nothing", async () => {
    const { orgId, ids } = await organisation(1);
    const base = await plan(["d.base"]);
    const extra = await addOn(["d.extra"]);
    await assignPlan(sql, { organisationId: orgId, planKey: base, now: NOW });
    await setOrganisationAddOns(sql, { organisationId: orgId, addOnKeys: [extra], now: NOW });
    await expect(
      setOrganisationAddOns(sql, { organisationId: orgId, addOnKeys: ["nosuchaddon"], now: NOW }),
    ).rejects.toMatchObject({ code: "unknown_add_on" });
    expect(await allocations(ids[0]!)).toEqual(["d.base", "d.extra"]);
  });

  it("grants an exception to every community, and revoking it keeps a key the plan still holds", async () => {
    const { orgId, ids } = await organisation(2);
    const [c1, c2] = ids as [string, string];
    const base = await plan(["e.plan"]);
    await assignPlan(sql, { organisationId: orgId, planKey: base, now: NOW });

    await grantOverride(sql, { organisationId: orgId, key: "e.extra", expiresAt: LATER, now: NOW });
    expect(await allocations(c1)).toEqual(["e.extra", "e.plan"]);
    expect(await allocations(c2)).toEqual(["e.extra", "e.plan"]);

    await grantOverride(sql, { organisationId: orgId, key: "e.plan", expiresAt: LATER, now: NOW });
    await setAllocation(sql, {
      organisationId: orgId,
      communityId: c1,
      entitlementKey: "e.plan",
      allocated: false,
      now: NOW,
    });
    await revokeOverride(sql, { organisationId: orgId, entitlementKey: "e.plan", now: NOW });
    expect(await allocations(c1)).toEqual(["e.extra"]);
    expect(await allocations(c2)).toEqual(["e.extra", "e.plan"]);

    await revokeOverride(sql, { organisationId: orgId, entitlementKey: "e.extra", now: NOW });
    expect(await allocations(c1)).toEqual([]);
    expect(await allocations(c2)).toEqual(["e.plan"]);
    // revoking what is not there is a no-op
    await revokeOverride(sql, { organisationId: orgId, entitlementKey: "e.extra", now: NOW });
  });

  it("grants again after an exception expired on its own", async () => {
    const { orgId, ids } = await organisation(1);
    const soon = new Date(NOW.getTime() + 86_400_000);
    await grantOverride(sql, { organisationId: orgId, key: "f.extra", expiresAt: soon, now: NOW });
    expect(await allocations(ids[0]!)).toEqual(["f.extra"]);
    const after = new Date(soon.getTime() + 1000);
    await grantOverride(sql, {
      organisationId: orgId,
      key: "f.extra",
      expiresAt: LATER,
      now: after,
    });
    expect(await allocations(ids[0]!)).toEqual(["f.extra"]);
    const rows = await sql<{ expires_at: Date }[]>`
      select expires_at from platform.entitlement_overrides where organisation_id = ${orgId}::uuid
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.expires_at).toEqual(LATER);
  });

  it("refuses a community from another organisation and a key that is not entitled", async () => {
    const a = await organisation(1);
    const b = await organisation(1);
    const base = await plan(["g.one"]);
    await assignPlan(sql, { organisationId: a.orgId, planKey: base, now: NOW });
    await assignPlan(sql, { organisationId: b.orgId, planKey: base, now: NOW });
    await setAllocation(sql, {
      organisationId: b.orgId,
      communityId: b.ids[0]!,
      entitlementKey: "g.one",
      allocated: false,
      now: NOW,
    });

    await expect(
      setAllocation(sql, {
        organisationId: a.orgId,
        communityId: b.ids[0]!,
        entitlementKey: "g.one",
        allocated: true,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await allocations(b.ids[0]!)).toEqual([]);

    await expect(
      setAllocation(sql, {
        organisationId: a.orgId,
        communityId: a.ids[0]!,
        entitlementKey: "g.nope",
        allocated: true,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "not_entitled" });
    await expect(
      setAllocation(sql, {
        organisationId: newId(),
        communityId: a.ids[0]!,
        entitlementKey: "g.one",
        allocated: true,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("allocates and removes one key idempotently and leaves the toggle row", async () => {
    const { orgId, ids } = await organisation(1);
    const c1 = ids[0]!;
    const base = await plan(["h.one"]);
    await assignPlan(sql, { organisationId: orgId, planKey: base, now: NOW });
    await sql`
      insert into platform.community_toggles (community_id, entitlement_key, enabled)
      values (${c1}::uuid, 'h.one', false)
    `;
    const input = { organisationId: orgId, communityId: c1, entitlementKey: "h.one", now: NOW };
    await setAllocation(sql, { ...input, allocated: false });
    await setAllocation(sql, { ...input, allocated: false });
    expect(await allocations(c1)).toEqual([]);
    await setAllocation(sql, { ...input, allocated: true });
    await setAllocation(sql, { ...input, allocated: true });
    expect(await allocations(c1)).toEqual(["h.one"]);
    const toggles = await sql`
      select 1 from platform.community_toggles where community_id = ${c1}::uuid
    `;
    expect(toggles).toHaveLength(1);
  });

  it("refills every removed key with allocateAll and never touches a toggle", async () => {
    const { orgId, ids } = await organisation(2);
    const [c1, c2] = ids as [string, string];
    const base = await plan(["i.one", "i.two"]);
    await assignPlan(sql, { organisationId: orgId, planKey: base, now: NOW });
    await setAllocation(sql, {
      organisationId: orgId,
      communityId: c1,
      entitlementKey: "i.one",
      allocated: false,
      now: NOW,
    });
    await sql`
      insert into platform.community_toggles (community_id, entitlement_key, enabled)
      values (${c2}::uuid, 'i.two', false)
    `;
    const affected = await allocateAll(sql, { organisationId: orgId, now: NOW });
    expect([...affected].sort()).toEqual([c1, c2].sort());
    expect(await allocations(c1)).toEqual(["i.one", "i.two"]);
    expect(await allocations(c2)).toEqual(["i.one", "i.two"]);
    const toggles = await sql<{ community_id: string }[]>`
      select community_id from platform.community_toggles where community_id in (${c1}::uuid, ${c2}::uuid)
    `;
    expect(toggles.map((row) => row.community_id)).toEqual([c2]);
  });

  it("gives a new community every entitled key, again without error, and refuses a stranger", async () => {
    const { orgId } = await organisation(1);
    const base = await plan(["j.one", "j.two"]);
    await assignPlan(sql, { organisationId: orgId, planKey: base, now: NOW });
    const newCommunity = newId();
    await sql`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${newCommunity}::uuid, ${orgId}::uuid, ${token("c-")}, 'au')
    `;
    await allocateNewCommunity(sql, { organisationId: orgId, communityId: newCommunity, now: NOW });
    await allocateNewCommunity(sql, { organisationId: orgId, communityId: newCommunity, now: NOW });
    expect(await allocations(newCommunity)).toEqual(["j.one", "j.two"]);
    const other = await organisation(1);
    await expect(
      allocateNewCommunity(sql, {
        organisationId: orgId,
        communityId: other.ids[0]!,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("never touches toggle rows on a plan change", async () => {
    const { orgId, ids } = await organisation(1);
    const c1 = ids[0]!;
    const has = await plan(["k.one"]);
    const lacks = await plan(["k.two"]);
    await assignPlan(sql, { organisationId: orgId, planKey: has, now: NOW });
    await sql`
      insert into platform.community_toggles (community_id, entitlement_key, enabled)
      values (${c1}::uuid, 'k.one', false)
    `;
    await assignPlan(sql, { organisationId: orgId, planKey: lacks, now: NOW });
    const toggles =
      await sql`select 1 from platform.community_toggles where community_id = ${c1}::uuid`;
    expect(toggles).toHaveLength(1);
  });

  it("makes a writer wait for the organisation lock", async () => {
    const { orgId } = await organisation(1);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const hasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = second.begin(async (tx) => {
      await tx`select id from platform.organisations where id = ${orgId}::uuid for update`;
      locked();
      await held;
    });
    await hasLock;
    let finished = false;
    const write = grantOverride(sql, {
      organisationId: orgId,
      key: "l.extra",
      expiresAt: LATER,
      now: NOW,
    }).then(() => {
      finished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(finished).toBe(false);
    release();
    await holder;
    await write;
    expect(finished).toBe(true);
  });

  it("leaves a result that matches the last write when two connections race", async () => {
    for (let round = 0; round < 8; round += 1) {
      const { orgId, ids } = await organisation(2);
      await grantOverride(sql, {
        organisationId: orgId,
        key: "m.extra",
        expiresAt: LATER,
        now: NOW,
      });
      await Promise.all([
        revokeOverride(sql, { organisationId: orgId, entitlementKey: "m.extra", now: NOW }),
        grantOverride(second, {
          organisationId: orgId,
          key: "m.extra",
          expiresAt: LATER,
          now: NOW,
        }),
      ]);
      const overrides = await sql`
        select 1 from platform.entitlement_overrides
        where organisation_id = ${orgId}::uuid and entitlement_key = 'm.extra'
      `;
      for (const id of ids) {
        expect(await allocations(id), `round ${round}`).toEqual(
          overrides.length > 0 ? ["m.extra"] : [],
        );
      }
    }
  });
});
