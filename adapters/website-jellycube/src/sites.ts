import { createJellycube, JellycubeError, type ListedSite, type Site } from "@jellycube/server";

import { sdkOptions, type JellycubeKeys } from "./handler.js";

export interface SiteState {
  readonly state: "ready" | "suspended";
  readonly address: string;
  readonly publishedAt: Date | null;
}

export interface ListedWebsite {
  readonly siteId: string;
  readonly name: string;
  readonly createdAt: Date;
  readonly published: boolean;
  /** Null when no community has it. */
  readonly communityId: string | null;
}

/** Jellycube's clear "no": nothing was changed. */
export type SiteRefusal =
  | "site_gone"
  | "address_taken"
  | "address_not_allowed"
  | "busy"
  | "own_domain"
  | "suspended"
  | "messages"
  | "hidden_pages";

/**
 * The code is Jellycube's own, safe to log. Without a value or a refusal, nothing is known: ask again
 * later.
 */
export type SiteAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errorCode: string; readonly refusal?: SiteRefusal };

/** Every call answers. None throws. */
export interface WebsiteSites {
  /** The value is null when the website doesn't exist at Jellycube any more. */
  read(input: {
    readonly communityId: string;
    readonly siteId: string;
  }): Promise<SiteAnswer<SiteState | null>>;
  /** Every finished website in our workspace, of every community and of none. */
  list(input: { readonly communityId: string }): Promise<SiteAnswer<ListedWebsite[]>>;
  /** Gives a website to a community, at `<label>.<our domain>`. Safe to repeat. */
  assign(input: {
    readonly communityId: string;
    readonly siteId: string;
    readonly label: string;
  }): Promise<SiteAnswer<SiteState>>;
  /** Takes it back. One that the community doesn't have counts as done. */
  unassign(input: {
    readonly communityId: string;
    readonly siteId: string;
  }): Promise<SiteAnswer<null>>;
}

export interface WebsiteSitesOptions {
  readonly keys: JellycubeKeys;
  readonly publicUrl: string;
  readonly fetch?: typeof fetch;
}

const CALL_TIMEOUT_MS = 10_000;
// Assigning moves a website's pages to its new address.
const CHANGE_TIMEOUT_MS = 30_000;
// 50 websites on each. Far more than we have, and an end to a list that never ends.
const MAX_PAGES = 40;

const refused = (errorCode: string) => ({ ok: false as const, errorCode });

function stateOf(site: Site): SiteState | null {
  return site.status === "active" || site.status === "suspended"
    ? {
        state: site.status === "active" ? "ready" : "suspended",
        address: site.address,
        publishedAt: site.publishedAt === null ? null : new Date(site.publishedAt),
      }
    : null;
}

function answerOf(site: Site): SiteAnswer<SiteState | null> {
  const state = stateOf(site);
  return state !== null || site.status === "deleted"
    ? { ok: true, value: state }
    : // A community only ever has a website that was built.
      refused("SITE_NOT_BUILT");
}

const REFUSALS: Readonly<Record<string, SiteRefusal>> = {
  site_assigned: "site_gone",
  site_not_found: "site_gone",
  address_taken: "address_taken",
  address_invalid: "address_not_allowed",
  address_reserved: "address_not_allowed",
  site_unavailable: "busy",
  rate_limited: "busy",
};
// Why a website can't be assigned or unassigned now (`site_not_ready`).
const REASONS: Readonly<Record<string, SiteRefusal>> = {
  building: "busy",
  publishing: "busy",
  own_domain: "own_domain",
  suspended: "suspended",
  messages: "messages",
  hidden_pages: "hidden_pages",
};

function failureOf(error: unknown): SiteAnswer<never> {
  if (!(error instanceof JellycubeError)) {
    return refused("UNREACHABLE");
  }
  const { code } = error;
  const reason = code === "site_not_ready" ? String(error.extra.reason) : undefined;
  const refusal =
    reason === undefined
      ? Object.hasOwn(REFUSALS, code) && REFUSALS[code]
      : Object.hasOwn(REASONS, reason) && REASONS[reason];
  const errorCode = (reason === undefined ? code : `${code}_${reason}`).toUpperCase();
  return refusal ? { ...refused(errorCode), refusal } : refused(errorCode);
}

const isGone = (error: unknown) =>
  error instanceof JellycubeError && error.status === 404 && error.code === "site_not_found";

const listedOf = (site: ListedSite): ListedWebsite => ({
  siteId: site.siteId,
  name: site.name,
  createdAt: new Date(site.createdAt),
  published: site.live,
  communityId: site.tenantRef,
});

/** The websites at Jellycube. Every call names the community it is for. */
export function createWebsiteSites(options: WebsiteSitesOptions): WebsiteSites {
  const send = options.fetch ?? fetch;
  const within = (ms: number) =>
    createJellycube({
      ...sdkOptions(options.keys, options.publicUrl),
      fetch: (input, init) =>
        send(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(ms) }),
    }).sites;
  const sites = within(CALL_TIMEOUT_MS);
  const changes = within(CHANGE_TIMEOUT_MS);

  return {
    async read({ communityId, siteId }) {
      try {
        return answerOf(await sites.get({ tenantRef: communityId, siteId }));
      } catch (error) {
        if (isGone(error)) {
          return { ok: true, value: null };
        }
        const failure = failureOf(error);
        return failure.ok ? failure : refused(failure.errorCode);
      }
    },

    async list({ communityId }) {
      try {
        const found: ListedWebsite[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < MAX_PAGES; page += 1) {
          const { items, nextCursor } = await sites.list({
            tenantRef: communityId,
            ...(cursor === undefined ? {} : { cursor }),
          });
          for (const site of items) {
            // A suspended one belongs to a community or can't be given to one.
            if (site.status === "active" || (site.status === "suspended" && site.assigned)) {
              found.push(listedOf(site));
            }
          }
          if (nextCursor === null) {
            return { ok: true, value: found };
          }
          cursor = nextCursor;
        }
        return refused("LIST_TOO_LONG");
      } catch (error) {
        return failureOf(error);
      }
    },

    async assign({ communityId, siteId, label }) {
      try {
        // One website for a community: its own id is the reference, so a second one is refused.
        const site = await changes.assign({
          tenantRef: communityId,
          siteId,
          siteRef: communityId,
          label,
        });
        const state = stateOf(site);
        return state === null ? refused("SITE_NOT_BUILT") : { ok: true, value: state };
      } catch (error) {
        return failureOf(error);
      }
    },

    async unassign({ communityId, siteId }) {
      try {
        await changes.unassign({ tenantRef: communityId, siteId });
        return { ok: true, value: null };
      } catch (error) {
        return isGone(error) ? { ok: true, value: null } : failureOf(error);
      }
    },
  };
}
