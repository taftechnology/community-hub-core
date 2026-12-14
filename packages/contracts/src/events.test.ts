import { describe, expect, it } from "vitest";

import { eventsCollectionItem } from "./events.js";

const ID = "00000000-0000-4000-8000-000000000001";
const ID_2 = "00000000-0000-4000-8000-000000000002";
const ID_3 = "00000000-0000-4000-8000-000000000003";
const ID_4 = "00000000-0000-4000-8000-000000000004";

const physicalItem = {
  id: ID,
  title: "Parish Picnic",
  description: "Bring a plate to share.",
  categories: ["Community", "Social"],
  tags: ["family", "outdoor"],
  startDate: "2026-06-12",
  startTime: "11:30",
  endDate: "2026-06-12",
  endTime: "14:30",
  locationType: "physical",
  address: "12 Church St",
  city: "Sydney",
  state: "NSW",
  postcode: "2000",
  capacity: 100,
  requireRsvp: true,
  externalTicketingUrl: "https://example.org/tickets",
  videoUrl: "https://example.org/video",
} as const;

const onlineItem = {
  id: ID_2,
  title: "Evening Study",
  categories: ["Study"],
  tags: [],
  startDate: "2026-06-13",
  endDate: "2026-06-13",
  locationType: "online",
  onlinePlatform: "Zoom",
  meetingLink: "https://example.org/meet",
  requireRsvp: true,
} as const;

const hybridItem = {
  id: ID_3,
  title: "Annual Meeting",
  description: "In the hall and online.",
  categories: ["Governance"],
  tags: ["members"],
  startDate: "2026-06-14",
  startTime: "19:00",
  endDate: "2026-06-14",
  endTime: "21:00",
  locationType: "hybrid",
  address: "12 Church St",
  city: "Sydney",
  state: "NSW",
  postcode: "2000",
  onlinePlatform: "Microsoft Teams",
  meetingLink: "https://example.org/teams",
  capacity: 150,
  requireRsvp: false,
} as const;

const minimalItem = {
  id: ID_4,
  title: "Morning Prayer",
  categories: ["Prayer"],
  tags: [],
  startDate: "2026-06-15",
  endDate: "2026-06-15",
  locationType: "physical",
  requireRsvp: false,
} as const;

describe("events collection item contract", () => {
  it("pin 80: eventsCollectionItem is strict and refuses extra, internal, RSVP or image keys", () => {
    expect(eventsCollectionItem.safeParse(physicalItem).success).toBe(true);
    expect(eventsCollectionItem.safeParse(onlineItem).success).toBe(true);
    expect(eventsCollectionItem.safeParse(hybridItem).success).toBe(true);
    expect(eventsCollectionItem.safeParse(minimalItem).success).toBe(true);

    for (const extra of [
      "author",
      "authorUserId",
      "status",
      "views",
      "publishAt",
      "image",
      "banner",
      "bannerUrl",
      "gallery",
      "photo",
      "organiser",
      "rsvps",
      "seatsLeft",
      "seatsTaken",
      "rsvpTotal",
      "orgId",
      "communityId",
      "createdAt",
      "updatedAt",
      "guardian_notes",
      "extra",
    ]) {
      expect(eventsCollectionItem.safeParse({ ...physicalItem, [extra]: "x" }).success, extra).toBe(
        false,
      );
      expect(eventsCollectionItem.safeParse({ ...onlineItem, [extra]: null }).success, extra).toBe(
        false,
      );
    }
  });

  it("optional fields may be omitted and are refused when null", () => {
    expect(eventsCollectionItem.safeParse(minimalItem).success).toBe(true);
    for (const optionalKey of [
      "description",
      "startTime",
      "endTime",
      "address",
      "city",
      "state",
      "postcode",
      "onlinePlatform",
      "meetingLink",
      "capacity",
      "externalTicketingUrl",
      "videoUrl",
    ]) {
      expect(
        eventsCollectionItem.safeParse({ ...minimalItem, [optionalKey]: null }).success,
        optionalKey,
      ).toBe(false);
    }
  });

  it("the id is a UUID and required fields cannot be omitted", () => {
    expect(eventsCollectionItem.safeParse({ ...minimalItem, id: "not-an-id" }).success).toBe(false);
    for (const key of Object.keys(minimalItem)) {
      const { [key as keyof typeof minimalItem]: _dropped, ...rest } = minimalItem;
      void _dropped;
      expect(eventsCollectionItem.safeParse(rest).success, key).toBe(false);
    }
  });

  it("each link is https when present and refuses http, javascript, protocol-relative, credentials and over-long links", () => {
    for (const field of ["meetingLink", "externalTicketingUrl", "videoUrl"] as const) {
      expect(
        eventsCollectionItem.safeParse({ ...minimalItem, [field]: "https://example.org/a?b=1" })
          .success,
        `${field} valid`,
      ).toBe(true);
      expect(
        eventsCollectionItem.safeParse({ ...minimalItem, [field]: "https://example.org/" }).success,
        `${field} root`,
      ).toBe(true);
      for (const bad of [
        "http://example.org",
        "ftp://example.org",
        "javascript:alert(1)",
        "//example.org",
        "https://",
        "https://user:pw@example.org",
        `https://example.org/${"a".repeat(2_048)}`,
        null,
      ]) {
        expect(
          eventsCollectionItem.safeParse({ ...minimalItem, [field]: bad }).success,
          `${field} ${String(bad)}`,
        ).toBe(false);
      }
    }
  });

  it("locationType, dates, times, capacity and requireRsvp are closed or shaped", () => {
    expect(
      eventsCollectionItem.safeParse({ ...minimalItem, locationType: "virtual" }).success,
    ).toBe(false);
    for (const locationType of ["physical", "online", "hybrid"]) {
      expect(eventsCollectionItem.safeParse({ ...minimalItem, locationType }).success).toBe(true);
    }
    expect(eventsCollectionItem.safeParse({ ...minimalItem, title: "" }).success).toBe(false);
    expect(
      eventsCollectionItem.safeParse({ ...minimalItem, startDate: "15/06/2026" }).success,
    ).toBe(false);
    expect(eventsCollectionItem.safeParse({ ...minimalItem, endDate: "15/06/2026" }).success).toBe(
      false,
    );
    expect(eventsCollectionItem.safeParse({ ...minimalItem, startTime: "25:00" }).success).toBe(
      false,
    );
    expect(eventsCollectionItem.safeParse({ ...minimalItem, endTime: "11:30:00" }).success).toBe(
      false,
    );
    expect(eventsCollectionItem.safeParse({ ...minimalItem, capacity: 0 }).success).toBe(false);
    expect(eventsCollectionItem.safeParse({ ...minimalItem, capacity: 100_001 }).success).toBe(
      false,
    );
    expect(eventsCollectionItem.safeParse({ ...minimalItem, capacity: 1.5 }).success).toBe(false);
    expect(eventsCollectionItem.safeParse({ ...minimalItem, capacity: 1 }).success).toBe(true);
    expect(eventsCollectionItem.safeParse({ ...minimalItem, capacity: 100_000 }).success).toBe(
      true,
    );
    expect(eventsCollectionItem.safeParse({ ...minimalItem, requireRsvp: "yes" }).success).toBe(
      false,
    );
  });
});
