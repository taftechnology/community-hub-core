import { newId } from "@community-hub/db";
import { listCommunityIds } from "@community-hub/tenancy";
import type { Sql, TransactionSql } from "postgres";

import { EntitlementError } from "../domain/error.js";
import { parseEntitlementKey, parsePlanKey } from "../domain/keys.js";
import { clearSnapshotCache, clearSnapshotPair } from "./snapshot.js";

type EntitlementLimit = {
  key: string;
  limit: number | null;
};

type CatalogueKind = "plan" | "add_on";

function parseLimits(entitlements: EntitlementLimit[]): EntitlementLimit[] {
  const seen = new Set<string>();
  return entitlements.map((entry) => {
    const key = parseEntitlementKey(entry.key);
    if (seen.has(key)) {
      throw new EntitlementError("invalid_key");
    }
    seen.add(key);
    if (
      entry.limit !== null &&
      (typeof entry.limit !== "number" || !Number.isInteger(entry.limit) || entry.limit < 0)
    ) {
      throw new EntitlementError("invalid_limit");
    }
    return { key, limit: entry.limit };
  });
}

function requireFuture(expiresAt: Date, now: Date): void {
  if (
    !(expiresAt instanceof Date) ||
    !(now instanceof Date) ||
    Number.isNaN(expiresAt.getTime()) ||
    Number.isNaN(now.getTime()) ||
    !(expiresAt > now)
  ) {
    throw new EntitlementError("invalid_expiry");
  }
}

async function upsertCatalogue(
  sql: Sql,
  kind: CatalogueKind,
  key: string,
  entitlements: EntitlementLimit[],
): Promise<void> {
  const parsedKey = parsePlanKey(key);
  const rows = parseLimits(entitlements);
  await sql.begin(async (tx) => {
    const existing =
      kind === "plan"
        ? await tx<{ id: string }[]>`select id from platform.plans where key = ${parsedKey}`
        : await tx<{ id: string }[]>`select id from platform.add_ons where key = ${parsedKey}`;
    let catalogueId = existing[0]?.id;
    if (catalogueId === undefined) {
      catalogueId = newId();
      if (kind === "plan") {
        await tx`insert into platform.plans (id, key) values (${catalogueId}, ${parsedKey})`;
      } else {
        await tx`insert into platform.add_ons (id, key) values (${catalogueId}, ${parsedKey})`;
      }
    }
    if (kind === "plan") {
      await tx`
        delete from platform.plan_entitlements
        where plan_id = ${catalogueId}::uuid
      `;
    } else {
      await tx`
        delete from platform.add_on_entitlements
        where add_on_id = ${catalogueId}::uuid
      `;
    }
    for (const row of rows) {
      if (kind === "plan") {
        await tx`
          insert into platform.plan_entitlements (plan_id, entitlement_key, limit_value)
          values (${catalogueId}::uuid, ${row.key}, ${row.limit})
        `;
      } else {
        await tx`
          insert into platform.add_on_entitlements (add_on_id, entitlement_key, limit_value)
          values (${catalogueId}::uuid, ${row.key}, ${row.limit})
        `;
      }
    }
  });
}

export async function upsertPlan(
  sql: Sql,
  input: { key: string; entitlements: EntitlementLimit[] },
): Promise<void> {
  await upsertCatalogue(sql, "plan", input.key, input.entitlements);
  clearSnapshotCache();
}

export async function upsertAddOn(
  sql: Sql,
  input: { key: string; entitlements: EntitlementLimit[] },
): Promise<void> {
  await upsertCatalogue(sql, "add_on", input.key, input.entitlements);
  clearSnapshotCache();
}

type Tx = TransactionSql;

/**
 * The first statement of every writer on an organisation: it takes the organisation row lock, so two
 * changes to one organisation run one after the other and each reads settled sets.
 */
async function lockOrganisation(tx: Tx, organisationId: string): Promise<void> {
  const rows = await tx<{ id: string }[]>`
    select id from platform.organisations where id = ${organisationId}::uuid for update
  `;
  if (rows.length === 0) {
    throw new EntitlementError("not_found");
  }
}

