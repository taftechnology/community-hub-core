import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";
import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";

import { purgeDeletedLifeEvents } from "../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);
const REQUEST_ID = "22222222-2222-4222-8222-222222222222";
const FAKE_SEALED = Buffer.from("synthetic");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

type Scope = { orgId: string; communityId: string };

describe("purgeDeletedLifeEvents", () => {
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

  // A community in its own organisation, with one family.
  // With `sameOrgAs`, a second community in that organisation.
  async function tenant(sameOrgAs?: Scope): Promise<Scope & { householdId: string }> {
    const orgId = sameOrgAs?.orgId ?? newId();
    const communityId = newId();
    const householdId = newId();
    await platform.begin(async (tx) => {
      if (sameOrgAs === undefined) {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgId}, ${`event-purge-${orgId}`}, 'au', 'implicit')
        `;
      }
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}, ${orgId}, ${`event-purge-${communityId}`}, 'au')
      `;
    });
    await withAppTransaction(direct, { orgId, communityId }, async (tx) => {
      await tx`
        insert into app.households (id, org_id, community_id)
        values (${householdId}, ${orgId}, ${communityId})
      `;
    });
    return { orgId, communityId, householdId };
  }

  // A family event, hidden for the given hours when one is given.
  async function event(t: Scope & { householdId: string }, hours?: number): Promise<string> {
    const id = newId();
    await withAppTransaction(direct, t, async (tx) => {
      await tx`
        insert into app.life_events
          (id, org_id, community_id, household_id, version, event_type, event_date)
        values (${id}, ${t.orgId}, ${t.communityId}, ${t.householdId}, 1,
                ${FAKE_SEALED}, ${FAKE_SEALED})
      `;
      if (hours !== undefined) {
        await tx.unsafe("ALTER TABLE app.life_events DISABLE TRIGGER USER");
        await tx`
          update app.life_events
          set deleted_at = now() - (${hours} * interval '1 hour'), deleted_by = ${newId()}::uuid
          where id = ${id}
        `;
        await tx.unsafe("ALTER TABLE app.life_events ENABLE TRIGGER USER");
      }
    });
    return id;
  }

  const purge = (scope: Scope) =>
    withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, (tx) => purgeDeletedLifeEvents(tx, 50)),
    );

  async function remaining(t: Scope): Promise<string[]> {
    const rows = await direct<{ id: string }[]>`
      select id::text as id from app.life_events
      where org_id = ${t.orgId}::uuid and community_id = ${t.communityId}::uuid
      order by id
    `;
    return rows.map((row) => row.id);
  }

  async function audits(t: Scope) {
    return direct<{ actor_kind: string; actor_id: string | null; target_ids: string[] }[]>`
      select actor_kind, actor_id::text as actor_id, target_ids::text[] as target_ids
      from app.audit_events
      where org_id = ${t.orgId}::uuid and action = 'people.life_event.purged'
    `;
  }

  it("registers the purged audit action and purpose", () => {
    expect(isAuditAction("people.life_event.purged")).toBe(true);
    expect(isAuditPurpose("people.life_event.purged")).toBe(true);
  });

  it("purges a due event and writes one system audit row with its id, leaving other communities and organisations", async () => {
    const home = await tenant();
    const other = await tenant();
    const sibling = await tenant(home);
    const siblingDue = await event(sibling, 721);
    const due = await event(home, 721);
    const inside = await event(home, 719);
    const visible = await event(home);
    const otherDue = await event(other, 721);

    expect(await purge(home)).toEqual([due]);
    expect(await remaining(home)).toEqual([inside, visible].sort());
    expect(await remaining(sibling)).toEqual([siblingDue]);
    expect(await remaining(other)).toEqual([otherDue]);
    // Audit rows are read by organisation, so this also shows none was written for the sibling.
    expect(await audits(home)).toEqual([
      { actor_kind: "system", actor_id: null, target_ids: [due] },
    ]);
    expect(await audits(other)).toEqual([]);
  });

  it("does nothing, with no audit row, when none is due", async () => {
    const home = await tenant();
    const inside = await event(home, 719);
    const visible = await event(home);

    expect(await purge(home)).toEqual([]);
    expect(await remaining(home)).toEqual([inside, visible].sort());
    expect(await audits(home)).toEqual([]);
  });
});
