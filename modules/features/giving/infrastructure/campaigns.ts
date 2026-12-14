import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";

import {
  CAMPAIGN_PAGE_SIZE,
  CAMPAIGN_STATUSES,
  GIVING_TIME_ZONE,
  campaignStatus,
  slugFromTitle,
  takesGifts,
  todayInZone,
  uniqueSlug,
  validateCampaign,
  type CampaignInput,
  type CampaignSplit,
  type CampaignStatus,
  type CampaignStoredStatus,
} from "../domain/campaign.js";
import { GivingError } from "../domain/error.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_MAX = 100_000;
/** Recurring gifts that are still open: the campaign cannot be deleted while any exist. */
const OPEN_RECURRING = ["pending", "active", "past_due"] as const;
const SLUG_ATTEMPTS = 20;

export interface CampaignScope {
  readonly orgId: string;
  readonly communityId: string;
}

/** Log fields: the campaign id, an outcome and an error class. Never a title or description. */
export interface CampaignLogEvent {
  readonly event: string;
  readonly campaignId?: string;
  readonly outcome?: string;
  readonly errorClass?: string;
}

export interface CampaignLogger {
  log(event: CampaignLogEvent): void;
}

export interface CampaignRepositoryDeps {
  readonly sql: Sql;
  readonly now?: () => Date;
  readonly logger?: CampaignLogger;
}

/** Totals computed from the ledger on read: paid gifts net of refunds, deleted gifts left out. */
export interface CampaignTotals {
  readonly raisedCents: number;
  readonly donors: number;
  readonly donations: number;
}

