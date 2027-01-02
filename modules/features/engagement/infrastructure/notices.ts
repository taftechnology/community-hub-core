import type { Sql } from "postgres";

import {
  appendAuditEvent,
  DeletedItemsError,
  listDeletedItems,
  newId,
  pastRestoring,
  stillRestorable,
  withAppTransaction,
  withDeletedItemsTransaction,
  type AppTransaction,
  type DeletedItemsPage,
  type DeletedItemsQuery,
} from "@community-hub/db";

import {
  NOTICE_BULK_DELETE_MAX,
  NOTICE_CATEGORIES,
  NOTICE_EXPORT_MAX,
  NOTICE_PAGE_SIZE,
  NOTICE_PRIORITIES,
  NOTICE_STATUSES,
  cleanNoticeHtml,
  decideApprove,
  decideCreate,
  decideDuplicate,
  decideEdit,
  decidePin,
  decideReject,
  isValidTimeZone,
  noticeStatus,
  todayInZone,
  validateDates,
  validateLink,
  validateTitle,
  type NoticeApproval,
  type NoticeApprovalState,
  type NoticeCategory,
  type NoticeInput,
  type NoticePriority,
  type NoticeRecord,
  type NoticeStatus,
} from "../domain/notices.js";
import type { NoticeCsvRow } from "../domain/notices-csv.js";
import { NoticesError } from "../domain/notices-error.js";
import { noticeExcerpt } from "../domain/notices-excerpt.js";
import {
  toPublicNotices,
  type NoticeSourceRow,
  type PublicNotice,
} from "../domain/notices-projection.js";
import { noticeLiveAt, usableZone } from "../domain/announcement-times.js";
import type { CommunityZoneReader, ItemAnnouncer, ItemWriter } from "./item-announcer.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The longest page number a request may name. Beyond the last page the answer is empty. */
const PAGE_MAX = 100_000;

/**
 * The zone the public reader uses when it is given none: the zone the age rule already uses,
 * until a community stores its own (row A10).
 */
const DEFAULT_PUBLIC_TIME_ZONE = "Australia/Sydney";

/** How many notices the Dashboard's recent read returns. */
const NOTICE_RECENT_LIMIT = 3;

/**
 * The derived status as SQL, the same six rules in the same order as `noticeStatus`. It reads the
 * notices table as `n` and today's date as `t.today`:
 * `from app.notices n cross join (select $1::date as today) t`.
 */
export const NOTICE_STATUS_CASE_SQL = `case
  when n.approval_status = 'pending' then 'pending'
  when n.approval_status = 'rejected' then 'rejected'
  when not n.is_active then 'inactive'
  when n.expiry_date is not null and n.expiry_date < t.today then 'expired'
  when n.publish_date > t.today then 'scheduled'
  else 'live'
end`;

/**
 * The description's text as SQL: tags become spaces first, then the three entities a sanitised
 * string can hold in text are read as characters (`&amp;` last, so `&amp;lt;` stays `&lt;`).
 */
export const NOTICE_TEXT_SQL = `replace(replace(replace(regexp_replace(n.body_html, '<[^>]*>', ' ', 'g'), '&lt;', '<'), '&gt;', '>'), '&amp;', '&')`;

export interface NoticeScope {
  readonly orgId: string;
  readonly communityId: string;
}

/** Log fields: the notice id, an outcome and an error class. Never a title, text, link or reason. */
export interface NoticesLogEvent {
  readonly event: string;
  readonly noticeId?: string;
  readonly outcome?: string;
  readonly errorClass?: string;
  readonly count?: number;
}

export interface NoticesLogger {
  log(event: NoticesLogEvent): void;
}

export interface NoticesRepositoryDeps {
  readonly sql: Sql;
  /** Told of every write that can change whether a notice is live. */
  readonly announcer?: ItemAnnouncer;
  /** For the announcer: the community's saved zone. Without it the write's own zone counts. */
  readonly communityZone?: CommunityZoneReader;
  readonly logger?: NoticesLogger;
  readonly now?: () => Date;
}

/** The notice as staff see it. `status` is decided when the notice is read. */
export interface NoticeDetail {
  readonly id: string;
  readonly title: string;
  readonly html: string;
  /** Plain text of at most 163 characters. Never markup. */
  readonly excerpt: string;
  readonly link: string | null;
  readonly category: NoticeCategory;
  readonly priority: NoticePriority;
  readonly status: NoticeStatus;
  readonly approval: NoticeApproval;
  readonly approvedBy: string | null;
  readonly approvedAt: Date | null;
  readonly rejectReason: string | null;
  readonly isActive: boolean;
  readonly pinnedAt: Date | null;
  /** YYYY-MM-DD. */
  readonly publishDate: string;
  /** YYYY-MM-DD, or null for no expiry. */
  readonly expiryDate: string | null;
  readonly views: number;
  readonly authorUserId: string;
  readonly createdAt: Date;
  /** The version used by update, approve and reject. */
  readonly updatedAt: Date;
}

/** A list row: no description and no link, but an excerpt. */
export type NoticeListRow = Omit<
  NoticeDetail,
  "html" | "link" | "approvedBy" | "approvedAt" | "rejectReason"
>;

/** The cards above the list. They count the whole community, never the filtered page. */
export interface NoticeStats {
  readonly total: number;
  /** Notices that are Live now. */
  readonly active: number;
  readonly pending: number;
  readonly pinned: number;
}

