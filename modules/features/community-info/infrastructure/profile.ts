import type { AppTransaction } from "@community-hub/db";
import type { TransactionSql } from "postgres";

import { CommunityInfoError } from "../domain/error.js";
import type { Profile } from "../domain/profile.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The tenant a call runs in. The caller opened `tx` in this scope. */
export interface ProfileScope {
  readonly orgId: string;
  readonly communityId: string;
}

export interface ProfileRecord extends Profile {
  readonly logoFileId: string | null;
  readonly logoPublicKey: string | null;
  readonly version: number;
  readonly updatedAt: Date;
  readonly updatedByUserId: string;
}

interface Row {
  site_title: string;
  site_description: string | null;
  denomination: Profile["denomination"];
  mission_statement: string | null;
  description: string | null;
  physical_address: string | null;
  mailing_address: string | null;
  phone: string | null;
  emergency_phone: string | null;
  fax: string | null;
  general_email: string | null;
  website: string | null;
  time_zone: string;
  logo_file_id: string | null;
  logo_public_key: string | null;
  version: number;
  updated_at: Date;
  updated_by_user_id: string;
}

function toRecord(row: Row): ProfileRecord {
  return {
    siteTitle: row.site_title,
    siteDescription: row.site_description,
    denomination: row.denomination,
    missionStatement: row.mission_statement,
    description: row.description,
    physicalAddress: row.physical_address,
    mailingAddress: row.mailing_address,
    phone: row.phone,
    emergencyPhone: row.emergency_phone,
    fax: row.fax,
    generalEmail: row.general_email,
    website: row.website,
    timeZone: row.time_zone,
    logoFileId: row.logo_file_id,
    logoPublicKey: row.logo_public_key,
    version: row.version,
    updatedAt: row.updated_at,
    updatedByUserId: row.updated_by_user_id,
  };
}

function requireScope(scope: ProfileScope): void {
  if (!UUID_RE.test(scope.orgId) || !UUID_RE.test(scope.communityId)) {
    throw new CommunityInfoError("invalid_input");
  }
}

/** The community's profile, or null before the first save. */
export async function getProfile(
  tx: AppTransaction,
  scope: ProfileScope,
): Promise<ProfileRecord | null> {
  requireScope(scope);
  // Row level security is the enforcement; the predicates are defence in depth.
  const rows = await tx<Row[]>`
    select site_title, site_description, denomination, mission_statement, description,
      physical_address, mailing_address, phone, emergency_phone, fax, general_email, website,
      time_zone, logo_file_id, logo_public_key, version, updated_at, updated_by_user_id
    from app.community_profiles
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
  `;
  return rows[0] === undefined ? null : toRecord(rows[0]);
}

export interface SaveProfileInput {
  readonly profile: Profile;
  /** The version the editor loaded, or null for the first save. */
  readonly expectedVersion: number | null;
  readonly logoFileId: string | null;
  readonly logoPublicKey: string | null;
  readonly actorUserId: string;
  readonly now: Date;
}

export interface SavedProfile {
  readonly record: ProfileRecord;
  /** The logo before this save, so the caller can queue its public copy for removal. */
  readonly previousLogoFileId: string | null;
  readonly previousLogoPublicKey: string | null;
}

/**
 * Saves the profile in the caller's transaction. A stale version, a first save over an existing
 * row and two first saves that cross all refuse with `version_conflict` and write nothing.
 */
