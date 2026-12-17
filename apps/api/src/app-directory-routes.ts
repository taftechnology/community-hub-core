import {
  appCommunitiesResponse,
  appDirectoryQuery,
  appInfoResponse,
  legacyCommunitiesResponse,
  type AppCommunitiesResponse,
  type AppInfoResponse,
  type LegacyCommunity,
} from "@community-hub/contracts/app-registry";

import type { AppDirectory, DirectoryEntry, DirectoryReader } from "./app-directory.js";
import {
  APP_DIRECTORY_COMMUNITIES,
  APP_DIRECTORY_INFO,
  APP_DIRECTORY_LEGACY,
  type GateRoute,
} from "./gate.js";

// The installed Parish Hub app calls the legacy path with no app name; it is Parish Hub's.
export const LEGACY_APP_KEY = "parish-hub-au";

// Browsers, the CDN and the app may keep a list for five minutes; each task also computes a list at
// most once a minute, so a change or a lapse shows within six.
const CACHE_CONTROL = "public, max-age=300";

export type AppDirectoryRouteDeps = {
  readonly reader: DirectoryReader;
  readonly log: (message: string, fields: { errorClass: string }) => void;
};

function bare(status: number): Response {
  return new Response(null, { status, headers: { "cache-control": "no-store" } });
}

function ok(body: unknown): Response {
  return Response.json(body, { status: 200, headers: { "cache-control": CACHE_CONTROL } });
}

function errorClassOf(error: unknown): string {
  return typeof error === "object" && error !== null && "constructor" in error
    ? error.constructor.name
    : typeof error;
}

export function toInfo(directory: AppDirectory): AppInfoResponse {
  const { app } = directory;
  return {
    key: app.key,
    name: app.name,
    mode: app.mode,
    region: app.region,
    communityTypes: app.communityTypes,
    minSupportedVersion: app.minSupportedVersion,
  };
}

export function toCommunity(entry: DirectoryEntry): AppCommunitiesResponse["communities"][number] {
  return {
    id: entry.id,
    slug: entry.slug,
    name: entry.name,
    type: entry.typeKey,
    region: "au",
    logoUrl: entry.logoUrl,
    suburb: entry.suburb,
    state: entry.state as AppCommunitiesResponse["communities"][number]["state"],
    postcode: entry.postcode,
    address: entry.streetAddress,
    latitude: entry.latitude,
    longitude: entry.longitude,
    verified: entry.verified,
    siteUrl: entry.siteUrl,
    apiUrl: entry.siteUrl,
  };
}

/**
 * One row in the Website Control Panel's shape. The installed app shows `{address}, {city}` and
 * lower-cases both, so neither may be null: with a street address they are the street address and
 * the suburb; without one, the suburb and the state ("Parramatta, NSW").
 */
export function toLegacy(entry: DirectoryEntry): LegacyCommunity {
  const hasStreet = entry.streetAddress !== null;
  return {
    id: entry.id,
    name: entry.name,
    slug: entry.slug,
    type: entry.typeLabel,
    description: entry.description,
    site_url: entry.siteUrl,
    api_url: entry.siteUrl,
    address: entry.streetAddress ?? entry.suburb,
    city: hasStreet ? entry.suburb : entry.state,
    state: entry.state as LegacyCommunity["state"],
    country: "Australia",
    latitude: String(entry.latitude),
    longitude: String(entry.longitude),
    is_verified: entry.verified ? 1 : 0,
    logo: null,
    logo_url: entry.logoUrl,
    created_at: entry.createdAt.toISOString(),
    updated_at: entry.updatedAt.toISOString(),
  };
}

export function appDirectoryRoutes(deps: AppDirectoryRouteDeps): GateRoute[] {
  async function load(name: string): Promise<AppDirectory | Response> {
    try {
      const directory = await deps.reader.read(name);
      return directory ?? bare(404);
    } catch (error) {
      // A failed read is a 503, never an empty list. The class only: no message, no names.
      deps.log("app_directory_failed", { errorClass: errorClassOf(error) });
      return bare(503);
    }
  }

  function named(request: Request): string | Response {
    const query = appDirectoryQuery.safeParse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    return query.success ? query.data.app : bare(400);
  }

  const route = (pattern: string, handle: (request: Request) => Promise<Response>): GateRoute => ({
    method: "GET",
    pattern,
    surface: "tenant",
    billing: "exempt",
    apiOnly: true,
    handle,
  });

  return [
    route(APP_DIRECTORY_INFO, async (request) => {
      const name = named(request);
      if (typeof name !== "string") return name;
      const directory = await load(name);
      return directory instanceof Response
        ? directory
        : ok(appInfoResponse.parse(toInfo(directory)));
    }),
    route(APP_DIRECTORY_COMMUNITIES, async (request) => {
      const name = named(request);
      if (typeof name !== "string") return name;
      const directory = await load(name);
      return directory instanceof Response
        ? directory
        : ok(
            appCommunitiesResponse.parse({
              communities: directory.communities.map(toCommunity),
            }),
          );
    }),
    route(APP_DIRECTORY_LEGACY, async () => {
      const directory = await load(LEGACY_APP_KEY);
      return directory instanceof Response
        ? directory
        : ok(legacyCommunitiesResponse.parse(directory.communities.map(toLegacy)));
    }),
  ];
}
