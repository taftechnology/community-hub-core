import { describe, expect, it } from "vitest";

import {
  EVENT_ACTIONS,
  EVENT_ADDRESS_MAX,
  EVENT_CAPACITY_MAX,
  EVENT_CITY_MAX,
  EVENT_DESCRIPTION_MAX,
  EVENT_EXPORT_MAX,
  EVENT_LIFECYCLES,
  EVENT_LINK_MAX,
  EVENT_LIST_ITEM_MAX,
  EVENT_LIST_MAX,
  EVENT_LOCATION_TYPES,
  EVENT_ONLINE_PLATFORM_MAX,
  EVENT_PAGE_SIZE,
  EVENT_POSTCODE_MAX,
  EVENT_STATE_MAX,
  EVENT_STATUSES,
  EVENT_STORED_STATUSES,
  EVENT_TITLE_MAX,
  RSVP_LIMIT,
  RSVP_PAGE_SIZE,
  RSVP_STATUSES,
  clearInapplicableLocation,
  decideDuplicate,
  decidePublish,
  decideUnpublish,
  eventLifecycle,
  eventStatus,
  isValidTime,
  todayInZone,
  validateDraft,
  validateLink,
  validatePublish,
  type EventInput,
  type EventStatusRow,
  type NormalizedEvent,
} from "./events.js";
import { EventsError } from "./events-error.js";

// One fixed instant, injected everywhere.
// 2026-06-10T16:00:00.000Z is 2026-06-11 02:00 AEST in Sydney and 2026-06-10 09:00 PDT in Los Angeles.
const NOW = new Date("2026-06-10T16:00:00.000Z");
const SYDNEY = "Australia/Sydney";
const LOS_ANGELES = "America/Los_Angeles";
const TODAY = todayInZone(NOW, SYDNEY);

function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const YESTERDAY = shiftDate(TODAY, -1);
const TOMORROW = shiftDate(TODAY, 1);
const NEXT_WEEK = shiftDate(TODAY, 7);

const ACTOR_A = "00000000-0000-4000-8000-0000000000a1";
const ACTOR_B = "00000000-0000-4000-8000-0000000000a2";

const ONE_MS_BEFORE = new Date(NOW.getTime() - 1);
const ONE_MS_AFTER = new Date(NOW.getTime() + 1);
const LATER = new Date(NOW.getTime() + 3_600_000);
const EVEN_LATER = new Date(NOW.getTime() + 7_200_000);
const EARLIER = new Date(NOW.getTime() - 86_400_000);

function codePoints(n: number, ch = "\u{1F600}"): string {
  return ch.repeat(n);
}

function refused(fn: () => unknown, code = "invalid_input"): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EventsError);
  expect((caught as EventsError).code).toBe(code);
}

function statusRow(overrides: Partial<EventStatusRow> = {}): EventStatusRow {
  return {
    status: "published",
    publishAt: NOW,
    ...overrides,
  };
}

function validPhysicalInput(overrides: Partial<EventInput> = {}): EventInput {
  return {
    title: "Parish Picnic",
    description: "Bring a plate to share in the hall courtyard.",
    categories: ["Social", "Family"],
    tags: ["outdoor", "community"],
    startDate: TOMORROW,
    startTime: "11:30",
    endDate: TOMORROW,
    endTime: "14:30",
    locationType: "physical",
    address: "12 Church St",
    city: "Parramatta",
    state: "NSW",
    postcode: "2150",
    onlinePlatform: null,
    meetingLink: null,
    capacity: 120,
    requireRsvp: true,
    externalTicketingUrl: null,
    videoUrl: null,
    ...overrides,
  };
}

function validOnlineInput(overrides: Partial<EventInput> = {}): EventInput {
  return validPhysicalInput({
    locationType: "online",
    address: null,
    city: null,
    state: null,
    postcode: null,
    onlinePlatform: "Zoom",
    meetingLink: "https://example.org/meet/123",
    ...overrides,
  });
}

