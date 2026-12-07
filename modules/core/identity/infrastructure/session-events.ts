import { newId } from "@community-hub/db";
import type { Sql, TransactionSql } from "postgres";

export type SessionEventAction = "signed_in" | "signed_out" | "family_revoked";
export type SessionEventMethod = "passkey" | "totp" | "backup_code" | "factor_setup";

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
