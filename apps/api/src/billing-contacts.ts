import { listPermissionHolders } from "@community-hub/access";
import type { BillingContacts } from "@community-hub/billing";
import type { AppTransaction } from "@community-hub/db";
import { readUserEmails } from "@community-hub/identity";

import type { Checkout } from "./checkout.js";

type IdentitySql = Parameters<typeof readUserEmails>[0];
type AppSql = { begin: (fn: (tx: never) => Promise<unknown>) => Promise<unknown> };

// The permission whose holders receive billing notices (spec "The notice email").
export const BILLING_NOTICE_PERMISSION = "billing.manage";

/**
 * The addresses of an organisation's billing contacts. The user ids are read in a transaction
 * scoped to that organisation (`set_config` per transaction, so row-level security keeps the read
 * inside it); the addresses are then read for those ids only. An id with no address is skipped.
 * Nothing is stored or logged here.
 */
export function createBillingContacts(deps: {
  holderIds: (organisationId: string) => Promise<readonly string[]>;
  emailsFor: (userIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
}): BillingContacts {
  return {
    async addressesFor(organisationId) {
      const ids = await deps.holderIds(organisationId);
      if (ids.length === 0) {
        return [];
      }
      const emails = await deps.emailsFor(ids);
      const addresses: string[] = [];
      for (const id of ids) {
        const address = emails.get(id);
        if (address !== undefined && address !== "") {
          addresses.push(address);
        }
      }
      return addresses;
    },
  };
}

export function billingContactsFromCheckout(deps: {
  checkout: Checkout<IdentitySql & AppSql>;
  kms: Parameters<typeof readUserEmails>[1];
  keyArn: string;
}): BillingContacts {
  return createBillingContacts({
    holderIds: (organisationId) =>
      deps.checkout("app", async (sql) => {
        return (await sql.begin(async (tx) => {
          const scoped = tx as unknown as AppTransaction;
          await scoped`select set_config('app.org_id', ${organisationId}, ${true})`;
          await scoped`select set_config('app.community_id', '', ${true})`;
          return listPermissionHolders(scoped, BILLING_NOTICE_PERMISSION);
        })) as string[];
      }),
    emailsFor: (userIds) =>
      deps.checkout("identity", (sql) => readUserEmails(sql, deps.kms, deps.keyArn, userIds)),
  });
}
