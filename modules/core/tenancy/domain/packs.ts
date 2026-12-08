// The vertical packs a community can be set up with. The database checks on
// platform.community_types.default_vertical_pack and platform.communities.vertical_pack list
// exactly these; a test pins that. Adding a pack widens both checks in a migration.
export const VERTICAL_PACKS = ["faith-church"] as const;

export type VerticalPack = (typeof VERTICAL_PACKS)[number];
