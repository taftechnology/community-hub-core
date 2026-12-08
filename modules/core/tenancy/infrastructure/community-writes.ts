import type { Sql, TransactionSql } from "postgres";

import {
  isCommunityName,
  isCommunityTypeKey,
  isOrganisationName,
  isUuid,
  isVerticalPackKey,
} from "../domain/community-input.js";
import { isSlug } from "../domain/slug.js";

// Every function here takes the platform-role connection and runs one transaction. A
// transaction handle is also accepted, so a caller (or a test) can run it inside its own.
export type PlatformDb = Sql | TransactionSql;

export async function inTransaction<T>(
  db: PlatformDb,
  work: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  if ("savepoint" in db) {
    return (await db.savepoint(work as never)) as T;
  }
  return (await db.begin(work as never)) as T;
}

// Serialises transactions that touch the same slugs. The slug unique constraints still hold
// the line, but without this lock two creates of one slug would race to the constraint and the
// loser would fail with an error instead of finding the winner's rows and answering
// slug_taken or resuming. Locks are taken in sorted order so two transactions cannot deadlock.
export async function lockSlugs(tx: TransactionSql, slugs: readonly string[]): Promise<void> {
  for (const slug of [...new Set(slugs)].sort()) {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`platform-slug:${slug}`}::text, 0))`;
  }
}

export type OrganisationKind = "implicit" | "explicit";

export type ResolveCommunityInput = {
  organisation:
    { new: { id: string; name: string; slug: string; several: boolean } } | { existingId: string };
  community: { id: string; name: string; slug: string; typeKey: string };
};

export type ResolveCommunityResult =
  | {
      ok: true;
      organisationId: string;
      communityId: string;
      resumed: boolean;
      organisationKind: OrganisationKind;
    }
  | {
      ok: false;
      error: "slug_taken" | "slug_invalid" | "name_invalid" | "type_unknown" | "not_found";
    };

function isSlugConflict(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if (
      "code" in current &&
      current.code === "23505" &&
      "constraint_name" in current &&
      (current.constraint_name === "organisations_slug_unique" ||
        current.constraint_name === "communities_slug_unique")
    ) {
      return true;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

type CommunityRow = {
  id: string;
  organisation_id: string;
  name: string | null;
  type_key: string;
};

export async function resolveOrCreateCommunity(
  db: PlatformDb,
  input: ResolveCommunityInput,
): Promise<ResolveCommunityResult> {
  const { community } = input;
  const newOrganisation = "new" in input.organisation ? input.organisation.new : null;

  if (!isSlug(community.slug) || (newOrganisation !== null && !isSlug(newOrganisation.slug))) {
    return { ok: false, error: "slug_invalid" };
  }
  if (
    !isCommunityName(community.name) ||
    (newOrganisation !== null && !isOrganisationName(newOrganisation.name))
  ) {
    return { ok: false, error: "name_invalid" };
  }
  if (!isCommunityTypeKey(community.typeKey)) {
    return { ok: false, error: "type_unknown" };
  }
  if ("existingId" in input.organisation && !isUuid(input.organisation.existingId)) {
    return { ok: false, error: "not_found" };
  }

  try {
    return await inTransaction(db, async (tx): Promise<ResolveCommunityResult> => {
      await lockSlugs(
        tx,
        newOrganisation ? [newOrganisation.slug, community.slug] : [community.slug],
      );

      const types = await tx<{ default_vertical_pack: string }[]>`
        select default_vertical_pack from platform.community_types where key = ${community.typeKey}
      `;
      const type = types[0];
      if (type === undefined) {
        return { ok: false, error: "type_unknown" };
      }

      const existingCommunities = await tx<CommunityRow[]>`
        select id, organisation_id, name, type_key
        from platform.communities
        where slug = ${community.slug}
      `;
      const existing = existingCommunities[0];
      const sameCommunity = (row: CommunityRow, organisationId: string): boolean =>
        row.organisation_id === organisationId &&
        row.name === community.name &&
        row.type_key === community.typeKey;

      if (newOrganisation !== null) {
        const kind: OrganisationKind = newOrganisation.several ? "explicit" : "implicit";
        const organisations = await tx<
          { id: string; kind: OrganisationKind; name: string | null }[]
        >`
          select id, kind, name from platform.organisations where slug = ${newOrganisation.slug}
        `;
        const organisation = organisations[0];

        if (organisation === undefined && existing === undefined) {
          await tx`
            insert into platform.organisations (id, slug, region, kind, name)
            values (${newOrganisation.id}::uuid, ${newOrganisation.slug}, 'au', ${kind},
                    ${newOrganisation.name})
          `;
          await tx`
            insert into platform.communities
              (id, organisation_id, slug, region, name, type_key, vertical_pack)
            values (${community.id}::uuid, ${newOrganisation.id}::uuid, ${community.slug}, 'au',
                    ${community.name}, ${community.typeKey}, ${type.default_vertical_pack})
          `;
          return {
            ok: true,
            organisationId: newOrganisation.id,
            communityId: community.id,
            resumed: false,
            organisationKind: kind,
          };
        }
        if (
          organisation !== undefined &&
          existing !== undefined &&
          organisation.kind === kind &&
          organisation.name === newOrganisation.name &&
          sameCommunity(existing, organisation.id)
        ) {
          return {
            ok: true,
            organisationId: organisation.id,
            communityId: existing.id,
            resumed: true,
            organisationKind: organisation.kind,
          };
        }
        return { ok: false, error: "slug_taken" };
      }

      const existingId = (input.organisation as { existingId: string }).existingId;
      // The row lock serialises the implicit-to-explicit change when two communities are added
      // to one organisation at once.
      const organisations = await tx<{ id: string; kind: OrganisationKind }[]>`
        select id, kind from platform.organisations where id = ${existingId}::uuid for update
      `;
      const organisation = organisations[0];
      if (organisation === undefined) {
        return { ok: false, error: "not_found" };
      }
      if (existing !== undefined) {
        return sameCommunity(existing, organisation.id)
          ? {
              ok: true,
              organisationId: organisation.id,
              communityId: existing.id,
              resumed: true,
              organisationKind: organisation.kind,
            }
          : { ok: false, error: "slug_taken" };
      }
      await tx`
        insert into platform.communities
          (id, organisation_id, slug, region, name, type_key, vertical_pack)
        values (${community.id}::uuid, ${organisation.id}::uuid, ${community.slug}, 'au',
                ${community.name}, ${community.typeKey}, ${type.default_vertical_pack})
      `;
      // §6.2: a single parish is an implicit organisation; a second community makes it explicit.
      if (organisation.kind === "implicit") {
        await tx`update platform.organisations set kind = 'explicit' where id = ${organisation.id}::uuid`;
      }
      return {
        ok: true,
        organisationId: organisation.id,
        communityId: community.id,
        resumed: false,
        organisationKind: "explicit",
      };
    });
  } catch (error) {
    // Only reachable when a slug was taken by a writer that does not take the slug lock.
    if (isSlugConflict(error)) {
      return { ok: false, error: "slug_taken" };
    }
    throw error;
  }
}

export type UpdateCommunityResult =
  | { ok: true }
  | { ok: false; error: "not_found" | "name_invalid" | "type_unknown" | "pack_unknown" };

// A type change never touches vertical_pack (D4): the pack changes only when it is named here.
export async function updateCommunity(
  db: PlatformDb,
  input: { communityId: string; name?: string; typeKey?: string; verticalPack?: string },
): Promise<UpdateCommunityResult> {
  if (input.name !== undefined && !isCommunityName(input.name)) {
    return { ok: false, error: "name_invalid" };
  }
  if (input.verticalPack !== undefined && !isVerticalPackKey(input.verticalPack)) {
    return { ok: false, error: "pack_unknown" };
  }
  if (input.typeKey !== undefined && !isCommunityTypeKey(input.typeKey)) {
    return { ok: false, error: "type_unknown" };
  }
  if (!isUuid(input.communityId)) {
    return { ok: false, error: "not_found" };
  }
  return inTransaction(db, async (tx): Promise<UpdateCommunityResult> => {
    if (input.typeKey !== undefined) {
      const types = await tx`select 1 from platform.community_types where key = ${input.typeKey}`;
      if (types.length === 0) {
        return { ok: false, error: "type_unknown" };
      }
    }
    const rows = await tx`
      update platform.communities
      set name = coalesce(${input.name ?? null}::text, name),
          type_key = coalesce(${input.typeKey ?? null}::text, type_key),
          vertical_pack = coalesce(${input.verticalPack ?? null}::text, vertical_pack)
      where id = ${input.communityId}::uuid
      returning id
    `;
    return rows.length === 0 ? { ok: false, error: "not_found" } : { ok: true };
  });
}
