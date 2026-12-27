import { describe, expect, it } from "vitest";

import {
  EVENT_ACTIONS,
  EVENT_ADDRESS_MAX,
  EVENT_CAPACITY_MAX,
  EVENT_CITY_MAX,
  EVENT_CONFLICT_CODES,
  EVENT_DESCRIPTION_MAX,
  EVENT_ERROR_CODES,
  EVENT_HTTP_ERROR_CODES,
  EVENT_LIFECYCLES,
  EVENT_LINK_MAX,
  EVENT_LIST_ITEM_MAX,
  EVENT_LIST_MAX,
  EVENT_LOCATION_TYPES,
  EVENT_ONLINE_PLATFORM_MAX,
  EVENT_PAGE_MAX,
  EVENT_PAGE_SIZE,
  EVENT_POSTCODE_MAX,
  EVENT_SEARCH_MAX,
  EVENT_STATE_MAX,
  EVENT_STATUSES,
  EVENT_TITLE_MAX,
  RSVP_PAGE_SIZE,
  RSVP_ROW_KINDS,
  RSVP_SOURCES,
  RSVP_STATUSES,
  eventDetail,
  eventRow,
  eventRsvpsAddBody,
  eventRsvpsDeleteBody,
  eventRsvpsDeleteResponse,
  eventRsvpsExportBody,
  eventRsvpsListBody,
  eventsCollectionItem,
  eventsCreateBody,
  eventsDeleteBody,
  eventsDeleteResponse,
  eventsDuplicateBody,
  eventsErrorBody,
  eventsExportBody,
  eventsGetBody,
  eventRecentRow,
  eventsListBody,
  eventsListResponse,
  eventsRecentBody,
  eventsRecentResponse,
  eventsUnpublishBody,
  eventsUpdateBody,
  eventsViewBody,
  rsvpRow,
  rsvpStats,
  rsvpsListResponse,
} from "./events.js";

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

const SLUG = "parish-of-st-mary";
const ZONE = "Australia/Sydney";
const VERSION = "2026-12-12T02:00:00.000Z";
const PERSON_ID = "00000000-0000-4000-8000-000000000011";
const RSVP_ID = "00000000-0000-4000-8000-000000000022";

const createPublish = {
  communitySlug: SLUG,
  timeZone: ZONE,
  title: "Parish Picnic",
  description: "Bring a plate to share.",
  categories: ["Community", "Social"],
  tags: ["family", "outdoor"],
  startDate: "2026-12-20",
  startTime: "11:30",
  endDate: "2026-12-20",
  endTime: "14:30",
  locationType: "physical" as const,
  address: "12 Church St",
  city: "Parramatta",
  state: "NSW",
  postcode: "2150",
  capacity: 120,
  requireRsvp: true,
  externalTicketingUrl: "https://example.org/tickets",
  videoUrl: "https://example.org/video",
  action: "publish" as const,
};

const createDraft = {
  communitySlug: SLUG,
  timeZone: ZONE,
  title: "Draft Gathering",
  action: "draft" as const,
};

const updatePublish = {
  ...createPublish,
  id: ID,
  expectedUpdatedAt: VERSION,
};

const oneEvent = { communitySlug: SLUG, timeZone: ZONE, id: ID };

const ROUTE_BODIES = [
  ["list", eventsListBody, { communitySlug: SLUG, timeZone: ZONE }],
  ["get", eventsGetBody, oneEvent],
  ["view", eventsViewBody, oneEvent],
  ["export", eventsExportBody, { communitySlug: SLUG, timeZone: ZONE }],
  ["create", eventsCreateBody, createPublish],
  ["update", eventsUpdateBody, updatePublish],
  ["unpublish", eventsUnpublishBody, { ...oneEvent, expectedUpdatedAt: VERSION }],
  ["duplicate", eventsDuplicateBody, oneEvent],
  ["delete", eventsDeleteBody, { communitySlug: SLUG, id: ID }],
  ["rsvps/list", eventRsvpsListBody, { communitySlug: SLUG, timeZone: ZONE, eventId: ID }],
  ["rsvps/export", eventRsvpsExportBody, { communitySlug: SLUG, timeZone: ZONE, eventId: ID }],
  [
    "rsvps/add",
    eventRsvpsAddBody,
    { communitySlug: SLUG, eventId: ID, personId: PERSON_ID, status: "attending" },
  ],
  ["rsvps/delete", eventRsvpsDeleteBody, { communitySlug: SLUG, eventId: ID, rsvpId: RSVP_ID }],
] as const;