function validHybridInput(overrides: Partial<EventInput> = {}): EventInput {
  return validPhysicalInput({
    locationType: "hybrid",
    onlinePlatform: "Microsoft Teams",
    meetingLink: "https://example.org/teams/456",
    ...overrides,
  });
}

describe("constants", () => {
  it("holds the domain limits and lists", () => {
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
    expect(EVENT_PAGE_SIZE).toBe(25);
    expect(EVENT_EXPORT_MAX).toBe(5_000);
    expect(RSVP_PAGE_SIZE).toBe(50);
    expect(RSVP_LIMIT).toBe(5_000);
    expect(EVENT_STORED_STATUSES).toEqual(["draft", "published"]);
    expect(EVENT_STATUSES).toEqual(["draft", "scheduled", "published"]);
    expect(EVENT_LIFECYCLES).toEqual(["upcoming", "ongoing", "completed"]);
    expect(EVENT_LOCATION_TYPES).toEqual(["physical", "online", "hybrid"]);
    expect(EVENT_ACTIONS).toEqual(["draft", "publish"]);
    expect(RSVP_STATUSES).toEqual(["attending", "maybe", "pending", "declined"]);
  });
});

describe("eventStatus", () => {
  it("pin 22: eventStatus derives draft, scheduled only after now, and published at or before now", () => {
    expect(eventStatus(statusRow({ status: "draft", publishAt: null }), NOW)).toBe("draft");
    expect(eventStatus(statusRow({ status: "draft", publishAt: ONE_MS_AFTER }), NOW)).toBe("draft");
    expect(eventStatus(statusRow({ status: "draft", publishAt: ONE_MS_BEFORE }), NOW)).toBe(
      "draft",
    );

    expect(eventStatus(statusRow({ status: "published", publishAt: ONE_MS_AFTER }), NOW)).toBe(
      "scheduled",
    );
    expect(eventStatus(statusRow({ status: "published", publishAt: NOW }), NOW)).toBe("published");
    expect(eventStatus(statusRow({ status: "published", publishAt: ONE_MS_BEFORE }), NOW)).toBe(
      "published",
    );
    expect(eventStatus(statusRow({ status: "published", publishAt: null }), NOW)).toBe("published");
  });
});

describe("eventLifecycle", () => {
  it("pin 23: lifecycle boundaries are inclusive and use the viewer's zone", () => {
    expect(eventLifecycle({ startDate: TOMORROW, endDate: NEXT_WEEK }, "published", TODAY)).toBe(
      "upcoming",
    );
    expect(eventLifecycle({ startDate: TOMORROW, endDate: TOMORROW }, "scheduled", TODAY)).toBe(
      "upcoming",
    );
    expect(eventLifecycle({ startDate: TODAY, endDate: TODAY }, "published", TODAY)).toBe(
      "ongoing",
    );
    expect(eventLifecycle({ startDate: YESTERDAY, endDate: TODAY }, "published", TODAY)).toBe(
      "ongoing",
    );
    expect(eventLifecycle({ startDate: YESTERDAY, endDate: YESTERDAY }, "published", TODAY)).toBe(
      "completed",
    );
    expect(eventLifecycle({ startDate: TODAY, endDate: TODAY }, "draft", TODAY)).toBeNull();
    expect(eventLifecycle({ startDate: null, endDate: null }, "draft", TODAY)).toBeNull();

    // Two zones on the same fixed instant around midnight
    const sydneyToday = todayInZone(NOW, SYDNEY);
    const losAngelesToday = todayInZone(NOW, LOS_ANGELES);
    expect(sydneyToday).toBe("2026-06-11");
    expect(losAngelesToday).toBe("2026-06-10");

    const midnightBoundary = { startDate: sydneyToday, endDate: sydneyToday };
    expect(eventLifecycle(midnightBoundary, "published", sydneyToday)).toBe("ongoing");
    expect(eventLifecycle(midnightBoundary, "published", losAngelesToday)).toBe("upcoming");

    const endedInSydneyOngoingInLa = {
      startDate: shiftDate(losAngelesToday, -1),
      endDate: losAngelesToday,
    };
    expect(eventLifecycle(endedInSydneyOngoingInLa, "published", sydneyToday)).toBe("completed");
    expect(eventLifecycle(endedInSydneyOngoingInLa, "published", losAngelesToday)).toBe("ongoing");
  });
});

