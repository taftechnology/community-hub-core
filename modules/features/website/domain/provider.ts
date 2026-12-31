import type { WebsiteState } from "./states.js";

/** Who builds and serves the websites. A call always answers, and never throws. */
export interface WebsiteProvider {
  /** The value is null when the website doesn't exist there any more. */
  read(input: ProviderSite): Promise<ProviderAnswer<ProviderState | null>>;
  /** Every finished website, of every community and of none. For our own team only. */
  list(input: Pick<ProviderSite, "communityId">): Promise<ProviderAnswer<ListedSite[]>>;
  /** Gives a website to a community, at the address the label names. Safe to repeat. */
  assign(input: ProviderSite & { readonly label: string }): Promise<ProviderAnswer<ProviderState>>;
  /** Takes it back. One that the community doesn't have counts as done. */
  unassign(input: ProviderSite): Promise<ProviderAnswer<null>>;
}

export interface ProviderSite {
  readonly communityId: string;
  readonly siteId: string;
}

export interface ProviderState {
  readonly state: WebsiteState;
  readonly address: string;
  readonly publishedAt: Date | null;
}

export interface ListedSite {
  readonly siteId: string;
  readonly name: string;
  readonly createdAt: Date;
  readonly published: boolean;
  /** Null when no community has it. */
  readonly communityId: string | null;
}

/** The provider's clear "no": nothing was changed. */
export const PROVIDER_REFUSALS = [
  "site_gone",
  "address_taken",
  "address_not_allowed",
  "busy",
  "own_domain",
  "suspended",
  "messages",
  "hidden_pages",
] as const;
export type ProviderRefusal = (typeof PROVIDER_REFUSALS)[number];

/** Without a value or a refusal, nothing is known about the website: ask again later. */
export type ProviderAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errorCode: string; readonly refusal?: ProviderRefusal };
