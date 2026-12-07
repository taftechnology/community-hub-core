import type { KmsPort } from "@community-hub/crypto";
import type { AppTransaction } from "@community-hub/db";

import { PeopleError } from "../domain/error.js";
import { normaliseGender, type PersonGender } from "../domain/person.js";
import { openField } from "./person.js";
import { communityFieldKeys } from "./person-keys.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ReadRosterContactsInput = {
  personIds: string[];
};

// One adult's contact details for a roster file. A value that was never recorded is null.
export type RosterContact = {
  personId: string;
  email: string | null;
  phone: string | null;
  gender: PersonGender | null;
  address: string | null;
};

// The email, phone, gender and address of the requested adults, decrypted with the community key.
// A minor is never read: a child has no row in the answer, whatever view the caller has, and no
// household key is opened. A contact that is hidden, or in another community or organisation, has
// no row either. No audit row is written here: the roster export writes its own one event.
export async function readRosterContacts(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: ReadRosterContactsInput,
): Promise<RosterContact[]> {
  if (
    typeof input !== "object" ||
    input === null ||
    !Array.isArray(input.personIds) ||
    input.personIds.some((id) => typeof id !== "string" || !UUID_RE.test(id))
  ) {
    throw new PeopleError("invalid_input");
  }

  const ids = [...new Set(input.personIds)];
  if (ids.length === 0) {
    return [];
  }

  const rows = await tx<
    {
      id: string;
      email: Uint8Array | null;
      phone: Uint8Array | null;
      gender: Uint8Array | null;
      address: Uint8Array | null;
    }[]
  >`
    select id::text as id, email, phone, gender, address
    from app.persons
    where id = any(${ids}::uuid[])
      and is_minor = false
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
    order by id asc
  `;
  if (rows.length === 0) {
    return [];
  }

  const communityRows = await tx<{ value: string }[]>`
    select current_setting('app.community_id') as value
  `;
  const communityId = communityRows[0]?.value;
  if (communityId === undefined || communityId.length === 0) {
    throw new Error("tenant setting is missing");
  }

  const keys = await communityFieldKeys(tx, kms, keyArn);
  const contacts: RosterContact[] = [];
  for (const row of rows) {
    const rawGender = await openField(
      row.gender,
      keys.enc,
      row.id,
      communityId,
      "people.person_gender",
    );
    contacts.push({
      personId: row.id,
      email: await openField(row.email, keys.enc, row.id, communityId, "people.email"),
      phone: await openField(row.phone, keys.enc, row.id, communityId, "people.phone"),
      gender: rawGender === null ? null : normaliseGender(rawGender),
      address: await openField(row.address, keys.enc, row.id, communityId, "people.person_address"),
    });
  }
  return contacts;
}
