import { newId } from "@community-hub/db";
import type { Sql, TransactionSql } from "postgres";

export type SessionEventAction = "signed_in" | "signed_out" | "family_revoked";
export type SessionEventMethod =
  "passkey" | "totp" | "backup_code" | "factor_setup" | "member_email_code";

export type RecordSessionEventInput =
  | {
      userId: string;
      action: "signed_in";
      method: SessionEventMethod;
      refreshFamily: string;
      occurredAt: Date;
    }
  | {
      userId: string;
      action: "signed_out" | "family_revoked";
      method?: null | undefined;
      refreshFamily: string;
      occurredAt: Date;
    };

export type SessionEventWriter = (
  sql: Sql | TransactionSql,
  input: RecordSessionEventInput,
) => Promise<void>;

/**
 * Append a single tenant session audit row (`identity.session_events`).
 * Callers supply only ids, closed enums and the injected clock.
 */
export async function recordSessionEvent(
  sql: Sql | TransactionSql,
  input: RecordSessionEventInput,
): Promise<void> {
  const id = newId();
  const method = input.action === "signed_in" ? input.method : null;
  const occurredAtIso = input.occurredAt.toISOString();
  await sql`
    insert into identity.session_events (
      id, user_id, action, method, refresh_family, occurred_at
    ) values (
      ${id}, ${input.userId}, ${input.action}, ${method}, ${input.refreshFamily}, ${occurredAtIso}::timestamptz
    )
  `;
}

/**
 * Return the latest `signed_in` timestamp per user id from `identity.session_events`.
 * Users with no recorded sign-in are omitted. Empty input returns an empty map without querying.
 */
export async function lastSignIns(
  sql: Sql | TransactionSql,
  userIds: readonly string[],
): Promise<Map<string, Date>> {
  if (userIds.length === 0) {
    return new Map();
  }
  const rows = await sql<{ user_id: string; last_signed_in_at: Date }[]>`
    select user_id, max(occurred_at) as last_signed_in_at
    from identity.session_events
    where action = 'signed_in'
      and user_id = any(${[...userIds]}::uuid[])
    group by user_id
  `;
  const result = new Map<string, Date>();
  for (const row of rows) {
    result.set(row.user_id, row.last_signed_in_at);
  }
  return result;
}
