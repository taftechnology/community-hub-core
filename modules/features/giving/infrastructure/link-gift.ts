// Linking a gift to a contact (spec 2026-12-31-gifts-by-hand). Who may see a contact is decided by
// the caller: everything here names one.
import type { Sql } from "postgres";

import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import { visiblePersonIds } from "@community-hub/people";

import { GivingError } from "../domain/error.js";
import type { GiftContacts } from "./add-gift.js";
import { DONOR_NAME_LABEL, type DonorSealer, type LedgerScope } from "./ledger.js";

/** The most other gifts of an address that one call links. */
export const LINK_MAX = 500;
/** The most different names shown for the other gifts of an address. */
const NAMES_MAX = 10;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GiftLink {
  /** `name` is null for a contact who has been deleted since. */
  readonly contact: { readonly personId: string; readonly name: string | null } | null;
  /** The other gifts from this gift's address that are linked to nobody, an erased donor's left out. */
  readonly sameEmail: { readonly count: number; readonly names: readonly string[] };
}

export interface LinkHooks {
  /** Runs in the transaction that changes the link. */
  readonly onCommitting?: (
    tx: AppTransaction,
    done: { donationIds: string[]; personId: string | null; before: string | null },
  ) => Promise<void>;
}

export interface GiftLinksDeps {
  readonly sql: Sql;
  readonly sealer: DonorSealer;
  readonly contacts: GiftContacts;
}

interface Target {
  id: string;
  recurring_id: string | null;
  person_id: string | null;
  donor_email_bidx: Uint8Array | null;
}

function checkIds(scope: LedgerScope, ...ids: string[]): void {
  if (![scope.orgId, scope.communityId, ...ids].every((id) => UUID_RE.test(id))) {
    throw new GivingError("invalid_input");
  }
}

async function targetOf(
  tx: AppTransaction,
  scope: LedgerScope,
  donationId: string,
): Promise<Target> {
  const [row] = await tx<Target[]>`
    select id::text as id, recurring_id::text as recurring_id, person_id::text as person_id,
           donor_email_bidx
    from app.donations
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and id = ${donationId}::uuid and deleted_at is null
  `;
  if (row === undefined) {
    throw new GivingError("not_found");
  }
  return row;
}

/** The gift, and the payments of its repeating gift that are unlinked or linked as it is. */
async function setOf(tx: AppTransaction, scope: LedgerScope, target: Target): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    select id::text as id from app.donations
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and deleted_at is null
      and (id = ${target.id}::uuid
        or (recurring_id = ${target.recurring_id}::uuid
          and (person_id is null or person_id = ${target.person_id}::uuid)))
    order by id
    for update
  `;
  return rows.map((row) => row.id);
}

export function createGiftLinksRepository(deps: GiftLinksDeps) {
  return {
    async read(scope: LedgerScope, donationId: string): Promise<GiftLink> {
      checkIds(scope, donationId);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const target = await targetOf(tx, scope, donationId);
        let contact: GiftLink["contact"] = null;
        if (target.person_id !== null) {
          const visible = await visiblePersonIds(tx, [target.person_id], { childView: "presence" });
          const read = visible.length === 0 ? null : await deps.contacts.read(tx, target.person_id);
          contact = { personId: target.person_id, name: read?.name ?? null };
        }
        if (target.donor_email_bidx === null) {
          return { contact, sameEmail: { count: 0, names: [] } };
        }
        const others = await tx<{ id: string; donor_name: Uint8Array | null }[]>`
          select d.id::text as id, d.donor_name
          from app.donations d
          join app.payments p
            on p.org_id = d.org_id and p.community_id = d.community_id and p.id = d.payment_id
          where d.org_id = ${scope.orgId}::uuid and d.community_id = ${scope.communityId}::uuid
            and d.deleted_at is null and d.person_id is null and not d.donor_erased
            and d.donor_email_bidx = ${Buffer.from(target.donor_email_bidx)}
            and d.id <> ${target.id}::uuid
            and (${target.recurring_id}::uuid is null
              or d.recurring_id is distinct from ${target.recurring_id}::uuid)
          order by p.created_at desc, d.id desc
        `;
        const names = new Set<string>();
        for (const other of others.slice(0, LINK_MAX)) {
          if (names.size === NAMES_MAX) {
            break;
          }
          const name =
            other.donor_name === null
              ? null
              : await deps.sealer.open(tx, {
                  label: DONOR_NAME_LABEL,
                  rowId: other.id,
                  bytes: other.donor_name,
                });
          if (name !== null) {
            names.add(name);
          }
        }
        return { contact, sameEmail: { count: others.length, names: [...names] } };
      });
    },

    /**
     * Links, changes or removes (`personId` null) the contact of a gift and of the payments of its
     * repeating gift. `includeSameEmail` also links the unlinked gifts of its address, newest
     * first, at most `LINK_MAX` a call; a linked gift is never relinked by it.
     */
    async link(
      scope: LedgerScope,
      input: { donationId: string; personId: string | null; includeSameEmail?: boolean },
      hooks: LinkHooks = {},
    ): Promise<{ linked: number; more: boolean }> {
      const { donationId, personId } = input;
      checkIds(scope, donationId, ...(personId === null ? [] : [personId]));
      return withAppTransaction(deps.sql, scope, async (tx) => {
        // The contact is locked before the gifts, the order an erasure takes them in.
        if (
          personId !== null &&
          (await visiblePersonIds(tx, [personId], { childView: "presence", lock: "share" }))
            .length === 0
        ) {
          throw new GivingError("contact_gone");
        }
        const target = await targetOf(tx, scope, donationId);
        const ids = await setOf(tx, scope, target);
        let more = false;
        if (
          input.includeSameEmail === true &&
          personId !== null &&
          target.donor_email_bidx !== null
        ) {
          const others = await tx<{ id: string }[]>`
            select id::text as id from app.donations
            where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
              and deleted_at is null and person_id is null and not donor_erased
              and donor_email_bidx = ${Buffer.from(target.donor_email_bidx)}
              and not (id = any(${ids}::uuid[]))
            order by entered_at desc nulls last, id desc
            limit ${LINK_MAX + 1}
            for update
          `;
          more = others.length > LINK_MAX;
          ids.push(...others.slice(0, LINK_MAX).map((row) => row.id));
        }
        await tx`
          update app.donations set person_id = ${personId}::uuid
          where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
            and id = any(${ids}::uuid[])
        `;
        await hooks.onCommitting?.(tx, {
          donationIds: ids,
          personId,
          before: target.person_id,
        });
        return { linked: ids.length, more };
      });
    },
  };
}

export type GiftLinksRepository = ReturnType<typeof createGiftLinksRepository>;