/** The keys an organisation is entitled to: its plan, its add-ons and its unexpired contract exceptions. */
export async function entitledKeys(
  tx: Sql | Tx,
  organisationId: string,
  now: Date,
): Promise<Set<string>> {
  const rows = await tx<{ entitlement_key: string }[]>`
    select granted.entitlement_key
    from platform.organisation_plans assigned
    join platform.plan_entitlements granted on granted.plan_id = assigned.plan_id
    where assigned.organisation_id = ${organisationId}::uuid
    union
    select granted.entitlement_key
    from platform.organisation_add_ons assigned
    join platform.add_on_entitlements granted on granted.add_on_id = assigned.add_on_id
    where assigned.organisation_id = ${organisationId}::uuid
    union
    select entitlement_key
    from platform.entitlement_overrides
    where organisation_id = ${organisationId}::uuid
      and expires_at > ${now}
  `;
  return new Set(rows.map((row) => row.entitlement_key));
}

async function communityIdsOf(tx: Tx, organisationId: string): Promise<string[]> {
  return listCommunityIds(tx as unknown as Sql, organisationId);
}

/**
 * Applies a change in entitlement to every community and keeps every other row as it was:
 * a key lost is removed from every community, a key gained is allocated to every community
 * (an existing row is left alone), and nothing else moves. Toggle rows are never touched.
 */
async function reconcile(
  tx: Tx,
  organisationId: string,
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
): Promise<string[]> {
  const communityIds = await communityIdsOf(tx, organisationId);
  const lost = [...before].filter((key) => !after.has(key));
  const gained = [...after].filter((key) => !before.has(key));
  for (const communityId of communityIds) {
    for (const key of lost) {
      await tx`
        delete from platform.community_allocations
        where community_id = ${communityId}::uuid and entitlement_key = ${key}
      `;
    }
    for (const key of gained) {
      await tx`
        insert into platform.community_allocations (community_id, entitlement_key)
        values (${communityId}::uuid, ${key})
        on conflict do nothing
      `;
    }
  }
  return communityIds;
}

function clearPairs(organisationId: string, communityIds: readonly string[]): void {
  for (const communityId of communityIds) {
    clearSnapshotPair(organisationId, communityId);
  }
}

/**
 * Sets the organisation's plan and changes only the allocations whose entitlement changed.
 * Returns every community of the organisation, whether or not a row changed.
 */
export async function assignPlan(
  sql: Sql,
  input: { organisationId: string; planKey: string; now: Date },
): Promise<string[]> {
  const planKey = parsePlanKey(input.planKey);
  const communityIds = await sql.begin(async (tx) => {
    await lockOrganisation(tx, input.organisationId);
    const plans = await tx<{ id: string }[]>`
      select id from platform.plans where key = ${planKey}
    `;
    const planId = plans[0]?.id;
    if (planId === undefined) {
      throw new EntitlementError("not_found");
    }
    const before = await entitledKeys(tx, input.organisationId, input.now);
    await tx`
      insert into platform.organisation_plans (organisation_id, plan_id)
      values (${input.organisationId}::uuid, ${planId}::uuid)
      on conflict (organisation_id) do update set plan_id = excluded.plan_id
    `;
    const after = await entitledKeys(tx, input.organisationId, input.now);
    return reconcile(tx, input.organisationId, before, after);
  });
  clearPairs(input.organisationId, communityIds);
  return communityIds;
}

/**
 * Sets the organisation's full set of add-ons. Every key must be in platform.add_ons
 * (`unknown_add_on` otherwise, with nothing changed).
 */
export async function setOrganisationAddOns(
  sql: Sql,
  input: { organisationId: string; addOnKeys: readonly string[]; now: Date },
): Promise<string[]> {
  const keys = [...new Set(input.addOnKeys.map((key) => parsePlanKey(key)))];
  const communityIds = await sql.begin(async (tx) => {
    await lockOrganisation(tx, input.organisationId);
    const ids: string[] = [];
    for (const key of keys) {
      const rows = await tx<{ id: string }[]>`select id from platform.add_ons where key = ${key}`;
      const id = rows[0]?.id;
      if (id === undefined) {
        throw new EntitlementError("unknown_add_on");
      }
      ids.push(id);
    }
    const before = await entitledKeys(tx, input.organisationId, input.now);
    await tx`
      delete from platform.organisation_add_ons
      where organisation_id = ${input.organisationId}::uuid
    `;
    for (const id of ids) {
      await tx`
        insert into platform.organisation_add_ons (organisation_id, add_on_id)
        values (${input.organisationId}::uuid, ${id}::uuid)
      `;
    }
    const after = await entitledKeys(tx, input.organisationId, input.now);
    return reconcile(tx, input.organisationId, before, after);
  });
  clearPairs(input.organisationId, communityIds);
  return communityIds;
}

