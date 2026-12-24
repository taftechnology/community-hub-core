import type { TransactionSql } from "postgres";

import {
  goLiveRefusal,
  isCommunityEligible,
  nameConflict,
  roundCoordinate,
  unknownTypes,
  type AppRegistryError,
} from "../domain/app-registry.js";
import { isUuid } from "../domain/community-input.js";
import { inTransaction, type PlatformDb } from "./community-writes.js";

// The platform-role reads and writes of the App Registry (spec 2026-12-16-app-registry). Nothing
// here knows about entitlements: a caller that wants a listing live says whether the community
// holds `mobile.listing` (tenancy cannot import entitlements, which depends on it).

export type BundleIds = { ios?: string | undefined; android?: string | undefined };

export type AppSummary = {
  id: string;
  key: string;
  name: string;
  mode: "directory";
  region: "au";
  communityTypes: string[];
  liveListings: number;
};

export type AppDetail = {
  id: string;
  key: string;
  aliases: string[];
  name: string;
  mode: "directory";
  region: "au";
  communityTypes: string[];
  vertical: string;
  bundleIds: BundleIds;
  pushAppId: string | null;
  minSupportedVersion: string;
  version: number;
};

type AppRow = {
  id: string;
  key: string;
  aliases: string[];
  name: string;
  region: "au";
  community_types: string[];
  vertical: string;
  bundle_ids: BundleIds;
  push_app_id: string | null;
  min_supported_version: string;
  version: number;
};

function toDetail(row: AppRow): AppDetail {
  return {
    id: row.id,
    key: row.key,
    aliases: row.aliases,
    name: row.name,
    mode: "directory",
    region: row.region,
    communityTypes: row.community_types,
    vertical: row.vertical,
    bundleIds: row.bundle_ids,
    pushAppId: row.push_app_id,
    minSupportedVersion: row.min_supported_version,
    version: row.version,
  };
}

const APP_COLUMNS = `id, key, aliases, name, region, community_types, vertical, bundle_ids,
  push_app_id, min_supported_version, version`;

export async function listApps(db: PlatformDb): Promise<AppSummary[]> {
  const rows = await db<
    { id: string; key: string; name: string; community_types: string[]; live: number }[]
  >`
    select a.id, a.key, a.name, a.community_types,
           (select count(*)::int from platform.app_listings l
             where l.app_id = a.id and l.status = 'live') as live
    from platform.mobile_apps a
    order by a.name collate "C", a.key collate "C"
  `;
  return rows.map((row) => ({
    id: row.id,
    key: row.key,
    name: row.name,
    mode: "directory",
    region: "au",
    communityTypes: row.community_types,
    liveListings: row.live,
  }));
}

export async function getApp(db: PlatformDb, appId: string): Promise<AppDetail | null> {
  if (!isUuid(appId)) return null;
  const rows = await db.unsafe<AppRow[]>(
    `select ${APP_COLUMNS} from platform.mobile_apps where id = $1::uuid`,
    [appId],
  );
  return rows[0] ? toDetail(rows[0]) : null;
}

export async function findAppByKeyOrAlias(db: PlatformDb, name: string): Promise<AppDetail | null> {
  const rows = await db.unsafe<AppRow[]>(
    `select ${APP_COLUMNS} from platform.mobile_apps where key = $1 or $1 = any(aliases)
     order by (key = $1) desc limit 1`,
    [name],
  );
  return rows[0] ? toDetail(rows[0]) : null;
}

/**
 * The apps whose push app id is this one, so whose phones this service's keys can reach; with
 * `communityId`, only those that list the community.
 */
