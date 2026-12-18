import type { MobileNavItem, MobileTile } from "@community-hub/contracts/mobile-home";
import type { AppTransaction } from "@community-hub/db";

import { defaultNavigation, defaultTiles } from "../domain/defaults.js";
import type { Latest } from "../domain/validate.js";
import { MobileHomeError } from "../domain/error.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The tenant a call runs in. The caller opened `tx` in this scope. */
export interface HomeScope {
  readonly orgId: string;
  readonly communityId: string;
}

export interface HomeRecord {
  readonly logoFileId: string | null;
  readonly logoPublicKey: string | null;
  readonly welcomeShow: boolean;
  readonly welcomeStyle: "text" | "picture";
  readonly welcomeTitle: string | null;
  readonly welcomeDescription: string | null;
  readonly welcomeShowTag: boolean;
  readonly welcomePictureFileId: string | null;
  readonly welcomePicturePublicKey: string | null;
  /** As stored. A public read re-parses each one; a save has validated them. */
  readonly tiles: unknown;
  readonly navigation: unknown;
  readonly version: number;
  readonly updatedAt: Date;
  readonly updatedByUserId: string;
}

interface Row {
  logo_file_id: string | null;
  logo_public_key: string | null;
  welcome_show: boolean;
  welcome_style: "text" | "picture";
  welcome_title: string | null;
  welcome_description: string | null;
  welcome_show_tag: boolean;
  welcome_picture_file_id: string | null;
  welcome_picture_public_key: string | null;
  tiles: unknown;
  navigation: unknown;
  version: number;
  updated_at: Date;
  updated_by_user_id: string;
}

function toRecord(row: Row): HomeRecord {
  return {
    logoFileId: row.logo_file_id,
    logoPublicKey: row.logo_public_key,
    welcomeShow: row.welcome_show,
    welcomeStyle: row.welcome_style,
    welcomeTitle: row.welcome_title,
    welcomeDescription: row.welcome_description,
    welcomeShowTag: row.welcome_show_tag,
    welcomePictureFileId: row.welcome_picture_file_id,
    welcomePicturePublicKey: row.welcome_picture_public_key,
    tiles: row.tiles,
    navigation: row.navigation,
    version: row.version,
    updatedAt: row.updated_at,
    updatedByUserId: row.updated_by_user_id,
  };
}

export function requireScope(scope: HomeScope): void {
  if (!UUID_RE.test(scope.orgId) || !UUID_RE.test(scope.communityId)) {
    throw new MobileHomeError("invalid_input");
  }
}

function requireActor(id: string): void {
  if (!UUID_RE.test(id)) {
    throw new MobileHomeError("invalid_input");
  }
}

/** The community's home, or null before the first save. */
export async function getHome(tx: AppTransaction, scope: HomeScope): Promise<HomeRecord | null> {
  requireScope(scope);
  // Row level security is the enforcement; the predicates are defence in depth.
  const rows = await tx<Row[]>`
    select logo_file_id::text as logo_file_id, logo_public_key, welcome_show, welcome_style,
           welcome_title, welcome_description, welcome_show_tag,
           welcome_picture_file_id::text as welcome_picture_file_id, welcome_picture_public_key,
           tiles, navigation, version, updated_at, updated_by_user_id::text as updated_by_user_id
    from app.mobile_home
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
  `;
  return rows[0] === undefined ? null : toRecord(rows[0]);
}

/**
 * Serialises every save that attaches a picture in this community, so two saves cannot both pass
 * `pictureInUse` for the same file. Taken before any row lock, in every such save.
 */
export async function lockPictures(tx: AppTransaction, scope: HomeScope): Promise<void> {
  requireScope(scope);
  await tx`select pg_advisory_xact_lock(hashtextextended(${`mobile_home_pictures:${scope.communityId}`}, 0))`;
}