describe("validateDraft and validatePublish", () => {
  it("pin 24: validateDraft needs only a title while validatePublish requires every required field", () => {
    const draft = validateDraft({ title: "  Summer Fair  " });
    expect(draft).toEqual({
      title: "Summer Fair",
      description: null,
      categories: [],
      tags: [],
      startDate: null,
      startTime: null,
      endDate: null,
      endTime: null,
      locationType: "physical",
      address: null,
      city: null,
      state: null,
      postcode: null,
      onlinePlatform: null,
      meetingLink: null,
      capacity: null,
      requireRsvp: true,
      externalTicketingUrl: null,
      videoUrl: null,
    });

    // Draft refuses missing or invalid fields when present
    refused(() => validateDraft({ title: "" }));
    refused(() => validateDraft({ title: "   \t\n " }));
    refused(() => validateDraft({ title: "x".repeat(256) }));
    refused(() => validateDraft({ title: "Valid", externalTicketingUrl: "http://example.org" }));
    refused(() =>
      validateDraft({
        title: "Valid",
        startDate: TOMORROW,
        endDate: TODAY,
      }),
    );

    // Publish accepts valid physical, online and hybrid inputs
    expect(validatePublish(validPhysicalInput()).title).toBe("Parish Picnic");
    expect(validatePublish(validOnlineInput()).onlinePlatform).toBe("Zoom");
    expect(validatePublish(validHybridInput()).meetingLink).toBe("https://example.org/teams/456");

    // Publish refuses each missing required common field in turn
    refused(() => validatePublish(validPhysicalInput({ description: null })));
    refused(() => validatePublish(validPhysicalInput({ description: "   " })));
    refused(() => validatePublish(validPhysicalInput({ categories: [] })));
    refused(() => validatePublish(validPhysicalInput({ categories: ["   "] })));
    refused(() => validatePublish(validPhysicalInput({ startDate: null })));
    refused(() => validatePublish(validPhysicalInput({ startTime: null })));
    refused(() => validatePublish(validPhysicalInput({ endDate: null })));
    refused(() => validatePublish(validPhysicalInput({ endTime: null })));

    // Physical requires address, city, state, postcode
    refused(() => validatePublish(validPhysicalInput({ address: null })));
    refused(() => validatePublish(validPhysicalInput({ city: null })));
    refused(() => validatePublish(validPhysicalInput({ state: null })));
    refused(() => validatePublish(validPhysicalInput({ postcode: null })));

    // Online requires onlinePlatform and meetingLink
    refused(() => validatePublish(validOnlineInput({ onlinePlatform: null })));
    refused(() => validatePublish(validOnlineInput({ meetingLink: null })));

    // Hybrid requires all six location fields
    refused(() => validatePublish(validHybridInput({ address: null })));
    refused(() => validatePublish(validHybridInput({ city: null })));
    refused(() => validatePublish(validHybridInput({ state: null })));
    refused(() => validatePublish(validHybridInput({ postcode: null })));
    refused(() => validatePublish(validHybridInput({ onlinePlatform: null })));
    refused(() => validatePublish(validHybridInput({ meetingLink: null })));
  });

  it("pin 27: text limits count code points for title, description, categories and tags", () => {
    const exactTitle = codePoints(EVENT_TITLE_MAX);
    expect(validateDraft({ title: exactTitle }).title).toBe(exactTitle);
    refused(() => validateDraft({ title: codePoints(EVENT_TITLE_MAX + 1) }));

    const exactDescription = codePoints(EVENT_DESCRIPTION_MAX);
    expect(validateDraft({ title: "Ok", description: exactDescription }).description).toBe(
      exactDescription,
    );
    refused(() =>
      validateDraft({ title: "Ok", description: codePoints(EVENT_DESCRIPTION_MAX + 1) }),
    );

    const twentyCategories = Array.from({ length: EVENT_LIST_MAX }, (_, i) => `Cat ${i + 1}`);
    expect(validateDraft({ title: "Ok", categories: twentyCategories }).categories).toHaveLength(
      EVENT_LIST_MAX,
    );
    refused(() => validateDraft({ title: "Ok", categories: [...twentyCategories, "Cat 21"] }));
    refused(() => validateDraft({ title: "Ok", tags: [...twentyCategories, "Tag 21"] }));

    const exactCategory = codePoints(EVENT_LIST_ITEM_MAX);
    expect(validateDraft({ title: "Ok", categories: [exactCategory] }).categories).toEqual([
      exactCategory,
    ]);
    refused(() =>
      validateDraft({ title: "Ok", categories: [codePoints(EVENT_LIST_ITEM_MAX + 1)] }),
    );
    refused(() => validateDraft({ title: "Ok", tags: [codePoints(EVENT_LIST_ITEM_MAX + 1)] }));

    // Trims, drops empties and collapses case-insensitive duplicates keeping first casing
    const normalised = validateDraft({
      title: "Ok",
      categories: ["  Social ", "", "   ", "social", "Youth", "YOUTH"],
      tags: ["  outdoor ", "OUTDOOR", "", "free"],
    });
    expect(normalised.categories).toEqual(["Social", "Youth"]);
    expect(normalised.tags).toEqual(["outdoor", "free"]);

    // Location text lengths in code points
    expect(
      validateDraft({
        title: "Ok",
        address: codePoints(EVENT_ADDRESS_MAX),
        city: codePoints(EVENT_CITY_MAX),
        state: codePoints(EVENT_STATE_MAX),
        postcode: codePoints(EVENT_POSTCODE_MAX),
        onlinePlatform: codePoints(EVENT_ONLINE_PLATFORM_MAX),
      }).postcode,
    ).toBe(codePoints(EVENT_POSTCODE_MAX));

    refused(() => validateDraft({ title: "Ok", address: codePoints(EVENT_ADDRESS_MAX + 1) }));
    refused(() => validateDraft({ title: "Ok", city: codePoints(EVENT_CITY_MAX + 1) }));
    refused(() => validateDraft({ title: "Ok", state: codePoints(EVENT_STATE_MAX + 1) }));
    refused(() => validateDraft({ title: "Ok", postcode: codePoints(EVENT_POSTCODE_MAX + 1) }));
    refused(() =>
      validateDraft({ title: "Ok", onlinePlatform: codePoints(EVENT_ONLINE_PLATFORM_MAX + 1) }),
    );
  });

  it("pin 25: validateLink allows only https without credentials or whitespace up to 2,048 characters", () => {
    expect(validateLink("https://example.org/a?b=1")).toBe("https://example.org/a?b=1");
    expect(validateLink("https://example.org")).toBe("https://example.org/");
    expect(validateLink("  https://example.org/x  ")).toBe("https://example.org/x");
    expect(validateLink(undefined)).toBeNull();
    expect(validateLink(null)).toBeNull();
    expect(validateLink("")).toBeNull();
    expect(validateLink("   ")).toBeNull();

    const maxBase = "https://example.org/";
    const maxOk = maxBase + "a".repeat(EVENT_LINK_MAX - maxBase.length);
    expect(maxOk).toHaveLength(EVENT_LINK_MAX);
    expect(validateLink(maxOk)).toBe(maxOk);
    refused(() => validateLink(maxOk + "a"));

    refused(() => validateLink("http://example.org"));
    refused(() => validateLink("javascript:alert(1)"));
    refused(() => validateLink("//example.org"));
    refused(() => validateLink("https://"));
    refused(() => validateLink("https://user:pw@example.org"));
    refused(() => validateLink("https://exa mple.org"));
    refused(() => validateLink("https://example.org/a\tb"));
    refused(() => validateLink("https://example.org/\u0000"));
    refused(() => validateLink(42));

    // Checked across all three link fields in validateDraft and validatePublish
    refused(() =>
      validateDraft({ title: "Ok", locationType: "online", meetingLink: "http://example.org" }),
    );
    refused(() =>
      validateDraft({ title: "Ok", externalTicketingUrl: "https://user:pw@example.org" }),
    );
    refused(() => validateDraft({ title: "Ok", videoUrl: "https://exa mple.org" }));

    const published = validatePublish(
      validHybridInput({
        meetingLink: "https://example.org",
        externalTicketingUrl: "https://example.org/tickets",
        videoUrl: "https://example.org/video",
      }),
    );
    expect(published.meetingLink).toBe("https://example.org/");
    expect(published.externalTicketingUrl).toBe("https://example.org/tickets");
    expect(published.videoUrl).toBe("https://example.org/video");
  });

  it("pin 26: clearInapplicableLocation drops location fields not used by the location type", () => {
    const base: NormalizedEvent = {
      ...validateDraft(validHybridInput()),
      address: "12 Church St",
      city: "Parramatta",
      state: "NSW",
      postcode: "2150",
      onlinePlatform: "Zoom",
      meetingLink: "https://example.org/meet/1",
    };

    const onlineCleared = clearInapplicableLocation({ ...base, locationType: "online" });
    expect(onlineCleared.address).toBeNull();
    expect(onlineCleared.city).toBeNull();
    expect(onlineCleared.state).toBeNull();
    expect(onlineCleared.postcode).toBeNull();
    expect(onlineCleared.onlinePlatform).toBe("Zoom");
    expect(onlineCleared.meetingLink).toBe("https://example.org/meet/1");

    const physicalCleared = clearInapplicableLocation({ ...base, locationType: "physical" });
    expect(physicalCleared.address).toBe("12 Church St");
    expect(physicalCleared.city).toBe("Parramatta");
    expect(physicalCleared.state).toBe("NSW");
    expect(physicalCleared.postcode).toBe("2150");
    expect(physicalCleared.onlinePlatform).toBeNull();
    expect(physicalCleared.meetingLink).toBeNull();

    const hybridKept = clearInapplicableLocation({ ...base, locationType: "hybrid" });
    expect(hybridKept.address).toBe("12 Church St");
    expect(hybridKept.onlinePlatform).toBe("Zoom");
    expect(hybridKept.meetingLink).toBe("https://example.org/meet/1");

    // Through validateDraft and validatePublish
    const draftOnline = validateDraft({
      title: "Online Prayer",
      locationType: "online",
      address: "12 Church St",
      city: "Parramatta",
      state: "NSW",
      postcode: "2150",
      onlinePlatform: "Zoom",
      meetingLink: "https://example.org/meet/2",
    });
    expect(draftOnline.address).toBeNull();
    expect(draftOnline.postcode).toBeNull();

    const pubPhysical = validatePublish(
      validPhysicalInput({
        onlinePlatform: "Zoom",
        meetingLink: "https://example.org/meet/3",
      }),
    );
    expect(pubPhysical.onlinePlatform).toBeNull();
    expect(pubPhysical.meetingLink).toBeNull();
  });

  it("pin 28: end date is not before start date and same-day end time is after start time", () => {
    expect(isValidTime("00:00")).toBe(true);
    expect(isValidTime("23:59")).toBe(true);
    expect(isValidTime("24:00")).toBe(false);
    expect(isValidTime("12:60")).toBe(false);
    expect(isValidTime("9:30")).toBe(false);

    // Same day, end time after start time: accepted
    expect(
      validatePublish(
        validPhysicalInput({
          startDate: TOMORROW,
          startTime: "09:00",
          endDate: TOMORROW,
          endTime: "09:01",
        }),
      ).endTime,
    ).toBe("09:01");

    // Multi-day, end time earlier than start time (overnight): accepted
    expect(
      validatePublish(
        validPhysicalInput({
          startDate: TOMORROW,
          startTime: "22:00",
          endDate: shiftDate(TOMORROW, 1),
          endTime: "02:00",
        }),
      ).endTime,
    ).toBe("02:00");

    // End date before start date: refused
    refused(() =>
      validatePublish(
        validPhysicalInput({
          startDate: TOMORROW,
          endDate: TODAY,
        }),
      ),
    );
    refused(() =>
      validateDraft({
        title: "Bad dates",
        startDate: TOMORROW,
        endDate: TODAY,
      }),
    );

    // Same day, equal or earlier end time: refused in both publish and draft
    refused(() =>
      validatePublish(
        validPhysicalInput({
          startDate: TOMORROW,
          startTime: "11:30",
          endDate: TOMORROW,
          endTime: "11:30",
        }),
      ),
    );
    refused(() =>
      validatePublish(
        validPhysicalInput({
          startDate: TOMORROW,
          startTime: "11:30",
          endDate: TOMORROW,
          endTime: "10:00",
        }),
      ),
    );
    refused(() =>
      validateDraft({
        title: "Same day bad time",
        startDate: TOMORROW,
        startTime: "14:00",
        endDate: TOMORROW,
        endTime: "13:00",
      }),
    );

    // Bad date or time formats refused
    refused(() => validateDraft({ title: "Ok", startDate: "2026-02-30" }));
    refused(() => validateDraft({ title: "Ok", endTime: "25:00" }));
  });

  it("pin 29: capacity must be an integer from 1 to 100,000 or null", () => {
    expect(validateDraft({ title: "Ok", capacity: null }).capacity).toBeNull();
    expect(validateDraft({ title: "Ok", capacity: 1 }).capacity).toBe(1);
    expect(validateDraft({ title: "Ok", capacity: EVENT_CAPACITY_MAX }).capacity).toBe(
      EVENT_CAPACITY_MAX,
    );
    expect(validatePublish(validPhysicalInput({ capacity: 1 })).capacity).toBe(1);

    refused(() => validateDraft({ title: "Ok", capacity: 0 }));
    refused(() => validatePublish(validPhysicalInput({ capacity: 0 })));
    refused(() => validateDraft({ title: "Ok", capacity: -1 }));
    refused(() => validateDraft({ title: "Ok", capacity: EVENT_CAPACITY_MAX + 1 }));
    refused(() => validateDraft({ title: "Ok", capacity: 12.5 }));
    refused(() => validateDraft({ title: "Ok", capacity: "10" }));
  });

  it("refuses invalid location types or non-boolean requireRsvp", () => {
    refused(() => validateDraft({ title: "Ok", locationType: "virtual" }));
    refused(() => validateDraft({ title: "Ok", locationType: null }));
    refused(() => validateDraft({ title: "Ok", requireRsvp: "yes" }));
    expect(validateDraft({ title: "Ok", requireRsvp: false }).requireRsvp).toBe(false);
  });
});