export interface CampaignListRow extends CampaignTotals {
  readonly id: string;
  readonly title: string;
  readonly slug: string;
  readonly storedStatus: CampaignStoredStatus;
  readonly status: CampaignStatus;
  readonly goalCents: number | null;
  readonly startDate: string | null;
  readonly endDate: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface SplitTotal {
  readonly name: string;
  readonly cents: number;
}

export interface CampaignDetail extends CampaignListRow {
  readonly description: string;
  readonly presetAmountsCents: readonly number[];
  readonly allowRecurring: boolean;
  readonly showGoal: boolean;
  readonly showRaised: boolean;
  readonly splits: readonly CampaignSplit[];
  readonly splitTotals: readonly SplitTotal[];
}

export interface CampaignList {
  readonly campaigns: CampaignListRow[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
}

export interface CampaignFilters {
  readonly search?: string;
  readonly status?: CampaignStatus;
  readonly page?: number;
}

export interface UpdateCampaignInput extends CampaignInput {
  readonly id: string;
  /** The version the editor was looking at. */
  readonly expectedUpdatedAt: Date;
}

/**
 * `onCommitting` runs inside the same transaction as the change, after the row is written: if it
 * throws, the change is rolled back. The route uses it for the audit event.
 */
export interface CampaignWriteHooks {
  readonly onCommitting?: (tx: AppTransaction, record: CampaignDetail) => Promise<void>;
}

export interface CampaignDeleteHooks {
  readonly onCommitting?: (tx: AppTransaction, deletedId: string) => Promise<void>;
}

interface DbRow {
  id: string;
  title: string;
  description: string;
  slug: string;
  status: CampaignStoredStatus;
  goal_cents: number | null;
  start_date: string | null;
  end_date: string | null;
  preset_amounts_cents: number[];
  allow_recurring: boolean;
  show_goal: boolean;
  show_raised: boolean;
  splits: StoredSplit[];
  created_at: Date;
  updated_at: Date;
  raised: string;
  donors: string;
  donations: string;
}

interface StoredSplit {
  name: string;
  description: string | null;
  iconFileId: string | null;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function assertScope(scope: CampaignScope): void {
  if (!isUuid(scope.orgId) || !isUuid(scope.communityId)) {
    throw new GivingError("invalid_input");
  }
}

function assertId(id: unknown): asserts id is string {
  if (!isUuid(id)) {
    throw new GivingError("invalid_input");
  }
}

function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, "\\$&")}%`;
}

function parsePage(page: number | undefined): number {
  if (page === undefined) {
    return 1;
  }
  if (!Number.isInteger(page) || page < 1 || page > PAGE_MAX) {
    throw new GivingError("invalid_input");
  }
  return page;
}

const COLUMNS = `c.id, c.title, c.description, c.slug, c.status, c.goal_cents,
  c.start_date::text as start_date, c.end_date::text as end_date, c.preset_amounts_cents,
  c.allow_recurring, c.show_goal, c.show_raised, c.splits, c.created_at, c.updated_at`;

/**
 * Paid gifts net of refunds, per campaign, in one query over the ledger. A gift counts when its
 * payment is paid and the donation is not deleted. Donors are distinct email blind indexes. A
 * disputed gift is not counted while the dispute is open: Stripe has taken the funds.
 */
const TOTALS_CTE = `totals as (
  select d.campaign_id,
         coalesce(sum(p.amount_cents - p.refunded_cents), 0)::bigint as raised,
         count(distinct d.donor_email_bidx)::bigint as donors,
         count(*)::bigint as donations
  from app.donations d
  join app.payments p
    on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
  where d.deleted_at is null and p.status = 'paid'
  group by d.campaign_id
)`;

/** The computed status as SQL: the same four rules in the same order as `campaignStatus`. */
const STATUS_CASE = `case
  when c.end_date is not null and c.end_date < $TODAY then 'ended'
  when c.goal_cents is not null and coalesce(t.raised, 0) >= c.goal_cents then 'completed'
  when c.status = 'inactive' then 'inactive'
  else 'active'
end`;

function statusCase(tx: AppTransaction, today: string) {
  // The date is bound as a parameter; only the fixed template text is unsafe.
  const [head, tail] = STATUS_CASE.split("$TODAY");
  return tx`${tx.unsafe(head ?? "")}${today}::date${tx.unsafe(tail ?? "")}`;
}

function toSplits(raw: StoredSplit[]): CampaignSplit[] {
  return raw.map((s) => ({
    name: s.name,
    description: s.description ?? null,
    iconFileId: s.iconFileId ?? null,
  }));
}

function totalsOf(row: DbRow): CampaignTotals {
  return {
    raisedCents: Number(row.raised),
    donors: Number(row.donors),
    donations: Number(row.donations),
  };
}

function toListRow(row: DbRow, today: string): CampaignListRow {
  const totals = totalsOf(row);
  return {
    id: row.id,
    title: row.title,
    slug: row.slug,
    storedStatus: row.status,
    status: campaignStatus(
      { status: row.status, goalCents: row.goal_cents, endDate: row.end_date },
      totals.raisedCents,
      today,
    ),
    goalCents: row.goal_cents,
    startDate: row.start_date,
    endDate: row.end_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...totals,
  };
}

function toDetail(row: DbRow, today: string, splitTotals: SplitTotal[]): CampaignDetail {
  return {
    ...toListRow(row, today),
    description: row.description,
    presetAmountsCents: row.preset_amounts_cents,
    allowRecurring: row.allow_recurring,
    showGoal: row.show_goal,
    showRaised: row.show_raised,
    splits: toSplits(row.splits),
    splitTotals,
  };
}

export function createCampaignRepository(deps: CampaignRepositoryDeps) {
  const { sql } = deps;
  const now = deps.now ?? (() => new Date());

  function log(event: CampaignLogEvent): void {
    try {
      deps.logger?.log(event);
    } catch {
      // Logging never breaks a campaign operation.
    }
  }

  async function run<T>(
    event: string,
    campaignId: unknown,
    kind: "read" | "write",
    work: () => Promise<T>,
  ): Promise<T> {
    const id = isUuid(campaignId) ? { campaignId } : {};
    try {
      const result = await work();
      if (kind === "write") {
        log({ event, ...id, outcome: "ok" });
      }
      return result;
    } catch (error) {
      log({
        event,
        ...id,
        outcome: "failed",
        errorClass: error instanceof GivingError ? error.code : errorClass(error),
      });
      throw error;
    }
  }

  function today(): string {
    return todayInZone(now(), GIVING_TIME_ZONE);
  }

  async function selectOne(
    tx: AppTransaction,
    scope: CampaignScope,
    id: string,
    lock: boolean,
  ): Promise<DbRow | undefined> {
    const rows = await tx<DbRow[]>`
      with ${tx.unsafe(TOTALS_CTE)}
      select ${tx.unsafe(COLUMNS)},
             coalesce(t.raised, 0)::text as raised,
             coalesce(t.donors, 0)::text as donors,
             coalesce(t.donations, 0)::text as donations
      from app.giving_campaigns c
      left join totals t on t.campaign_id = c.id
      where c.org_id = ${scope.orgId}::uuid and c.community_id = ${scope.communityId}::uuid
        and c.id = ${id}::uuid and c.deleted_at is null
      ${lock ? tx`for update of c` : tx``}
    `;
    return rows[0];
  }

  async function splitTotals(
    tx: AppTransaction,
    scope: CampaignScope,
    id: string,
  ): Promise<SplitTotal[]> {
    const rows = await tx<{ name: string; cents: string }[]>`
      select s.value ->> 'name' as name, sum((s.value ->> 'cents')::bigint)::text as cents
      from app.donations d
      join app.payments p
        on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
      cross join lateral jsonb_array_elements(coalesce(d.splits, '[]'::jsonb)) as s(value)
      where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
        and d.campaign_id = ${id}::uuid and d.deleted_at is null and p.status = 'paid'
      group by s.value ->> 'name'
      order by s.value ->> 'name'
    `;
    return rows.map((r) => ({ name: r.name, cents: Number(r.cents) }));
  }

  function list(scope: CampaignScope, filters: CampaignFilters = {}): Promise<CampaignList> {
    return run("giving.campaigns.list", undefined, "read", async () => {
      assertScope(scope);
      const page = parsePage(filters.page);
      if (
        filters.status !== undefined &&
        !(CAMPAIGN_STATUSES as readonly string[]).includes(filters.status)
      ) {
        throw new GivingError("invalid_input");
      }
      const term = filters.search?.trim();
      const search = term === undefined || term.length === 0 ? undefined : term;
      const day = today();
      return withAppTransaction(sql, scope, async (tx) => {
        const rows = await tx<(DbRow & { computed: CampaignStatus; total: string })[]>`
          with ${tx.unsafe(TOTALS_CTE)}
          select * from (
            select ${tx.unsafe(COLUMNS)},
                   coalesce(t.raised, 0)::text as raised,
                   coalesce(t.donors, 0)::text as donors,
                   coalesce(t.donations, 0)::text as donations,
                   ${statusCase(tx, day)} as computed
            from app.giving_campaigns c
            left join totals t on t.campaign_id = c.id
            where c.org_id = ${scope.orgId}::uuid
              and c.community_id = ${scope.communityId}::uuid
              and c.deleted_at is null
              ${
                search === undefined
                  ? tx``
                  : tx`and c.title ilike ${likePattern(search)} escape '\\'`
              }
          ) q
          ${filters.status === undefined ? tx`` : tx`where q.computed = ${filters.status}`}
          order by q.created_at desc, q.id
          limit ${CAMPAIGN_PAGE_SIZE} offset ${(page - 1) * CAMPAIGN_PAGE_SIZE}
        `;
        const counted = await tx<{ total: string }[]>`
          with ${tx.unsafe(TOTALS_CTE)}
          select count(*)::text as total from (
            select ${statusCase(tx, day)} as computed
            from app.giving_campaigns c
            left join totals t on t.campaign_id = c.id
            where c.org_id = ${scope.orgId}::uuid
              and c.community_id = ${scope.communityId}::uuid
              and c.deleted_at is null
              ${
                search === undefined
                  ? tx``
                  : tx`and c.title ilike ${likePattern(search)} escape '\\'`
              }
          ) q
          ${filters.status === undefined ? tx`` : tx`where q.computed = ${filters.status}`}
        `;
        return {
          campaigns: rows.map((row) => toListRow(row, day)),
          page,
          pageSize: CAMPAIGN_PAGE_SIZE,
          total: Number(counted[0]?.total ?? 0),
        };
      });
    });
  }

  function get(scope: CampaignScope, id: string): Promise<CampaignDetail> {
    return run("giving.campaigns.get", id, "read", async () => {
      assertScope(scope);
      assertId(id);
      const day = today();
      return withAppTransaction(sql, scope, async (tx) => {
        const row = await selectOne(tx, scope, id, false);
        if (row === undefined) {
          throw new GivingError("not_found");
        }
        return toDetail(row, day, await splitTotals(tx, scope, id));
      });
    });
  }

  /** Slugs of this community's live campaigns that start with the base, other than `exceptId`. */
  async function takenSlugs(
    tx: AppTransaction,
    scope: CampaignScope,
    base: string,
    exceptId: string | null,
  ): Promise<Set<string>> {
    const rows = await tx<{ slug: string }[]>`
      select slug from app.giving_campaigns
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and deleted_at is null
        and (slug = ${base} or slug like ${`${base.replace(/[\\%_]/g, "\\$&")}-%`} escape '\\')
        ${exceptId === null ? tx`` : tx`and id <> ${exceptId}::uuid`}
    `;
    return new Set(rows.map((r) => r.slug));
  }

  function create(
    scope: CampaignScope,
    input: CampaignInput,
    actor: { readonly userId: string },
    hooks: CampaignWriteHooks = {},
  ): Promise<CampaignDetail> {
    return run("giving.campaigns.create", undefined, "write", async () => {
      assertScope(scope);
      assertId(actor.userId);
      const fields = validateCampaign(input);
      const at = now();
      const day = today();
      const id = newId();
      return withAppTransaction(sql, scope, async (tx) => {
        const base = slugFromTitle(fields.title);
        let inserted = false;
        for (let attempt = 0; attempt < SLUG_ATTEMPTS && !inserted; attempt += 1) {
          const taken = await takenSlugs(tx, scope, base, null);
          // A concurrent create that took the slug between the read and the insert makes the
          // insert a no-op; the next round sees it.
          const slug = uniqueSlug(base, taken);
          const rows = await tx`
            insert into app.giving_campaigns (
              org_id, community_id, id, title, description, slug, status, goal_cents,
              start_date, end_date, preset_amounts_cents, allow_recurring, show_goal,
              show_raised, splits, author_user_id, created_at, updated_at
            ) values (
              ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid, ${fields.title},
              ${fields.description}, ${slug}, ${fields.status}, ${fields.goalCents},
              ${fields.startDate}::date, ${fields.endDate}::date,
              ${tx.array([...fields.presetAmountsCents], 23)}::integer[],
              ${fields.allowRecurring}, ${fields.showGoal}, ${fields.showRaised},
              ${JSON.stringify(fields.splits)}::text::jsonb, ${actor.userId}::uuid, ${at}, ${at}
            )
            on conflict (org_id, community_id, slug) where deleted_at is null do nothing
            returning id
          `;
          inserted = rows.length > 0;
        }
        if (!inserted) {
          throw new GivingError("invalid_input");
        }
        const row = await selectOne(tx, scope, id, false);
        if (row === undefined) {
          throw new GivingError("not_found");
        }
        const record = toDetail(row, day, []);
        await hooks.onCommitting?.(tx, record);
        return record;
      });
    });
  }

  function update(
    scope: CampaignScope,
    input: UpdateCampaignInput,
    hooks: CampaignWriteHooks = {},
  ): Promise<CampaignDetail> {
    return run("giving.campaigns.update", input.id, "write", async () => {
      assertScope(scope);
      assertId(input.id);
      if (
        !(input.expectedUpdatedAt instanceof Date) ||
        Number.isNaN(input.expectedUpdatedAt.getTime())
      ) {
        throw new GivingError("invalid_input");
      }
      const fields = validateCampaign(input);
      const at = now();
      const day = today();
      return withAppTransaction(sql, scope, async (tx) => {
        const current = await selectOne(tx, scope, input.id, true);
        if (current === undefined) {
          throw new GivingError("not_found");
        }
        if (current.updated_at.getTime() !== input.expectedUpdatedAt.getTime()) {
          throw new GivingError("stale");
        }
        // The slug changes only when the title does.
        let slug = current.slug;
        if (current.title !== fields.title) {
          const base = slugFromTitle(fields.title);
          slug = uniqueSlug(base, await takenSlugs(tx, scope, base, input.id));
        }
        await tx`
          update app.giving_campaigns set
            title = ${fields.title}, description = ${fields.description}, slug = ${slug},
            status = ${fields.status}, goal_cents = ${fields.goalCents},
            start_date = ${fields.startDate}::date, end_date = ${fields.endDate}::date,
            preset_amounts_cents = ${tx.array([...fields.presetAmountsCents], 23)}::integer[],
            allow_recurring = ${fields.allowRecurring}, show_goal = ${fields.showGoal},
            show_raised = ${fields.showRaised}, splits = ${JSON.stringify(fields.splits)}::text::jsonb,
            updated_at = ${at}
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
        `;
        const row = await selectOne(tx, scope, input.id, false);
        if (row === undefined) {
          throw new GivingError("not_found");
        }
        const record = toDetail(row, day, await splitTotals(tx, scope, input.id));
        await hooks.onCommitting?.(tx, record);
        return record;
      });
    });
  }

  /**
   * Soft delete. The campaign leaves lists and the public collection and frees its slug; its
   * donations stay. A campaign with an open recurring gift is refused.
   */
  function remove(
    scope: CampaignScope,
    id: string,
    hooks: CampaignDeleteHooks = {},
  ): Promise<{ readonly donations: number }> {
    return run("giving.campaigns.delete", id, "write", async () => {
      assertScope(scope);
      assertId(id);
      return withAppTransaction(sql, scope, async (tx) => {
        const row = await selectOne(tx, scope, id, true);
        if (row === undefined) {
          throw new GivingError("not_found");
        }
        const open = await tx`
          select 1 from app.giving_recurring
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and campaign_id = ${id}::uuid and status in ${tx(OPEN_RECURRING)}
          limit 1
        `;
        if (open.length > 0) {
          throw new GivingError("campaign_has_recurring_gifts");
        }
        await tx`
          update app.giving_campaigns set deleted_at = ${now()}, updated_at = ${now()}
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = ${id}::uuid
        `;
        await hooks.onCommitting?.(tx, id);
        return { donations: Number(row.donations) };
      });
    });
  }

  /**
   * The campaign a gift is being made to, by id or slug, with the facts checkout needs. Null when
   * the community has no such live campaign. Used by the checkout in a later task.
   */
  function findForGift(
    scope: CampaignScope,
    key: string,
  ): Promise<{
    id: string;
    title: string;
    allowRecurring: boolean;
    splits: readonly CampaignSplit[];
    open: boolean;
  } | null> {
    return run("giving.campaigns.find", undefined, "read", async () => {
      assertScope(scope);
      const day = today();
      return withAppTransaction(sql, scope, async (tx) => {
        const rows = await tx<
          {
            id: string;
            title: string;
            status: CampaignStoredStatus;
            goal_cents: number | null;
            start_date: string | null;
            end_date: string | null;
            allow_recurring: boolean;
            splits: StoredSplit[];
          }[]
        >`
          select id, title, status, goal_cents, start_date::text as start_date,
                 end_date::text as end_date, allow_recurring, splits
          from app.giving_campaigns
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and deleted_at is null
            and (${isUuid(key) ? tx`id = ${key}::uuid or slug = ${key}` : tx`slug = ${key}`})
        `;
        const row = rows[0];
        if (row === undefined) {
          return null;
        }
        return {
          id: row.id,
          title: row.title,
          allowRecurring: row.allow_recurring,
          splits: toSplits(row.splits),
          open: takesGifts(
            {
              status: row.status,
              goalCents: row.goal_cents,
              startDate: row.start_date,
              endDate: row.end_date,
            },
            day,
          ),
        };
      });
    });
  }

  return { list, get, create, update, remove, findForGift };
}

export type CampaignRepository = ReturnType<typeof createCampaignRepository>;
