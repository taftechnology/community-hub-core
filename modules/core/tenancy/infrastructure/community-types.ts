import {
  isCommunityTypeKey,
  isCommunityTypeLabel,
  isVerticalPackKey,
} from "../domain/community-input.js";
import { inTransaction, type PlatformDb } from "./community-writes.js";

export type CommunityTypeRow = {
  key: string;
  label: string;
  defaultVerticalPack: string;
  communityCount: number;
};

export async function listCommunityTypes(db: PlatformDb): Promise<CommunityTypeRow[]> {
  const rows = await db<
    { key: string; label: string; default_vertical_pack: string; community_count: number }[]
  >`
    select t.key, t.label, t.default_vertical_pack, count(c.id)::int as community_count
    from platform.community_types t
    left join platform.communities c on c.type_key = t.key
    group by t.key, t.label, t.default_vertical_pack
    order by t.key collate "C"
  `;
  return rows.map((row) => ({
    key: row.key,
    label: row.label,
    defaultVerticalPack: row.default_vertical_pack,
    communityCount: row.community_count,
  }));
}

export type CreateCommunityTypeResult =
  | { ok: true }
  | { ok: false; error: "key_invalid" | "label_invalid" | "pack_unknown" | "key_taken" };

// Add-only: the platform role cannot update or delete a type (migration 0031).
export async function createCommunityType(
  db: PlatformDb,
  input: { key: string; label: string; defaultVerticalPack: string },
): Promise<CreateCommunityTypeResult> {
  if (!isCommunityTypeKey(input.key)) {
    return { ok: false, error: "key_invalid" };
  }
  if (!isCommunityTypeLabel(input.label)) {
    return { ok: false, error: "label_invalid" };
  }
  if (!isVerticalPackKey(input.defaultVerticalPack)) {
    return { ok: false, error: "pack_unknown" };
  }
  return inTransaction(db, async (tx): Promise<CreateCommunityTypeResult> => {
    const rows = await tx`
      insert into platform.community_types (key, label, default_vertical_pack, created_at)
      values (${input.key}, ${input.label}, ${input.defaultVerticalPack}, now())
      on conflict (key) do nothing
      returning key
    `;
    return rows.length === 0 ? { ok: false, error: "key_taken" } : { ok: true };
  });
}
