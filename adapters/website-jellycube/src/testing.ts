import { createJellycube } from "@jellycube/server";

import { sdkOptions, type JellycubeKeys } from "./handler.js";

/** Synthetic keys, for tests only. */
export const TEST_KEYS: JellycubeKeys = {
  apiUrl: "https://jellycube.example.test",
  hostId: `hst_${"0a".repeat(8)}`,
  keyId: `hk_${"0b".repeat(8)}`,
  keySecret: `hks_${"0c".repeat(32)}`,
};

/** A request signed as Jellycube signs its own. `path` starts after `/jellycube`. */
export function signedRequest(input: {
  readonly path: string;
  readonly communityId: string;
  readonly publicUrl: string;
  readonly keys?: JellycubeKeys;
  /** The time to sign at, in milliseconds. Now when left out. */
  readonly at?: number;
}): Promise<Request> {
  const { at } = input;
  return createJellycube({
    ...sdkOptions(input.keys ?? TEST_KEYS, input.publicUrl),
    ...(at === undefined ? {} : { nowMs: () => at }),
  }).testRequest({ path: input.path, tenantRef: input.communityId });
}