export interface NoticeList {
  readonly notices: NoticeListRow[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  readonly stats: NoticeStats;
}

/** One row of the Dashboard's recent notices. The excerpt is made from the body; the body stays here. */
export interface NoticeRecentRow {
  readonly id: string;
  readonly title: string;
  /** Plain text of at most 163 characters. Never markup. */
  readonly excerpt: string;
  readonly createdAt: Date;
}

export interface NoticeFilters {
  /** The viewer's zone: it decides what "today" is. */
  readonly timeZone: string;
  readonly search?: string;
  readonly category?: NoticeCategory;
  readonly status?: NoticeStatus;
}

export interface NoticeListQuery extends NoticeFilters {
  /** 1-based. Default 1. */
  readonly page?: number;
}

/** What the form sends. There is no approval, status, author or views field, by design. */
export interface CreateNoticeInput {
  readonly title: string;
  readonly html: string;
  readonly link?: string | null;
  readonly category: NoticeCategory;
  readonly priority: NoticePriority;
  readonly publishDate: string;
  readonly expiryDate?: string | null;
  readonly isActive: boolean;
  readonly timeZone: string;
  /** Passed on to the announcer as it comes. */
  readonly announcement?: unknown;
}

export interface UpdateNoticeInput extends CreateNoticeInput {
  readonly id: string;
  /** The version the editor was looking at. */
  readonly expectedUpdatedAt: Date;
}

/**
 * The one boolean the route derives from the caller's permissions and passes in. It never comes
 * from a request body.
 */
export interface NoticeWriteActor {
  readonly userId: string;
  readonly canApprove: boolean;
}

export interface NoticeReviewActor {
  readonly userId: string;
}

/**
 * `onCommitting` runs inside the same transaction as the change, after the row is written: if it
 * throws, the change is rolled back. The route uses it for the audit event and the usage fact.
 * `afterRead` exists only so a test can interleave two transactions in a fixed order: it runs
 * after the locked read and the version comparison, before the write. Production passes none.
 */
export interface NoticeWriteHooks {
  readonly onCommitting?: (tx: AppTransaction, record: NoticeDetail) => Promise<void>;
  readonly afterRead?: (tx: AppTransaction) => Promise<void>;
}

/** For Restore and Delete now, in the same transaction as the change. */
export interface DeletedNoticeHooks {
  readonly onCommitting?: (tx: AppTransaction, id: string) => Promise<void>;
}

export interface NoticeDeleteHooks {
  readonly onCommitting?: (tx: AppTransaction, deletedIds: readonly string[]) => Promise<void>;
}

interface DbRow {
  id: string;
  title: string;
  body_html: string;
  link: string | null;
  category: NoticeCategory;
  priority: NoticePriority;
  publish_date: string;
  expiry_date: string | null;
  is_active: boolean;
  approval_status: NoticeApproval;
  approved_by: string | null;
  approved_at: Date | null;
  reject_reason: string | null;
  pinned_at: Date | null;
  author_user_id: string;
  created_at: Date;
  views: number;
  updated_at: Date;
}

interface RecentDbRow {
  id: string;
  title: string;
  body_html: string;
  created_at: Date;
}

const COLUMN_NAMES = [
  "id",
  "title",
  "body_html",
  "link",
  "category",
  "priority",
  "publish_date::text as publish_date",
  "expiry_date::text as expiry_date",
  "is_active",
  "approval_status",
  "approved_by",
  "approved_at",
  "reject_reason",
  "pinned_at",
  "author_user_id",
  "created_at",
  "views",
  "updated_at",
] as const;

/** The select list, with a table alias in front of each column when one is given. */
function columns(prefix = ""): string {
  return COLUMN_NAMES.map((c) => `${prefix}${c}`).join(", ");
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function assertScope(scope: NoticeScope): void {
  if (!isUuid(scope.orgId) || !isUuid(scope.communityId)) {
    throw new NoticesError("invalid_input");
  }
}

function assertId(id: unknown): asserts id is string {
  if (!isUuid(id)) {
    throw new NoticesError("invalid_input");
  }
}

function assertZone(timeZone: unknown): asserts timeZone is string {
  if (typeof timeZone !== "string" || !isValidTimeZone(timeZone)) {
    throw new NoticesError("invalid_input");
  }
}

function assertVersion(version: unknown): asserts version is Date {
  if (!(version instanceof Date) || Number.isNaN(version.getTime())) {
    throw new NoticesError("invalid_input");
  }
}

function assertWriteActor(actor: NoticeWriteActor): void {
  if (!isUuid(actor.userId) || typeof actor.canApprove !== "boolean") {
    throw new NoticesError("invalid_input");
  }
}

function inList<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

/** Validates every field in the domain, whatever the route did. */
function cleanFields(input: CreateNoticeInput): NoticeInput {
  assertZone(input.timeZone);
  const title = validateTitle(input.title);
  const html = cleanNoticeHtml(input.html);
  const link = validateLink(input.link);
  const { publishDate, expiryDate } = validateDates(input.publishDate, input.expiryDate);
  if (!inList(NOTICE_CATEGORIES, input.category) || !inList(NOTICE_PRIORITIES, input.priority)) {
    throw new NoticesError("invalid_input");
  }
  if (typeof input.isActive !== "boolean") {
    throw new NoticesError("invalid_input");
  }
  return {
    title,
    html,
    link,
    category: input.category,
    priority: input.priority,
    publishDate,
    expiryDate,
    isActive: input.isActive,
  };
}

function toRecord(row: DbRow): NoticeRecord {
  return {
    title: row.title,
    html: row.body_html,
    link: row.link,
    category: row.category,
    priority: row.priority,
    publishDate: row.publish_date,
    expiryDate: row.expiry_date,
    isActive: row.is_active,
    approval: row.approval_status,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    rejectReason: row.reject_reason,
    pinnedAt: row.pinned_at,
    updatedAt: row.updated_at,
  };
}

function statusOf(row: DbRow, today: string): NoticeStatus {
  return noticeStatus(
    {
      approval: row.approval_status,
      isActive: row.is_active,
      publishDate: row.publish_date,
      expiryDate: row.expiry_date,
    },
    today,
  );
}

function toDetail(row: DbRow, today: string): NoticeDetail {
  return {
    id: row.id,
    title: row.title,
    html: row.body_html,
    excerpt: noticeExcerpt(row.body_html),
    link: row.link,
    category: row.category,
    priority: row.priority,
    status: statusOf(row, today),
    approval: row.approval_status,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    rejectReason: row.reject_reason,
    isActive: row.is_active,
    pinnedAt: row.pinned_at,
    publishDate: row.publish_date,
    expiryDate: row.expiry_date,
    views: row.views,
    authorUserId: row.author_user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toListRow(row: DbRow, today: string): NoticeListRow {
  return {
    id: row.id,
    title: row.title,
    excerpt: noticeExcerpt(row.body_html),
    category: row.category,
    priority: row.priority,
    status: statusOf(row, today),
    approval: row.approval_status,
    isActive: row.is_active,
    pinnedAt: row.pinned_at,
    publishDate: row.publish_date,
    expiryDate: row.expiry_date,
    views: row.views,
    authorUserId: row.author_user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface ParsedFilters {
  readonly timeZone: string;
  readonly category: NoticeCategory | undefined;
  readonly status: NoticeStatus | undefined;
  readonly search: string | undefined;
  /** `%`, the term with `\`, `%` and `_` escaped, then `%`. One pattern for each branch. */
  readonly titlePattern: string;
  readonly bodyPattern: string;
}

function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, "\\$&")}%`;
}

function parseFilters(query: NoticeFilters): ParsedFilters {
  assertZone(query.timeZone);
  if (query.category !== undefined && !inList(NOTICE_CATEGORIES, query.category)) {
    throw new NoticesError("invalid_input");
  }
  if (query.status !== undefined && !inList(NOTICE_STATUSES, query.status)) {
    throw new NoticesError("invalid_input");
  }
  if (query.search !== undefined && typeof query.search !== "string") {
    throw new NoticesError("invalid_input");
  }
  const term = query.search?.trim();
  const search = term === undefined || term.length === 0 ? undefined : term;
  return {
    timeZone: query.timeZone,
    category: query.category,
    status: query.status,
    search,
    titlePattern: likePattern(search ?? ""),
    bodyPattern: likePattern(search ?? ""),
  };
}

function parsePage(page: number | undefined): number {
  if (page === undefined) {
    return 1;
  }
  if (!Number.isInteger(page) || page < 1 || page > PAGE_MAX) {
    throw new NoticesError("invalid_input");
  }
  return page;
}

/** The filters of the list and the export, to follow the scope predicates of the same query. */
function filterSql(tx: AppTransaction, f: ParsedFilters) {
  return tx`
    ${f.category === undefined ? tx`` : tx`and n.category = ${f.category}`}
    ${f.status === undefined ? tx`` : tx`and ${tx.unsafe(NOTICE_STATUS_CASE_SQL)} = ${f.status}`}
    ${
      f.search === undefined
        ? tx``
        : tx`and (n.title ilike ${f.titlePattern} escape '\\'
                  or ${tx.unsafe(NOTICE_TEXT_SQL)} ilike ${f.bodyPattern} escape '\\')`
    }
  `;
}

interface NewRow {
  readonly id: string;
  readonly input: NoticeInput;
  readonly approval: NoticeApprovalState;
  readonly authorUserId: string;
  readonly at: Date;
}

/** Inserts one notice. Views start at 0, never from an input. Pins start empty. */
async function insertNotice(tx: AppTransaction, scope: NoticeScope, row: NewRow): Promise<DbRow> {
  const { input, approval } = row;
  const rows = await tx<DbRow[]>`
    insert into app.notices (
      org_id, community_id, id, title, body_html, link, category, priority, publish_date,
      expiry_date, is_active, approval_status, approved_by, approved_at, reject_reason,
      pinned_at, author_user_id, created_at, views, updated_at
    ) values (
      ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${row.id}::uuid, ${input.title},
      ${input.html}, ${input.link}, ${input.category}, ${input.priority},
      ${input.publishDate}::date, ${input.expiryDate}::date, ${input.isActive},
      ${approval.approval}, ${approval.approvedBy}::uuid, ${approval.approvedAt},
      ${approval.rejectReason}, null, ${row.authorUserId}::uuid, ${row.at}, 0, ${row.at}
    )
    returning ${tx.unsafe(columns())}
  `;
  const inserted = rows[0];
  if (inserted === undefined) {
    throw new NoticesError("not_found");
  }
  return inserted;
}

/** The columns that decide whether a notice is live. */
type LiveColumns = Pick<DbRow, "approval_status" | "is_active" | "publish_date" | "expiry_date">;

/** When the notice goes or went live for its email: 8:00 am on its publish date. */
function liveAtOf(row: LiveColumns, zone: string): Date | null {
  return row.approval_status === "approved" && row.is_active
    ? noticeLiveAt(row.publish_date, zone)
    : null;
}

const PURGED = "engagement.notice.purged";

/** Removes a deleted notice for good. Delete now and the timer both end here. */
async function removeNoticeIn(tx: AppTransaction, scope: NoticeScope, id: string): Promise<void> {
  await tx`
    delete from app.notices
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${id}::uuid
  `;
}

/**
 * The hourly timer's part (ADR 0056): removes at most `limit` notices that have been in the Deleted
 * list for 720 hours, oldest first, and audits their ids. Rows another transaction holds are passed
 * over.
 */
export async function purgeDeletedNotices(
  sql: Sql,
  scope: NoticeScope,
  limit: number,
): Promise<string[]> {
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    const due = await tx<{ id: string }[]>`
      select id::text as id from app.notices
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and ${pastRestoring(tx)}
      order by deleted_at, id
      limit ${limit}
      for update skip locked
    `;
    const ids = due.map((row) => row.id);
    for (const id of ids) {
      await removeNoticeIn(tx, scope, id);
    }
    if (ids.length > 0) {
      await appendAuditEvent(tx, {
        actorKind: "system",
        actorId: null,
        action: PURGED,
        purpose: PURGED,
        targetIds: ids,
      });
    }
    return ids;
  });
}

export function createNoticesRepository(deps: NoticesRepositoryDeps) {
  const { sql } = deps;
  const now = deps.now ?? (() => new Date());

  function log(event: NoticesLogEvent): void {
    try {
      deps.logger?.log(event);
    } catch {
      // Logging never breaks a notice operation.
    }
  }

  /**
   * Runs one operation and logs its outcome: the notice id (when it is a UUID), an outcome and an
   * error class. Reads log only a failure; writes log both.
   */
  async function run<T>(
    event: string,
    noticeId: unknown,
    kind: "read" | "write",
    work: () => Promise<T>,
  ): Promise<T> {
    const id = isUuid(noticeId) ? { noticeId } : {};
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
        outcome: error instanceof NoticesError ? "refused" : "error",
        errorClass: errorClass(error),
      });
      throw error;
    }
  }

  /**
   * Tells the announcer, inside the write's transaction. `before` is the locked row, or null for a
   * new notice; `after` is null for a deleted one.
   */
  async function announce(
    tx: AppTransaction,
    scope: NoticeScope,
    change: {
      readonly id: string;
      readonly before: LiveColumns | null;
      readonly after: LiveColumns | null;
      readonly actorUserId: string | null;
      readonly request: unknown;
      readonly timeZone: string | undefined;
      readonly now: Date;
    },
  ): Promise<void> {
    if (deps.announcer === undefined) {
      return;
    }
    const zone = usableZone(
      deps.communityZone === undefined ? change.timeZone : await deps.communityZone(tx, scope),
    );
    const { before, after } = change;
    const wasAt = before === null ? null : liveAtOf(before, zone);
    const expiry = after?.expiry_date ?? null;
    await deps.announcer.changed(tx, scope, {
      type: "notice",
      id: change.id,
      wasLive: wasAt !== null && wasAt <= change.now,
      liveAt: after === null ? null : liveAtOf(after, zone),
      wasDueAt: null,
      over: expiry !== null && expiry < todayInZone(change.now, zone),
      actorUserId: change.actorUserId,
      request: change.request,
      now: change.now,
    });
  }

  /**
   * The Dashboard's read: the three newest notices that are live today in the community's zone, by
   * creation. A pinned notice gets no priority here. Reads only; it writes nothing.
   */
  function recent(scope: NoticeScope, timeZone: string): Promise<NoticeRecentRow[]> {
    return run("notices.recent", undefined, "read", async () => {
      assertScope(scope);
      assertZone(timeZone);
      const today = todayInZone(now(), timeZone);
      const rows = await withAppTransaction(
        sql,
        scope,
        (tx) =>
          tx<RecentDbRow[]>`
            select n.id, n.title, n.body_html, n.created_at
            from app.notices n cross join (select ${today}::date as today) t
            where n.org_id = ${scope.orgId}::uuid
              and n.community_id = ${scope.communityId}::uuid
              and ${tx.unsafe(NOTICE_STATUS_CASE_SQL)} = 'live'
            order by n.created_at desc, n.id desc
            limit ${NOTICE_RECENT_LIMIT}
          `,
      );
      return rows.map((row) => ({
        id: row.id,
        title: row.title,
        excerpt: noticeExcerpt(row.body_html),
        createdAt: row.created_at,
      }));
    });
  }

  function list(scope: NoticeScope, query: NoticeListQuery): Promise<NoticeList> {
    return run("notices.list", undefined, "read", async () => {
      assertScope(scope);
      const f = parseFilters(query);
      const page = parsePage(query.page);
      const today = todayInZone(now(), f.timeZone);
      return withAppTransaction(sql, scope, async (tx) => {
        const counted = await tx<{ total: number }[]>`
          select count(*)::int as total
          from app.notices n cross join (select ${today}::date as today) t
          where n.org_id = ${scope.orgId}::uuid
            and n.community_id = ${scope.communityId}::uuid
            ${filterSql(tx, f)}
        `;
        const rows = await tx<DbRow[]>`
          select ${tx.unsafe(columns("n."))}
          from app.notices n cross join (select ${today}::date as today) t
          where n.org_id = ${scope.orgId}::uuid
            and n.community_id = ${scope.communityId}::uuid
            ${filterSql(tx, f)}
          order by n.pinned_at desc nulls last, n.publish_date desc, n.created_at desc, n.id desc
          limit ${NOTICE_PAGE_SIZE} offset ${(page - 1) * NOTICE_PAGE_SIZE}
        `;
        const counts = await tx<
          { total: number; active: number; pending: number; pinned: number }[]
        >`
          select count(*)::int as total,
                 (count(*) filter (where ${tx.unsafe(NOTICE_STATUS_CASE_SQL)} = 'live'))::int
                   as active,
                 (count(*) filter (where n.approval_status = 'pending'))::int as pending,
                 (count(*) filter (where n.pinned_at is not null))::int as pinned
          from app.notices n cross join (select ${today}::date as today) t
          where n.org_id = ${scope.orgId}::uuid
            and n.community_id = ${scope.communityId}::uuid
        `;
        const stats = counts[0];
        return {
          notices: rows.map((row) => toListRow(row, today)),
          page,
          pageSize: NOTICE_PAGE_SIZE,
          total: counted[0]?.total ?? 0,
          stats: {
            total: stats?.total ?? 0,
            active: stats?.active ?? 0,
            pending: stats?.pending ?? 0,
            pinned: stats?.pinned ?? 0,
          },
        };
      });
    });
  }

  /** Every row that matches, in the list's order, without paging. Above 5,000 it refuses. */
  function listForExport(scope: NoticeScope, query: NoticeFilters): Promise<NoticeCsvRow[]> {
    return run("notices.export", undefined, "read", async () => {
      assertScope(scope);
      const f = parseFilters(query);
      const today = todayInZone(now(), f.timeZone);
      return withAppTransaction(sql, scope, async (tx) => {
        const counted = await tx<{ total: number }[]>`
          select count(*)::int as total
          from app.notices n cross join (select ${today}::date as today) t
          where n.org_id = ${scope.orgId}::uuid
            and n.community_id = ${scope.communityId}::uuid
            ${filterSql(tx, f)}
        `;
        if ((counted[0]?.total ?? 0) > NOTICE_EXPORT_MAX) {
          throw new NoticesError("too_many_rows");
        }
        const rows = await tx<DbRow[]>`
          select ${tx.unsafe(columns("n."))}
          from app.notices n cross join (select ${today}::date as today) t
          where n.org_id = ${scope.orgId}::uuid
            and n.community_id = ${scope.communityId}::uuid
            ${filterSql(tx, f)}
          order by n.pinned_at desc nulls last, n.publish_date desc, n.created_at desc, n.id desc
        `;
        return rows.map((row): NoticeCsvRow => ({
          title: row.title,
          category: row.category,
          priority: row.priority,
          status: statusOf(row, today),
          approval: row.approval_status,
          isActive: row.is_active,
          pinned: row.pinned_at !== null,
          authorUserId: row.author_user_id,
          publishDate: row.publish_date,
          expiryDate: row.expiry_date,
          views: row.views,
          link: row.link,
        }));
      });
    });
  }

  /** One notice. Counts nothing. */
  function get(scope: NoticeScope, input: { id: string; timeZone: string }): Promise<NoticeDetail> {
    return run("notices.get", input.id, "read", async () => {
      assertScope(scope);
      assertId(input.id);
      assertZone(input.timeZone);
      const today = todayInZone(now(), input.timeZone);
      const row = await withAppTransaction(sql, scope, async (tx) => {
        const rows = await tx<DbRow[]>`
          select ${tx.unsafe(columns())}
          from app.notices
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
        `;
        return rows[0] ?? null;
      });
      if (row === null) {
        throw new NoticesError("not_found");
      }
      return toDetail(row, today);
    });
  }

  /**
   * Opening a notice counts one view, and reads it back. It is the only code path that changes
   * `views`, and it leaves `updated_at` alone, so a view never makes a reviewer's version stale.
   */
  function view(
    scope: NoticeScope,
    input: { id: string; timeZone: string },
  ): Promise<NoticeDetail> {
    return run("notices.view", input.id, "read", async () => {
      assertScope(scope);
      assertId(input.id);
      assertZone(input.timeZone);
      const today = todayInZone(now(), input.timeZone);
      const row = await withAppTransaction(sql, scope, async (tx) => {
        const rows = await tx<DbRow[]>`
          update app.notices
          set views = views + 1
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
          returning ${tx.unsafe(columns())}
        `;
        return rows[0] ?? null;
      });
      if (row === null) {
        throw new NoticesError("not_found");
      }
      return toDetail(row, today);
    });
  }

  function create(
    scope: NoticeScope,
    input: CreateNoticeInput,
    actor: NoticeWriteActor,
    hooks?: NoticeWriteHooks,
  ): Promise<NoticeDetail> {
    const id = newId();
    return run("notices.create", id, "write", async () => {
      assertScope(scope);
      assertWriteActor(actor);
      const next = cleanFields(input);
      const at = now();
      const today = todayInZone(at, input.timeZone);
      const approval = {
        ...decideCreate({ canApprove: actor.canApprove, now: at, actorUserId: actor.userId }),
        rejectReason: null,
      };
      return withAppTransaction(sql, scope, async (tx) => {
        const row = await insertNotice(tx, scope, {
          id,
          input: next,
          approval,
          authorUserId: actor.userId,
          at,
        });
        await announce(tx, scope, {
          id,
          before: null,
          after: row,
          actorUserId: actor.userId,
          request: input.announcement,
          timeZone: input.timeZone,
          now: at,
        });
        const record = toDetail(row, today);
        await hooks?.onCommitting?.(tx, record);
        return record;
      });
    });
  }

  /** Edits under a row lock. The approval that follows comes from the domain, never the request. */
  function update(
    scope: NoticeScope,
    input: UpdateNoticeInput,
    actor: NoticeWriteActor,
    hooks?: NoticeWriteHooks,
  ): Promise<NoticeDetail> {
    return run("notices.update", input.id, "write", async () => {
      assertScope(scope);
      assertId(input.id);
      assertVersion(input.expectedUpdatedAt);
      assertWriteActor(actor);
      const next = cleanFields(input);
      const at = now();
      const today = todayInZone(at, input.timeZone);
      return withAppTransaction(sql, scope, async (tx) => {
        const locked = await tx<DbRow[]>`
          select ${tx.unsafe(columns())}
          from app.notices
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
          for update
        `;
        const existing = locked[0];
        if (existing === undefined) {
          throw new NoticesError("not_found");
        }
        const expected = input.expectedUpdatedAt;
        if (existing.updated_at.getTime() !== expected.getTime()) {
          throw new NoticesError("stale");
        }
        await hooks?.afterRead?.(tx);
        const decision = decideEdit(toRecord(existing), next, {
          canApprove: actor.canApprove,
          now: at,
          actorUserId: actor.userId,
        });
        const told = {
          id: input.id,
          before: existing,
          actorUserId: actor.userId,
          request: input.announcement,
          timeZone: input.timeZone,
          now: at,
        };
        if (!decision.changed) {
          // The email switch alone may have changed.
          await announce(tx, scope, { ...told, after: existing });
          return toDetail(existing, today);
        }
        const rows = await tx<DbRow[]>`
          update app.notices
          set title = ${next.title},
              body_html = ${next.html},
              link = ${next.link},
              category = ${next.category},
              priority = ${next.priority},
              publish_date = ${next.publishDate}::date,
              expiry_date = ${next.expiryDate}::date,
              is_active = ${next.isActive},
              approval_status = ${decision.approval},
              approved_by = ${decision.approvedBy}::uuid,
              approved_at = ${decision.approvedAt},
              reject_reason = ${decision.rejectReason},
              updated_at = ${at}
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
            and updated_at = ${expected}
          returning ${tx.unsafe(columns())}
        `;
        const written = rows[0];
        if (written === undefined) {
          throw new NoticesError("stale");
        }
        await announce(tx, scope, { ...told, after: written });
        const record = toDetail(written, today);
        await hooks?.onCommitting?.(tx, record);
        return record;
      });
    });
  }

  /**
   * Approves the version the reviewer saw. One transaction: the row is locked, the version is
   * compared, and the write is conditional on it, so an edit committed in between can never be
   * approved unseen.
   */
  function approve(
    scope: NoticeScope,
    input: { id: string; expectedUpdatedAt: Date; timeZone: string; announcement?: unknown },
    actor: NoticeReviewActor,
    hooks?: NoticeWriteHooks,
  ): Promise<NoticeDetail> {
    return run("notices.approve", input.id, "write", async () => {
      assertScope(scope);
      assertId(input.id);
      assertVersion(input.expectedUpdatedAt);
      assertZone(input.timeZone);
      assertId(actor.userId);
      const at = now();
      const today = todayInZone(at, input.timeZone);
      return withAppTransaction(sql, scope, async (tx) => {
        const locked = await tx<DbRow[]>`
          select ${tx.unsafe(columns())}
          from app.notices
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
          for update
        `;
        const existing = locked[0];
        if (existing === undefined) {
          throw new NoticesError("not_found");
        }
        const expected = input.expectedUpdatedAt;
        const decision = decideApprove(toRecord(existing), expected, {
          now: at,
          actorUserId: actor.userId,
        });
        await hooks?.afterRead?.(tx);
        const told = {
          id: input.id,
          before: existing,
          actorUserId: actor.userId,
          request: input.announcement,
          timeZone: input.timeZone,
          now: at,
        };
        if (!decision.changed) {
          await announce(tx, scope, { ...told, after: existing });
          return toDetail(existing, today);
        }
        const rows = await tx<DbRow[]>`
          update app.notices
          set approval_status = ${decision.approval},
              approved_by = ${decision.approvedBy}::uuid,
              approved_at = ${decision.approvedAt},
              reject_reason = ${decision.rejectReason},
              updated_at = ${at}
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
            and updated_at = ${expected}
          returning ${tx.unsafe(columns())}
        `;
        const written = rows[0];
        if (written === undefined) {
          throw new NoticesError("stale");
        }
        await announce(tx, scope, { ...told, after: written });
        const record = toDetail(written, today);
        await hooks?.onCommitting?.(tx, record);
        return record;
      });
    });
  }

  /** Rejects the version the reviewer saw, with an optional reason. Locked and conditional. */
  function reject(
    scope: NoticeScope,
    input: {
      id: string;
      expectedUpdatedAt: Date;
      reason?: string | null;
      timeZone: string;
      announcement?: unknown;
    },
    actor: NoticeReviewActor,
    hooks?: NoticeWriteHooks,
  ): Promise<NoticeDetail> {
    return run("notices.reject", input.id, "write", async () => {
      assertScope(scope);
      assertId(input.id);
      assertVersion(input.expectedUpdatedAt);
      assertZone(input.timeZone);
      assertId(actor.userId);
      const at = now();
      const today = todayInZone(at, input.timeZone);
      return withAppTransaction(sql, scope, async (tx) => {
        const locked = await tx<DbRow[]>`
          select ${tx.unsafe(columns())}
          from app.notices
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
          for update
        `;
        const existing = locked[0];
        if (existing === undefined) {
          throw new NoticesError("not_found");
        }
        const expected = input.expectedUpdatedAt;
        const decision = decideReject(toRecord(existing), expected, input.reason);
        await hooks?.afterRead?.(tx);
        const rows = await tx<DbRow[]>`
          update app.notices
          set approval_status = ${decision.approval},
              approved_by = ${decision.approvedBy}::uuid,
              approved_at = ${decision.approvedAt},
              reject_reason = ${decision.rejectReason},
              updated_at = ${at}
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
            and updated_at = ${expected}
          returning ${tx.unsafe(columns())}
        `;
        const written = rows[0];
        if (written === undefined) {
          throw new NoticesError("stale");
        }
        await announce(tx, scope, {
          id: input.id,
          before: existing,
          after: written,
          actorUserId: actor.userId,
          request: input.announcement,
          timeZone: input.timeZone,
          now: at,
        });
        const record = toDetail(written, today);
        await hooks?.onCommitting?.(tx, record);
        return record;
      });
    });
  }

  /** Pins under a row lock. Pinning twice keeps the first stamp. `updated_at` is not touched. */
  function pin(
    scope: NoticeScope,
    input: { id: string; timeZone: string },
    hooks?: NoticeWriteHooks,
  ): Promise<NoticeDetail> {
    return run("notices.pin", input.id, "write", async () => {
      assertScope(scope);
      assertId(input.id);
      assertZone(input.timeZone);
      const at = now();
      const today = todayInZone(at, input.timeZone);
      return withAppTransaction(sql, scope, async (tx) => {
        const locked = await tx<DbRow[]>`
          select ${tx.unsafe(columns())}
          from app.notices
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
          for update
        `;
        const existing = locked[0];
        if (existing === undefined) {
          throw new NoticesError("not_found");
        }
        await hooks?.afterRead?.(tx);
        const decision = decidePin({ pinnedAt: existing.pinned_at }, at);
        const rows = await tx<DbRow[]>`
          update app.notices
          set pinned_at = ${decision.pinnedAt}
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
          returning ${tx.unsafe(columns())}
        `;
        const written = rows[0];
        if (written === undefined) {
          throw new NoticesError("not_found");
        }
        const record = toDetail(written, today);
        await hooks?.onCommitting?.(tx, record);
        return record;
      });
    });
  }

  /** Unpins under a row lock. `updated_at` is not touched. */
  function unpin(
    scope: NoticeScope,
    input: { id: string; timeZone: string },
    hooks?: NoticeWriteHooks,
  ): Promise<NoticeDetail> {
    return run("notices.unpin", input.id, "write", async () => {
      assertScope(scope);
      assertId(input.id);
      assertZone(input.timeZone);
      const today = todayInZone(now(), input.timeZone);
      return withAppTransaction(sql, scope, async (tx) => {
        const locked = await tx<DbRow[]>`
          select ${tx.unsafe(columns())}
          from app.notices
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
          for update
        `;
        if (locked[0] === undefined) {
          throw new NoticesError("not_found");
        }
        await hooks?.afterRead?.(tx);
        const rows = await tx<DbRow[]>`
          update app.notices
          set pinned_at = null
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
          returning ${tx.unsafe(columns())}
        `;
        const written = rows[0];
        if (written === undefined) {
          throw new NoticesError("not_found");
        }
        const record = toDetail(written, today);
        await hooks?.onCommitting?.(tx, record);
        return record;
      });
    });
  }

  /**
   * A copy of a notice: inactive, unpinned, dated today, no expiry, by the actor. Its approval
   * follows the source first (Pending and Rejected sources give a Pending copy for every
   * caller), then the actor.
   */
  function duplicate(
    scope: NoticeScope,
    input: { id: string; timeZone: string; announcement?: unknown },
    actor: NoticeWriteActor,
    hooks?: NoticeWriteHooks,
  ): Promise<NoticeDetail> {
    return run("notices.duplicate", input.id, "write", async () => {
      assertScope(scope);
      assertId(input.id);
      assertZone(input.timeZone);
      assertWriteActor(actor);
      const at = now();
      const today = todayInZone(at, input.timeZone);
      return withAppTransaction(sql, scope, async (tx) => {
        const locked = await tx<DbRow[]>`
          select ${tx.unsafe(columns())}
          from app.notices
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
          for update
        `;
        const source = locked[0];
        if (source === undefined) {
          throw new NoticesError("not_found");
        }
        await hooks?.afterRead?.(tx);
        const copy = decideDuplicate(toRecord(source), today, actor.canApprove, {
          now: at,
          actorUserId: actor.userId,
        });
        const row = await insertNotice(tx, scope, {
          id: newId(),
          input: copy,
          approval: {
            approval: copy.approval,
            approvedBy: copy.approvedBy,
            approvedAt: copy.approvedAt,
            rejectReason: copy.rejectReason,
          },
          authorUserId: copy.authorUserId,
          at,
        });
        await announce(tx, scope, {
          id: row.id,
          before: null,
          after: row,
          actorUserId: actor.userId,
          request: input.announcement,
          timeZone: input.timeZone,
          now: at,
        });
        const record = toDetail(row, today);
        await hooks?.onCommitting?.(tx, record);
        return record;
      });
    });
  }

  /**
   * Hides up to 100 notices of this community for 30 days (ADR 0056). Ids that are not in this
   * scope, or already deleted, are ignored. The answer is the number actually deleted.
   */
  function deleteMany(
    scope: NoticeScope,
    ids: readonly string[],
    hooks?: NoticeDeleteHooks,
    writer: ItemWriter = {},
  ): Promise<number> {
    return run("notices.delete", undefined, "write", async () => {
      assertScope(scope);
      if (!Array.isArray(ids) || ids.length === 0) {
        throw new NoticesError("invalid_input");
      }
      if (ids.length > NOTICE_BULK_DELETE_MAX) {
        throw new NoticesError("too_many");
      }
      for (const id of ids) {
        assertId(id);
      }
      const actorUserId = writer.actorUserId;
      assertId(actorUserId);
      const unique = [...new Set(ids.map((id) => id.toLowerCase()))];
      return withDeletedItemsTransaction(sql, scope, async (tx) => {
        const deleted = await tx<({ id: string } & LiveColumns)[]>`
          update app.notices
          set deleted_at = now(), deleted_by = ${actorUserId}::uuid
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = any(${unique}::uuid[])
            and deleted_at is null
          returning id, approval_status, is_active, publish_date::text as publish_date,
                    expiry_date::text as expiry_date
        `;
        const at = now();
        for (const row of deleted) {
          await announce(tx, scope, {
            id: row.id,
            before: row,
            after: null,
            actorUserId,
            request: writer.announcement,
            timeZone: undefined,
            now: at,
          });
        }
        await hooks?.onCommitting?.(
          tx,
          deleted.map((r) => r.id),
        );
        return deleted.length;
      });
    });
  }

  /** The Deleted list: newest first. It reads titles only. */
  function listDeleted(
    scope: NoticeScope,
    query: DeletedItemsQuery = {},
  ): Promise<DeletedItemsPage> {
    return run("notices.deleted", undefined, "read", async () => {
      assertScope(scope);
      return withDeletedItemsTransaction(sql, scope, (tx) =>
        listDeletedItems(tx, "app.notices", scope, query),
      );
    });
  }

  /**
   * Brings a deleted notice back switched off. Its approval stays. Nothing goes live, so the
   * announcer is not told.
   */
  function restore(scope: NoticeScope, id: string, hooks?: DeletedNoticeHooks): Promise<void> {
    return run("notices.restore", id, "write", async () => {
      assertScope(scope);
      assertId(id);
      const at = now();
      await withDeletedItemsTransaction(sql, scope, async (tx) => {
        const rows = await tx<{ id: string }[]>`
          update app.notices
          set deleted_at = null, deleted_by = null, is_active = false, updated_at = ${at}
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${id}::uuid
            and ${stillRestorable(tx)}
          returning id
        `;
        const row = rows[0];
        if (row === undefined) {
          throw new DeletedItemsError("not_restorable");
        }
        await hooks?.onCommitting?.(tx, row.id);
      });
    });
  }

  /** The permanent delete of a notice that is in the Deleted list. */
  function deleteNow(scope: NoticeScope, id: string, hooks?: DeletedNoticeHooks): Promise<void> {
    return run("notices.delete_now", id, "write", async () => {
      assertScope(scope);
      assertId(id);
      await withDeletedItemsTransaction(sql, scope, async (tx) => {
        const rows = await tx<{ id: string }[]>`
          select id from app.notices
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${id}::uuid
            and ${stillRestorable(tx)}
          for update
        `;
        const row = rows[0];
        if (row === undefined) {
          throw new DeletedItemsError("not_restorable");
        }
        await removeNoticeIn(tx, scope, row.id);
        await hooks?.onCommitting?.(tx, row.id);
      });
    });
  }

  /**
   * The `engagement.notices` collection: this community's live notices, built by the public
   * projection. `today` comes from the injected clock in the given zone (default Sydney). The
   * query selects from `app.notices` only, filters the four live conditions and the scope, and the
   * projection filters again. There is no write on read.
   */
  function readPublic(
    scope: NoticeScope,
    options: { readonly timeZone?: string } = {},
  ): Promise<PublicNotice[]> {
    return run("notices.public", undefined, "read", async () => {
      assertScope(scope);
      const timeZone = options.timeZone ?? DEFAULT_PUBLIC_TIME_ZONE;
      assertZone(timeZone);
      const today = todayInZone(now(), timeZone);
      const rows = await withAppTransaction(
        sql,
        scope,
        (tx) => tx<NoticeSourceRow[]>`
          select id, title, body_html, link, category, priority,
                 publish_date::text as publish_date, expiry_date::text as expiry_date,
                 is_active, approval_status, pinned_at
          from app.notices
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and approval_status = 'approved'
            and is_active
            and publish_date <= ${today}::date
            and (expiry_date is null or expiry_date >= ${today}::date)
          order by pinned_at desc nulls last, publish_date desc, id
        `,
      );
      return toPublicNotices(rows, today);
    });
  }

  return {
    recent,
    list,
    listForExport,
    get,
    view,
    create,
    update,
    approve,
    reject,
    pin,
    unpin,
    duplicate,
    deleteMany,
    listDeleted,
    restore,
    deleteNow,
    readPublic,
  };
}

export type NoticesRepository = ReturnType<typeof createNoticesRepository>;
