// What a gift needs of a contact (ADR 0055): the name and address of a visible adult. Built here so
// the giving module reaches the people module only through this.
import type { KmsPort } from "@community-hub/crypto";
import type { GiftContacts } from "@community-hub/giving";
import { findVisibleAdultById, readRosterContacts } from "@community-hub/people";

export function createGiftContacts(deps: { kms: () => KmsPort; keyArn: string }): GiftContacts {
  return {
    async read(tx, personId) {
      const adult = await findVisibleAdultById(tx, personId);
      if (adult === null) {
        return null;
      }
      const [contact] = await readRosterContacts(tx, deps.kms(), deps.keyArn, {
        personIds: [personId],
      });
      return {
        name: `${adult.givenName} ${adult.familyName}`.trim(),
        email: contact?.email ?? null,
      };
    },
  };
}