describe("decidePublish and decideUnpublish", () => {
  it("pin 32: decidePublish sets now or future schedule and decideUnpublish clears publish_at", () => {
    // Publish with no time -> now
    expect(decidePublish(NOW, { action: "publish", publishAt: null }, null)).toEqual({
      status: "published",
      publishAt: NOW,
    });

    // Publish with a past or equal time -> now
    expect(decidePublish(NOW, { action: "publish", publishAt: EARLIER }, null)).toEqual({
      status: "published",
      publishAt: NOW,
    });
    expect(decidePublish(NOW, { action: "publish", publishAt: NOW }, null)).toEqual({
      status: "published",
      publishAt: NOW,
    });

    // Publish with a future time -> schedules
    const scheduled = decidePublish(NOW, { action: "publish", publishAt: LATER }, null);
    expect(scheduled).toEqual({ status: "published", publishAt: LATER });
    expect(eventStatus(scheduled, NOW)).toBe("scheduled");
    // Same decision with now moved past LATER turns Published without changing any other input
    expect(eventStatus(scheduled, LATER)).toBe("published");

    // Editing a scheduled event without changing publishAt keeps it
    expect(decidePublish(NOW, { action: "publish", publishAt: LATER }, scheduled)).toEqual({
      status: "published",
      publishAt: LATER,
    });

    // Changing the future publishAt updates it
    expect(decidePublish(NOW, { action: "publish", publishAt: EVEN_LATER }, scheduled)).toEqual({
      status: "published",
      publishAt: EVEN_LATER,
    });

    // Turning off schedule on a scheduled event publishes now
    expect(decidePublish(NOW, { action: "publish", publishAt: null }, scheduled)).toEqual({
      status: "published",
      publishAt: NOW,
    });

    // Editing an already-published event with no schedule keeps its original publishAt
    const alreadyPublished = { status: "published" as const, publishAt: EARLIER };
    expect(decidePublish(NOW, { action: "publish", publishAt: null }, alreadyPublished)).toEqual({
      status: "published",
      publishAt: EARLIER,
    });

    // Draft clears publishAt
    expect(decidePublish(NOW, { action: "draft", publishAt: LATER }, scheduled)).toEqual({
      status: "draft",
      publishAt: null,
    });

    // decideUnpublish clears publishAt and checks expectedUpdatedAt when provided
    expect(decideUnpublish(scheduled)).toEqual({
      status: "draft",
      publishAt: null,
    });
    expect(
      decideUnpublish({ status: "published", publishAt: EARLIER, updatedAt: EARLIER }, EARLIER),
    ).toEqual({
      status: "draft",
      publishAt: null,
    });
    refused(
      () => decideUnpublish({ status: "published", publishAt: EARLIER, updatedAt: EARLIER }, NOW),
      "stale",
    );
  });
});

