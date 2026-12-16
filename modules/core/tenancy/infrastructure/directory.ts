import type { Sql, TransactionSql } from "postgres";

export type DirectoryCommunity = {
  id: string;
  slug: string;
  name: string | null;
  typeKey: string;
  typeLabel: string;
  // Whether the community is suspended. The reason and time are on the organisation's detail.
  suspended: boolean;
};

export type DirectoryOrganisation = {
  id: string;
  slug: string;
  name: string | null;
  kind: string;
  region: string;
  // An ISO 8601 time, or null for an organisation that existed before creation dates were kept.
  createdAt: string | null;
  communities: DirectoryCommunity[];
};

export type DirectoryResult = {
  organisations: DirectoryOrganisation[];
  truncated: boolean;
};

export async function listDirectory(platform: Sql | TransactionSql): Promise<DirectoryResult> {
  const orgRows = await platform<
    {
      id: string;
      slug: string;
      name: string | null;
      kind: string;
      region: string;
      created_at: Date | null;
    }[]
  >`
    select id, slug, name, kind, region, created_at
    from platform.organisations
    order by slug collate "C"
    limit 501
  `;

  const truncated = orgRows.length > 500;
  const orgsToReturn = truncated ? orgRows.slice(0, 500) : orgRows;

  if (orgsToReturn.length === 0) {
    return {
      organisations: [],
      truncated: false,
    };
  }

  const orgIds = orgsToReturn.map((row) => row.id);
  const communityRows = await platform<
    {
      id: string;
      organisation_id: string;
      slug: string;
      name: string | null;
      type_key: string;
      type_label: string;
      suspended: boolean;
    }[]
  >`
    select c.id, c.organisation_id, c.slug, c.name, c.type_key, t.label as type_label,
           c.suspended_at is not null as suspended
    from platform.communities c
    join platform.community_types t on t.key = c.type_key
    where c.organisation_id = any(${orgIds}::uuid[])
    order by c.slug collate "C"
  `;

  const communitiesByOrg = new Map<string, DirectoryCommunity[]>();
  for (const row of communityRows) {
    let list = communitiesByOrg.get(row.organisation_id);
    if (list === undefined) {
      list = [];
      communitiesByOrg.set(row.organisation_id, list);
    }
    list.push({
      id: row.id,
      slug: row.slug,
      name: row.name,
      typeKey: row.type_key,
      typeLabel: row.type_label,
      suspended: row.suspended,
    });
  }

  const organisations: DirectoryOrganisation[] = orgsToReturn.map((org) => ({
    id: org.id,
    slug: org.slug,
    name: org.name,
    kind: org.kind,
    region: org.region,
    createdAt: org.created_at === null ? null : org.created_at.toISOString(),
    communities: communitiesByOrg.get(org.id) ?? [],
  }));

  return {
    organisations,
    truncated,
  };
}
