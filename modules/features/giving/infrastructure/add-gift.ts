// A cash, cheque or bank transfer gift added by staff (spec 2026-12-31-gifts-by-hand, ADR 0055).
// No provider is built or called here, and it works before the community has set up online giving.
import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { visiblePersonIds } from "@community-hub/people";

import { GIVING_TIME_ZONE, todayInZone } from "../domain/campaign.js";
import { GivingError } from "../domain/error.js";
import {
  MANUAL_GIFTS_PER_DAY,
  oneLine,
  parseManualGift,
  type ManualGiftDonor,
  type ManualGiftFields,
} from "../domain/manual-gift.js";
import {
  DONOR_EMAIL_LABEL,
  DONOR_EMAIL_PURPOSE,
  DONOR_NAME_LABEL,
  normaliseDonorEmail,
  type DonorSealer,
  type LedgerScope,
} from "./ledger.js";
import { writeReceipt, type ReceiptStatus } from "./receipts.js";
import { readReceiptIdentityIn } from "./settings.js";

export const DONATION_NOTE_LABEL = "giving.donations.note";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a gift needs of a contact. The composition root builds it from the people module. */
export interface GiftContacts {
  /**
   * The name and address of a visible adult contact of the community, or null. Nothing else of
   * theirs is read.
   */
  read(
    tx: AppTransaction,
    personId: string,
  ): Promise<{ readonly name: string; readonly email: string | null } | null>;
}

export interface ManualGiftsDeps {
  readonly sql: Sql;
  readonly now: () => Date;
  readonly sealer: DonorSealer;
  readonly contacts: GiftContacts;
}

export interface AddedGift {
  readonly donationId: string;
  readonly paymentId: string;
  /** Null for a gift with no name. `pending` is to be emailed now, `held` is not. */
  readonly receipt: { readonly number: string; readonly status: ReceiptStatus } | null;
  /** There is a receipt, and it can't be sent or printed until the legal name is filled in. */
  readonly legalNameMissing: boolean;
  /** This form's gift was saved already: nothing was written now. */
  readonly repeated: boolean;
}

export interface AddGiftHooks {
  /** Runs in the transaction that writes the gift. A throw rolls the gift and its number back. */
  readonly onCommitting?: (
    tx: AppTransaction,
    done: { donationId: string; paymentId: string },
  ) => Promise<void>;
}

interface Donor {
  readonly personId: string | null;
  readonly name: string | null;
  readonly email: string | null;
}

/** Names are compared as typed, less the case and the spacing. */
function sameName(a: string | null, b: string | null): boolean {
  const plain = (value: string) => value.trim().replace(/\s+/g, " ").toLocaleLowerCase("en-AU");
  return a !== null && b !== null && plain(a) === plain(b);
}