export async function listPushApps(
  db: PlatformDb,
  input: { pushAppId: string; communityId?: string },
): Promise<{ key: string; iosBundleId: string | null }[]> {
  const communityId = input.communityId ?? null;
  const rows = await db<{ key: string; ios: string | null }[]>`
    select a.key, a.bundle_ids ->> 'ios' as ios
    from platform.mobile_apps a
    where a.push_app_id = ${input.pushAppId}
      and (
        ${communityId}::uuid is null
        or exists (
          select 1 from platform.app_listings l
          where l.app_id = a.id and l.community_id = ${communityId}::uuid
        )
      )
    order by a.key collate "C"
  `;
  return rows.map((row) => ({ key: row.key, iosBundleId: row.ios }));
}

export type AppFields = {
  name: string;
  aliases: string[];
  communityTypes: string[];
  vertical: string;
  bundleIds: BundleIds;
  pushAppId: string | null;
  minSupportedVersion: string;
};

export type AppWriteResult =
  | { ok: true; id: string; version: number }
  | {
      ok: false;
      error:
        | Extract<AppRegistryError, "unknown_community_type" | "alias_taken" | "version_conflict">
        | "not_found";
      field?: "key" | "aliases";
    };

// Every app write takes this lock so two creates of one key, or an alias taken twice at once,
// cannot both pass the uniqueness check. The table is a handful of rows.
async function lockApps(tx: TransactionSql): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended('platform-mobile-apps', 0))`;
}

async function checkNamesAndTypes(
  tx: TransactionSql,
  self: { id: string | null; key: string; aliases: string[] },
  communityTypes: string[],
): Promise<AppWriteResult | null> {
  const others = await tx<{ id: string; key: string; aliases: string[] }[]>`
    select id, key, aliases from platform.mobile_apps
  `;
  const conflict = nameConflict(self, others);
  if (conflict !== null) {
    return { ok: false, error: "alias_taken", field: conflict };
  }
  const known = await tx<{ key: string }[]>`select key from platform.community_types`;
  if (
    unknownTypes(
      communityTypes,
      known.map((row) => row.key),
    ).length > 0
  ) {
    return { ok: false, error: "unknown_community_type" };
  }
  return null;
}

export async function createApp(
  db: PlatformDb,
  input: AppFields & { id: string; key: string; now: Date },
): Promise<AppWriteResult> {
  return inTransaction(db, async (tx): Promise<AppWriteResult> => {
    await lockApps(tx);
    const refused = await checkNamesAndTypes(
      tx,
      { id: null, key: input.key, aliases: input.aliases },
      input.communityTypes,
    );
    if (refused) return refused;
    await tx`
      insert into platform.mobile_apps
        (id, key, aliases, name, mode, region, community_types, vertical, bundle_ids,
         push_app_id, min_supported_version, version, created_at, updated_at)
      values
        (${input.id}::uuid, ${input.key}, ${input.aliases}::text[], ${input.name}, 'directory', 'au',
         ${input.communityTypes}::text[], ${input.vertical}, ${tx.json(input.bundleIds)},
         ${input.pushAppId}, ${input.minSupportedVersion}, 1, ${input.now}, ${input.now})
    `;
    return { ok: true, id: input.id, version: 1 };
  });
}

// The key never changes: it is not a parameter here.
export async function updateApp(
  db: PlatformDb,
  input: AppFields & { id: string; version: number; now: Date },
): Promise<AppWriteResult> {
  if (!isUuid(input.id)) return { ok: false, error: "not_found" };
  return inTransaction(db, async (tx): Promise<AppWriteResult> => {
    await lockApps(tx);
    const current = await tx<{ key: string; version: number }[]>`
      select key, version from platform.mobile_apps where id = ${input.id}::uuid for update
    `;
    const row = current[0];
    if (!row) return { ok: false, error: "not_found" };
    if (row.version !== input.version) return { ok: false, error: "version_conflict" };
    const refused = await checkNamesAndTypes(
      tx,
      { id: input.id, key: row.key, aliases: input.aliases },
      input.communityTypes,
    );
    if (refused) return refused;
    await tx`
      update platform.mobile_apps
      set name = ${input.name}, aliases = ${input.aliases}::text[],
          community_types = ${input.communityTypes}::text[], vertical = ${input.vertical},
          bundle_ids = ${tx.json(input.bundleIds)}, push_app_id = ${input.pushAppId},
          min_supported_version = ${input.minSupportedVersion}, version = version + 1,
          updated_at = ${input.now}
      where id = ${input.id}::uuid
    `;
    return { ok: true, id: input.id, version: input.version + 1 };
  });
}

// ---------------------------------------------------------------------------------------------
// Listings
// ---------------------------------------------------------------------------------------------

export type ListingStatus = "draft" | "live" | "hidden";

export type AppListingRow = {
  id: string;
  appId: string;
  communityId: string;
  communityName: string;
  communitySlug: string;
  typeKey: string;
  typeLabel: string;
  status: ListingStatus;
  featured: boolean;
  sortOrder: number;
  suburb: string | null;
  state: string | null;
  postcode: string | null;
  streetAddress: string | null;
  latitude: number | null;
  longitude: number | null;
  verified: boolean;
  version: number;
  updatedAt: string;
};

type ListingRowRaw = {
  id: string;
  app_id: string;
  community_id: string;
  community_name: string | null;
  community_slug: string;
  type_key: string;
  type_label: string;
  status: ListingStatus;
  featured: boolean;
  sort_order: number;
  suburb: string | null;
  state: string | null;
  postcode: string | null;
  street_address: string | null;
  latitude: string | null;
  longitude: string | null;
  verified: boolean;
  version: number;
  updated_at: Date;
};

function toListing(row: ListingRowRaw): AppListingRow {
  return {
    id: row.id,
    appId: row.app_id,
    communityId: row.community_id,
    communityName: row.community_name ?? row.community_slug,
    communitySlug: row.community_slug,
    typeKey: row.type_key,
    typeLabel: row.type_label,
    status: row.status,
    featured: row.featured,
    sortOrder: row.sort_order,
    suburb: row.suburb,
    state: row.state,
    postcode: row.postcode,
    streetAddress: row.street_address,
    latitude: row.latitude === null ? null : Number(row.latitude),
    longitude: row.longitude === null ? null : Number(row.longitude),
    verified: row.verified,
    version: row.version,
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function listListings(
  db: PlatformDb,
  input: { appId: string; status?: ListingStatus },
): Promise<AppListingRow[]> {
  if (!isUuid(input.appId)) return [];
  const rows = await db<ListingRowRaw[]>`
    select l.id, l.app_id, l.community_id, c.name as community_name, c.slug as community_slug,
           c.type_key, t.label as type_label, l.status, l.featured, l.sort_order, l.suburb,
           l.state, l.postcode, l.street_address, l.latitude, l.longitude, l.verified,
           l.version, l.updated_at
    from platform.app_listings l
    join platform.communities c on c.id = l.community_id
    join platform.community_types t on t.key = c.type_key
    where l.app_id = ${input.appId}::uuid
      and (${input.status ?? null}::text is null or l.status = ${input.status ?? null}::text)
    order by l.featured desc, l.sort_order, coalesce(c.name, c.slug) collate "C", c.slug collate "C"
  `;
  return rows.map(toListing);
}

export type EligibleCommunity = {
  id: string;
  name: string;
  slug: string;
  typeKey: string;
  typeLabel: string;
};

const ELIGIBLE_LIMIT = 20;

// Communities the app allows (its region and types) that it does not list yet, matched on a
// fragment of the name or slug. An empty search returns nothing.
export async function listEligibleCommunities(
  db: PlatformDb,
  input: { appId: string; search: string },
): Promise<EligibleCommunity[]> {
  const search = input.search.trim();
  if (search === "" || !isUuid(input.appId)) return [];
  const pattern = `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const rows = await db<
    { id: string; name: string | null; slug: string; type_key: string; type_label: string }[]
  >`
    select c.id, c.name, c.slug, c.type_key, t.label as type_label
    from platform.mobile_apps a
    join platform.communities c on c.region = a.region and c.type_key = any(a.community_types)
    join platform.community_types t on t.key = c.type_key
    where a.id = ${input.appId}::uuid
      and not exists (
        select 1 from platform.app_listings l where l.app_id = a.id and l.community_id = c.id
      )
      and (coalesce(c.name, '') ilike ${pattern} or c.slug ilike ${pattern})
    order by coalesce(c.name, c.slug) collate "C", c.slug collate "C"
    limit ${ELIGIBLE_LIMIT}
  `;
  return rows.map((row) => ({
    id: row.id,
    name: row.name ?? row.slug,
    slug: row.slug,
    typeKey: row.type_key,
    typeLabel: row.type_label,
  }));
}