describe("event contracts constants", () => {
  it("exports all limits, enums and error codes", () => {
    expect(EVENT_TITLE_MAX).toBe(255);
    expect(EVENT_DESCRIPTION_MAX).toBe(5_000);
    expect(EVENT_LIST_MAX).toBe(20);
    expect(EVENT_LIST_ITEM_MAX).toBe(50);
    expect(EVENT_LINK_MAX).toBe(2_048);
    expect(EVENT_ADDRESS_MAX).toBe(255);
    expect(EVENT_CITY_MAX).toBe(255);
    expect(EVENT_STATE_MAX).toBe(255);
    expect(EVENT_POSTCODE_MAX).toBe(20);
    expect(EVENT_ONLINE_PLATFORM_MAX).toBe(255);
    expect(EVENT_CAPACITY_MAX).toBe(100_000);
    expect(EVENT_PAGE_MAX).toBe(100_000);
    expect(EVENT_SEARCH_MAX).toBe(200);
    expect(EVENT_PAGE_SIZE).toBe(25);
    expect(RSVP_PAGE_SIZE).toBe(50);
    expect(EVENT_STATUSES).toEqual(["draft", "scheduled", "published"]);
    expect(EVENT_LIFECYCLES).toEqual(["upcoming", "ongoing", "completed"]);
    expect(EVENT_LOCATION_TYPES).toEqual(["physical", "online", "hybrid"]);
    expect(EVENT_ACTIONS).toEqual(["draft", "publish"]);
    expect(RSVP_STATUSES).toEqual(["attending", "maybe", "pending", "declined"]);
    expect(RSVP_SOURCES).toEqual(["staff", "public", "member", "app_guest"]);
    expect(RSVP_ROW_KINDS).toEqual(["contact", "removed"]);
    expect(EVENT_CONFLICT_CODES).toEqual([
      "stale",
      "full",
      "duplicate",
      "not_open",
      "limit",
      "capacity_below_seats",
    ]);
    expect(EVENT_ERROR_CODES).toEqual([
      "invalid_input",
      "not_found",
      "stale",
      "full",
      "duplicate",
      "not_open",
      "limit",
      "capacity_below_seats",
      "too_many_rows",
      "confirm_no_children",
      "picture_invalid",
      "pictures_failed",
    ]);
    expect(EVENT_HTTP_ERROR_CODES).toEqual([
      "stale",
      "full",
      "duplicate",
      "not_open",
      "limit",
      "capacity_below_seats",
      "too_many_rows",
      "confirm_no_children",
      "picture_invalid",
      "pictures_failed",
    ]);
  });
});