export async function allocate(
  sql: Sql,
  input: { communityId: string; key: string },
): Promise<void> {
  const key = parseEntitlementKey(input.key);
  const communities = await sql<{ id: string; organisation_id: string }[]>`
    select id, organisation_id from platform.communities where id = ${input.communityId}::uuid
  `;
  const organisationId = communities[0]?.organisation_id;
  if (organisationId === undefined) {
    throw new EntitlementError("not_found");
  }
  const existing = await sql<{ community_id: string }[]>`
    select community_id
    from platform.community_allocations
    where community_id = ${input.communityId}::uuid
      and entitlement_key = ${key}
  `;
  if (existing.length > 0) {
    throw new EntitlementError("duplicate_allocation");
  }
  await sql`
    insert into platform.community_allocations (community_id, entitlement_key)
    values (${input.communityId}::uuid, ${key})
  `;
  clearSnapshotPair(organisationId, input.communityId);
}

/**
 * Grants one contracted exception, or replaces the expiry of the one this key already has,
 * and allocates a newly entitled key to every community. Returns every community of the organisation.
 */
export async function grantOverride(
  sql: Sql,
  input: { organisationId: string; key: string; expiresAt: Date; now: Date },
): Promise<string[]> {
  const key = parseEntitlementKey(input.key);
  requireFuture(input.expiresAt, input.now);
  const communityIds = await sql.begin(async (tx) => {
    await lockOrganisation(tx, input.organisationId);
    const before = await entitledKeys(tx, input.organisationId, input.now);
    await tx`
      insert into platform.entitlement_overrides (id, organisation_id, entitlement_key, expires_at)
      values (${newId()}, ${input.organisationId}::uuid, ${key}, ${input.expiresAt})
      on conflict (organisation_id, entitlement_key) do update set expires_at = excluded.expires_at
    `;
    const after = await entitledKeys(tx, input.organisationId, input.now);
    return reconcile(tx, input.organisationId, before, after);
  });
  clearPairs(input.organisationId, communityIds);
  return communityIds;
}

/**
 * Deletes the organisation's exception for a key (nothing happens if there is none) and removes the
 * allocation from every community unless the plan or an add-on still holds the key.
 */
export async function revokeOverride(
  sql: Sql,
  input: { organisationId: string; entitlementKey: string; now: Date },
): Promise<string[]> {
  const key = parseEntitlementKey(input.entitlementKey);
  const communityIds = await sql.begin(async (tx) => {
    await lockOrganisation(tx, input.organisationId);
    const before = await entitledKeys(tx, input.organisationId, input.now);
    await tx`
      delete from platform.entitlement_overrides
      where organisation_id = ${input.organisationId}::uuid and entitlement_key = ${key}
    `;
    const after = await entitledKeys(tx, input.organisationId, input.now);
    return reconcile(tx, input.organisationId, before, after);
  });
  clearPairs(input.organisationId, communityIds);
  return communityIds;
}

/**
 * Allocates or removes one key for one community of the organisation. The community must belong to the
 * organisation (`not_found`), and the key must be one the organisation is entitled to (`not_entitled`).
 * Allocating what is allocated, or removing what is not, succeeds and changes nothing.
 * The parish's toggle row is left in place. Returns the one community.
 */
