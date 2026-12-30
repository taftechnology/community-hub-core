import {
  createJellycube,
  type HostCollectionDefinition,
  type JellycubeOptions,
} from "@jellycube/server";

import { WEBSITE_COLLECTIONS, type WebsiteCollectionKey } from "./collections.js";
import type { WebsiteItem } from "./items.js";

/** The values Jellycube shows when an integration is registered. The secret is never logged. */
export interface JellycubeKeys {
  readonly apiUrl: string;
  readonly hostId: string;
  readonly keyId: string;
  readonly keySecret: string;
}

/**
 * The reads behind the collections. A read that fails must throw: Jellycube then keeps its last
 * copy. An empty page or null removes content from the website.
 */
export interface WebsiteReads {
  list(
    key: WebsiteCollectionKey,
    input: { readonly communityId: string; readonly cursor: string | null },
  ): Promise<{ readonly items: readonly WebsiteItem[]; readonly next: string | null }>;
  get(
    key: WebsiteCollectionKey,
    input: { readonly communityId: string; readonly slug: string },
  ): Promise<WebsiteItem | null>;
}

/** What went wrong, in a form that is safe to log: no message, because it could hold content. */
export interface WebsiteFault {
  readonly errorClass: string;
  readonly errorCode?: string;
}

export interface WebsiteHandlerOptions {
  readonly keys: JellycubeKeys;
  /** `https://` and the API hostname, where Jellycube calls. */
  readonly publicUrl: string;
  readonly reads: WebsiteReads;
  readonly onFault: (fault: WebsiteFault) => void;
}

export type WebsiteHandler = (request: Request) => Promise<Response>;

/** Every option is given, so the SDK reads nothing from the environment by itself. */
export function sdkOptions(keys: JellycubeKeys, publicUrl: string): JellycubeOptions {
  return { ...keys, publicUrl, env: {} };
}

function faultOf(error: unknown): WebsiteFault {
  if (!(error instanceof Error)) {
    return { errorClass: "Error" };
  }
  const code = "code" in error ? error.code : undefined;
  return {
    errorClass: error.name,
    ...(typeof code === "string" ? { errorCode: code.toUpperCase() } : {}),
  };
}

/**
 * Answers Jellycube's signed reads. The SDK checks the signature first, and only then is a read
 * called, with the community from the signed part of the request.
 */
export function createWebsiteHandler(options: WebsiteHandlerOptions): WebsiteHandler {
  const { keys, publicUrl, reads, onFault } = options;
  const collections: Record<string, HostCollectionDefinition> = {};
  for (const key of Object.keys(WEBSITE_COLLECTIONS) as WebsiteCollectionKey[]) {
    collections[key] = {
      ...WEBSITE_COLLECTIONS[key],
      list: ({ tenantRef, cursor }) => reads.list(key, { communityId: tenantRef, cursor }),
      get: ({ tenantRef, slug }) => reads.get(key, { communityId: tenantRef, slug }),
    };
  }
  const handler = createJellycube(sdkOptions(keys, publicUrl)).handler({
    signIn: false,
    collections,
    onError: (error) => {
      onFault(faultOf(error));
    },
  });
  return (request) => handler(request);
}