describe("event request bodies", () => {
  it("parses the positive control of every one of the thirteen routes", () => {
    for (const [name, schema, body] of ROUTE_BODIES) {
      expect(schema.safeParse(body).success, name).toBe(true);
    }
    expect(eventsCreateBody.safeParse(createDraft).success).toBe(true);
  });

  it("refuses extra, organisation, community or forged fields across every body", () => {
    for (const [name, schema, body] of ROUTE_BODIES) {
      expect(schema.safeParse(body).success, name).toBe(true);
      for (const field of ["orgId", "organisationId", "communityId", "extra"]) {
        expect(schema.safeParse({ ...body, [field]: ID }).success, `${name} ${field}`).toBe(false);
      }
    }

    for (const forged of [
      "status",
      "authorUserId",
      "author",
      "organiser",
      "views",
      "price",
      "ticketType",
      "ticketTypes",
      "currency",
      "image",
      "bannerUrl",
      "gallery",
      "recipients",
      "sendNotifications",
      "seatsTaken",
      "rsvpTotal",
      "createdAt",
      "updatedAt",
    ]) {
      expect(
        eventsCreateBody.safeParse({ ...createPublish, [forged]: "x" }).success,
        `create ${forged}`,
      ).toBe(false);
      expect(
        eventsUpdateBody.safeParse({ ...updatePublish, [forged]: "x" }).success,
        `update ${forged}`,
      ).toBe(false);
    }
    expect(eventsCreateBody.safeParse({ ...createPublish, id: ID }).success).toBe(false);

    const validAdd = { communitySlug: SLUG, eventId: ID, personId: PERSON_ID, status: "attending" };
    expect(eventRsvpsAddBody.safeParse(validAdd).success).toBe(true);
    for (const forged of ["guest", "name", "email", "phone", "timeZone", "extra"]) {
      expect(
        eventRsvpsAddBody.safeParse({ ...validAdd, [forged]: { name: "Guest" } }).success,
        `rsvps/add ${forged}`,
      ).toBe(false);
    }
  });

  it("checks title in code points, description, categories and tags limits", () => {
    const draft = (over: Record<string, unknown>) =>
      eventsCreateBody.safeParse({ ...createDraft, ...over }).success;
    expect(draft({ title: "x".repeat(255) })).toBe(true);
    expect(draft({ title: "x".repeat(256) })).toBe(false);
    expect(draft({ title: "\u{1F600}".repeat(255) })).toBe(true);
    expect(draft({ title: "\u{1F600}".repeat(256) })).toBe(false);
    expect(draft({ title: "" })).toBe(false);
    expect(draft({ title: "   " })).toBe(false);
    expect(draft({ title: ` ${"x".repeat(255)} ` })).toBe(true);

    expect(draft({ description: "\u{1F600}".repeat(5_000) })).toBe(true);
    expect(draft({ description: "\u{1F600}".repeat(5_001) })).toBe(false);
    expect(draft({ description: null })).toBe(true);

    expect(draft({ categories: Array.from({ length: 20 }, (_, i) => `C${i}`) })).toBe(true);
    expect(draft({ categories: Array.from({ length: 21 }, (_, i) => `C${i}`) })).toBe(false);
    expect(draft({ categories: ["\u{1F600}".repeat(50)] })).toBe(true);
    expect(draft({ categories: ["\u{1F600}".repeat(51)] })).toBe(false);

    expect(draft({ tags: Array.from({ length: 20 }, (_, i) => `T${i}`) })).toBe(true);
    expect(draft({ tags: Array.from({ length: 21 }, (_, i) => `T${i}`) })).toBe(false);
    expect(draft({ tags: ["\u{1F600}".repeat(50)] })).toBe(true);
    expect(draft({ tags: ["\u{1F600}".repeat(51)] })).toBe(false);
  });

  it("checks https links, capacity, dates/times, location requirements and publishAt", () => {
    const pub = (over: Record<string, unknown>) =>
      eventsCreateBody.safeParse({ ...createPublish, ...over }).success;

    for (const field of ["meetingLink", "externalTicketingUrl", "videoUrl"] as const) {
      expect(pub({ [field]: "https://example.org/a?b=1" })).toBe(true);
      expect(pub({ [field]: "http://example.org" })).toBe(false);
      expect(pub({ [field]: "javascript:alert(1)" })).toBe(false);
      expect(pub({ [field]: "//example.org" })).toBe(false);
      expect(pub({ [field]: "https://user:pw@example.org" })).toBe(false);
      expect(pub({ [field]: "https://exa mple.org" })).toBe(false);
      expect(pub({ [field]: `https://example.org/${"a".repeat(2_048)}` })).toBe(false);
    }

    expect(pub({ capacity: 1 })).toBe(true);
    expect(pub({ capacity: 100_000 })).toBe(true);
    expect(pub({ capacity: null })).toBe(true);
    expect(pub({ capacity: 0 })).toBe(false);
    expect(pub({ capacity: -1 })).toBe(false);
    expect(pub({ capacity: 100_001 })).toBe(false);
    expect(pub({ capacity: 1.5 })).toBe(false);

    // Date and time rules on publish and draft
    expect(pub({ startDate: "2026-12-20", endDate: "2026-12-19" })).toBe(false);
    expect(
      pub({ startDate: "2026-12-20", endDate: "2026-12-20", startTime: "14:00", endTime: "14:00" }),
    ).toBe(false);
    expect(pub({ startDate: "2026-02-30" })).toBe(false);
    expect(pub({ startTime: "25:00" })).toBe(false);
    expect(
      eventsCreateBody.safeParse({
        ...createDraft,
        startDate: "2026-12-20",
        endDate: "2026-12-19",
      }).success,
    ).toBe(false);

    // Required publish fields
    expect(pub({ description: null })).toBe(false);
    expect(pub({ description: "   " })).toBe(false);
    expect(pub({ categories: [] })).toBe(false);
    expect(pub({ startDate: null })).toBe(false);
    expect(pub({ startTime: null })).toBe(false);
    expect(pub({ endDate: null })).toBe(false);
    expect(pub({ endTime: null })).toBe(false);
    expect(pub({ address: null })).toBe(false);
    expect(pub({ city: null })).toBe(false);
    expect(pub({ state: null })).toBe(false);
    expect(pub({ postcode: null })).toBe(false);

    expect(
      pub({
        locationType: "online",
        address: null,
        city: null,
        state: null,
        postcode: null,
        onlinePlatform: "Zoom",
        meetingLink: "https://example.org/zoom",
      }),
    ).toBe(true);
    expect(
      pub({
        locationType: "online",
        onlinePlatform: null,
        meetingLink: "https://example.org/zoom",
      }),
    ).toBe(false);
    expect(
      pub({
        locationType: "online",
        onlinePlatform: "Zoom",
        meetingLink: null,
      }),
    ).toBe(false);

    // publishAt
    expect(pub({ publishAt: "2026-12-25T00:00:00Z" })).toBe(true);
    expect(pub({ publishAt: null })).toBe(true);
    expect(pub({ publishAt: "not-an-instant" })).toBe(false);
    expect(
      eventsCreateBody.safeParse({ ...createDraft, publishAt: "2026-12-25T00:00:00Z" }).success,
    ).toBe(false);
    expect(eventsCreateBody.safeParse({ ...createDraft, publishAt: null }).success).toBe(true);
  });

  it("validates timeZone on the ten time-zone routes and rejects it where omitted", () => {
    for (const [name, schema, body] of ROUTE_BODIES) {
      if ("timeZone" in body) {
        expect(schema.safeParse({ ...body, timeZone: "America/Los_Angeles" }).success, name).toBe(
          true,
        );
        expect(schema.safeParse({ ...body, timeZone: "Not/AZone" }).success, name).toBe(false);
        expect(schema.safeParse({ ...body, timeZone: "" }).success, name).toBe(false);
      } else {
        expect(schema.safeParse({ ...body, timeZone: ZONE }).success, name).toBe(false);
      }
    }
  });

  it("validates list and export filters, paging and RSVP inputs", () => {
    expect(
      eventsListBody.safeParse({
        communitySlug: SLUG,
        timeZone: ZONE,
        search: "50%",
        category: "Social",
        status: "scheduled",
        lifecycle: "upcoming",
        page: 100_000,
      }).success,
    ).toBe(true);
    expect(eventsListBody.safeParse({ communitySlug: SLUG, timeZone: ZONE, page: 0 }).success).toBe(
      false,
    );
    expect(
      eventsListBody.safeParse({ communitySlug: SLUG, timeZone: ZONE, page: 100_001 }).success,
    ).toBe(false);
    expect(
      eventsListBody.safeParse({ communitySlug: SLUG, timeZone: ZONE, search: "x".repeat(201) })
        .success,
    ).toBe(false);
    expect(
      eventsExportBody.safeParse({ communitySlug: SLUG, timeZone: ZONE, page: 1 }).success,
    ).toBe(false);

    expect(
      eventRsvpsListBody.safeParse({
        communitySlug: SLUG,
        timeZone: ZONE,
        eventId: ID,
        status: "maybe",
        search: "sam",
        page: 2,
      }).success,
    ).toBe(true);
    expect(
      eventRsvpsListBody.safeParse({ communitySlug: SLUG, timeZone: ZONE, eventId: ID, page: 0 })
        .success,
    ).toBe(false);
    expect(
      eventRsvpsExportBody.safeParse({
        communitySlug: SLUG,
        timeZone: ZONE,
        eventId: ID,
        page: 1,
      }).success,
    ).toBe(false);
    expect(
      eventRsvpsAddBody.safeParse({
        communitySlug: SLUG,
        eventId: ID,
        personId: "not-a-uuid",
        status: "attending",
      }).success,
    ).toBe(false);
    expect(
      eventRsvpsAddBody.safeParse({
        communitySlug: SLUG,
        eventId: ID,
        personId: PERSON_ID,
        status: "going",
      }).success,
    ).toBe(false);
  });
});

