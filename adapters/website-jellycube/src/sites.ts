import { createJellycube, JellycubeError, type Site } from "@jellycube/server";

import { sdkOptions, type JellycubeKeys } from "./handler.js";

export interface SiteState {
  readonly state: "ready" | "suspended";
  readonly address: string;
  readonly publishedAt: Date | null;
}

/** The code is Jellycube's own, safe to log. Without a value, nothing is known: ask again later. */
export type SiteAnswer<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly errorCode: string };

/** Every call answers. None throws. */
export interface WebsiteSites {
  /** The value is null when the website doesn't exist at Jellycube any more. */
  read(input: {
    readonly communityId: string;
    readonly siteId: string;
  }): Promise<SiteAnswer<SiteState | null>>;
}

export interface WebsiteSitesOptions {
  readonly keys: JellycubeKeys;
  readonly publicUrl: string;
  readonly fetch?: typeof fetch;
}

const CALL_TIMEOUT_MS = 10_000;

const refused = (errorCode: string) => ({ ok: false as const, errorCode });

function answerOf(site: Site): SiteAnswer<SiteState | null> {
  switch (site.status) {
    case "deleted":
      return { ok: true, value: null };
    case "active":
    case "suspended":
      return {
        ok: true,
        value: {
          state: site.status === "active" ? "ready" : "suspended",
          address: site.address,
          publishedAt: site.publishedAt === null ? null : new Date(site.publishedAt),
        },
      };
    default:
      // A community only ever has a website that was built.
      return refused("SITE_NOT_BUILT");
  }
}

/** Reads websites at Jellycube. Every call names the community it is for. */
export function createWebsiteSites(options: WebsiteSitesOptions): WebsiteSites {
  const send = options.fetch ?? fetch;
  const { sites } = createJellycube({
    ...sdkOptions(options.keys, options.publicUrl),
    fetch: (input, init) =>
      send(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(CALL_TIMEOUT_MS) }),
  });

  return {
    async read({ communityId, siteId }) {
      try {
        return answerOf(await sites.get({ tenantRef: communityId, siteId }));
      } catch (error) {
        if (!(error instanceof JellycubeError)) {
          return refused("UNREACHABLE");
        }
        return error.status === 404 && error.code === "site_not_found"
          ? { ok: true, value: null }
          : refused(error.code.toUpperCase());
      }
    },
  };
}