/** Locks the community's home row, if it has one, and returns it. Call after `lockPictures`. */
export async function lockHome(tx: AppTransaction, scope: HomeScope): Promise<HomeRecord | null> {
  requireScope(scope);
  const rows = await tx<Row[]>`
    select logo_file_id::text as logo_file_id, logo_public_key, welcome_show, welcome_style,
           welcome_title, welcome_description, welcome_show_tag,
           welcome_picture_file_id::text as welcome_picture_file_id, welcome_picture_public_key,
           tiles, navigation, version, updated_at, updated_by_user_id::text as updated_by_user_id
    from app.mobile_home
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    for update
  `;
  return rows[0] === undefined ? null : toRecord(rows[0]);
}

/** Whether the file is the app logo, the welcome picture or a post's picture in this community. */
export async function pictureInUse(
  tx: AppTransaction,
  scope: HomeScope,
  fileId: string,
): Promise<boolean> {
  requireScope(scope);
  const rows = await tx<{ used: boolean }[]>`
    select (
      exists (
        select 1 from app.mobile_home
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and (logo_file_id = ${fileId}::uuid or welcome_picture_file_id = ${fileId}::uuid)
      ) or exists (
        select 1 from app.mobile_home_posts
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and picture_file_id = ${fileId}::uuid
      )
    ) as used
  `;
  return rows[0]?.used === true;
}

/** What a tab save replaced, so the caller can retire the pictures it no longer uses. */
export interface PreviousPictures {
  readonly logoFileId: string | null;
  readonly logoPublicKey: string | null;
  readonly welcomePictureFileId: string | null;
  readonly welcomePicturePublicKey: string | null;
}

export interface SavedHome {
  readonly record: HomeRecord;
  readonly previous: PreviousPictures;
}

const NO_PICTURES: PreviousPictures = {
  logoFileId: null,
  logoPublicKey: null,
  welcomePictureFileId: null,
  welcomePicturePublicKey: null,
};

interface SaveContext {
  readonly expectedVersion: number | null;
  readonly actorUserId: string;
  readonly now: Date;
}

export interface LatestSave extends SaveContext {
  readonly latest: Latest;
  readonly logoPublicKey: string | null;
  readonly welcomePicturePublicKey: string | null;
}

type Tab =
  | { readonly tab: "latest"; readonly input: LatestSave }
  | { readonly tab: "screens"; readonly input: SaveContext & { readonly tiles: MobileTile[] } }
  | {
      readonly tab: "navigation";
      readonly input: SaveContext & { readonly navigation: MobileNavItem[] };
    };

async function insertFirst(tx: AppTransaction, scope: HomeScope, save: Tab): Promise<HomeRecord> {
  const own = save.input;
  const latest = save.tab === "latest" ? save.input : null;
  const tiles = save.tab === "screens" ? save.input.tiles : defaultTiles();
  const navigation = save.tab === "navigation" ? save.input.navigation : defaultNavigation();
  const l = latest?.latest;
  // "on conflict do nothing" waits for a crossing first save to commit, then inserts nothing.
  const rows = await tx<Row[]>`
    insert into app.mobile_home (
      org_id, community_id, logo_file_id, logo_public_key, welcome_show, welcome_style,
      welcome_title, welcome_description, welcome_show_tag, welcome_picture_file_id,
      welcome_picture_public_key, tiles, navigation, version, updated_at, updated_by_user_id
    ) values (
      ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${l?.logoFileId ?? null}::uuid,
      ${latest?.logoPublicKey ?? null}, ${l?.show ?? true}, ${l?.style ?? "text"},
      ${l?.title ?? null}, ${l?.description ?? null}, ${l?.showTag ?? true},
      ${l?.pictureFileId ?? null}::uuid, ${latest?.welcomePicturePublicKey ?? null},
      ${JSON.stringify(tiles)}::text::jsonb, ${JSON.stringify(navigation)}::text::jsonb, 1,
      ${own.now}, ${own.actorUserId}::uuid
    )
    on conflict do nothing
    returning logo_file_id::text as logo_file_id, logo_public_key, welcome_show, welcome_style,
           welcome_title, welcome_description, welcome_show_tag,
           welcome_picture_file_id::text as welcome_picture_file_id, welcome_picture_public_key,
           tiles, navigation, version, updated_at, updated_by_user_id::text as updated_by_user_id
  `;
  const first = rows[0];
  if (first === undefined) {
    throw new MobileHomeError("version_conflict");
  }
  return toRecord(first);
}