const sampleRow = {
  id: ID,
  title: "Parish Picnic",
  categories: ["Community"],
  status: "published" as const,
  lifecycle: "upcoming" as const,
  startDate: "2026-12-20",
  startTime: "11:30",
  endDate: "2026-12-20",
  endTime: "14:30",
  locationType: "physical" as const,
  address: "12 Church St",
  city: "Sydney",
  state: "NSW",
  onlinePlatform: null,
  capacity: 120,
  seatsTaken: 12,
  rsvpTotal: 15,
  views: 3,
  organiser: "Ada Testwoman",
  createdAt: VERSION,
  updatedAt: VERSION,
};

const sampleDetail = {
  ...sampleRow,
  banner: null,
  gallery: [],
  description: "Bring a plate.",
  tags: ["family"],
  postcode: "2000",
  meetingLink: null,
  requireRsvp: true,
  externalTicketingUrl: null,
  videoUrl: null,
  publishAt: VERSION,
};

const sampleRsvp = {
  id: RSVP_ID,
  kind: "contact" as const,
  name: "Sam Example",
  email: "sam@example.test",
  phone: "0491 570 156",
  status: "attending" as const,
  appliedAt: "2026-12-12",
  source: "staff" as const,
};

describe("event pictures on the admin routes", () => {
  const picture = { fileId: RSVP_ID, alt: "Tables under trees" };
  const body = ROUTE_BODIES.find(([name]) => name === "create")?.[2] as Record<string, unknown>;
  const takes = (extra: Record<string, unknown>) =>
    eventsCreateBody.safeParse({ ...body, ...extra }).success;

  it("takes a banner, up to 12 gallery pictures and the confirmation", () => {
    expect(takes({ banner: picture, gallery: [], noChildrenConfirmed: true })).toBe(true);
    expect(takes({ banner: null })).toBe(true);
    expect(takes({ banner: { fileId: RSVP_ID } })).toBe(true);
    expect(takes({ gallery: Array.from({ length: 12 }, () => picture) })).toBe(true);
    expect(takes({ banner: { fileId: RSVP_ID, alt: "😀".repeat(200) } })).toBe(true);
  });

  it("refuses a 13th picture, a long description, an unticked box and any other key", () => {
    expect(takes({ gallery: Array.from({ length: 13 }, () => picture) })).toBe(false);
    expect(takes({ gallery: null })).toBe(false);
    expect(takes({ banner: { fileId: RSVP_ID, alt: "x".repeat(201) } })).toBe(false);
    expect(takes({ banner: { fileId: "no" } })).toBe(false);
    expect(takes({ banner: { ...picture, url: "https://example.org/a.jpg" } })).toBe(false);
    expect(takes({ noChildrenConfirmed: false })).toBe(false);
  });

  it("answers each picture with its private link and whether it is confirmed", () => {
    const shown = { ...picture, confirmed: false, url: "https://example.org/signed" };
    expect(eventDetail.safeParse({ ...sampleDetail, banner: null, gallery: [shown] }).success).toBe(
      true,
    );
    // Null when the caller may not see it, or the link could not be made.
    expect(
      eventDetail.safeParse({ ...sampleDetail, banner: { ...shown, url: null } }).success,
    ).toBe(true);
    const noLink: Record<string, unknown> = { ...shown };
    delete noLink.url;
    expect(eventDetail.safeParse({ ...sampleDetail, banner: noLink }).success).toBe(false);
    expect(
      eventDetail.safeParse({ ...sampleDetail, banner: { ...shown, publicObjectKey: "k" } })
        .success,
    ).toBe(false);
    expect(eventRow.safeParse({ ...sampleRow, banner: null }).success).toBe(false);
    for (const field of ["banner", "gallery", "noChildrenConfirmed"]) {
      expect(eventsErrorBody.safeParse({ error: "picture_invalid", field }).success).toBe(true);
    }
    expect(eventsErrorBody.safeParse({ error: "stale", field: "title" }).success).toBe(false);
  });
});

