import type { WebsiteProblem } from "./states.js";

/** Who builds and serves the websites. Every call answers, and none throws. */
export interface WebsiteProvider {
  checkAddress(input: {
    readonly communityId: string;
    readonly label: string;
  }): Promise<ProviderAnswer<AddressCheck>>;
  create(input: {
    readonly communityId: string;
    readonly siteRef: string;
    readonly label: string;
  }): Promise<ProviderAnswer<{ readonly siteId: string; readonly address: string }>>;
  /** The value is null when the website doesn't exist there any more. */
  read(input: ProviderSite): Promise<ProviderAnswer<ProviderState | null>>;
  progress(input: ProviderSite): Promise<ProviderAnswer<ProviderProgress | null>>;
  remove(input: ProviderSite): Promise<ProviderAnswer<null>>;
}

export interface ProviderSite {
  readonly communityId: string;
  readonly siteId: string;
}

export interface AddressCheck {
  readonly available: boolean;
  readonly reason?: "taken" | "invalid";
  readonly suggestions: readonly string[];
}

export interface ProviderProgress {
  readonly state: ProviderState["state"];
  readonly percent: number;
  readonly stage: string | null;
}

export interface ProviderState {
  readonly state: "building" | "ready" | "failed" | "suspended";
  readonly address: string;
  readonly publishedAt: Date | null;
}

/** `pending` and `unreachable` say nothing about what happened: ask again later. */
export type ProviderRefusal = Exclude<WebsiteProblem, "build_failed"> | "pending" | "unreachable";

export type ProviderAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: ProviderRefusal;
      readonly suggestions: readonly string[];
      readonly errorCode?: string;
    };
