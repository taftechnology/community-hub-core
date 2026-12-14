import { describe, expect, it } from "vitest";

import { eventsCollectionItem } from "@community-hub/contracts/events";
import { toPublicEvents, type EventSourceRow } from "@community-hub/engagement";

const NOW = new Date("2026-06-10T16:00:00.000Z");
const TODAY = "2026-06-11";
const TOMORROW = "2026-06-12";
const YESTERDAY = "2026-06-10";
const EARLIER = new Date(NOW.getTime() - 3_600_000);
const LATER = new Date(NOW.getTime() + 86_400_000);

function row(over: Record<string, unknown>): EventSourceRow {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    title: "Parish Event",
    description: "Event details.",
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
    author_user_id: "00000000-0000-4000-8000-0000000000aa",
    views: 9,
    org_id: "00000000-0000-4000-8000-0000000000cc",
    community_id: "00000000-0000-4000-8000-0000000000dd",
    created_at: EARLIER,
    updated_at: EARLIER,
    guardian_notes: "restricted value",
    ...over,
  } as EventSourceRow;
}

describe("engagement.events collection parse", () => {
  it("parses every item returned by toPublicEvents with eventsCollectionItem", () => {
    const fixture: EventSourceRow[] = [
      row({
        id: "00000000-0000-4000-8000-000000000001",
        title: "Physical Event",
        capacity: 80,
        external_ticketing_url: "https://example.org/tickets",
        video_url: "https://example.org/video",
      }),
      row({
        id: "00000000-0000-4000-8000-000000000002",
        title: "Online Event",
        start_date: TOMORROW,
        end_date: TOMORROW,
        location_type: "online",
        address: "Old Stale Address",
        city: "Old City",
        state: "NSW",
        postcode: "2000",
        online_platform: "Zoom",
        meeting_link: "https://example.org/meet",
      }),
      row({
        id: "00000000-0000-4000-8000-000000000003",
        title: "Hybrid Event",
        start_date: TOMORROW,
        start_time: "19:00",
        end_date: TOMORROW,
        end_time: "21:00",
        location_type: "hybrid",
        online_platform: "Microsoft Teams",
        meeting_link: "https://example.org/teams",
        require_rsvp: false,
      }),
      row({
        id: "00000000-0000-4000-8000-000000000004",
        title: "No Description Event",
        description: null,
        start_date: TOMORROW,
        start_time: null,
        end_date: TOMORROW,
        end_time: null,
        tags: [],
      }),
      row({
        id: "00000000-0000-4000-8000-000000000005",
        title: "Baptism of Ava Testchild, 4 (draft)",
        status: "draft",
        publish_at: null,
      }),
      row({
        id: "00000000-0000-4000-8000-000000000006",
        title: "Baptism of Ava Testchild, 4 (scheduled)",
        status: "published",
        publish_at: LATER,
      }),
      row({
        id: "00000000-0000-4000-8000-000000000007",
        title: "Baptism of Ava Testchild, 4 (completed)",
        start_date: YESTERDAY,
        end_date: YESTERDAY,
      }),
    ];

    const items = toPublicEvents(fixture, NOW, TODAY);
    expect(items).toHaveLength(4);
    for (const item of items) {
      expect(eventsCollectionItem.parse(item)).toEqual(item);
      expect(eventsCollectionItem.safeParse({ ...item, bannerUrl: null }).success).toBe(false);
      expect(
        eventsCollectionItem.safeParse({ ...item, image: "https://example.org/x.png" }).success,
      ).toBe(false);
      expect(eventsCollectionItem.safeParse({ ...item, views: 0 }).success).toBe(false);
      expect(eventsCollectionItem.safeParse({ ...item, author: "Unknown" }).success).toBe(false);
      expect(eventsCollectionItem.safeParse({ ...item, guardian_notes: "x" }).success).toBe(false);
    }
  });
});