/**
 * Saves one tab in the caller's transaction, and only that tab's columns. A stale version, a first
 * save over an existing row and two first saves that cross all refuse with `version_conflict` and
 * write nothing. The first save creates the row with the defaults for the other tabs.
 */
export async function saveHomeTab(
  tx: AppTransaction,
  scope: HomeScope,
  save: Tab,
): Promise<SavedHome> {
  requireScope(scope);
  requireActor(save.input.actorUserId);
  const { expectedVersion, actorUserId, now } = save.input;

  if (expectedVersion === null) {
    return { record: await insertFirst(tx, scope, save), previous: NO_PICTURES };
  }

  const current = await tx<
    {
      version: number;
      logo_file_id: string | null;
      logo_public_key: string | null;
      welcome_picture_file_id: string | null;
      welcome_picture_public_key: string | null;
    }[]
  >`
    select version, logo_file_id::text as logo_file_id, logo_public_key,
           welcome_picture_file_id::text as welcome_picture_file_id, welcome_picture_public_key
    from app.mobile_home
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    for update
  `;
  const existing = current[0];
  if (existing === undefined || existing.version !== expectedVersion) {
    throw new MobileHomeError("version_conflict");
  }
  const previous: PreviousPictures = {
    logoFileId: existing.logo_file_id,
    logoPublicKey: existing.logo_public_key,
    welcomePictureFileId: existing.welcome_picture_file_id,
    welcomePicturePublicKey: existing.welcome_picture_public_key,
  };

  let rows: Row[];
  if (save.tab === "latest") {
    const l = save.input.latest;
    rows = await tx<Row[]>`
      update app.mobile_home
      set logo_file_id = ${l.logoFileId}::uuid, logo_public_key = ${save.input.logoPublicKey},
          welcome_show = ${l.show}, welcome_style = ${l.style}, welcome_title = ${l.title},
          welcome_description = ${l.description}, welcome_show_tag = ${l.showTag},
          welcome_picture_file_id = ${l.pictureFileId}::uuid,
          welcome_picture_public_key = ${save.input.welcomePicturePublicKey},
          version = version + 1, updated_at = ${now}, updated_by_user_id = ${actorUserId}::uuid
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and version = ${expectedVersion}
      returning logo_file_id::text as logo_file_id, logo_public_key, welcome_show, welcome_style,
           welcome_title, welcome_description, welcome_show_tag,
           welcome_picture_file_id::text as welcome_picture_file_id, welcome_picture_public_key,
           tiles, navigation, version, updated_at, updated_by_user_id::text as updated_by_user_id
    `;
  } else if (save.tab === "screens") {
    rows = await tx<Row[]>`
      update app.mobile_home
      set tiles = ${JSON.stringify(save.input.tiles)}::text::jsonb, version = version + 1,
          updated_at = ${now}, updated_by_user_id = ${actorUserId}::uuid
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and version = ${expectedVersion}
      returning logo_file_id::text as logo_file_id, logo_public_key, welcome_show, welcome_style,
           welcome_title, welcome_description, welcome_show_tag,
           welcome_picture_file_id::text as welcome_picture_file_id, welcome_picture_public_key,
           tiles, navigation, version, updated_at, updated_by_user_id::text as updated_by_user_id
    `;
  } else {
    rows = await tx<Row[]>`
      update app.mobile_home
      set navigation = ${JSON.stringify(save.input.navigation)}::text::jsonb, version = version + 1,
          updated_at = ${now}, updated_by_user_id = ${actorUserId}::uuid
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and version = ${expectedVersion}
      returning logo_file_id::text as logo_file_id, logo_public_key, welcome_show, welcome_style,
           welcome_title, welcome_description, welcome_show_tag,
           welcome_picture_file_id::text as welcome_picture_file_id, welcome_picture_public_key,
           tiles, navigation, version, updated_at, updated_by_user_id::text as updated_by_user_id
    `;
  }
  const updated = rows[0];
  if (updated === undefined) {
    throw new MobileHomeError("version_conflict");
  }
  return {
    record: toRecord(updated),
    previous: save.tab === "latest" ? previous : NO_PICTURES,
  };
}
