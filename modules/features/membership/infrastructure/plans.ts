import { newId, type AppTransaction } from "@community-hub/db";

import { MembershipError } from "../domain/error.js";
import { PLAN_LIMIT, type PlanInput } from "../domain/plan.js";
import type { PlanStatus, PlanType } from "../domain/values.js";
import { MEMBERSHIP_AUDIT } from "./audit.js";
import { lockSettings } from "./counters.js";
import { activeUntilSql, shownMemberships } from "./held.js";
import { isUuid } from "./ids.js";
import { audit } from "./record.js";

export interface PlanRow extends PlanInput {
  readonly id: string;
  readonly version: number;
  /** Memberships that are Active today and whose last term is of this plan. */
  readonly activeMembers: number;
}

/** A plan that may be given to a member: published and not deleted. */
export interface OfferedPlan {
  readonly id: string;
  readonly name: string;
  readonly type: PlanType;
  readonly priceCents: number;
  readonly partYearPrice: boolean;
  readonly termStartMonth: number | null;
}

/** The plans that are not deleted, oldest first: at most 50. */
export async function listPlansIn(
  tx: AppTransaction,
  input: { readonly today: string },
): Promise<PlanRow[]> {
  const rows = await tx<
    {
      id: string;
      version: number;
      status: PlanStatus;
      name: string;
      type: PlanType;
      price_cents: number;
      term_start_month: number | null;
      part_year_price: boolean;
      description: string | null;
      features: string[];
      active_members: number;
    }[]
  >`
    select plan.id::text as id, plan.version, plan.status, plan.name, plan.type, plan.price_cents,
      plan.term_start_month, plan.part_year_price, plan.description, plan.features,
      (
        select count(*)::int
        ${shownMemberships(tx)}
        where m.org_id = plan.org_id and m.community_id = plan.community_id
          and m.status = 'active' and t.plan_id = plan.id
          and ${activeUntilSql(tx)} >= ${input.today}::date
      ) as active_members
    from app.membership_plans plan
    where plan.org_id = current_setting('app.org_id')::uuid
      and plan.community_id = current_setting('app.community_id')::uuid
      and plan.deleted_at is null
    order by plan.created_at, plan.id
  `;
  return rows.map((row) => ({
    id: row.id,
    version: row.version,
    name: row.name,
    type: row.type,
    priceCents: row.price_cents,
    partYearPrice: row.part_year_price,
    termStartMonth: row.term_start_month,
    description: row.description,
    features: row.features,
    status: row.status,
    activeMembers: row.active_members,
  }));
}

/** `plan_unavailable` for a draft, a deleted plan and another community's. */
export async function offeredPlan(tx: AppTransaction, id: string): Promise<OfferedPlan> {
  const rows = !isUuid(id)
    ? []
    : await tx<
        {
          name: string;
          type: PlanType;
          price_cents: number;
          part_year_price: boolean;
          term_start_month: number | null;
        }[]
      >`
        select name, type, price_cents, part_year_price, term_start_month
        from app.membership_plans
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${id}::uuid and status = 'published' and deleted_at is null
      `;
  const row = rows[0];
  if (row === undefined) {
    throw new MembershipError("plan_unavailable");
  }
  return {
    id,
    name: row.name,
    type: row.type,
    priceCents: row.price_cents,
    partYearPrice: row.part_year_price,
    termStartMonth: row.term_start_month,
  };
}

/** `name_taken` when another plan that is not deleted has the name, whatever the capitals. */
async function freeName(tx: AppTransaction, name: string, exceptId: string | null): Promise<void> {
  const taken = await tx`
    select 1 from app.membership_plans
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null and lower(name) = lower(${name})
      and (${exceptId}::uuid is null or id <> ${exceptId}::uuid)
  `;
  if (taken.length > 0) {
    throw new MembershipError("name_taken");
  }
}

export async function createPlanIn(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly now: Date; readonly fields: PlanInput },
): Promise<{ id: string }> {
  await lockSettings(tx);
  const [count] = await tx<{ n: number }[]>`
    select count(*)::int as n from app.membership_plans
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
  `;
  if ((count?.n ?? 0) >= PLAN_LIMIT) {
    throw new MembershipError("limit_reached");
  }
  const { fields } = input;
  await freeName(tx, fields.name, null);
  const id = newId();
  await tx`
    insert into app.membership_plans
      (org_id, community_id, id, version, status, name, type, price_cents, term_start_month,
       part_year_price, description, features, created_by, created_at, updated_at)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
      ${id}::uuid, 1, ${fields.status}, ${fields.name}, ${fields.type}, ${fields.priceCents},
      ${fields.termStartMonth}, ${fields.partYearPrice}, ${fields.description},
      ${[...fields.features]}, ${input.actorUserId}::uuid, ${input.now}, ${input.now})
  `;
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.planCreated, [id]);
  return { id };
}

/** Saves over the version the caller read. Members who have the plan keep their terms. */
export async function updatePlanIn(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string;
    readonly now: Date;
    readonly id: string;
    readonly version: number;
    readonly fields: PlanInput;
  },
): Promise<void> {
  await lockSettings(tx);
  const rows = !isUuid(input.id)
    ? []
    : await tx<{ version: number }[]>`
        select version from app.membership_plans
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${input.id}::uuid and deleted_at is null
      `;
  const row = rows[0];
  if (row === undefined) {
    throw new MembershipError("not_found");
  }
  if (row.version !== input.version) {
    throw new MembershipError("conflict");
  }
  const { fields } = input;
  await freeName(tx, fields.name, input.id);
  await tx`
    update app.membership_plans
    set version = version + 1, status = ${fields.status}, name = ${fields.name},
      type = ${fields.type}, price_cents = ${fields.priceCents},
      term_start_month = ${fields.termStartMonth}, part_year_price = ${fields.partYearPrice},
      description = ${fields.description}, features = ${[...fields.features]},
      updated_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.planUpdated, [input.id]);
}

/** The row stays while a term points at it: the plan is only marked deleted. */
export async function deletePlanIn(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly now: Date; readonly id: string },
): Promise<void> {
  await lockSettings(tx);
  const rows = !isUuid(input.id)
    ? []
    : await tx`
        update app.membership_plans
        set version = version + 1, deleted_at = ${input.now}, updated_at = ${input.now}
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${input.id}::uuid and deleted_at is null
        returning id
      `;
  if (rows.length === 0) {
    throw new MembershipError("not_found");
  }
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.planDeleted, [input.id]);
}