describe("event pictures in the website collection", () => {
  const item = {
    id: RSVP_ID,
    title: "Picnic",
    categories: [],
    tags: [],
    startDate: "2026-12-20",
    endDate: "2026-12-20",
    locationType: "online" as const,
    requireRsvp: false,
  };
  const picture = { url: "https://cdn.example.test/public/a.jpg" };

  it("takes a banner and a gallery, each an https address and an optional description", () => {
    expect(eventsCollectionItem.safeParse(item).success).toBe(true);
    expect(
      eventsCollectionItem.safeParse({
        ...item,
        banner: { ...picture, alt: "A hall" },
        gallery: Array.from({ length: 12 }, () => picture),
      }).success,
    ).toBe(true);
  });

  it("refuses anything else about a picture", () => {
    for (const extra of [
      { banner: null },
      { banner: { ...picture, fileId: RSVP_ID } },
      { banner: { url: "http://cdn.example.test/a.jpg" } },
      { gallery: Array.from({ length: 13 }, () => picture) },
      { image: picture.url },
    ]) {
      expect(eventsCollectionItem.safeParse({ ...item, ...extra }).success).toBe(false);
    }
  });
});

describe("event responses", () => {
  it("parses strict event rows, details, list responses, delete responses and error bodies", () => {
    expect(eventRow.safeParse(sampleRow).success).toBe(true);
    expect(eventRow.safeParse({ ...sampleRow, lifecycle: null, status: "draft" }).success).toBe(
      true,
    );
    expect(eventRow.safeParse({ ...sampleRow, extra: 1 }).success).toBe(false);
    expect(eventRow.safeParse({ ...sampleRow, rsvpCounts: { attending: 1 } }).success).toBe(false);

    expect(eventDetail.safeParse(sampleDetail).success).toBe(true);
    for (const key of ["banner", "gallery"] as const) {
      const without = { ...sampleDetail, [key]: undefined };
      expect(eventDetail.safeParse(without).success, key).toBe(false);
    }
    expect(eventDetail.safeParse(sampleRow).success).toBe(false);
    expect(eventDetail.safeParse({ ...sampleDetail, extra: 1 }).success).toBe(false);

    const listRes = {
      events: [sampleRow],
      page: 1,
      pageSize: 25,
      total: 1,
      timeZone: "Australia/Perth",
      stats: { total: 1, upcoming: 1, draft: 0, completed: 0 },
      categories: ["Community"],
    };
    expect(eventsListResponse.safeParse(listRes).success).toBe(true);
    expect(eventsListResponse.safeParse({ ...listRes, extra: 1 }).success).toBe(false);

    expect(eventsDeleteResponse.safeParse({ deleted: 1 }).success).toBe(true);
    expect(eventsDeleteResponse.safeParse({ deleted: 0 }).success).toBe(false);
    expect(eventRsvpsDeleteResponse.safeParse({ deleted: 1 }).success).toBe(true);

    for (const code of EVENT_HTTP_ERROR_CODES) {
      expect(eventsErrorBody.safeParse({ error: code }).success, code).toBe(true);
    }
    expect(eventsErrorBody.safeParse({ error: "stale", message: "bad" }).success).toBe(false);
  });

  it("parses strict RSVP rows, stats and report responses", () => {
    expect(rsvpRow.safeParse(sampleRsvp).success).toBe(true);
    expect(rsvpRow.safeParse({ ...sampleRsvp, source: "public" }).success).toBe(true);
    expect(rsvpRow.safeParse({ ...sampleRsvp, source: "member" }).success).toBe(true);
    expect(rsvpRow.safeParse({ ...sampleRsvp, source: "app_guest" }).success).toBe(true);
    expect(rsvpRow.safeParse({ ...sampleRsvp, source: "app" }).success).toBe(false);
    expect(rsvpRow.safeParse({ ...sampleRsvp, source: "other" }).success).toBe(false);
    expect(rsvpRow.safeParse({ ...sampleRsvp, source: undefined }).success).toBe(false);
    expect(
      rsvpRow.safeParse({
        id: RSVP_ID,
        kind: "removed",
        name: null,
        email: null,
        phone: null,
        status: "pending",
        appliedAt: "2026-12-12",
        source: "public",
      }).success,
    ).toBe(true);
    expect(
      rsvpRow.safeParse({
        id: RSVP_ID,
        kind: "removed",
        name: "Sam Example",
        email: null,
        phone: null,
        status: "pending",
        appliedAt: "2026-12-12",
        source: "public",
      }).success,
    ).toBe(false);

    const stats = { total: 15, attending: 10, pending: 1, maybe: 1, declined: 3, seatsLeft: 108 };
    expect(rsvpStats.safeParse(stats).success).toBe(true);
    expect(rsvpStats.safeParse({ ...stats, seatsLeft: null }).success).toBe(true);

    const report = {
      event: sampleDetail,
      stats,
      rsvps: [sampleRsvp],
      page: 1,
      pageSize: 50,
      total: 1,
    };
    expect(rsvpsListResponse.safeParse(report).success).toBe(true);
    expect(rsvpsListResponse.safeParse({ ...report, extra: 1 }).success).toBe(false);
  });
});

