import type { Sql } from "postgres";

import { entitledKeys } from "./writes.js";

export type OrganisationModules = {
  organisationId: string;
  planKey: string | null;
  plans: { key: string }[];
  addOns: { key: string; on: boolean }[];
  exceptions: { key: string; expiresAt: Date }[];
  entitledKeys: string[];
  communities: {
    id: string;
    slug: string;
    name: string | null;
    allocated: string[];
    switchedOff: string[];
  }[];
};

/**
 * What an organisation holds and where it is switched on: its plan, add-ons and unexpired contract
 * exceptions, the keys they entitle it to, and for each community the keys allocated and the keys the
 * parish switched off. Platform data only. Null when the organisation does not exist.
 */
export async function readOrganisationModules(
  sql: Sql,
  input: { organisationId: string; now: Date },
): Promise<OrganisationModules | null> {
  const found = await sql<{ id: string }[]>`
    select id from platform.organisations where id = ${input.organisationId}::uuid
  `;
  if (found.length === 0) {
    return null;
  }
  const plan = await sql<{ key: string }[]>`
    select p.key
    from platform.organisation_plans assigned
    join platform.plans p on p.id = assigned.plan_id
    where assigned.organisation_id = ${input.organisationId}::uuid
  `;
  const plans = await sql<{ key: string }[]>`
    select key from platform.plans order by key collate "C"
  `;
  const addOns = await sql<{ key: string; on: boolean }[]>`
    select a.key, (held.organisation_id is not null) as "on"
    from platform.add_ons a
    left join platform.organisation_add_ons held
      on held.add_on_id = a.id and held.organisation_id = ${input.organisationId}::uuid
    order by a.key collate "C"
  `;
  const exceptions = await sql<{ entitlement_key: string; expires_at: Date }[]>`
    select entitlement_key, expires_at
    from platform.entitlement_overrides
    where organisation_id = ${input.organisationId}::uuid and expires_at > ${input.now}
    order by entitlement_key collate "C"
  `;
  const entitled = [...(await entitledKeys(sql, input.organisationId, input.now))].sort();
  const communities = await sql<{ id: string; slug: string; name: string | null }[]>`
    select id, slug, name
    from platform.communities
    where organisation_id = ${input.organisationId}::uuid
    order by slug collate "C"
  `;
  const allocations = await sql<{ community_id: string; entitlement_key: string }[]>`
    select a.community_id, a.entitlement_key
    from platform.community_allocations a
    join platform.communities c on c.id = a.community_id
    where c.organisation_id = ${input.organisationId}::uuid
    order by a.entitlement_key collate "C"
  `;
  const toggles = await sql<{ community_id: string; entitlement_key: string }[]>`
    select t.community_id, t.entitlement_key
    from platform.community_toggles t
    join platform.communities c on c.id = t.community_id
    where c.organisation_id = ${input.organisationId}::uuid
      and t.enabled = false
    order by t.entitlement_key collate "C"
  `;
  return {
    organisationId: input.organisationId,
    planKey: plan[0]?.key ?? null,
    plans: plans.map((row) => ({ key: row.key })),
    addOns: addOns.map((row) => ({ key: row.key, on: row.on })),
    exceptions: exceptions.map((row) => ({ key: row.entitlement_key, expiresAt: row.expires_at })),
    entitledKeys: entitled,
    communities: communities.map((community) => ({
      id: community.id,
      slug: community.slug,
      name: community.name,
      allocated: allocations
        .filter((row) => row.community_id === community.id)
        .map((row) => row.entitlement_key),
      switchedOff: toggles
        .filter((row) => row.community_id === community.id)
        .map((row) => row.entitlement_key),
    })),
  };
}

/**
 * Whether an organisation has bought or been given anything: a plan, an add-on, or a contract
 * exception that has not expired. It does not ask what they hold, so a parish with every module
 * switched off still has a plan.
 */
export async function hasPlan(sql: Sql, organisationId: string, now: Date): Promise<boolean> {
  const rows = await sql<{ held: boolean }[]>`
    select (
      exists (select 1 from platform.organisation_plans
              where organisation_id = ${organisationId}::uuid)
      or exists (select 1 from platform.organisation_add_ons
                 where organisation_id = ${organisationId}::uuid)
      or exists (select 1 from platform.entitlement_overrides
                 where organisation_id = ${organisationId}::uuid and expires_at > ${now})
    ) as held
  `;
  return rows[0]?.held === true;
}