export type SetListingInput = {
  id: string;
  appId: string;
  communityId: string;
  // null creates the listing; a number saves the version the form was loaded with.
  version: number | null;
  status: ListingStatus;
  featured: boolean;
  sortOrder: number;
  suburb: string | null;
  state: string | null;
  postcode: string | null;
  streetAddress: string | null;
  latitude: number | null;
  longitude: number | null;
  verified: boolean;
  operatorUserId: string;
  now: Date;
  // Whether the community holds `mobile.listing`. Only asked when the listing goes live.
  entitled: boolean;
};

export type SetListingResult =
  | { ok: true; id: string; version: number }
  | {
      ok: false;
      error:
        | Extract<
            AppRegistryError,
            | "community_not_eligible"
            | "entitlement_missing"
            | "community_suspended"
            | "location_required"
            | "version_conflict"
          >
        | "not_found";
    };

export async function setListing(
  db: PlatformDb,
  input: SetListingInput,
): Promise<SetListingResult> {
  if (!isUuid(input.appId) || !isUuid(input.communityId)) return { ok: false, error: "not_found" };
  const latitude = input.latitude === null ? null : roundCoordinate(input.latitude);
  const longitude = input.longitude === null ? null : roundCoordinate(input.longitude);
  return inTransaction(db, async (tx): Promise<SetListingResult> => {
    const apps = await tx<{ region: string; community_types: string[] }[]>`
      select region, community_types from platform.mobile_apps where id = ${input.appId}::uuid
    `;
    const app = apps[0];
    const communities = await tx<{ region: string; type_key: string; suspended_at: Date | null }[]>`
      select region, type_key, suspended_at from platform.communities
      where id = ${input.communityId}::uuid
    `;
    const community = communities[0];
    if (!app || !community) return { ok: false, error: "not_found" };
    if (
      !isCommunityEligible(
        { region: app.region, communityTypes: app.community_types },
        { region: community.region, typeKey: community.type_key },
      )
    ) {
      return { ok: false, error: "community_not_eligible" };
    }
    // A stale save answers version_conflict before any go-live refusal, so the operator reloads
    // instead of fixing a field of a listing that has already changed.
    const current = await tx<{ version: number }[]>`
      select version from platform.app_listings
      where app_id = ${input.appId}::uuid and community_id = ${input.communityId}::uuid
    `;
    const existing = current[0];
    if (existing !== undefined && existing.version !== input.version) {
      return { ok: false, error: "version_conflict" };
    }
    if (input.status === "live") {
      const refusal = goLiveRefusal({
        entitled: input.entitled,
        suspended: community.suspended_at !== null,
        suburb: input.suburb,
        state: input.state,
        latitude,
        longitude,
      });
      if (refusal !== null) return { ok: false, error: refusal };
    }

    if (input.version === null) {
      const inserted = await tx`
        insert into platform.app_listings
          (id, app_id, community_id, status, featured, sort_order, suburb, state, postcode,
           street_address, latitude, longitude, verified, version, created_at, updated_at,
           updated_by_operator_id)
        values
          (${input.id}::uuid, ${input.appId}::uuid, ${input.communityId}::uuid, ${input.status},
           ${input.featured}, ${input.sortOrder}, ${input.suburb}, ${input.state}, ${input.postcode},
           ${input.streetAddress}, ${latitude}, ${longitude}, ${input.verified}, 1, ${input.now},
           ${input.now}, ${input.operatorUserId}::uuid)
        on conflict (app_id, community_id) do nothing
        returning id
      `;
      // A second create of the same listing finds the first: a conflict, not an error.
      return inserted.length === 0
        ? { ok: false, error: "version_conflict" }
        : { ok: true, id: input.id, version: 1 };
    }

    const updated = await tx<{ id: string; version: number }[]>`
      update platform.app_listings
      set status = ${input.status}, featured = ${input.featured}, sort_order = ${input.sortOrder},
          suburb = ${input.suburb}, state = ${input.state}, postcode = ${input.postcode},
          street_address = ${input.streetAddress}, latitude = ${latitude}, longitude = ${longitude},
          verified = ${input.verified}, version = version + 1, updated_at = ${input.now},
          updated_by_operator_id = ${input.operatorUserId}::uuid
      where app_id = ${input.appId}::uuid and community_id = ${input.communityId}::uuid
        and version = ${input.version}
      returning id, version
    `;
    const row = updated[0];
    if (!row) {
      const exists = await tx`
        select 1 from platform.app_listings
        where app_id = ${input.appId}::uuid and community_id = ${input.communityId}::uuid
      `;
      return { ok: false, error: exists.length === 0 ? "not_found" : "version_conflict" };
    }
    return { ok: true, id: row.id, version: row.version };
  });
}

