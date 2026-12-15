import { holdsPermission } from "@community-hub/access";
import { withAppTransaction } from "@community-hub/db";
import type { FormRecipientPort } from "@community-hub/forms";

import type { Checkout } from "./checkout.js";

export const ENQUIRIES_VIEW = "enquiries.view" as const;

export type FormRecipientDeps = {
  readonly checkout: Checkout<unknown>;
  /** The sign-in addresses for these user ids. Identity-side; ids with no row are left out. */
  readonly readEmails: (userIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
};

/**
 * The stored recipients are user ids. At send time each is checked again: an active member who
 * still holds `enquiries.view` in this community. Only then is an address read, and only for those.
 */
export function createFormRecipients(deps: FormRecipientDeps): FormRecipientPort {
  return {
    async eligibleRecipients(scope, userIds) {
      if (userIds.length === 0) {
        return [];
      }
      const eligible = await deps.checkout("app", (sql) =>
        withAppTransaction(sql as Parameters<typeof withAppTransaction>[0], scope, async (tx) => {
          const kept: string[] = [];
          for (const userId of userIds) {
            if (await holdsPermission(tx, userId, ENQUIRIES_VIEW)) {
              kept.push(userId);
            }
          }
          return kept;
        }),
      );
      if (eligible.length === 0) {
        return [];
      }
      const addresses = await deps.readEmails(eligible);
      const out: string[] = [];
      for (const userId of eligible) {
        const address = addresses.get(userId);
        if (address !== undefined && !out.includes(address)) {
          out.push(address);
        }
      }
      return out;
    },
  };
}