describe("decideDuplicate", () => {
  it("pin 33: decideDuplicate produces a draft with views 0, null publish_at, actor as author and title within 255", () => {
    const existing = {
      ...validatePublish(validPhysicalInput()),
      title: "a".repeat(EVENT_TITLE_MAX),
      status: "published" as const,
      publishAt: EARLIER,
      views: 42,
      authorUserId: ACTOR_A,
    };

    const copy = decideDuplicate(existing, ACTOR_B, NOW);
    expect(copy.title).toBe(`${"a".repeat(248)} (Copy)`);
    expect(Array.from(copy.title)).toHaveLength(EVENT_TITLE_MAX);
    expect(copy.status).toBe("draft");
    expect(copy.publishAt).toBeNull();
    expect(copy.views).toBe(0);
    expect(copy.authorUserId).toBe(ACTOR_B);
    expect(copy.createdAt).toEqual(NOW);
    expect(copy.updatedAt).toEqual(NOW);
    expect(copy.startDate).toBe(existing.startDate);
    expect(copy.startTime).toBe(existing.startTime);
    expect(copy.endDate).toBe(existing.endDate);
    expect(copy.endTime).toBe(existing.endTime);
    expect(copy.description).toBe(existing.description);
    expect(copy.categories).toEqual(existing.categories);
    expect(copy.address).toBe(existing.address);

    // Code-point truncation for emoji titles
    const emojiCopy = decideDuplicate(
      { ...existing, title: codePoints(EVENT_TITLE_MAX) },
      ACTOR_B,
      NOW,
    );
    expect(Array.from(emojiCopy.title)).toHaveLength(EVENT_TITLE_MAX);
    expect(emojiCopy.title).toBe(`${codePoints(248)} (Copy)`);
  });
});
