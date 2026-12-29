// The shop's settings: the pick-up text and "Our prices include GST". Every query names the
// organisation and community.

import type { AppTransaction } from "@community-hub/db";
import { readReceiptIdentityIn } from "@community-hub/giving";

import { CommerceError } from "../domain/error.js";
import { parsePickupText } from "../domain/product.js";
import { COMMERCE_AUDIT } from "./audit.js";
import { audit } from "./record.js";

interface Scope {
  readonly orgId: string;
  readonly communityId: string;
}

export interface ShopSettings {
  readonly pickupText: string | null;
  readonly pricesIncludeGst: boolean;
  /** Whether the parish's giving settings hold an ABN. */
  readonly hasAbn: boolean;
}

/**
 * Makes and locks the community's settings row until the transaction ends. Every change to a
 * product, a category or the settings takes this first, so the limits and the unique names and SKUs
 * hold under two requests at once.
 */
export async function lockSettings(tx: AppTransaction): Promise<void> {
  await tx`
    insert into app.shop_settings (org_id, community_id)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid)
    on conflict do nothing
  `;
  await tx`
    select 1 from app.shop_settings
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    for update
  `;
}

export async function readShopSettingsIn(tx: AppTransaction, scope: Scope): Promise<ShopSettings> {
  const [row] = await tx<{ pickup_text: string | null; prices_include_gst: boolean }[]>`
    select pickup_text, prices_include_gst from app.shop_settings
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  return {
    pickupText: row?.pickup_text ?? null,
    pricesIncludeGst: row?.prices_include_gst ?? false,
    hasAbn: (await readReceiptIdentityIn(tx, scope)).abn !== null,
  };
}

/**
 * Turning "Our prices include GST" on needs an ABN in the parish's giving settings, or
 * `abn_missing`. No order changes: each saved its GST when it was made.
 */
export async function saveShopSettingsIn(
  tx: AppTransaction,
  scope: Scope,
  input: {
    readonly actorUserId: string;
    readonly pickupText: string | null;
    readonly pricesIncludeGst: boolean;
  },
): Promise<void> {
  const pickupText = parsePickupText(input.pickupText);
  await lockSettings(tx);
  if (input.pricesIncludeGst && (await readReceiptIdentityIn(tx, scope)).abn === null) {
    throw new CommerceError("abn_missing");
  }
  await tx`
    update app.shop_settings
    set pickup_text = ${pickupText}, prices_include_gst = ${input.pricesIncludeGst}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  await audit(tx, input.actorUserId, COMMERCE_AUDIT.settingsSaved, [scope.communityId]);
}
