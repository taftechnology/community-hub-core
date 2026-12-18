import type { AppTransaction } from "@community-hub/db";

import { MobileHomeError } from "../domain/error.js";
import type { PostRow } from "../domain/projection.js";
import { requireScope, type HomeScope } from "./home.js";

/** The most posts a community keeps. A create past this refuses with `too_many_posts`. */
export const MAX_POSTS = 200;
/** The most posts the public read sends. */
export const PUBLIC_POSTS = 50;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PostRecord {
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly pictureFileId: string | null;
  readonly picturePublicKey: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface Row {
  id: string;
  title: string;
  text: string;
  picture_file_id: string | null;
  picture_public_key: string | null;
  created_at: Date;
  updated_at: Date;
}

function toRecord(row: Row): PostRecord {
  return {
    id: row.id,
    title: row.title,
    text: row.text,
    pictureFileId: row.picture_file_id,
    picturePublicKey: row.picture_public_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function requireId(id: string): void {
  if (!UUID_RE.test(id)) {
    throw new MobileHomeError("not_found");
  }
}

/** The community's posts, newest first, up to the cap. */
export async function listPosts(tx: AppTransaction, scope: HomeScope): Promise<PostRecord[]> {
  requireScope(scope);
  const rows = await tx<Row[]>`
    select id::text as id, title, text, picture_file_id::text as picture_file_id,
           picture_public_key, created_at, updated_at
    from app.mobile_home_posts
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    order by created_at desc, id desc
    limit ${MAX_POSTS}
  `;
  return rows.map(toRecord);
}

/** The newest posts the public home sends. */
export async function listPublicPosts(tx: AppTransaction, scope: HomeScope): Promise<PostRow[]> {
  requireScope(scope);
  const rows = await tx<Row[]>`
    select id::text as id, title, text, picture_file_id::text as picture_file_id,
           picture_public_key, created_at, updated_at
    from app.mobile_home_posts
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    order by created_at desc, id desc
    limit ${PUBLIC_POSTS}
  `;
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    text: row.text,
    picturePublicKey: row.picture_public_key,
    createdAt: row.created_at,
  }));
}

export async function getPost(
  tx: AppTransaction,
  scope: HomeScope,
  id: string,
  forUpdate: boolean,
): Promise<PostRecord | null> {
  requireScope(scope);
  requireId(id);
  const rows = forUpdate
    ? await tx<Row[]>`
        select id::text as id, title, text, picture_file_id::text as picture_file_id,
               picture_public_key, created_at, updated_at
        from app.mobile_home_posts
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and id = ${id}::uuid
        for update
      `
    : await tx<Row[]>`
        select id::text as id, title, text, picture_file_id::text as picture_file_id,
               picture_public_key, created_at, updated_at
        from app.mobile_home_posts
        where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
          and id = ${id}::uuid
      `;
  return rows[0] === undefined ? null : toRecord(rows[0]);
}

export interface NewPost {
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly pictureFileId: string | null;
  readonly picturePublicKey: string | null;
  readonly actorUserId: string;
  readonly now: Date;
}

/** Inserts one post. Refuses with `too_many_posts` at the cap; the per-community lock keeps it exact. */
export async function insertPost(
  tx: AppTransaction,
  scope: HomeScope,
  post: NewPost,
): Promise<PostRecord> {
  requireScope(scope);
  await tx`select pg_advisory_xact_lock(hashtextextended(${`mobile_home_posts:${scope.communityId}`}, 0))`;
  const counted = await tx<{ n: number }[]>`
    select count(*)::int as n from app.mobile_home_posts
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
  `;
  if ((counted[0]?.n ?? 0) >= MAX_POSTS) {
    throw new MobileHomeError("too_many_posts");
  }
  const rows = await tx<Row[]>`
    insert into app.mobile_home_posts (
      org_id, community_id, id, title, text, picture_file_id, picture_public_key,
      created_at, updated_at, created_by_user_id
    ) values (
      ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${post.id}::uuid, ${post.title},
      ${post.text}, ${post.pictureFileId}::uuid, ${post.picturePublicKey}, ${post.now},
      ${post.now}, ${post.actorUserId}::uuid
    )
    returning id::text as id, title, text, picture_file_id::text as picture_file_id,
              picture_public_key, created_at, updated_at
  `;
  return toRecord(rows[0] as Row);
}

export interface PostChange {
  readonly title: string;
  readonly text: string;
  readonly pictureFileId: string | null;
  readonly picturePublicKey: string | null;
  readonly now: Date;
}

export async function updatePostRow(
  tx: AppTransaction,
  scope: HomeScope,
  id: string,
  change: PostChange,
): Promise<PostRecord> {
  requireScope(scope);
  requireId(id);
  const rows = await tx<Row[]>`
    update app.mobile_home_posts
    set title = ${change.title}, text = ${change.text}, picture_file_id = ${change.pictureFileId}::uuid,
        picture_public_key = ${change.picturePublicKey}, updated_at = ${change.now}
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${id}::uuid
    returning id::text as id, title, text, picture_file_id::text as picture_file_id,
              picture_public_key, created_at, updated_at
  `;
  if (rows[0] === undefined) {
    throw new MobileHomeError("not_found");
  }
  return toRecord(rows[0]);
}

export async function deletePostRow(
  tx: AppTransaction,
  scope: HomeScope,
  id: string,
): Promise<void> {
  requireScope(scope);
  requireId(id);
  await tx`
    delete from app.mobile_home_posts
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${id}::uuid
  `;
}
