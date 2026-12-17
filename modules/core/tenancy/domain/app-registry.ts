// The App Registry's rules (architecture §13, spec 2026-12-16-app-registry). Pure: no database.

export type AppRegistryError =
  | "community_not_eligible"
  | "entitlement_missing"
  | "community_suspended"
  | "location_required"
  | "unknown_community_type"
  | "alias_taken"
  | "version_conflict";

/** Coordinates are stored to two decimal places, about a kilometre, so a parish is not pinpointed. */
export function roundCoordinate(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

export type AppRules = { region: string; communityTypes: readonly string[] };
export type CommunityFacts = { region: string; typeKey: string };

/** A community may be listed on an app only when its region and its type are the app's. */
export function isCommunityEligible(app: AppRules, community: CommunityFacts): boolean {
  return app.region === community.region && app.communityTypes.includes(community.typeKey);
}

export type GoLiveFacts = {
  entitled: boolean;
  suspended: boolean;
  suburb: string | null;
  state: string | null;
  latitude: number | null;
  longitude: number | null;
};

/** Why a listing cannot go live, or null when it can. Draft and hidden need none of these. */
export function goLiveRefusal(
  facts: GoLiveFacts,
): "community_suspended" | "entitlement_missing" | "location_required" | null {
  if (facts.suspended) return "community_suspended";
  if (!facts.entitled) return "entitlement_missing";
  if (
    facts.suburb === null ||
    facts.state === null ||
    facts.latitude === null ||
    facts.longitude === null
  ) {
    return "location_required";
  }
  return null;
}

/** Community types the app names that the platform does not have. */
export function unknownTypes(wanted: readonly string[], known: readonly string[]): string[] {
  return wanted.filter((type) => !known.includes(type));
}

export type NamedApp = { id: string; key: string; aliases: readonly string[] };

/**
 * A key or an alias must be unique across every app's keys and aliases. Returns the field that
 * holds a name some other app already uses, or null.
 */
export function nameConflict(
  self: { id: string | null; key: string; aliases: readonly string[] },
  others: readonly NamedApp[],
): "key" | "aliases" | null {
  const taken = new Set<string>();
  for (const other of others) {
    if (other.id === self.id) continue;
    taken.add(other.key);
    for (const alias of other.aliases) taken.add(alias);
  }
  if (taken.has(self.key)) return "key";
  const own = new Set<string>([self.key]);
  for (const alias of self.aliases) {
    if (taken.has(alias) || own.has(alias)) return "aliases";
    own.add(alias);
  }
  return null;
}
