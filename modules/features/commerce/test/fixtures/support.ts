import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../packages/db/test/.runtime.json",
);

type Runtime = { productOnlyUrl: string; passwords: { app: string } };

export type Direct = ReturnType<typeof createPlaintextDirectSql>;
export type AppSql = ReturnType<typeof createPlaintextAppSql>;
export type Scope = { orgId: string; communityId: string };

/** `owner` is the database owner's own login, with the same settings as the app's. */
export function connect(): { direct: Direct; app: AppSql; owner: AppSql } {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  const password = encodeURIComponent(runtime.passwords.app);
  return {
    direct: createPlaintextDirectSql(runtime.productOnlyUrl),
    app: createPlaintextAppSql(`postgres://app:${password}@127.0.0.1:5432/hub_product_only`),
    owner: createPlaintextAppSql(runtime.productOnlyUrl),
  };
}

function tail(): string {
  return newId().replaceAll("-", "").slice(-12);
}

export async function makeScope(direct: Direct, orgId = newId()): Promise<Scope> {
  const communityId = newId();
  const t = tail();
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`shop-o-${t}`}, 'au', 'implicit') on conflict (id) do nothing`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`shop-c-${t}`}, 'au')`;
  return { orgId, communityId };
}

/** Runs a transaction the way a route does: scoped, inside a request context so an audit row can be written. */
export function inScope<T>(
  app: AppSql,
  scope: Scope,
  work: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  return withRequest({ requestId: newId() }, () => withAppTransaction(app, scope, work));
}

/**
 * The same transaction on the owner's connection, which row-level security does not stop: only the
 * query's own organisation and community keep another community's rows out.
 */
export function inScopeWithoutRls<T>(
  owner: AppSql,
  scope: Scope,
  work: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  return withRequest({ requestId: newId() }, () =>
    owner.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${scope.orgId}, true), set_config('app.community_id', ${scope.communityId}, true)`;
      return work(tx as unknown as AppTransaction);
    }),
  ) as Promise<T>;
}

/** Every audit row of the community: the action, actor and targets, never a value. */
export async function auditRows(
  direct: Direct,
  scope: Scope,
): Promise<
  { action: string; actor_kind: string; actor_id: string | null; target_ids: string[] }[]
> {
  return direct<
    { action: string; actor_kind: string; actor_id: string | null; target_ids: string[] }[]
  >`
    select action, actor_kind, actor_id::text as actor_id, target_ids::text[] as target_ids
    from app.audit_events
    where org_id = ${scope.orgId}
    order by seq
  `;
}

export async function allAuditText(direct: Direct, scope: Scope): Promise<string> {
  const rows = await direct<{ row: unknown }[]>`
    select to_jsonb(e) as row from app.audit_events e where org_id = ${scope.orgId}
  `;
  return JSON.stringify(rows);
}

/** The parish's ABN, as its giving settings hold it. */
export async function setAbn(direct: Direct, scope: Scope): Promise<void> {
  await direct`
    insert into app.giving_settings (org_id, community_id, legal_name, abn)
    values (${scope.orgId}, ${scope.communityId}, 'Synthetic Parish', '51824753556')
    on conflict (org_id, community_id) do update set abn = excluded.abn
  `;
}

export interface SoldLine {
  readonly productId: string;
  readonly quantity: number;
}

/** An order with its payment, written as the checkout and the ledger will. */
export async function order(
  direct: Direct,
  scope: Scope,
  lines: readonly SoldLine[],
  options: {
    state?: "waiting" | "attention" | "placed";
    status?: "new" | "ready" | "completed" | "cancelled";
    payment?: "paid" | "disputed" | "dispute_lost";
    refundedCents?: number;
    doneRefundCents?: number;
    deleted?: boolean;
  } = {},
): Promise<void> {
  const state = options.state ?? "placed";
  const id = newId();
  const paymentId = newId();
  const total = 1000;
  const now = "2027-03-10T01:00:00Z";
  const paid = state === "waiting" ? null : now;
  await direct`
    insert into app.payments
      (org_id, community_id, id, reference, purpose, purpose_id, amount_cents,
       provider_account_id, status, refunded_cents, created_at)
    values (${scope.orgId}, ${scope.communityId}, ${paymentId}, ${`ref_${tail()}${tail()}`},
      'order', ${id}, ${total}, 'acct_synthetic',
      ${state === "waiting" ? "pending" : (options.payment ?? "paid")},
      ${options.refundedCents ?? 0}, ${now})
  `;
  if (options.doneRefundCents !== undefined) {
    await direct`
      insert into app.payment_refunds
        (org_id, community_id, id, payment_id, amount_cents, status, provider_refund_id,
         requested_by, created_at)
      values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${paymentId},
        ${options.doneRefundCents}, 'done', ${`re_${tail()}`}, ${newId()}, ${now})
    `;
  }
  const [next] = await direct<{ n: number }[]>`
    select coalesce(max(number), 0)::int + 1 as n from app.shop_orders
    where community_id = ${scope.communityId}
  `;
  await direct`
    insert into app.shop_orders
      (org_id, community_id, id, version, state, status, number, total_cents, gst_cents,
       gst_included, item_count, payment_id, name, email, email_bidx, created_at, paid_at,
       updated_at, deleted_at)
    values (${scope.orgId}, ${scope.communityId}, ${id}, 1, ${state}, ${options.status ?? "new"},
      ${state === "waiting" ? null : next!.n}, ${total}, 0, false,
      ${lines.reduce((n, line) => n + line.quantity, 0)}, ${paymentId}, ${randomBytes(48)},
      ${randomBytes(48)}, ${randomBytes(32)}, ${now}, ${paid}, ${now},
      ${options.deleted === true ? now : null})
  `;
  for (const [position, line] of lines.entries()) {
    await direct`
      insert into app.shop_order_items
        (org_id, community_id, id, order_id, position, product_id, name, price_cents, quantity,
         gst_free)
      values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${id}, ${position},
        ${line.productId}, 'Sold thing', 100, ${line.quantity}, false)
    `;
  }
}
