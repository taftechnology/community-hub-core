import type { AppTransaction } from "@community-hub/db";

import type {
  EventRsvpActivityInput,
  EventRsvpContact,
  EventRsvpPeopleInput,
  EventRsvpPeoplePort,
} from "../../infrastructure/event-rsvp-people.js";

export interface FakePersonEntry {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
  readonly phone: string | null;
  readonly kind?: "adult" | "minor" | "hidden" | "foreign";
}

export interface FakePeopleCall {
  readonly personIds: readonly string[];
  readonly idCount: number;
  readonly actorUserId: string;
  readonly withDetails: boolean;
  readonly lock: "share" | undefined;
}

export interface FakePeoplePort extends EventRsvpPeoplePort {
  readonly calls: FakePeopleCall[];
  /** Every `recordRsvpActivity` call, as the repository made it. */
  readonly activity: EventRsvpActivityInput[];
  set(entry: FakePersonEntry): void;
  remove(id: string): void;
  clearCalls(): void;
}

/** Deterministic fake port for repository integration tests. */
export function createFakePeoplePort(initial: readonly FakePersonEntry[] = []): FakePeoplePort {
  const entries = new Map<string, FakePersonEntry>();
  for (const entry of initial) {
    entries.set(entry.id.toLowerCase(), entry);
  }
  const calls: FakePeopleCall[] = [];
  const activity: EventRsvpActivityInput[] = [];

  return {
    calls,
    activity,
    set(entry) {
      entries.set(entry.id.toLowerCase(), entry);
    },
    remove(id) {
      entries.delete(id.toLowerCase());
    },
    clearCalls() {
      calls.length = 0;
      activity.length = 0;
    },
    async isVisibleAdult(_tx: AppTransaction, personId: string) {
      const entry = entries.get(personId.toLowerCase());
      return entry !== undefined && (entry.kind ?? "adult") === "adult";
    },
    async recordRsvpActivity(_tx: AppTransaction, input: EventRsvpActivityInput) {
      activity.push({ ...input });
    },
    async adultContacts(_tx: AppTransaction, input: EventRsvpPeopleInput) {
      calls.push({
        personIds: [...input.personIds],
        idCount: input.personIds.length,
        actorUserId: input.actorUserId,
        withDetails: input.withDetails,
        lock: input.lock,
      });
      const result = new Map<string, EventRsvpContact>();
      for (const rawId of input.personIds) {
        const entry = entries.get(rawId.toLowerCase());
        if (entry === undefined || (entry.kind ?? "adult") !== "adult") {
          continue;
        }
        result.set(rawId, {
          name: entry.name,
          email: input.withDetails ? entry.email : null,
          phone: input.withDetails ? entry.phone : null,
        });
      }
      return result;
    },
  };
}
