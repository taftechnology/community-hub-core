import type { KmsPort } from "@community-hub/crypto";
import type { FormSealer } from "@community-hub/forms";
import { openCommunityKeySession } from "@community-hub/people";

const MISSING_KEY = new Set(["organisation key is missing", "community key is missing"]);

/**
 * The forms module never holds a key. This implements its sealer port over the people module's
 * community key session, so one request makes one KMS `Decrypt` however many values it seals,
 * opens or indexes. `openOrCreate` may make the community key on the community's first use.
 */
export function createFormSealer(options: { kms: () => KmsPort; keyArn: string }): FormSealer {
  return {
    openOrCreate: (tx) =>
      openCommunityKeySession(tx, options.kms(), options.keyArn, { create: true }),
    async openExisting(tx) {
      try {
        return await openCommunityKeySession(tx, options.kms(), options.keyArn, { create: false });
      } catch (error) {
        // A community that never held an adult submission has no key yet: there is nothing to open.
        if (error instanceof Error && MISSING_KEY.has(error.message)) {
          return null;
        }
        throw error;
      }
    },
  };
}
