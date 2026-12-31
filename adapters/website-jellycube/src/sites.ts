import {
  createJellycube,
  JellycubeError,
  type Jellycube,
  type Site,
  type SiteProgress,
} from "@jellycube/server";

import { sdkOptions, type JellycubeKeys } from "./handler.js";

/** Why a call didn't do what was asked. */
export type SiteRefusal =
  | "address_taken"
  | "address_invalid"
  | "limit_reached"
  // Jellycube is still working on the same call: ask again later.
  | "pending"
  // No answer, or not one to rely on. What was asked may still have happened.
  | "unreachable"
  | "refused";

export interface SiteRefused {
  readonly ok: false;
  readonly refusal: SiteRefusal;
  /** Free addresses to offer when this one isn't available. */
  readonly suggestions: readonly string[];
  /** Jellycube's own code, safe to log. */
  readonly errorCode?: string;
}

export type SiteAnswer<T> = { readonly ok: true; readonly value: T } | SiteRefused;

export interface AddressAnswer {
  readonly available: boolean;
  /** Set when the address isn't available. */
  readonly reason?: "taken" | "invalid";
  readonly suggestions: readonly string[];
}

export interface SiteState {
  readonly state: "building" | "ready" | "failed" | "suspended";
  readonly address: string;
  readonly publishedAt: Date | null;
}

export interface BuildProgress {
  readonly state: SiteState["state"];
  readonly percent: number;
  /** The words for the current step, or null before the first one. */
  readonly stage: string | null;
}

/** Every call answers. None throws. */
export interface WebsiteSites {
  checkAddress(input: {
    readonly communityId: string;
    readonly label: string;
  }): Promise<SiteAnswer<AddressAnswer>>;
  /** The same `siteRef` never makes a second website, so a call without an answer can be sent again. */
  create(input: {
    readonly communityId: string;
    readonly siteRef: string;
    readonly label: string;
  }): Promise<SiteAnswer<{ readonly siteId: string; readonly address: string }>>;
  /** The value is null when the website doesn't exist at Jellycube any more. */
  read(input: SiteInput): Promise<SiteAnswer<SiteState | null>>;
  progress(input: SiteInput): Promise<SiteAnswer<BuildProgress | null>>;
  /** Also succeeds when the website is already gone. */
  remove(input: SiteInput): Promise<SiteAnswer<null>>;
}

interface SiteInput {
  readonly communityId: string;
  readonly siteId: string;
}

export interface WebsiteSitesOptions {
  readonly keys: JellycubeKeys;
  readonly publicUrl: string;
  readonly templateId: string;
  readonly fetch?: typeof fetch;
}

const CALL_TIMEOUT_MS = 10_000;
const MAX_SUGGESTIONS = 5;
const MAX_STAGE = 80;

const INVALID_ADDRESS = new Set(["address_invalid", "address_reserved"]);

function wordsOf(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").slice(0, MAX_SUGGESTIONS)
    : [];
}

function isGone(error: unknown): boolean {
  return error instanceof JellycubeError && error.status === 404 && error.code === "site_not_found";
}

function refused(refusal: SiteRefusal, error?: JellycubeError): SiteRefused {
  return {
    ok: false,
    refusal,
    suggestions: wordsOf(error?.extra.suggestions),
    ...(error === undefined ? {} : { errorCode: error.code.toUpperCase() }),
  };
}

function refusalOf(error: unknown): SiteRefused {
  if (!(error instanceof JellycubeError)) {
    return refused("unreachable");
  }
  const { code, status } = error;
  if (code === "address_taken") {
    return refused("address_taken", error);
  }
  if (INVALID_ADDRESS.has(code)) {
    return refused("address_invalid", error);
  }
  if (code === "site_limit_reached") {
    return refused("limit_reached", error);
  }
  if (status === 429) {
    return refused("pending", error);
  }
  // A refused signature or a suspended integration is ours to mend, and says nothing about the
  // website: treat it as no answer, so that the work goes on once it is mended.
  if (
    status === 0 ||
    status === 401 ||
    status >= 500 ||
    code === "host_suspended" ||
    code === "unexpected_response"
  ) {
    return refused("unreachable", error);
  }
  return refused("refused", error);
}

const STATES = {
  creating: "building",
  active: "ready",
  failed: "failed",
  suspended: "suspended",
} as const;

function stateOf(site: Site): SiteState | null {
  return site.status === "deleted"
    ? null
    : {
        state: STATES[site.status],
        address: site.address,
        publishedAt: site.publishedAt === null ? null : new Date(site.publishedAt),
      };
}

function stageOf(progress: SiteProgress): string | null {
  const label = progress.stages.find((stage) => stage.id === progress.stage)?.label;
  return label === undefined ? null : label.slice(0, MAX_STAGE);
}

/** Creates and reads websites at Jellycube. Every call names the community it is for. */
export function createWebsiteSites(options: WebsiteSitesOptions): WebsiteSites {
  const send = options.fetch ?? fetch;
  const { sites }: Jellycube = createJellycube({
    ...sdkOptions(options.keys, options.publicUrl),
    fetch: (input, init) =>
      send(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(CALL_TIMEOUT_MS) }),
  });

  async function call<T>(work: () => Promise<T>): Promise<SiteAnswer<T>> {
    try {
      return { ok: true, value: await work() };
    } catch (error) {
      return refusalOf(error);
    }
  }

  function callOrGone<T>(work: () => Promise<T>): Promise<SiteAnswer<T | null>> {
    return call(async () => {
      try {
        return await work();
      } catch (error) {
        if (isGone(error)) {
          return null;
        }
        throw error;
      }
    });
  }

  return {
    checkAddress: ({ communityId, label }) =>
      call(async () => {
        const { available, code, suggestions } = await sites.checkAddress({
          tenantRef: communityId,
          label,
        });
        return available
          ? { available, suggestions: [] }
          : {
              available,
              reason: INVALID_ADDRESS.has(code ?? "") ? "invalid" : "taken",
              suggestions: wordsOf(suggestions),
            };
      }),

    create: ({ communityId, siteRef, label }) =>
      call(async () => {
        const { siteId, address } = await sites.create({
          tenantRef: communityId,
          siteRef,
          label,
          templateId: options.templateId,
          idempotencyKey: siteRef,
        });
        return { siteId, address };
      }),

    read: ({ communityId, siteId }) =>
      callOrGone(async () => stateOf(await sites.get({ tenantRef: communityId, siteId }))),

    progress: ({ communityId, siteId }) =>
      callOrGone(async () => {
        const now = await sites.progress({ tenantRef: communityId, siteId });
        return now.status === "deleted"
          ? null
          : { state: STATES[now.status], percent: now.percent, stage: stageOf(now) };
      }),

    remove: ({ communityId, siteId }) =>
      callOrGone(async () => {
        await sites.delete({ tenantRef: communityId, siteId });
        return null;
      }),
  };
}
