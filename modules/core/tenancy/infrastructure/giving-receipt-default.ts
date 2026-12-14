import { isUuid } from "../domain/community-input.js";
import { isReceiptWording } from "../domain/giving-input.js";
import { inTransaction, type PlatformDb } from "./community-writes.js";

export type GivingReceiptDefault = {
  wording: string;
  updatedAt: Date;
  updatedBy: string;
};

// The default receipt wording set in the ops console. Null until an operator first sets it.
export async function getGivingReceiptDefault(
  db: PlatformDb,
): Promise<GivingReceiptDefault | null> {
  const rows = await db<{ wording: string; updated_at: Date; updated_by: string }[]>`
    select wording, updated_at, updated_by from platform.giving_receipt_default
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : { wording: row.wording, updatedAt: row.updated_at, updatedBy: row.updated_by };
}

export type SetGivingReceiptDefaultResult =
  { ok: true } | { ok: false; error: "wording_invalid" | "operator_invalid" };

// Replaces the one default row. The wording is plain text of 1 to 2,000 characters.
export async function setGivingReceiptDefault(
  db: PlatformDb,
  input: { wording: string; operatorUserId: string; now: Date },
): Promise<SetGivingReceiptDefaultResult> {
  if (!isReceiptWording(input.wording)) {
    return { ok: false, error: "wording_invalid" };
  }
  if (!isUuid(input.operatorUserId)) {
    return { ok: false, error: "operator_invalid" };
  }
  await inTransaction(db, async (tx) => {
    await tx`
      insert into platform.giving_receipt_default (singleton, wording, updated_at, updated_by)
      values (true, ${input.wording}, ${input.now}, ${input.operatorUserId}::uuid)
      on conflict (singleton) do update
        set wording = excluded.wording, updated_at = excluded.updated_at, updated_by = excluded.updated_by
    `;
  });
  return { ok: true };
}
