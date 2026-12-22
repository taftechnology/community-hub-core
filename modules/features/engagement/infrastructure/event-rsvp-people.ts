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

/** One Activity Logs line for an RSVP: ids only, the title is joined when the line is read. */
export interface EventRsvpActivityInput {
  readonly personId: string;
  readonly eventId: string;
  readonly action: "added" | "removed" | "changed";
  readonly source: "staff" | "public" | "member" | "app_guest";
  /** The staff user, or null for a public or member RSVP. */
  readonly actorUserId: string | null;
  readonly now: Date;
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
  /**
   * Whether the person is an adult, not hidden, of the transaction's organisation and community.
   * Read FOR SHARE, by id only: no name or contact is decrypted, so a signed-out request can use it.
   */
  isVisibleAdult(tx: AppTransaction, personId: string): Promise<boolean>;
  /**
   * Writes the `event_rsvp` Activity Logs line inside the RSVP's own transaction, so the line
   * commits or rolls back with the RSVP. A minor or a hidden contact gets no line.
   */
  recordRsvpActivity(tx: AppTransaction, i: EventRsvpActivityInput): Promise<void>;
}
