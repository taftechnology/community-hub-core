import type { AppTransaction } from "@community-hub/db";

/** One adult contact returned by the RSVP people port. */
export interface EventRsvpContact {
  readonly name: string;
  readonly email: string | null;
  readonly phone: string | null;
}

export interface EventRsvpPeopleInput {
  personIds: string[];
  actorUserId: string;
  withDetails: boolean;
  lock?: "share";
}

/**
 * Reads visible adult contacts of the transaction's community.
 * A minor, a hidden contact and another community's contact are absent from the returned map.
 * `email` and `phone` are null unless `withDetails` is true; `lock: "share"` reads `FOR SHARE`.
 */
export interface EventRsvpPeoplePort {
  adultContacts(
    tx: AppTransaction,
    i: EventRsvpPeopleInput,
  ): Promise<Map<string, EventRsvpContact>>;
}
