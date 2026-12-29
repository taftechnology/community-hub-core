import type { AppTransaction } from "@community-hub/db";

/**
 * Makes and locks the community's settings row until the transaction ends. Create, renew, activate
 * and edit, and every change to a plan, take this first, so the limits, the "one membership of a
 * plan" rule and the numbers hold under two requests at once.
 */
export async function lockSettings(tx: AppTransaction): Promise<void> {
  await tx`
    insert into app.membership_settings (org_id, community_id)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid)
    on conflict do nothing
  `;
  await tx`
    select 1 from app.membership_settings
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    for update
  `;
}

/** Takes the next membership number. The settings row must be locked. */
export async function takeNumber(tx: AppTransaction): Promise<number> {
  const [row] = await tx<{ n: number }[]>`
    update app.membership_settings set next_number = next_number + 1
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    returning next_number - 1 as n
  `;
  return row!.n;
}

/** Takes the next invoice number. The settings row must be locked. */
export async function takeInvoiceNumber(tx: AppTransaction): Promise<number> {
  const [row] = await tx<{ n: number }[]>`
    update app.membership_settings set next_invoice_number = next_invoice_number + 1
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    returning next_invoice_number - 1 as n
  `;
  return row!.n;
}
