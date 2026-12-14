import type { KmsPort } from "@community-hub/crypto";
import type { DonorSealer } from "@community-hub/giving";
import { blindCommunityField, openCommunityField, sealCommunityField } from "@community-hub/people";

/**
 * The donor's name and email are sealed under the community key by the people module's own field
 * helpers, and their blind index is the community-scoped one. The same helpers write a person's
 * email, so a donor's details are protected the way a member's are.
 */
export function createDonorSealer(options: { kms: () => KmsPort; keyArn: string }): DonorSealer {
  return {
    async seal(tx, input) {
      const bytes = await sealCommunityField(tx, options.kms(), options.keyArn, input);
      if (bytes === null) {
        throw new Error("seal returned nothing");
      }
      return bytes;
    },
    open: (tx, input) => openCommunityField(tx, options.kms(), options.keyArn, input),
    index: (tx, input) => blindCommunityField(tx, options.kms(), options.keyArn, input),
  };
}
