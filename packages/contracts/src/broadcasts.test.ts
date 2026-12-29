import { describe, expect, it } from "vitest";

import {
  broadcastDetail,
  broadcastsAudienceCountBody,
  broadcastsCreateBody,
  broadcastsDeleteBody,
  broadcastsListBody,
  broadcastsMonthCountBody,
  broadcastsMonthCountResponse,
  broadcastsReadBody,
} from "./broadcasts.js";

const slug = "synthetic-parish";
const id = "11111111-1111-4111-8111-111111111111";
const create = {
  communitySlug: slug,
  clientKey: id,
  subject: "Synthetic subject",
  body: "Synthetic body",
  schedule: null,
};

describe("broadcast bodies", () => {
  it("take the community and nothing they were not given", () => {
    for (const [schema, body] of [
      [broadcastsListBody, { communitySlug: slug }],
      [broadcastsListBody, { communitySlug: slug, status: "sent", cursor: id }],
      [broadcastsReadBody, { communitySlug: slug, id }],
      [broadcastsAudienceCountBody, { communitySlug: slug }],
      [broadcastsCreateBody, create],
      [broadcastsDeleteBody, { communitySlug: slug, id }],
    ] as const) {
      expect(schema.safeParse(body).success).toBe(true);
      expect(schema.safeParse({ ...body, orgId: id }).success).toBe(false);
    }
  });

  it("refuse an unknown status and an id that isn't one", () => {
    expect(broadcastsListBody.safeParse({ communitySlug: slug, status: "delivered" }).success).toBe(
      false,
    );
    expect(broadcastsReadBody.safeParse({ communitySlug: slug, id: "1" }).success).toBe(false);
    expect(broadcastsCreateBody.safeParse({ ...create, clientKey: "1" }).success).toBe(false);
  });

  it("take a schedule as a real date and a time on the clock, or null", () => {
    const schedule = { date: "2028-02-29", time: "23:59" };
    expect(broadcastsCreateBody.safeParse({ ...create, schedule }).success).toBe(true);
    for (const wrong of [
      undefined,
      "2028-02-29T23:59:00Z",
      { date: "2027-02-29", time: "10:00" },
      { date: "2027-13-01", time: "10:00" },
      { date: "2027-01-01", time: "24:00" },
      { date: "2027-01-01", time: "10:00:00" },
      { date: "2027-01-01" },
      { date: "2027-01-01", time: "10:00", timeZone: "UTC" },
    ]) {
      expect(
        broadcastsCreateBody.safeParse({ ...create, schedule: wrong }).success,
        JSON.stringify(wrong),
      ).toBe(false);
    }
  });

  it("have no place for a recipient in an answer", () => {
    expect(Object.keys(broadcastDetail.shape).sort()).toEqual([
      "audience",
      "body",
      "counts",
      "finishedAt",
      "id",
      "mayHaveIt",
      "scheduledAt",
      "sender",
      "startedAt",
      "status",
      "stopReason",
      "subject",
    ]);
  });

  it("take an event for its RSVP list on create and count, and none as before", () => {
    for (const [schema, body] of [
      [broadcastsCreateBody, create],
      [broadcastsAudienceCountBody, { communitySlug: slug }],
    ] as const) {
      expect(schema.parse(body)).toEqual(body);
      expect(schema.parse({ ...body, eventId: id })).toEqual({ ...body, eventId: id });
      expect(schema.safeParse({ ...body, eventId: "1" }).success).toBe(false);
      expect(schema.safeParse({ ...body, eventId: null }).success).toBe(false);
    }
  });

  it("take the active members instead of an event, on create and count", () => {
    for (const [schema, body] of [
      [broadcastsCreateBody, create],
      [broadcastsAudienceCountBody, { communitySlug: slug }],
    ] as const) {
      const members = { ...body, audience: "members" };
      expect(schema.parse(members)).toEqual(members);
      expect(schema.safeParse({ ...members, eventId: id }).success).toBe(false);
      for (const audience of ["everyone", "event_rsvps", null]) {
        expect(schema.safeParse({ ...body, audience }).success).toBe(false);
      }
    }
  });

  it("say who a message was for", () => {
    const audience = broadcastDetail.shape.audience;
    for (const value of [
      { audience: "everyone" },
      { audience: "event_rsvps", eventTitle: "Synthetic event" },
      { audience: "event_rsvps", eventTitle: null },
      { audience: "members" },
    ]) {
      expect(audience.safeParse(value).success).toBe(true);
    }
    expect(audience.safeParse({ audience: "event_rsvps" }).success).toBe(false);
    expect(audience.safeParse({ audience: "contacts" }).success).toBe(false);
  });

  it("count the month's messages", () => {
    expect(broadcastsMonthCountBody.safeParse({ communitySlug: slug }).success).toBe(true);
    expect(broadcastsMonthCountBody.safeParse({ communitySlug: slug, month: 1 }).success).toBe(
      false,
    );
    expect(broadcastsMonthCountResponse.safeParse({ count: 3 }).success).toBe(true);
    expect(broadcastsMonthCountResponse.safeParse({ count: -1 }).success).toBe(false);
  });
});
