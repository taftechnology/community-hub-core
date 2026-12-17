import type { OpsAppDetail, OpsAppListing } from "@community-hub/contracts/app-registry";

// What the App Registry screens read. The API parses every answer with its own schema; these
// guards only keep a malformed answer from reaching a screen.

export type AppSummary = {
  id: string;
  key: string;
  name: string;
  mode: string;
  region: string;
  communityTypes: string[];
  liveListings: number;
};

export type EligibleCommunity = {
  id: string;
  name: string;
  slug: string;
  typeKey: string;
  typeLabel: string;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function readApps(body: unknown): AppSummary[] | undefined {
  if (!isObject(body) || !Array.isArray(body.apps)) return undefined;
  const ok = body.apps.every(
    (a) =>
      isObject(a) &&
      typeof a.id === "string" &&
      typeof a.key === "string" &&
      typeof a.name === "string" &&
      typeof a.mode === "string" &&
      typeof a.region === "string" &&
      isStrings(a.communityTypes) &&
      typeof a.liveListings === "number",
  );
  return ok ? (body.apps as AppSummary[]) : undefined;
}

export function readApp(body: unknown): OpsAppDetail | undefined {
  if (!isObject(body)) return undefined;
  const ok =
    typeof body.id === "string" &&
    typeof body.key === "string" &&
    typeof body.name === "string" &&
    isStrings(body.aliases) &&
    isStrings(body.communityTypes) &&
    typeof body.vertical === "string" &&
    isObject(body.bundleIds) &&
    typeof body.minSupportedVersion === "string" &&
    typeof body.version === "number";
  return ok ? (body as unknown as OpsAppDetail) : undefined;
}

export function readListings(body: unknown): OpsAppListing[] | undefined {
  if (!isObject(body) || !Array.isArray(body.listings)) return undefined;
  const ok = body.listings.every(
    (l) =>
      isObject(l) &&
      typeof l.communityId === "string" &&
      typeof l.communityName === "string" &&
      typeof l.status === "string" &&
      typeof l.version === "number",
  );
  return ok ? (body.listings as OpsAppListing[]) : undefined;
}

export function readEligible(body: unknown): EligibleCommunity[] | undefined {
  if (!isObject(body) || !Array.isArray(body.communities)) return undefined;
  const ok = body.communities.every(
    (c) => isObject(c) && typeof c.id === "string" && typeof c.name === "string",
  );
  return ok ? (body.communities as EligibleCommunity[]) : undefined;
}
