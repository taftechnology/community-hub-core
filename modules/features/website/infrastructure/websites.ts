import type { AppTransaction } from "@community-hub/db";

import type { ProviderProgress, ProviderState } from "../domain/provider.js";
import type { WebsiteProblem, WebsiteState } from "../domain/states.js";

export interface WebsiteScope {
  readonly orgId: string;
  readonly communityId: string;
}

export interface WebsiteRecord {
  readonly siteRef: string;
  readonly siteId: string | null;
  readonly label: string;
  readonly address: string | null;
  readonly state: WebsiteState;
  readonly problem: WebsiteProblem | null;
  readonly percent: number | null;
  readonly stage: string | null;
  readonly firstPublishedAt: Date | null;
  readonly lastPublishedAt: Date | null;
  readonly requestedByUserId: string;
}

interface Row {
  site_ref: string;
  site_id: string | null;
  label: string;
  address: string | null;
  state: WebsiteState;
  problem: WebsiteProblem | null;
  percent: number | null;
  stage: string | null;
  first_published_at: Date | null;
  last_published_at: Date | null;
  requested_by_user_id: string;
}

function toRecord(row: Row): WebsiteRecord {
  return {
    siteRef: row.site_ref,
    siteId: row.site_id,
    label: row.label,
    address: row.address,
    state: row.state,
    problem: row.problem,
    percent: row.percent,
    stage: row.stage,
    firstPublishedAt: row.first_published_at,
    lastPublishedAt: row.last_published_at,
    requestedByUserId: row.requested_by_user_id,
  };
}

const one = (rows: readonly Row[]): WebsiteRecord | null =>
  rows[0] === undefined ? null : toRecord(rows[0]);

const columns = (tx: AppTransaction) => tx`
  site_ref::text as site_ref, site_id, label, address, state, problem, percent, stage,
  first_published_at, last_published_at, requested_by_user_id::text as requested_by_user_id
`;

const inCommunity = (tx: AppTransaction, scope: WebsiteScope) =>
  tx`org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid`;

export async function findWebsite(
  tx: AppTransaction,
  scope: WebsiteScope,
): Promise<WebsiteRecord | null> {
  return one(
    await tx<Row[]>`select ${columns(tx)} from app.websites where ${inCommunity(tx, scope)}`,
  );
}

export interface NewRequest {
  readonly siteRef: string;
  readonly label: string;
  readonly userId: string;
  readonly now: Date;
}

/** Null when the community has a website already. */
export async function insertRequest(
  tx: AppTransaction,
  scope: WebsiteScope,
  input: NewRequest,
): Promise<WebsiteRecord | null> {
  return one(
    await tx<Row[]>`
    insert into app.websites
      (org_id, community_id, site_ref, label, state, requested_by_user_id, created_at, updated_at,
       checked_at)
    values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${input.siteRef}::uuid,
      ${input.label}, 'requested', ${input.userId}::uuid, ${input.now}, ${input.now}, ${input.now})
    on conflict (org_id, community_id) do nothing
    returning ${columns(tx)}
  `,
  );
}

/** A new attempt in place of a failed one. Null when someone else was first. */
export async function replaceFailed(
  tx: AppTransaction,
  scope: WebsiteScope,
  failedRef: string,
  input: NewRequest,
): Promise<WebsiteRecord | null> {
  return one(
    await tx<Row[]>`
    update app.websites
    set site_ref = ${input.siteRef}::uuid, site_id = null, label = ${input.label}, address = null,
        state = 'requested', problem = null, percent = null, stage = null,
        requested_by_user_id = ${input.userId}::uuid, updated_at = ${input.now},
        checked_at = ${input.now}
    where ${inCommunity(tx, scope)} and site_ref = ${failedRef}::uuid and state = 'failed'
    returning ${columns(tx)}
  `,
  );
}

/**
 * Takes the right to ask the provider about a website, so that two screens and the timer don't
 * ask at the same moment. Null when there is nothing to ask, or it was asked just now.
 */
export async function claimCheck(
  tx: AppTransaction,
  scope: WebsiteScope,
  input: { readonly states: readonly WebsiteState[]; readonly before: Date; readonly now: Date },
): Promise<WebsiteRecord | null> {
  return one(
    await tx<Row[]>`
    update app.websites
    set checked_at = ${input.now}
    where ${inCommunity(tx, scope)} and state = any(${[...input.states]}::text[])
      and checked_at <= ${input.before}
    returning ${columns(tx)}
  `,
  );
}

// Each change below names the attempt and the state it was read in. When either has moved on, the
// late answer changes nothing.
const unchanged = (tx: AppTransaction, scope: WebsiteScope, read: WebsiteRecord) =>
  tx`${inCommunity(tx, scope)} and site_ref = ${read.siteRef}::uuid and state = ${read.state}`;

export async function markBuilding(
  tx: AppTransaction,
  scope: WebsiteScope,
  read: WebsiteRecord,
  made: { readonly siteId: string; readonly address: string; readonly now: Date },
): Promise<boolean> {
  const rows = await tx`
    update app.websites
    set site_id = ${made.siteId}, address = ${made.address}, state = 'building',
        updated_at = ${made.now}
    where ${unchanged(tx, scope, read)}
    returning 1
  `;
  return rows.length === 1;
}

export async function markFailed(
  tx: AppTransaction,
  scope: WebsiteScope,
  read: WebsiteRecord,
  input: { readonly problem: WebsiteProblem; readonly now: Date },
): Promise<void> {
  await tx`
    update app.websites
    set state = 'failed', problem = ${input.problem}, percent = null, stage = null,
        updated_at = ${input.now}
    where ${unchanged(tx, scope, read)}
  `;
}

export async function saveProgress(
  tx: AppTransaction,
  scope: WebsiteScope,
  read: WebsiteRecord,
  progress: ProviderProgress,
): Promise<void> {
  await tx`
    update app.websites
    set percent = ${Math.min(100, Math.max(0, Math.round(progress.percent)))},
        stage = ${progress.stage}
    where ${unchanged(tx, scope, read)}
  `;
}

export async function saveState(
  tx: AppTransaction,
  scope: WebsiteScope,
  read: WebsiteRecord,
  input: { readonly site: ProviderState; readonly now: Date },
): Promise<void> {
  const { site } = input;
  await tx`
    update app.websites
    set state = ${site.state}, address = ${site.address},
        problem = ${site.state === "failed" ? "build_failed" : null},
        percent = null, stage = null,
        first_published_at = coalesce(first_published_at, ${site.publishedAt}),
        last_published_at = coalesce(${site.publishedAt}, last_published_at),
        updated_at = ${input.now}
    where ${unchanged(tx, scope, read)}
  `;
}

/** Only a website that was never published. False when it has changed since it was read. */
export async function markRemoving(
  tx: AppTransaction,
  scope: WebsiteScope,
  read: WebsiteRecord,
  now: Date,
): Promise<boolean> {
  const rows = await tx`
    update app.websites
    set state = 'removing', problem = null, updated_at = ${now}, checked_at = ${now}
    where ${unchanged(tx, scope, read)} and first_published_at is null
    returning 1
  `;
  return rows.length === 1;
}

export async function deleteWebsite(
  tx: AppTransaction,
  scope: WebsiteScope,
  read: WebsiteRecord,
): Promise<boolean> {
  const rows = await tx`delete from app.websites where ${unchanged(tx, scope, read)} returning 1`;
  return rows.length === 1;
}