export async function saveProfile(
  tx: AppTransaction,
  scope: ProfileScope,
  input: SaveProfileInput,
): Promise<SavedProfile> {
  requireScope(scope);
  if (!UUID_RE.test(input.actorUserId)) {
    throw new CommunityInfoError("invalid_input");
  }
  if (input.logoPublicKey !== null && input.logoFileId === null) {
    throw new CommunityInfoError("invalid_input");
  }
  const p = input.profile;

  if (input.expectedVersion === null) {
    // "on conflict do nothing" waits for a crossing first save to commit, then inserts nothing.
    const rows = await tx<Row[]>`
      insert into app.community_profiles (
        org_id, community_id, site_title, site_description, denomination, mission_statement,
        description, physical_address, mailing_address, phone, emergency_phone, fax, general_email,
        website, time_zone, logo_file_id, logo_public_key, version, updated_at, updated_by_user_id
      ) values (
        ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${p.siteTitle}, ${p.siteDescription},
        ${p.denomination}, ${p.missionStatement}, ${p.description}, ${p.physicalAddress},
        ${p.mailingAddress}, ${p.phone}, ${p.emergencyPhone}, ${p.fax}, ${p.generalEmail},
        ${p.website}, ${p.timeZone}, ${input.logoFileId}, ${input.logoPublicKey}, 1,
        ${input.now}, ${input.actorUserId}::uuid
      )
      on conflict do nothing
      returning site_title, site_description, denomination, mission_statement, description,
        physical_address, mailing_address, phone, emergency_phone, fax, general_email, website,
        time_zone, logo_file_id, logo_public_key, version, updated_at, updated_by_user_id
    `;
    const first = rows[0];
    if (first === undefined) {
      throw new CommunityInfoError("version_conflict");
    }
    return { record: toRecord(first), previousLogoFileId: null, previousLogoPublicKey: null };
  }

  const current = await tx<
    { version: number; logo_file_id: string | null; logo_public_key: string | null }[]
  >`
    select version, logo_file_id, logo_public_key
    from app.community_profiles
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    for update
  `;
  const existing = current[0];
  if (existing === undefined || existing.version !== input.expectedVersion) {
    throw new CommunityInfoError("version_conflict");
  }
  const rows = await tx<Row[]>`
    update app.community_profiles
    set site_title = ${p.siteTitle}, site_description = ${p.siteDescription},
        denomination = ${p.denomination}, mission_statement = ${p.missionStatement},
        description = ${p.description}, physical_address = ${p.physicalAddress},
        mailing_address = ${p.mailingAddress}, phone = ${p.phone},
        emergency_phone = ${p.emergencyPhone}, fax = ${p.fax}, general_email = ${p.generalEmail},
        website = ${p.website}, time_zone = ${p.timeZone}, logo_file_id = ${input.logoFileId},
        logo_public_key = ${input.logoPublicKey}, version = version + 1, updated_at = ${input.now},
        updated_by_user_id = ${input.actorUserId}::uuid
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and version = ${input.expectedVersion}
    returning site_title, site_description, denomination, mission_statement, description,
      physical_address, mailing_address, phone, emergency_phone, fax, general_email, website,
      time_zone, logo_file_id, logo_public_key, version, updated_at, updated_by_user_id
  `;
  const updated = rows[0];
  if (updated === undefined) {
    throw new CommunityInfoError("version_conflict");
  }
  return {
    record: toRecord(updated),
    previousLogoFileId: existing.logo_file_id,
    previousLogoPublicKey: existing.logo_public_key,
  };
}

/** What the other modules may read: the Site Title and the zone, and nothing else. */
export interface CommunityFacts {
  readonly siteTitle: string | null;
  readonly timeZone: string | null;
}

export async function readCommunityFacts(
  tx: AppTransaction,
  scope: ProfileScope,
): Promise<CommunityFacts> {
  requireScope(scope);
  const rows = await tx<{ site_title: string; time_zone: string }[]>`
    select site_title, time_zone
    from app.community_profiles
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
  `;
  const row = rows[0];
  return row === undefined
    ? { siteTitle: null, timeZone: null }
    : { siteTitle: row.site_title, timeZone: row.time_zone };
}

/**
 * What the Parish Hub app shows on its contact screen and as its default logo: the five values the
 * Community Info page marks "These show in the Parish Hub app". Public by classification.
 */
export interface AppContact {
  readonly logoPublicKey: string | null;
  readonly physicalAddress: string | null;
  readonly phone: string | null;
  readonly emergencyPhone: string | null;
  readonly generalEmail: string | null;
}

export async function readAppContact(tx: AppTransaction, scope: ProfileScope): Promise<AppContact> {
  requireScope(scope);
  const rows = await tx<
    {
      logo_public_key: string | null;
      physical_address: string | null;
      phone: string | null;
      emergency_phone: string | null;
      general_email: string | null;
    }[]
  >`
    select logo_public_key, physical_address, phone, emergency_phone, general_email
    from app.community_profiles
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
  `;
  const row = rows[0];
  return {
    logoPublicKey: row?.logo_public_key ?? null,
    physicalAddress: row?.physical_address ?? null,
    phone: row?.phone ?? null,
    emergencyPhone: row?.emergency_phone ?? null,
    generalEmail: row?.general_email ?? null,
  };
}

export interface DirectoryProfile {
  readonly communityId: string;
  readonly siteTitle: string;
  readonly siteDescription: string | null;
  readonly logoPublicKey: string | null;
}

/**
 * The title, description and published-logo key of communities with a live App Registry listing,
 * read through the definer function `app.app_directory_profiles` (migration 0050), which returns
 * only those three values and only for live-listed communities. The caller opens `tx` unscoped
 * (`withUnscopedAppTransaction`); the function refuses to run inside a tenant scope.
 */
export async function readDirectoryProfiles(
  tx: TransactionSql,
  communityIds: readonly string[],
): Promise<DirectoryProfile[]> {
  if (communityIds.length === 0) {
    return [];
  }
  const rows = await tx<
    {
      community_id: string;
      site_title: string;
      site_description: string | null;
      logo_public_key: string | null;
    }[]
  >`select community_id, site_title, site_description, logo_public_key
    from app.app_directory_profiles(${[...communityIds]}::uuid[])`;
  return rows.map((row) => ({
    communityId: row.community_id,
    siteTitle: row.site_title,
    siteDescription: row.site_description,
    logoPublicKey: row.logo_public_key,
  }));
}
