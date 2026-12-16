import type { KmsPort } from "@community-hub/crypto";
import type { AppTransaction } from "@community-hub/db";
import type {
  EventRsvpActivityInput,
  EventRsvpContact,
  EventRsvpPeopleInput,
  EventRsvpPeoplePort,
} from "@community-hub/engagement";
import {
  PeopleError,
  readRosterContacts,
  readRosterNames,
  recordPersonActivity,
  visiblePersonIds,
} from "@community-hub/people";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Dependencies needed to build the real RSVP people port. */
export type EventRsvpPeopleDeps = {
  readonly kms: KmsPort;
  readonly keyArn: string;
};

function formatFullName(givenName: string, familyName: string): string {
  return [givenName.trim(), familyName.trim()].filter((part) => part.length > 0).join(" ");
}

/**
 * Builds the real `EventRsvpPeoplePort` backed by `@community-hub/people` public reads.
 * Returns visible adult contacts of the transaction's community only; minors, hidden contacts
 * and contacts of other communities or organisations are omitted.
 */
export function createEventRsvpPeoplePort(deps: EventRsvpPeopleDeps): EventRsvpPeoplePort {
  return {
    async adultContacts(
      tx: AppTransaction,
      i: EventRsvpPeopleInput,
    ): Promise<Map<string, EventRsvpContact>> {
      if (typeof i.actorUserId !== "string" || !UUID_RE.test(i.actorUserId)) {
        throw new PeopleError("invalid_input");
      }
      if (i.lock !== undefined && i.lock !== "share") {
        throw new PeopleError("invalid_input");
      }

      const visibleIds = await visiblePersonIds(tx, i.personIds, {
        childView: "presence",
        ...(i.lock === undefined ? {} : { lock: i.lock }),
      });
      if (visibleIds.length === 0) {
        return new Map();
      }

      const roster = await readRosterNames(tx, deps.kms, deps.keyArn, {
        personIds: visibleIds,
        childView: "presence",
        actorUserId: i.actorUserId,
      });
      if (roster.adults.length === 0) {
        return new Map();
      }

      const detailsById = new Map<string, { email: string | null; phone: string | null }>();
      if (i.withDetails) {
        const contacts = await readRosterContacts(tx, deps.kms, deps.keyArn, {
          personIds: roster.adults.map((adult) => adult.personId),
        });
        for (const contact of contacts) {
          detailsById.set(contact.personId, {
            email: contact.email,
            phone: contact.phone,
          });
        }
      }

      const result = new Map<string, EventRsvpContact>();
      for (const adult of roster.adults) {
        const details = i.withDetails ? detailsById.get(adult.personId) : undefined;
        result.set(adult.personId, {
          name: formatFullName(adult.givenName, adult.familyName),
          email: details?.email ?? null,
          phone: details?.phone ?? null,
        });
      }
      return result;
    },

    async isVisibleAdult(tx: AppTransaction, personId: string): Promise<boolean> {
      if (typeof personId !== "string" || !UUID_RE.test(personId)) {
        throw new PeopleError("invalid_input");
      }
      const visible = await visiblePersonIds(tx, [personId], {
        childView: "presence",
        lock: "share",
      });
      return visible.length === 1;
    },

    async recordRsvpActivity(tx: AppTransaction, i: EventRsvpActivityInput): Promise<void> {
      // Ids only: the event title is joined when the line is read. A minor or a hidden contact
      // gets no line (the writer answers false), which is not an error for the RSVP.
      await recordPersonActivity(tx, {
        personId: i.personId,
        kind: "event_rsvp",
        actorUserId: i.actorUserId,
        now: i.now,
        detail: { eventId: i.eventId, action: i.action, source: i.source },
      });
    },
  };
}
