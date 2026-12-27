import { describe, expect, it } from "vitest";

import manifest from "../module.manifest.js";
import { todayInZone } from "./events.js";
import {
  PUBLIC_EVENT_COLUMNS,
  PUBLIC_EVENT_DERIVED,
  PUBLIC_EVENT_PICTURE_COLUMNS,
  PUBLIC_EVENT_PICTURE_STRUCTURAL_COLUMNS,
  PUBLIC_EVENT_STRUCTURAL_COLUMNS,
  toPublicEvents,
  type EventSourceRow,
} from "./events-projection.js";

// One fixed instant, injected everywhere.
// 2026-06-10T16:00:00.000Z is 2026-06-11 02:00 AEST in Sydney and 2026-06-10 09:00 PDT in Los Angeles.
const NOW = new Date("2026-06-10T16:00:00.000Z");
const SYDNEY = "Australia/Sydney";
const LOS_ANGELES = "America/Los_Angeles";
const TODAY = todayInZone(NOW, SYDNEY);

function shift(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const YESTERDAY = shift(TODAY, -1);
const TOMORROW = shift(TODAY, 1);
const DAY_AFTER = shift(TODAY, 2);
const ONE_MS_BEFORE = new Date(NOW.getTime() - 1);
const ONE_MS_AFTER = new Date(NOW.getTime() + 1);
const EARLIER = new Date(NOW.getTime() - 3_600_000);
const LATER = new Date(NOW.getTime() + 86_400_000);

const AUTHOR = "00000000-0000-4000-8000-0000000000aa";
const ORG = "00000000-0000-4000-8000-0000000000cc";
const COMMUNITY = "00000000-0000-4000-8000-0000000000dd";
const CREATED = "2025-01-02T03:04:05.000Z";
const UPDATED = "2025-02-03T04:05:06.000Z";
const RESTRICTED_STAND_IN = "restricted value";
const MINOR = "Ava Testchild, 4";

let counter = 0;

/**
 * A live physical event by default. Every source row also carries internal columns and an explicit
 * restricted-class stand-in key that the projection input type does not declare.
 */
function row(over: Record<string, unknown> = {}): EventSourceRow {
  counter += 1;
  const id = `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
  return {
    id,
    title: `Event ${counter}`,
    description: `Description ${counter}`,
    categories: ["Community"],
    tags: ["welcome"],
    start_date: TODAY,
    start_time: "10:00",
    end_date: TODAY,
    end_time: "12:00",
    location_type: "physical",
    address: "12 Church St",
    city: "Sydney",
    state: "NSW",
    postcode: "2000",
    online_platform: null,
    meeting_link: null,
    capacity: null,
    require_rsvp: true,
    external_ticketing_url: null,
    video_url: null,
    status: "published",
    publish_at: EARLIER,
    // Internal fields: never part of the projected item.
    author_user_id: AUTHOR,
    views: 41,
    org_id: ORG,
    community_id: COMMUNITY,
    created_at: new Date(CREATED),
    updated_at: new Date(UPDATED),
    // Restricted-class stand-in key (not declared on EventSourceRow).
    guardian_notes: RESTRICTED_STAND_IN,
    ...over,
  } as EventSourceRow;
}

const ID_PHYSICAL = "00000000-0000-4000-8000-00000000f005";
const ID_ONLINE = "00000000-0000-4000-8000-00000000f003";
const ID_HYBRID = "00000000-0000-4000-8000-00000000f001";
const ID_NO_DESC = "00000000-0000-4000-8000-00000000f002";

const liveFixture: EventSourceRow[] = [
  row({
    id: ID_HYBRID,
    title: "Hybrid AGM",
    description: "Hall and online.",
    categories: ["Governance", "Community"],
    tags: ["members"],
    start_date: DAY_AFTER,
    start_time: "19:00",
    end_date: DAY_AFTER,
    end_time: "21:00",
    location_type: "hybrid",
    address: "12 Church St",
    city: "Sydney",
    state: "NSW",
    postcode: "2000",
    online_platform: "Microsoft Teams",
    meeting_link: "https://example.org/teams",
    capacity: 150,
    require_rsvp: true,
    external_ticketing_url: "https://example.org/tickets",
    video_url: "https://example.org/video",
  }),
  row({
    id: ID_ONLINE,
    title: "Online Study",
    description: "Weekly study.",
    categories: ["Study"],
    tags: [],
    start_date: TOMORROW,
    start_time: "18:30",
    end_date: TOMORROW,
    end_time: "19:30",
    location_type: "online",
    address: "Old Stale Address",
    city: "Old City",
    state: "VIC",
    postcode: "3000",
    online_platform: "Zoom",
    meeting_link: "https://example.org/zoom",
    capacity: 40,
    require_rsvp: false,
  }),
  row({
    id: ID_NO_DESC,
    title: "No Description Prayer",
    description: null,
    categories: ["Prayer"],
    tags: [],
    start_date: TOMORROW,
    start_time: null,
    end_date: TOMORROW,
    end_time: null,
    location_type: "physical",
    address: "5 Chapel Ln",
    city: "Parramatta",
    state: "NSW",
    postcode: "2150",
    capacity: null,
    require_rsvp: true,
    external_ticketing_url: null,
    video_url: null,
  }),
  row({
    id: ID_PHYSICAL,
    title: "Parish Picnic",
    description: "Bring a plate.",
    categories: ["Social"],
    tags: ["family", "outdoor"],
    start_date: TODAY,
    start_time: "11:30",
    end_date: TODAY,
    end_time: "14:30",
    location_type: "physical",
    address: "12 Church St",
    city: "Sydney",
    state: "NSW",
    postcode: "2000",
    online_platform: "Stale Platform",
    meeting_link: "https://example.org/stale-meet",
    capacity: 100,
    require_rsvp: true,
    external_ticketing_url: "https://example.org/picnic-tickets",
    video_url: "https://example.org/picnic-video",
  }),
];

const EXPECTED_LIVE_TITLES = [
  "Parish Picnic",
  "Online Study",
  "No Description Prayer",
  "Hybrid AGM",
];

type ExcludedKind = "draft" | "scheduled" | "completed";

function excluded(kind: ExcludedKind): EventSourceRow {
  const base = {
    title: `Baptism of ${MINOR} (${kind})`,
    description: `${MINOR} will be baptised on Sunday.`,
    start_date: TODAY,
    end_date: TODAY,
    meeting_link: "https://example.org/minor-meet",
  };
  switch (kind) {
    case "draft":
      return row({ ...base, status: "draft", publish_at: null });
    case "scheduled":
      return row({ ...base, status: "published", publish_at: LATER });
    case "completed":
      return row({
        ...base,
        status: "published",
        publish_at: EARLIER,
        start_date: shift(TODAY, -4),
        end_date: YESTERDAY,
      });
  }
}

const ALL_EXCLUDED: ExcludedKind[] = ["draft", "scheduled", "completed"];

function titles(rows: readonly EventSourceRow[], now = NOW, today = TODAY): string[] {
  return toPublicEvents(rows, now, today).map((item) => item.title);
}

describe("events projection: what is live", () => {
  it("returns exactly the live items, in order", () => {
    const rows = [...ALL_EXCLUDED.map(excluded), ...liveFixture];
    expect(titles(rows)).toEqual(EXPECTED_LIVE_TITLES);
  });

  it("pin 68: a draft event never appears", () => {
    const draftWithNullPublish = excluded("draft");
    const draftWithPastPublish = row({
      title: `Baptism of ${MINOR} (draft past publish)`,
      status: "draft",
      publish_at: EARLIER,
    });
    expect(titles([...liveFixture, draftWithNullPublish, draftWithPastPublish])).toEqual(
      EXPECTED_LIVE_TITLES,
    );
  });

  it("pin 69: a scheduled event never appears and publish_at equal to now is included", () => {
    const scheduledTomorrow = excluded("scheduled");
    const scheduledOneMsAfter = row({
      title: `Baptism of ${MINOR} (1ms later)`,
      publish_at: ONE_MS_AFTER,
    });
    const publishedAtNow = row({
      title: "Published At Now",
      start_date: DAY_AFTER,
      end_date: DAY_AFTER,
      start_time: "20:00",
      publish_at: NOW,
    });
    const publishedOneMsBefore = row({
      title: "Published 1ms Before",
      start_date: DAY_AFTER,
      end_date: DAY_AFTER,
      start_time: "21:00",
      publish_at: ONE_MS_BEFORE,
    });
    expect(
      titles([
        ...liveFixture,
        scheduledTomorrow,
        scheduledOneMsAfter,
        publishedAtNow,
        publishedOneMsBefore,
      ]),
    ).toEqual([...EXPECTED_LIVE_TITLES, "Published At Now", "Published 1ms Before"]);
  });

  it("pin 70: a completed event never appears and end date boundaries are inclusive", () => {
    expect(titles([...liveFixture, excluded("completed")])).toEqual(EXPECTED_LIVE_TITLES);

    const endsYesterday = row({
      title: `Baptism of ${MINOR} (ended yesterday)`,
      start_date: shift(TODAY, -2),
      end_date: YESTERDAY,
    });
    const endsToday = row({
      title: "Ends Today",
      start_date: shift(TODAY, -2),
      end_date: TODAY,
    });
    const startsTomorrow = row({
      title: "Starts Tomorrow",
      start_date: TOMORROW,
      end_date: TOMORROW,
    });
    expect(titles([endsYesterday, endsToday, startsTomorrow])).toEqual([
      "Ends Today",
      "Starts Tomorrow",
    ]);
  });

  it("two zones around midnight on one fixed instant give different live sets", () => {
    // At 2026-06-10T16:00:00.000Z: Sydney is 2026-06-11, Los Angeles is 2026-06-10.
    const laToday = todayInZone(NOW, LOS_ANGELES);
    expect(TODAY).toBe("2026-06-11");
    expect(laToday).toBe("2026-06-10");

    const endsOnLaDay = row({
      title: "Ends LA Day",
      start_date: laToday,
      end_date: laToday,
      publish_at: EARLIER,
    });
    expect(titles([endsOnLaDay], NOW, TODAY)).toEqual([]);
    expect(titles([endsOnLaDay], NOW, laToday)).toEqual(["Ends LA Day"]);
  });

  it("an empty input gives an empty list", () => {
    expect(toPublicEvents([], NOW, TODAY)).toEqual([]);
  });
});

describe("events projection: the item", () => {
  it("pin 71: builds each item field by field with exact key set and omits null optional fields", () => {
    const [picnic, online, noDesc, hybrid] = toPublicEvents(liveFixture, NOW, TODAY);
    expect(picnic).toEqual({
      id: ID_PHYSICAL,
      title: "Parish Picnic",
      description: "Bring a plate.",
      categories: ["Social"],
      tags: ["family", "outdoor"],
      startDate: TODAY,
      startTime: "11:30",
      endDate: TODAY,
      endTime: "14:30",
      locationType: "physical",
      address: "12 Church St",
      city: "Sydney",
      state: "NSW",
      postcode: "2000",
      capacity: 100,
      requireRsvp: true,
      externalTicketingUrl: "https://example.org/picnic-tickets",
      videoUrl: "https://example.org/picnic-video",
    });

    expect(Object.keys(online!).sort()).toEqual(
      [
        "categories",
        "description",
        "endDate",
        "endTime",
        "id",
        "locationType",
        "meetingLink",
        "onlinePlatform",
        "requireRsvp",
        "startDate",
        "startTime",
        "tags",
        "title",
        "capacity",
      ].sort(),
    );

    expect(Object.keys(noDesc!).sort()).toEqual([
      "address",
      "categories",
      "city",
      "endDate",
      "id",
      "locationType",
      "postcode",
      "requireRsvp",
      "startDate",
      "state",
      "tags",
      "title",
    ]);
    expect(noDesc).not.toHaveProperty("description");
    expect(noDesc).not.toHaveProperty("startTime");
    expect(noDesc).not.toHaveProperty("endTime");
    expect(noDesc).not.toHaveProperty("capacity");
    expect(noDesc).not.toHaveProperty("onlinePlatform");
    expect(noDesc).not.toHaveProperty("meetingLink");
    expect(noDesc).not.toHaveProperty("externalTicketingUrl");
    expect(noDesc).not.toHaveProperty("videoUrl");

    expect(Object.keys(hybrid!).sort()).toEqual([
      "address",
      "capacity",
      "categories",
      "city",
      "description",
      "endDate",
      "endTime",
      "externalTicketingUrl",
      "id",
      "locationType",
      "meetingLink",
      "onlinePlatform",
      "postcode",
      "requireRsvp",
      "startDate",
      "startTime",
      "state",
      "tags",
      "title",
      "videoUrl",
    ]);
  });

  it("pin 72: no item has an image, banner, gallery or photo key", () => {
    const items = toPublicEvents(liveFixture, NOW, TODAY);
    expect(items).toHaveLength(4);
    for (const item of items) {
      for (const key of Object.keys(item)) {
        expect(key).not.toMatch(/image|banner|gallery|photo/i);
      }
    }
  });

  it("pin 74: internal fields, restricted-class stand-in and synthetic minor never reach the output", () => {
    const rows = [...ALL_EXCLUDED.map(excluded), ...liveFixture];
    const items = toPublicEvents(rows, NOW, TODAY);
    const text = JSON.stringify(items);

    expect(text).not.toContain("Ava");
    expect(text).not.toContain("Testchild");
    expect(text).not.toContain("Baptism");
    expect(text).not.toContain("guardian_notes");
    expect(text).not.toContain(RESTRICTED_STAND_IN);

    for (const forbidden of [
      "author",
      "author_user_id",
      "authorUserId",
      "views",
      "status",
      "publish",
      "publish_at",
      "publishAt",
      "org_id",
      "orgId",
      "community_id",
      "communityId",
      "created_at",
      "createdAt",
      "updated_at",
      "updatedAt",
      AUTHOR,
      ORG,
      COMMUNITY,
      CREATED,
      UPDATED,
      EARLIER.toISOString(),
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });

  it("pin 75: returns only location fields matching locationType even when stale fields exist on the row", () => {
    const [picnic, online, , hybrid] = toPublicEvents(liveFixture, NOW, TODAY);
    expect(picnic).not.toHaveProperty("onlinePlatform");
    expect(picnic).not.toHaveProperty("meetingLink");
    expect(online).not.toHaveProperty("address");
    expect(online).not.toHaveProperty("city");
    expect(online).not.toHaveProperty("state");
    expect(online).not.toHaveProperty("postcode");
    expect(hybrid?.address).toBe("12 Church St");
    expect(hybrid?.meetingLink).toBe("https://example.org/teams");
  });

  it("pin 76: returns meetingLink for online and hybrid events", () => {
    const items = toPublicEvents(liveFixture, NOW, TODAY);
    const online = items.find((i) => i.id === ID_ONLINE);
    const hybrid = items.find((i) => i.id === ID_HYBRID);
    expect(online?.meetingLink).toBe("https://example.org/zoom");
    expect(hybrid?.meetingLink).toBe("https://example.org/teams");
  });

  it("items never hold Date instances or non-plain values", () => {
    for (const item of toPublicEvents(liveFixture, NOW, TODAY)) {
      for (const value of Object.values(item)) {
        expect(value).not.toBeInstanceOf(Date);
        expect(["string", "number", "boolean", "object"]).toContain(typeof value);
        if (typeof value === "object") {
          expect(Array.isArray(value)).toBe(true);
        }
      }
    }
  });
});

describe("events projection: order", () => {
  it("pin 79: orders by startDate ascending, then startTime ascending nulls last, then id ascending", () => {
    const e1 = row({
      id: "00000000-0000-4000-8000-0000000000e5",
      title: "Day 1 Early",
      start_date: TODAY,
      start_time: "09:00",
      end_date: TODAY,
    });
    const e2 = row({
      id: "00000000-0000-4000-8000-0000000000e2",
      title: "Day 1 Same Time A",
      start_date: TODAY,
      start_time: "14:00",
      end_date: TODAY,
    });
    const e3 = row({
      id: "00000000-0000-4000-8000-0000000000e4",
      title: "Day 1 Same Time B",
      start_date: TODAY,
      start_time: "14:00",
      end_date: TODAY,
    });
    const e4 = row({
      id: "00000000-0000-4000-8000-0000000000e1",
      title: "Day 1 No Time",
      start_date: TODAY,
      start_time: null,
      end_date: TODAY,
    });
    const e5 = row({
      id: "00000000-0000-4000-8000-0000000000e0",
      title: "Day 2 Early",
      start_date: TOMORROW,
      start_time: "08:00",
      end_date: TOMORROW,
    });

    const expected = [
      "Day 1 Early",
      "Day 1 Same Time A",
      "Day 1 Same Time B",
      "Day 1 No Time",
      "Day 2 Early",
    ];
    expect(titles([e5, e4, e3, e2, e1])).toEqual(expected);
    expect(titles([e1, e2, e3, e4, e5])).toEqual(expected);
  });
});

function toCamel(snake: string): string {
  return snake.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

describe("events projection: the allow-list", () => {
  it("pin 73: PUBLIC_EVENT_COLUMNS equals the manifest public columns and item keys are a subset with PUBLIC_EVENT_DERIVED", () => {
    const publicColumns = Object.entries(manifest.dataClasses ?? {})
      .filter(([key, cls]) => key.startsWith("events.") && cls === "public")
      .map(([key]) => key.replace("events.", ""))
      .sort();

    expect([...PUBLIC_EVENT_COLUMNS].sort()).toEqual(publicColumns);
    expect([...PUBLIC_EVENT_COLUMNS]).not.toContain("views");
    expect([...PUBLIC_EVENT_COLUMNS]).not.toContain("author_user_id");
    expect([...PUBLIC_EVENT_COLUMNS]).not.toContain("status");
    expect([...PUBLIC_EVENT_COLUMNS]).not.toContain("publish_at");

    expect([...PUBLIC_EVENT_STRUCTURAL_COLUMNS].sort()).toEqual(["id", "publish_at", "status"]);
    for (const column of PUBLIC_EVENT_STRUCTURAL_COLUMNS) {
      expect(["author_user_id", "views", "org_id", "community_id"]).not.toContain(column);
    }
    expect([...PUBLIC_EVENT_DERIVED]).toEqual(["id"]);

    const allowedKeys = new Set([...publicColumns.map(toCamel), ...PUBLIC_EVENT_DERIVED]);
    const items = toPublicEvents(liveFixture, NOW, TODAY);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      for (const key of Object.keys(item)) {
        expect(allowedKeys.has(key), key).toBe(true);
      }
    }
  });
});

describe("events projection: pictures", () => {
  const event = liveFixture[0] as EventSourceRow;
  const picture = (role: "banner" | "gallery", position: number, key: string | null) => ({
    // A real row carries more: none of it may come out.
    ...{ file_id: "file-sentinel", no_children_confirmed_by_user_id: "user-sentinel" },
    ...{ no_children_confirmed_at: NOW, id: "row-sentinel" },
    event_id: event.id,
    role,
    position,
    alt: position === 0 ? "A hall" : null,
    public_object_key: key,
  });
  const project = (pictures: ReturnType<typeof picture>[], publicBaseUrl: string) =>
    toPublicEvents([event], NOW, TODAY, { publicBaseUrl, pictures })[0];

  it("gives the banner and the gallery in order, with no description where none was given", () => {
    const item = project(
      [
        picture("gallery", 1, "public/c"),
        picture("banner", 0, "public/a"),
        picture("gallery", 0, "public/b"),
      ],
      "https://cdn.example.test/",
    );
    expect(item?.banner).toEqual({ url: "https://cdn.example.test/public/a", alt: "A hall" });
    expect(item?.gallery).toEqual([
      { url: "https://cdn.example.test/public/b", alt: "A hall" },
      { url: "https://cdn.example.test/public/c" },
    ]);
    expect(JSON.stringify(item)).not.toMatch(/sentinel/);
  });

  it("has neither key without a public copy or without an https base address", () => {
    for (const item of [
      project([], "https://cdn.example.test"),
      project(
        [picture("banner", 0, null), picture("gallery", 0, null)],
        "https://cdn.example.test",
      ),
      project([picture("banner", 0, "public/a")], ""),
      project([picture("banner", 0, "public/a")], "http://cdn.example.test"),
      toPublicEvents([event], NOW, TODAY)[0],
    ]) {
      expect(item).toBeDefined();
      expect(item).not.toHaveProperty("banner");
      expect(item).not.toHaveProperty("gallery");
    }
  });

  it("selects only the public description and what places and addresses a picture", () => {
    const publicColumns = Object.entries(manifest.dataClasses ?? {})
      .filter(([key, cls]) => key.startsWith("event_pictures.") && cls === "public")
      .map(([key]) => key.replace("event_pictures.", ""));
    expect([...PUBLIC_EVENT_PICTURE_COLUMNS]).toEqual(publicColumns);
    expect([...PUBLIC_EVENT_PICTURE_STRUCTURAL_COLUMNS].sort()).toEqual([
      "event_id",
      "position",
      "public_object_key",
      "role",
    ]);
  });
});
