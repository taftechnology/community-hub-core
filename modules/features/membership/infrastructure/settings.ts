// The "Our prices include GST" switch (spec "Joining and paying online"). Every query names the
// organisation and community.

import type { AppTransaction } from "@community-hub/db";
import { readReceiptIdentityIn } from "@community-hub/giving";

import { MembershipError } from "../domain/error.js";
import { MEMBERSHIP_AUDIT } from "./audit.js";
import { lockSettings } from "./counters.js";
import { pricesIncludeGst } from "./join.js";
import { audit } from "./record.js";

interface Scope {
  readonly orgId: string;
  readonly communityId: string;
}

export async function readMembershipSettingsIn(
  tx: AppTransaction,
  scope: Scope,
): Promise<{ pricesIncludeGst: boolean; hasAbn: boolean }> {
  return {
    pricesIncludeGst: await pricesIncludeGst(tx),
    hasAbn: (await readReceiptIdentityIn(tx, scope)).abn !== null,
  };
}

/**
 * Turning it on needs an ABN in the parish's giving settings, or `abn_missing`. No earlier request
 * changes: each saved whether its price included GST when it was made.
 */
export async function savePricesIncludeGstIn(
  tx: AppTransaction,
  scope: Scope,
  input: { readonly actorUserId: string; readonly pricesIncludeGst: boolean },
): Promise<void> {
  await lockSettings(tx);
  if (input.pricesIncludeGst && (await readReceiptIdentityIn(tx, scope)).abn === null) {
    throw new MembershipError("abn_missing");
  }
  await tx`
    update app.membership_settings set prices_include_gst = ${input.pricesIncludeGst}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.settingsSaved, [scope.communityId]);
}
