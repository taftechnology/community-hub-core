import { evaluate, type EntitlementSnapshot } from "@community-hub/entitlements-eval";
import type { Sql } from "postgres";

export type CommunityPair = { organisationId: string; communityId: string };

type PlanRow = {
  organisation_id: string;
  plan_key: string;
  entitlement_key: string | null;
  limit_value: number | null;
};
type LimitRow = { organisation_id: string; entitlement_key: string; limit_value: number | null };

function group<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = grouped.get(key);
    if (list === undefined) {
      grouped.set(key, [row]);
    } else {
      list.push(row);
    }
  }
  return grouped;
}

/**
 * The communities among `communities` that hold `key` now: the same evaluation as `loadSnapshot`
 * then `evaluate`, over all of them at once. Six statements run whatever the list's length (plans,
 * add-ons, allocations, toggles, overrides, flags), so a public list of every live-listed
 * community is not one read per community. A failed read throws; nothing here answers "no" for an
 * error.
 */
export async function listEntitledCommunities(
  sql: Sql,
  input: { communities: readonly CommunityPair[]; key: string; now: Date },
): Promise<Set<string>> {
  const entitled = new Set<string>();
  if (input.communities.length === 0) {
    return entitled;
  }
  const organisationIds = [...new Set(input.communities.map((pair) => pair.organisationId))];
  const communityIds = input.communities.map((pair) => pair.communityId);

  const planRows = await sql<PlanRow[]>`
    select assigned.organisation_id, plans.key as plan_key, entitlement.entitlement_key,
           entitlement.limit_value
    from platform.organisation_plans assigned
    join platform.plans plans on plans.id = assigned.plan_id
    left join platform.plan_entitlements entitlement on entitlement.plan_id = plans.id
    where assigned.organisation_id = any(${organisationIds}::uuid[])
  `;
  const addOnRows = await sql<LimitRow[]>`
    select assigned.organisation_id, entitlement.entitlement_key, entitlement.limit_value
    from platform.organisation_add_ons assigned
    join platform.add_on_entitlements entitlement on entitlement.add_on_id = assigned.add_on_id
    where assigned.organisation_id = any(${organisationIds}::uuid[])
  `;
  const allocationRows = await sql<{ community_id: string; entitlement_key: string }[]>`
    select community_id, entitlement_key
    from platform.community_allocations
    where community_id = any(${communityIds}::uuid[])
  `;
  const toggleRows = await sql<
    { community_id: string; entitlement_key: string; enabled: boolean }[]
  >`
    select community_id, entitlement_key, enabled
    from platform.community_toggles
    where community_id = any(${communityIds}::uuid[])
  `;
  const overrideRows = await sql<
    { organisation_id: string; entitlement_key: string; expires_at: Date }[]
  >`
    select organisation_id, entitlement_key, expires_at
    from platform.entitlement_overrides
    where organisation_id = any(${organisationIds}::uuid[])
  `;
  const flagRows = await sql<
    {
      key: string;
      enabled: boolean;
      organisation_id: string | null;
      community_id: string | null;
      plan_key: string | null;
      region: string | null;
    }[]
  >`
    select key, enabled, organisation_id, community_id, plan_key, region
    from platform.feature_flags
    where (organisation_id is null or organisation_id = any(${organisationIds}::uuid[]))
      and (community_id is null or community_id = any(${communityIds}::uuid[]))
      and (region is null or region = 'au')
  `;

  const plansByOrg = group(planRows, (row) => row.organisation_id);
  const addOnsByOrg = group(addOnRows, (row) => row.organisation_id);
  const allocationsByCommunity = group(allocationRows, (row) => row.community_id);
  const togglesByCommunity = group(toggleRows, (row) => row.community_id);
  const overridesByOrg = group(overrideRows, (row) => row.organisation_id);

  for (const pair of input.communities) {
    const plans = plansByOrg.get(pair.organisationId) ?? [];
    const planKey = plans[0]?.plan_key ?? null;
    const snapshot: EntitlementSnapshot = {
      organisationId: pair.organisationId,
      communityId: pair.communityId,
      region: "au",
      planKey,
      loadedAt: new Date(input.now.getTime()),
      planEntitlements: plans.flatMap((row) =>
        row.entitlement_key === null ? [] : [{ key: row.entitlement_key, limit: row.limit_value }],
      ),
      addOnEntitlements: (addOnsByOrg.get(pair.organisationId) ?? []).map((row) => ({
        key: row.entitlement_key,
        limit: row.limit_value,
      })),
      allocations: (allocationsByCommunity.get(pair.communityId) ?? []).map(
        (row) => row.entitlement_key,
      ),
      toggles: (togglesByCommunity.get(pair.communityId) ?? []).map((row) => ({
        key: row.entitlement_key,
        enabled: row.enabled,
      })),
      overrides: (overridesByOrg.get(pair.organisationId) ?? []).map((row) => ({
        key: row.entitlement_key,
        expiresAt: row.expires_at,
      })),
      // The reader's own flag filter, applied again by `evaluate`, so the answer is the same.
      flags: flagRows
        .filter(
          (row) =>
            (row.organisation_id === null || row.organisation_id === pair.organisationId) &&
            (row.community_id === null || row.community_id === pair.communityId) &&
            (row.plan_key === null || row.plan_key === planKey),
        )
        .map((row) => ({
          key: row.key,
          enabled: row.enabled,
          organisationId: row.organisation_id,
          communityId: row.community_id,
          planKey: row.plan_key,
          region: row.region,
        })),
    };
    if (evaluate(snapshot, input.key, input.now).ok) {
      entitled.add(pair.communityId);
    }
  }
  return entitled;
}
