import type { PlatformDb } from "./community-writes.js";
import { inTransaction } from "./community-writes.js";
import { isOrganisationName, isUuid } from "../domain/community-input.js";

export type OrganisationDetailCommunity = {
  id: string;
  slug: string;
  name: string | null;
  typeKey: string;
  typeLabel: string;
  verticalPack: string;
  suspendedAt: Date | null;
  suspendedReason: string | null;
};

export type OrganisationDetail = {
  id: string;
  slug: string;
  name: string | null;
  kind: string;
  region: string;
  // Null for an organisation that existed before creation dates were kept.
  createdAt: Date | null;
  communities: OrganisationDetailCommunity[];
};

// Platform data only: no owner, member or any tenant record.
export async function getOrganisation(
  db: PlatformDb,
  organisationId: string,
): Promise<OrganisationDetail | null> {
  if (!isUuid(organisationId)) {
    return null;
  }
  const rows = await db<
    {
      id: string;
      slug: string;
      name: string | null;
      kind: string;
      region: string;
      created_at: Date | null;
      community_id: string | null;
      community_slug: string | null;
      community_name: string | null;
      type_key: string | null;
      type_label: string | null;
      vertical_pack: string | null;
      suspended_at: Date | null;
      suspended_reason: string | null;
    }[]
  >`
    select o.id, o.slug, o.name, o.kind, o.region, o.created_at,
           c.id as community_id, c.slug as community_slug, c.name as community_name,
           c.type_key, t.label as type_label, c.vertical_pack, c.suspended_at, c.suspended_reason
    from platform.organisations o
    left join platform.communities c on c.organisation_id = o.id
    left join platform.community_types t on t.key = c.type_key
    where o.id = ${organisationId}::uuid
    order by c.slug collate "C"
  `;
  const first = rows[0];
  if (first === undefined) {
    return null;
  }
  const communities: OrganisationDetailCommunity[] = [];
  for (const row of rows) {
    if (row.community_id === null) {
      continue;
    }
    communities.push({
      id: row.community_id,
      slug: row.community_slug ?? "",
      name: row.community_name,
      typeKey: row.type_key ?? "",
      typeLabel: row.type_label ?? "",
      verticalPack: row.vertical_pack ?? "",
      suspendedAt: row.suspended_at,
      suspendedReason: row.suspended_reason,
    });
  }
  return {
    id: first.id,
    slug: first.slug,
    name: first.name,
    kind: first.kind,
    region: first.region,
    createdAt: first.created_at,
    communities,
  };
}

export type UpdateOrganisationResult =
  { ok: true } | { ok: false; error: "not_found" | "name_invalid" };

export async function updateOrganisation(
  db: PlatformDb,
  input: { organisationId: string; name: string },
): Promise<UpdateOrganisationResult> {
  if (!isOrganisationName(input.name)) {
    return { ok: false, error: "name_invalid" };
  }
  if (!isUuid(input.organisationId)) {
    return { ok: false, error: "not_found" };
  }
  return inTransaction(db, async (tx): Promise<UpdateOrganisationResult> => {
    const rows = await tx`
      update platform.organisations set name = ${input.name}
      where id = ${input.organisationId}::uuid
      returning id
    `;
    return rows.length === 0 ? { ok: false, error: "not_found" } : { ok: true };
  });
}

// The organisation a community belongs to, for an operator event that names both. Platform data only.
export async function findCommunityOrganisationId(
  db: PlatformDb,
  communityId: string,
): Promise<string | null> {
  if (!isUuid(communityId)) {
    return null;
  }
  const rows = await db<{ organisation_id: string }[]>`
    select organisation_id from platform.communities where id = ${communityId}::uuid
  `;
  return rows[0]?.organisation_id ?? null;
}