// ---------------------------------------------------------------------------------------------
// The public directory (§13.2 rules 1 to 3)
// ---------------------------------------------------------------------------------------------

export type LiveListing = {
  communityId: string;
  organisationId: string;
  slug: string;
  opsName: string | null;
  typeKey: string;
  typeLabel: string;
  featured: boolean;
  sortOrder: number;
  suburb: string;
  state: string;
  postcode: string | null;
  streetAddress: string | null;
  latitude: number;
  longitude: number;
  verified: boolean;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * The live listings of an app whose community is in the app's region, has a type the app lists
 * and is not suspended. The entitlement is checked by the caller, over the whole list at once.
 */
export async function listLiveListings(db: PlatformDb, appId: string): Promise<LiveListing[]> {
  if (!isUuid(appId)) return [];
  const rows = await db<
    {
      community_id: string;
      organisation_id: string;
      slug: string;
      name: string | null;
      type_key: string;
      type_label: string;
      featured: boolean;
      sort_order: number;
      suburb: string;
      state: string;
      postcode: string | null;
      street_address: string | null;
      latitude: string;
      longitude: string;
      verified: boolean;
      created_at: Date;
      updated_at: Date;
    }[]
  >`
    select l.community_id, c.organisation_id, c.slug, c.name, c.type_key, t.label as type_label,
           l.featured, l.sort_order, l.suburb, l.state, l.postcode, l.street_address,
           l.latitude, l.longitude, l.verified, l.created_at, l.updated_at
    from platform.app_listings l
    join platform.mobile_apps a on a.id = l.app_id
    join platform.communities c on c.id = l.community_id
    join platform.community_types t on t.key = c.type_key
    where l.app_id = ${appId}::uuid
      and l.status = 'live'
      and c.region = a.region
      and c.type_key = any(a.community_types)
      and c.suspended_at is null
      and l.suburb is not null and l.state is not null
      and l.latitude is not null and l.longitude is not null
    order by l.featured desc, l.sort_order, coalesce(c.name, c.slug) collate "C", c.slug collate "C"
  `;
  return rows.map((row) => ({
    communityId: row.community_id,
    organisationId: row.organisation_id,
    slug: row.slug,
    opsName: row.name,
    typeKey: row.type_key,
    typeLabel: row.type_label,
    featured: row.featured,
    sortOrder: row.sort_order,
    suburb: row.suburb,
    state: row.state,
    postcode: row.postcode,
    streetAddress: row.street_address,
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
    verified: row.verified,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}
