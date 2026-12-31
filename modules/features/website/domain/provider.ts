import type { WebsiteState } from "./states.js";

/** Who builds and serves the websites. A call always answers, and never throws. */
export interface WebsiteProvider {
  /** The value is null when the website doesn't exist there any more. */
  read(input: ProviderSite): Promise<ProviderAnswer<ProviderState | null>>;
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

/** Without a value, nothing is known about the website: ask again later. */
export type ProviderAnswer<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly errorCode: string };
