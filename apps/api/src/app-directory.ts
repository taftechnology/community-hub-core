import { communityLabel } from "@community-hub/access";
import { readDirectoryProfiles } from "@community-hub/community-info";
import { withUnscopedAppTransaction } from "@community-hub/db";
import { listEntitledCommunities } from "@community-hub/entitlements";
import { findAppByKeyOrAlias, listLiveListings, type AppDetail } from "@community-hub/tenancy";
import type { Checkout } from "./checkout.js";

// The public App Registry directory (architecture §13.2, spec 2026-12-16-app-registry). It
// composes four reads: the live listings (platform), the entitlement of every community at once
// (platform), and the title, description and logo key through a definer function (an unscoped
// `app` transaction, the third caller ADR 0038 adds to ADR 0026 point 6). Nothing here is
// personal data.

type AppSql = Parameters<typeof withUnscopedAppTransaction>[0];
type PlatformSql = Parameters<typeof listEntitledCommunities>[0];

export const DIRECTORY_ENTITLEMENT = "mobile.listing";

export type DirectoryEntry = {
  id: string;
  slug: string;
  name: string;
  description: string;
  typeKey: string;
  typeLabel: string;
  logoUrl: string | null;
  suburb: string;
  state: string;
  postcode: string | null;
  streetAddress: string | null;
  latitude: number;
  longitude: number;
  verified: boolean;
  featured: boolean;
  sortOrder: number;
  siteUrl: string;
  createdAt: Date;
  updatedAt: Date;
};

export type AppDirectory = { app: AppDetail; communities: DirectoryEntry[] };

export type AppDirectoryDeps = {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  // The media CDN base URL (ADR 0025). Empty when the files service is not configured.
  readonly publicBaseUrl: string;
  // The zone community hosts sit under (`COMMUNITY_HOST_ZONE`). Unset, there is no community
  // address to give, so every read fails and the route answers 503.
  readonly communityHostZone: string | undefined;
  // How long a computed list is reused. A change or a lapse shows within this and the route's
  // `max-age`.
  readonly cacheMs?: number;
};

const DEFAULT_CACHE_MS = 60_000;
// Names that are not apps are remembered too, so a stream of made-up names cannot reach the
// database each time. They live in their own bounded map, so a stream of them evicts only older
// made-up names and never a real app's list. Found apps are bounded by the number of real apps.
const MAX_CACHED_UNKNOWN_NAMES = 200;

export type DirectoryReader = {
  /** The app and its communities, or null when no app has that key or alias. Throws on a failed read. */
  read(name: string): Promise<AppDirectory | null>;
  clear(): void;
};

function byListOrder(a: DirectoryEntry, b: DirectoryEntry): number {
  if (a.featured !== b.featured) return a.featured ? -1 : 1;
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}

export function createDirectoryReader(deps: AppDirectoryDeps): DirectoryReader {
  const cacheMs = deps.cacheMs ?? DEFAULT_CACHE_MS;
  const cache = new Map<string, { at: number; value: Promise<AppDirectory | null> }>();
  const unknown = new Map<string, number>();
  const base = deps.publicBaseUrl.replace(/\/+$/, "");

  async function compute(name: string): Promise<AppDirectory | null> {
    const zone = deps.communityHostZone;
    if (zone === undefined) {
      throw new Error("community_host_zone_unset");
    }
    const now = deps.now();
    const app = await deps.checkout("platform", (sql) =>
      findAppByKeyOrAlias(sql as PlatformSql, name),
    );
    if (app === null) {
      return null;
    }
    const listings = await deps.checkout("platform", (sql) =>
      listLiveListings(sql as PlatformSql, app.id),
    );
    const entitled = await deps.checkout("platform", (sql) =>
      listEntitledCommunities(sql as PlatformSql, {
        communities: listings.map((row) => ({
          organisationId: row.organisationId,
          communityId: row.communityId,
        })),
        key: DIRECTORY_ENTITLEMENT,
        now,
      }),
    );
    const kept = listings.filter((row) => entitled.has(row.communityId));
    const profiles = await deps.checkout("app", (sql) =>
      withUnscopedAppTransaction(sql as AppSql, (tx) =>
        readDirectoryProfiles(
          tx,
          kept.map((row) => row.communityId),
        ),
      ),
    );
    const profileOf = new Map(profiles.map((profile) => [profile.communityId, profile]));
    const communities = kept
      .map((row): DirectoryEntry => {
        const profile = profileOf.get(row.communityId);
        return {
          id: row.communityId,
          slug: row.slug,
          name: communityLabel(profile?.siteTitle, row.opsName, row.slug),
          description: profile?.siteDescription ?? "",
          typeKey: row.typeKey,
          typeLabel: row.typeLabel,
          logoUrl:
            profile?.logoPublicKey && base !== "" ? `${base}/${profile.logoPublicKey}` : null,
          suburb: row.suburb,
          state: row.state,
          postcode: row.postcode,
          streetAddress: row.streetAddress,
          latitude: row.latitude,
          longitude: row.longitude,
          verified: row.verified,
          featured: row.featured,
          sortOrder: row.sortOrder,
          siteUrl: `https://${row.slug}.${zone}`,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
      })
      .sort(byListOrder);
    return { app, communities };
  }

  return {
    read(name) {
      const nowMs = deps.now().getTime();
      const stored = cache.get(name);
      if (stored !== undefined && nowMs - stored.at < cacheMs) {
        return stored.value;
      }
      const seenAt = unknown.get(name);
      if (seenAt !== undefined && nowMs - seenAt < cacheMs) {
        return Promise.resolve(null);
      }
      const value = compute(name);
      cache.set(name, { at: nowMs, value });
      // A failure is never kept: the next caller reads again, and none sees an empty list.
      value.then(
        (result) => {
          if (cache.get(name)?.value !== value) return;
          if (result === null) {
            // Not an app: move the name to the bounded map, evicting the oldest made-up name.
            cache.delete(name);
            unknown.delete(name);
            if (unknown.size >= MAX_CACHED_UNKNOWN_NAMES) {
              const oldest = unknown.keys().next();
              if (!oldest.done) unknown.delete(oldest.value);
            }
            unknown.set(name, nowMs);
          }
        },
        () => {
          if (cache.get(name)?.value === value) {
            cache.delete(name);
          }
        },
      );
      return value;
    },
    clear() {
      cache.clear();
      unknown.clear();
    },
  };
}
