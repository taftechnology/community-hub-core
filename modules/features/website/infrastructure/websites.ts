import type { AppTransaction } from "@community-hub/db";

import type { ProviderState } from "../domain/provider.js";
import type { WebsiteState } from "../domain/states.js";

export interface WebsiteScope {
  readonly orgId: string;
  readonly communityId: string;
}

export interface WebsiteRecord {
  readonly siteId: string;
  readonly address: string;
  readonly state: WebsiteState;
  readonly firstPublishedAt: Date | null;
  readonly lastPublishedAt: Date | null;
}

interface Row {
  site_id: string;
  address: string;
  state: WebsiteState;
  first_published_at: Date | null;
  last_published_at: Date | null;
}

const one = (rows: readonly Row[]): WebsiteRecord | null => {
  const row = rows[0];
  return row === undefined
    ? null
    : {
        siteId: row.site_id,
        address: row.address,
        state: row.state,
        firstPublishedAt: row.first_published_at,
        lastPublishedAt: row.last_published_at,
      };
};

const columns = (tx: AppTransaction) =>
  tx`site_id, address, state, first_published_at, last_published_at`;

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

/**
 * Takes the right to ask the provider about a website, so that two copies of the service don't ask
 * at the same moment. Null when there is no website, or it was asked about just now.
 */
export async function claimCheck(
  tx: AppTransaction,
  scope: WebsiteScope,
  input: { readonly before: Date; readonly now: Date },
): Promise<WebsiteRecord | null> {
  return one(
    await tx<Row[]>`
    update app.websites
    set checked_at = ${input.now}
    where ${inCommunity(tx, scope)} and checked_at <= ${input.before}
    returning ${columns(tx)}
  `,
  );
}

// Each change below names the website that was asked about. When the community has another one by
// then, the late answer changes nothing.
const unchanged = (tx: AppTransaction, scope: WebsiteScope, siteId: string) =>
  tx`${inCommunity(tx, scope)} and site_id = ${siteId}`;

export async function saveState(
  tx: AppTransaction,
  scope: WebsiteScope,
  siteId: string,
  input: { readonly site: ProviderState; readonly now: Date },
): Promise<void> {
  const { site } = input;
  await tx`
    update app.websites
    set state = ${site.state}, address = ${site.address},
        first_published_at = coalesce(first_published_at, ${site.publishedAt}),
        last_published_at = coalesce(${site.publishedAt}, last_published_at),
        updated_at = ${input.now}
    where ${unchanged(tx, scope, siteId)}
  `;
}

/**
 * Keeps the website a community was given. Null when the community has one, or another community's
 * row still names it.
 */
export async function insertWebsite(
  tx: AppTransaction,
  scope: WebsiteScope,
  siteId: string,
  input: { readonly site: ProviderState; readonly now: Date },
): Promise<WebsiteRecord | null> {
  const { site, now } = input;
  return one(
    await tx<Row[]>`
    insert into app.websites
      (org_id, community_id, site_id, address, state, first_published_at, last_published_at,
       created_at, updated_at, checked_at)
    values (${scope.orgId}, ${scope.communityId}, ${siteId}, ${site.address}, ${site.state},
      ${site.publishedAt}, ${site.publishedAt}, ${now}, ${now}, ${now})
    on conflict do nothing
    returning ${columns(tx)}
  `,
  );
}

export async function deleteWebsite(
  tx: AppTransaction,
  scope: WebsiteScope,
  siteId: string,
): Promise<void> {
  await tx`delete from app.websites where ${unchanged(tx, scope, siteId)}`;
}