export function createManualGiftsRepository(deps: ManualGiftsDeps) {
  const zone = GIVING_TIME_ZONE;

  const open = async (
    tx: AppTransaction,
    label: string,
    rowId: string,
    bytes: Uint8Array | null,
  ): Promise<string | null> =>
    bytes === null ? null : deps.sealer.open(tx, { label, rowId, bytes });

  /** The gift this form saved before, or null. Other contents under its key are refused. */
  async function savedBefore(
    tx: AppTransaction,
    scope: LedgerScope,
    gift: ManualGiftFields,
  ): Promise<AddedGift | null> {
    const [row] = await tx<
      {
        payment_id: string;
        provider: string;
        campaign_id: string;
        amount_cents: number;
        method: string;
        received_on: string;
        anonymous: boolean;
        person_id: string | null;
        donor_name: Uint8Array | null;
        donor_email: Uint8Array | null;
        note: Uint8Array | null;
        deleted: boolean;
        number: string | null;
        status: ReceiptStatus | null;
      }[]
    >`
      select p.id::text as payment_id, p.provider, d.campaign_id::text as campaign_id,
             p.amount_cents, d.method,
             to_char(p.created_at at time zone ${zone}, 'YYYY-MM-DD') as received_on,
             d.anonymous, d.person_id::text as person_id, d.donor_name, d.donor_email, d.note,
             (d.deleted_at is not null) as deleted, r.number, r.status
      from app.donations d
      join app.payments p
        on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
      left join app.giving_receipts r
        on r.org_id = p.org_id and r.community_id = p.community_id and r.payment_id = p.id
      where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
        and d.id = ${gift.id}::uuid
    `;
    if (row === undefined) {
      return null;
    }
    const donor: ManualGiftDonor = gift.donor;
    let sameDonor: boolean;
    if (donor.kind === "contact") {
      // By the link alone: the contact may have been renamed since.
      sameDonor = row.person_id === donor.personId;
    } else {
      const name = await open(tx, DONOR_NAME_LABEL, gift.id, row.donor_name);
      const email = await open(tx, DONOR_EMAIL_LABEL, gift.id, row.donor_email);
      sameDonor =
        row.person_id === null &&
        (donor.kind === "none"
          ? name === null && email === null
          : name === donor.name && email === donor.email);
    }
    const same =
      sameDonor &&
      row.provider === "manual" &&
      !row.deleted &&
      row.campaign_id === gift.campaignId.toLowerCase() &&
      row.amount_cents === gift.amountCents &&
      row.method === gift.method &&
      row.received_on === gift.receivedOn &&
      row.anonymous === gift.anonymous &&
      (await open(tx, DONATION_NOTE_LABEL, gift.id, row.note)) === gift.note;
    if (!same) {
      throw new GivingError("id_conflict");
    }
    const receipt =
      row.number === null || row.status === null
        ? null
        : { number: row.number, status: row.status };
    return {
      donationId: gift.id,
      paymentId: row.payment_id,
      receipt,
      legalNameMissing:
        receipt !== null && (await readReceiptIdentityIn(tx, scope)).legalName === null,
      repeated: true,
    };
  }

  async function donorOf(tx: AppTransaction, donor: ManualGiftDonor): Promise<Donor> {
    if (donor.kind === "none") {
      return { personId: null, name: null, email: null };
    }
    if (donor.kind === "other") {
      return { personId: null, name: donor.name, email: donor.email };
    }
    // The lock keeps the contact from being hidden before the gift is linked to them.
    const visible = await visiblePersonIds(tx, [donor.personId], {
      childView: "presence",
      lock: "share",
    });
    const read = visible.length === 0 ? null : await deps.contacts.read(tx, donor.personId);
    if (read === null) {
      throw new GivingError("contact_gone");
    }
    return {
      personId: donor.personId,
      name: oneLine(read.name),
      email: normaliseDonorEmail(read.email),
    };
  }

  /**
   * Whether a gift of this donor, amount and day is there already, online ones too. Names are
   * sealed, so they are compared here, over that day's gifts of that amount only.
   */
  async function looksRecorded(
    tx: AppTransaction,
    scope: LedgerScope,
    gift: ManualGiftFields,
    donor: Donor,
    emailIndex: Uint8Array | null,
  ): Promise<boolean> {
    const rows = await tx<
      {
        id: string;
        person_id: string | null;
        donor_name: Uint8Array | null;
        donor_email_bidx: Uint8Array | null;
      }[]
    >`
      select d.id::text as id, d.person_id::text as person_id, d.donor_name, d.donor_email_bidx
      from app.donations d
      join app.payments p
        on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
      where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
        and d.deleted_at is null and p.amount_cents = ${gift.amountCents}
        and p.status in ('paid', 'review', 'disputed')
        and coalesce(p.settled_at, p.created_at)
          >= (${gift.receivedOn}::date)::timestamp at time zone ${zone}
        and coalesce(p.settled_at, p.created_at)
          < ((${gift.receivedOn}::date) + 1)::timestamp at time zone ${zone}
    `;
    for (const row of rows) {
      if (donor.personId !== null && row.person_id === donor.personId) {
        return true;
      }
      if (emailIndex !== null) {
        if (
          row.donor_email_bidx !== null &&
          Buffer.from(emailIndex).equals(Buffer.from(row.donor_email_bidx))
        ) {
          return true;
        }
      } else if (
        row.donor_email_bidx === null &&
        sameName(await open(tx, DONOR_NAME_LABEL, row.id, row.donor_name), donor.name)
      ) {
        return true;
      }
    }
    return false;
  }

  async function write(
    tx: AppTransaction,
    scope: LedgerScope,
    gift: ManualGiftFields,
    enteredBy: string,
    at: { now: Date; today: string },
    hooks: AddGiftHooks,
  ): Promise<AddedGift> {
    // One gift of a community at a time: a retry finds the first, and the day's count is exact.
    await tx`
      select pg_advisory_xact_lock(
        hashtextextended('giving.manual:' || current_setting('app.community_id'), 0)
      )
    `;
    const before = await savedBefore(tx, scope, gift);
    if (before !== null) {
      return before;
    }
    const campaign = await tx`
      select 1 from app.giving_campaigns
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and id = ${gift.campaignId}::uuid and deleted_at is null
    `;
    if (campaign.length === 0) {
      throw new GivingError("campaign_gone");
    }
    const donor = await donorOf(tx, gift.donor);
    const emailIndex =
      donor.email === null
        ? null
        : await deps.sealer.index(tx, { purpose: DONOR_EMAIL_PURPOSE, value: donor.email });
    if (
      !gift.confirmDuplicate &&
      donor.name !== null &&
      (await looksRecorded(tx, scope, gift, donor, emailIndex))
    ) {
      throw new GivingError("likely_duplicate");
    }
    const [counted] = await tx<{ n: number }[]>`
      select count(*)::int as n from app.donations
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
        and entered_at >= (${at.today}::date)::timestamp at time zone ${zone}
        and entered_at < ((${at.today}::date) + 1)::timestamp at time zone ${zone}
    `;
    if ((counted?.n ?? 0) >= MANUAL_GIFTS_PER_DAY) {
      throw new GivingError("daily_limit");
    }
    // The receipt number is taken on this row, which a community without online giving may lack.
    await tx`
      insert into app.giving_settings (org_id, community_id)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid)
      on conflict do nothing
    `;

    // Now for a gift of today; noon of the day, in Giving's zone, for an earlier one.
    const [dated] = await tx<{ at: Date }[]>`
      select case when ${gift.receivedOn}::date = ${at.today}::date then ${at.now.toISOString()}::timestamptz
        else (${gift.receivedOn}::date + time '12:00') at time zone ${zone} end as at
    `;
    const receivedAt = new Date(dated!.at).toISOString();
    const paymentId = newId();
    const reference = `man_${paymentId.replaceAll("-", "")}`;
    await tx`
      insert into app.payments
        (org_id, community_id, id, reference, purpose, purpose_id, amount_cents, currency,
         provider, status, created_at, settled_at)
      values
        (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${paymentId}::uuid, ${reference},
         'donation', ${gift.id}::uuid, ${gift.amountCents}, 'aud', 'manual', 'paid',
         ${receivedAt}, ${receivedAt})
    `;
    const seal = async (label: string, value: string | null) =>
      value === null ? null : deps.sealer.seal(tx, { label, rowId: gift.id, value });
    await tx`
      insert into app.donations
        (org_id, community_id, id, campaign_id, payment_id, frequency, anonymous, donor_name,
         donor_email, donor_email_bidx, method, person_id, note, entered_by, entered_at)
      values
        (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${gift.id}::uuid,
         ${gift.campaignId}::uuid, ${paymentId}::uuid, 'once', ${gift.anonymous},
         ${await seal(DONOR_NAME_LABEL, donor.name)},
         ${await seal(DONOR_EMAIL_LABEL, donor.email)}, ${emailIndex}, ${gift.method},
         ${donor.personId}::uuid, ${await seal(DONATION_NOTE_LABEL, gift.note)},
         ${enteredBy}::uuid, ${at.now.toISOString()})
    `;
    let receipt: AddedGift["receipt"] = null;
    let legalNameMissing = false;
    if (donor.name !== null) {
      legalNameMissing = (await readReceiptIdentityIn(tx, scope)).legalName === null;
      const status =
        gift.emailReceipt && donor.email !== null && !legalNameMissing ? "pending" : "held";
      const written = await writeReceipt(
        tx,
        scope,
        { paymentId, donationId: gift.id, reference },
        status,
      );
      receipt = { number: written!.number, status };
    }
    await hooks.onCommitting?.(tx, { donationId: gift.id, paymentId });
    return { donationId: gift.id, paymentId, receipt, legalNameMissing, repeated: false };
  }

  return {
    async add(
      scope: LedgerScope,
      input: ManualGiftFields,
      enteredBy: string,
      hooks: AddGiftHooks = {},
    ): Promise<AddedGift> {
      if (![scope.orgId, scope.communityId, enteredBy].every((id) => UUID_RE.test(id))) {
        throw new GivingError("invalid_input");
      }
      const now = deps.now();
      const today = todayInZone(now, zone);
      const gift = parseManualGift(input, today);
      try {
        return await withAppTransaction(deps.sql, scope, (tx) =>
          write(tx, scope, gift, enteredBy, { now, today }, hooks),
        );
      } catch (error) {
        // The gift's id is the form's key, and another community of the organisation holds it.
        if ((error as { constraint_name?: unknown }).constraint_name === "donations_org_id_id_pk") {
          throw new GivingError("id_conflict");
        }
        throw error;
      }
    },
  };
}

export type ManualGiftsRepository = ReturnType<typeof createManualGiftsRepository>;
