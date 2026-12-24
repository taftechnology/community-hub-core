import { describe, expect, it } from "vitest";

import {
  broadcastDetail,
  broadcastsAudienceCountBody,
  broadcastsCreateBody,
  broadcastsDeleteBody,
  broadcastsListBody,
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
});
