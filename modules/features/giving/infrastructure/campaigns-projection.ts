import type { Sql } from "postgres";

import { withAppTransaction } from "@community-hub/db";

import { GIVING_TIME_ZONE, todayInZone } from "../domain/campaign.js";
import {
  toPublicCampaigns,
  type CampaignSourceRow,
  type PublicCampaign,
} from "../domain/campaigns-projection.js";
import { GivingError } from "../domain/error.js";
import type { CampaignScope } from "./campaigns.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The `giving.campaigns` collection for one community. The query reads only the public columns,
 * the three structural ones and the amount raised from the ledger; the projection then builds each
 * item field by field. The HTTP route that serves it is row C2.
 */
export async function readPublicCampaigns(
  deps: { readonly sql: Sql; readonly now?: () => Date },
  scope: CampaignScope,
  options: { readonly timeZone?: string } = {},
): Promise<PublicCampaign[]> {
  if (!UUID_RE.test(scope.orgId) || !UUID_RE.test(scope.communityId)) {
    throw new GivingError("invalid_input");
  }
  const now = deps.now ?? (() => new Date());
  const today = todayInZone(now(), options.timeZone ?? GIVING_TIME_ZONE);
  const rows = await withAppTransaction(
    deps.sql,
    scope,
    (tx) => tx<(Omit<CampaignSourceRow, "raised_cents"> & { raised: string })[]>`
      select c.id, c.title, c.description, c.slug, c.status, c.goal_cents,
             c.start_date::text as start_date, c.end_date::text as end_date,
             c.preset_amounts_cents, c.allow_recurring, c.show_goal, c.show_raised, c.splits,
             c.deleted_at,
             coalesce((
               select sum(p.amount_cents - p.refunded_cents)
               from app.donations d
               join app.payments p
                 on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
               where d.org_id = c.org_id and d.community_id = c.community_id
                 and d.campaign_id = c.id and d.deleted_at is null and p.status = 'paid'
             ), 0)::text as raised
      from app.giving_campaigns c
      where c.org_id = ${scope.orgId}::uuid and c.community_id = ${scope.communityId}::uuid
        and c.deleted_at is null and c.status = 'active'
      order by c.title, c.id
    `,
  );
  return toPublicCampaigns(
    rows.map((row) => ({ ...row, raised_cents: Number(row.raised) })),
    today,
  );
}