export async function setAllocation(
  sql: Sql,
  input: {
    organisationId: string;
    communityId: string;
    entitlementKey: string;
    allocated: boolean;
    now: Date;
  },
): Promise<string[]> {
  const key = parseEntitlementKey(input.entitlementKey);
  await sql.begin(async (tx) => {
    await lockOrganisation(tx, input.organisationId);
    const owned = await tx<{ id: string }[]>`
      select id from platform.communities
      where id = ${input.communityId}::uuid and organisation_id = ${input.organisationId}::uuid
    `;
    if (owned.length === 0) {
      throw new EntitlementError("not_found");
    }
    const entitled = await entitledKeys(tx, input.organisationId, input.now);
    if (!entitled.has(key)) {
      throw new EntitlementError("not_entitled");
    }
    if (input.allocated) {
      await tx`
        insert into platform.community_allocations (community_id, entitlement_key)
        values (${input.communityId}::uuid, ${key})
        on conflict do nothing
      `;
    } else {
      await tx`
        delete from platform.community_allocations
        where community_id = ${input.communityId}::uuid and entitlement_key = ${key}
      `;
    }
  });
  clearPairs(input.organisationId, [input.communityId]);
  return [input.communityId];
}

/** Allocates every key the organisation is entitled to, to every community. Toggles are not touched. */
export async function allocateAll(
  sql: Sql,
  input: { organisationId: string; now: Date },
): Promise<string[]> {
  const communityIds = await sql.begin(async (tx) => {
    await lockOrganisation(tx, input.organisationId);
    const entitled = await entitledKeys(tx, input.organisationId, input.now);
    const ids = await communityIdsOf(tx, input.organisationId);
    for (const communityId of ids) {
      for (const key of entitled) {
        await tx`
          insert into platform.community_allocations (community_id, entitlement_key)
          values (${communityId}::uuid, ${key})
          on conflict do nothing
        `;
      }
    }
    return ids;
  });
  clearPairs(input.organisationId, communityIds);
  return communityIds;
}

/**
 * Gives a community every key its organisation is entitled to. It opens its own transaction, because
 * core/tenancy creates the community and core/entitlements cannot be called from it. It is idempotent.
 */
export async function allocateNewCommunity(
  sql: Sql,
  input: { organisationId: string; communityId: string; now: Date },
): Promise<string[]> {
  await sql.begin(async (tx) => {
    await lockOrganisation(tx, input.organisationId);
    const owned = await tx<{ id: string }[]>`
      select id from platform.communities
      where id = ${input.communityId}::uuid and organisation_id = ${input.organisationId}::uuid
    `;
    if (owned.length === 0) {
      throw new EntitlementError("not_found");
    }
    const entitled = await entitledKeys(tx, input.organisationId, input.now);
    for (const key of entitled) {
      await tx`
        insert into platform.community_allocations (community_id, entitlement_key)
        values (${input.communityId}::uuid, ${key})
        on conflict do nothing
      `;
    }
  });
  clearPairs(input.organisationId, [input.communityId]);
  return [input.communityId];
}

export async function setFeatureFlag(
  sql: Sql,
  input: {
    key: string;
    enabled: boolean;
    organisationId: string | null;
    communityId: string | null;
    planKey: string | null;
    region: string | null;
  },
): Promise<void> {
  const key = parseEntitlementKey(input.key);
  if (input.planKey !== null) {
    parsePlanKey(input.planKey);
  }
  if (input.region !== null && input.region !== "au") {
    throw new EntitlementError("invalid_region");
  }
  await sql.begin(async (tx) => {
    const existing = await tx<{ id: string }[]>`
      select id
      from platform.feature_flags
      where key = ${key}
        and organisation_id is not distinct from ${input.organisationId}::uuid
        and community_id is not distinct from ${input.communityId}::uuid
        and plan_key is not distinct from ${input.planKey}
        and region is not distinct from ${input.region}
    `;
    const flagId = existing[0]?.id;
    if (flagId === undefined) {
      await tx`
        insert into platform.feature_flags (
          id, key, enabled, organisation_id, community_id, plan_key, region
        )
        values (
          ${newId()},
          ${key},
          ${input.enabled},
          ${input.organisationId}::uuid,
          ${input.communityId}::uuid,
          ${input.planKey},
          ${input.region}
        )
      `;
      return;
    }
    await tx`
      update platform.feature_flags
      set enabled = ${input.enabled}
      where id = ${flagId}::uuid
    `;
  });
  if (input.organisationId === null) {
    clearSnapshotCache();
    return;
  }
  const communityIds = await listCommunityIds(sql, input.organisationId);
  for (const communityId of communityIds) {
    clearSnapshotPair(input.organisationId, communityId);
  }
}