describe("dashboard recent events contracts", () => {
  const recentRow = {
    id: ID,
    title: "Parish Picnic",
    lifecycle: "upcoming" as const,
    startDate: "2026-12-20",
    startTime: "11:30",
    locationType: "physical" as const,
    address: "12 Church St",
    city: "Sydney",
    capacity: 120,
    organiser: "Ada Testwoman",
  };
  const recentResponse = { activeCount: 2, startingThisMonth: 1, events: [recentRow] };

  it("the recent body is the community slug only, strict", () => {
    expect(eventsRecentBody.safeParse({ communitySlug: SLUG }).success).toBe(true);
    expect(eventsRecentBody.safeParse({}).success).toBe(false);
    for (const field of ["timeZone", "orgId", "communityId", "extra"]) {
      expect(
        eventsRecentBody.safeParse({ communitySlug: SLUG, [field]: ZONE }).success,
        field,
      ).toBe(false);
    }
  });

  it("a recent row has exactly the dashboard fields and refuses description, links, RSVP counts and status", () => {
    expect(eventRecentRow.safeParse(recentRow).success).toBe(true);
    expect(eventRecentRow.safeParse({ ...recentRow, lifecycle: null }).success).toBe(true);
    expect(eventRecentRow.safeParse({ ...recentRow, capacity: null }).success).toBe(true);
    for (const field of [
      "description",
      "meetingLink",
      "seatsTaken",
      "rsvpTotal",
      "status",
      "authorUserId",
      "videoUrl",
    ]) {
      expect(eventRecentRow.safeParse({ ...recentRow, [field]: "x" }).success, field).toBe(false);
    }
  });

  it("the recent response is strict, holds at most three events and never counts more starting than active", () => {
    expect(eventsRecentResponse.safeParse(recentResponse).success).toBe(true);
    expect(eventsRecentResponse.safeParse({ ...recentResponse, extra: 1 }).success).toBe(false);
    expect(
      eventsRecentResponse.safeParse({
        ...recentResponse,
        events: [recentRow, recentRow, recentRow, recentRow],
      }).success,
    ).toBe(false);
    expect(
      eventsRecentResponse.safeParse({ activeCount: 0, startingThisMonth: 0, events: [] }).success,
    ).toBe(true);
    expect(
      eventsRecentResponse.safeParse({ activeCount: 1, startingThisMonth: 2, events: [] }).success,
    ).toBe(false);
  });
});
