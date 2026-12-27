import { describe, expect, it } from "vitest";

import {
  createLifeEventBody,
  createLifeEventResponse,
  deleteLifeEventBody,
  LIFE_EVENT_TYPES,
  lifeEventPhotoRefusal,
  listFamilyLifeEventsBody,
  listFamilyLifeEventsResponse,
  listLifeEventPhotosBody,
  listLifeEventPhotosResponse,
  listLifeEventsBody,
  listLifeEventsResponse,
  listLifeEventsRouteBody,
  restoreLifeEventBody,
  updateLifeEventBody,
  updateLifeEventResponse,
} from "./life-events.js";

const VALID_UUID = "00000000-0000-4000-8000-000000000001";
const OTHER_UUID = "00000000-0000-4000-8000-000000000002";

describe("life-events contract schemas (pins 12, 15)", () => {
  it("parses valid life event request bodies", () => {
    // List
    expect(
      listLifeEventsBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
      }).success,
    ).toBe(true);

    // Create minimal
    expect(
      createLifeEventBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        title: "Parish record",
        type: "baptism",
        date: "2020-01-01",
      }).success,
    ).toBe(true);

    // Create full
    expect(
      createLifeEventBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        title: "Parish record",
        type: "marriage",
        date: "2024-06-15",
        place: "St Mary's Church",
        notes: "Witnesses present",
      }).success,
    ).toBe(true);

    // Create with null place and notes
    expect(
      createLifeEventBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        title: "Parish record",
        type: "first_communion",
        date: "2022-05-10",
        place: null,
        notes: null,
      }).success,
    ).toBe(true);

    // Update
    expect(
      updateLifeEventBody.safeParse({
        communitySlug: "parish-au",
        eventId: OTHER_UUID,
        version: 1,
        title: "Parish record",
        type: "funeral",
        date: "2026-01-15",
        place: "Memorial Chapel",
        notes: null,
      }).success,
    ).toBe(true);
  });

  it("takes exactly one of personId or householdId on create", () => {
    const rest = {
      communitySlug: "parish-au",
      title: "House blessing",
      type: "other",
      date: "2020-01-01",
    };
    expect(createLifeEventBody.safeParse({ ...rest, householdId: VALID_UUID }).success).toBe(true);
    expect(createLifeEventBody.safeParse(rest).success).toBe(false);
    expect(
      createLifeEventBody.safeParse({ ...rest, personId: VALID_UUID, householdId: OTHER_UUID })
        .success,
    ).toBe(false);
    for (const householdId of ["not-a-uuid", null, ""]) {
      expect(createLifeEventBody.safeParse({ ...rest, householdId }).success).toBe(false);
    }
  });

  it("Pin 12: validates event types across all allowed values and rejects unknown types", () => {
    expect(LIFE_EVENT_TYPES).toEqual([
      "baptism",
      "first_communion",
      "marriage",
      "funeral",
      "birth",
      "death",
      "graduation",
      "anniversary",
      "other",
    ]);

    for (const type of LIFE_EVENT_TYPES) {
      expect(
        createLifeEventBody.safeParse({
          communitySlug: "parish-au",
          personId: VALID_UUID,
          title: "Parish record",
          type,
          date: "2020-01-01",
        }).success,
      ).toBe(true);
    }

    const invalidTypes = ["confirmation", "ordination", "unknown", "", "BAPTISM"];
    for (const type of invalidTypes) {
      expect(
        createLifeEventBody.safeParse({
          communitySlug: "parish-au",
          personId: VALID_UUID,
          title: "Parish record",
          type,
          date: "2020-01-01",
        }).success,
      ).toBe(false);

      expect(
        updateLifeEventBody.safeParse({
          communitySlug: "parish-au",
          eventId: OTHER_UUID,
          version: 1,
          title: "Parish record",
          type,
          date: "2020-01-01",
        }).success,
      ).toBe(false);
    }
  });

  it("Pin 12: rejects future date, 1899, malformed dates, and impossible calendar dates", () => {
    const baseCreate = {
      communitySlug: "parish-au",
      personId: VALID_UUID,
      title: "Parish record",
      type: "baptism" as const,
    };

    // 1900-01-01 is accepted
    expect(
      createLifeEventBody.safeParse({
        ...baseCreate,
        date: "1900-01-01",
      }).success,
    ).toBe(true);

    // 1899 is rejected
    expect(
      createLifeEventBody.safeParse({
        ...baseCreate,
        date: "1899-12-31",
      }).success,
    ).toBe(false);

    // Future dates rejected
    expect(
      createLifeEventBody.safeParse({
        ...baseCreate,
        date: "2099-01-01",
      }).success,
    ).toBe(false);

    // Format / calendar invalid
    expect(
      createLifeEventBody.safeParse({
        ...baseCreate,
        date: "not-a-date",
      }).success,
    ).toBe(false);

    expect(
      createLifeEventBody.safeParse({
        ...baseCreate,
        date: "2021-02-29", // non-leap year
      }).success,
    ).toBe(false);

    expect(
      createLifeEventBody.safeParse({
        ...baseCreate,
        date: "2020-04-31", // April has 30 days
      }).success,
    ).toBe(false);
  });

  it("Pin 12: bounds place to 200 chars and notes to 2000 chars", () => {
    const baseCreate = {
      communitySlug: "parish-au",
      personId: VALID_UUID,
      title: "Parish record",
      type: "baptism" as const,
      date: "2020-01-01",
    };

    // Place at 200 chars ok, 201 rejected
    expect(
      createLifeEventBody.safeParse({
        ...baseCreate,
        place: "a".repeat(200),
      }).success,
    ).toBe(true);

    expect(
      createLifeEventBody.safeParse({
        ...baseCreate,
        place: "a".repeat(201),
      }).success,
    ).toBe(false);

    // Notes at 2000 chars ok, 2001 rejected
    expect(
      createLifeEventBody.safeParse({
        ...baseCreate,
        notes: "b".repeat(2000),
      }).success,
    ).toBe(true);

    expect(
      createLifeEventBody.safeParse({
        ...baseCreate,
        notes: "b".repeat(2001),
      }).success,
    ).toBe(false);
  });

  it("Pin 15: strict bodies reject unknown or request-supplied orgId, communityId, isMinor", () => {
    // List
    expect(
      listLifeEventsBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        orgId: VALID_UUID,
      }).success,
    ).toBe(false);

    expect(
      listLifeEventsBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        communityId: VALID_UUID,
      }).success,
    ).toBe(false);

    expect(
      listLifeEventsBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        isMinor: true,
      }).success,
    ).toBe(false);

    // Create
    expect(
      createLifeEventBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        title: "Parish record",
        type: "baptism",
        date: "2020-01-01",
        orgId: VALID_UUID,
      }).success,
    ).toBe(false);

    expect(
      createLifeEventBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        title: "Parish record",
        type: "baptism",
        date: "2020-01-01",
        communityId: VALID_UUID,
      }).success,
    ).toBe(false);

    expect(
      createLifeEventBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        title: "Parish record",
        type: "baptism",
        date: "2020-01-01",
        isMinor: false,
      }).success,
    ).toBe(false);

    // Update
    expect(
      updateLifeEventBody.safeParse({
        communitySlug: "parish-au",
        eventId: OTHER_UUID,
        version: 1,
        title: "Parish record",
        type: "baptism",
        date: "2020-01-01",
        orgId: VALID_UUID,
      }).success,
    ).toBe(false);

    expect(
      updateLifeEventBody.safeParse({
        communitySlug: "parish-au",
        eventId: OTHER_UUID,
        version: 1,
        title: "Parish record",
        type: "baptism",
        date: "2020-01-01",
        communityId: VALID_UUID,
      }).success,
    ).toBe(false);

    expect(
      updateLifeEventBody.safeParse({
        communitySlug: "parish-au",
        eventId: OTHER_UUID,
        version: 1,
        title: "Parish record",
        type: "baptism",
        date: "2020-01-01",
        personId: VALID_UUID, // person cannot change
      }).success,
    ).toBe(false);
  });

  it("a child's life event in the list is the id and version only", () => {
    expect(
      listLifeEventsResponse.safeParse({
        items: [
          { eventId: VALID_UUID, version: 1 },
          { eventId: OTHER_UUID, version: 2 },
        ],
      }).success,
    ).toBe(true);

    // A child's row cannot carry a field: type, date, place and notes are read one at a time
    expect(
      listLifeEventsResponse.safeParse({
        items: [{ eventId: VALID_UUID, version: 1, type: "baptism" }],
      }).success,
    ).toBe(false);
    expect(
      listLifeEventsResponse.safeParse({
        items: [{ eventId: VALID_UUID, version: 1, place: "Chapel" }],
      }).success,
    ).toBe(false);
    expect(
      listLifeEventsResponse.safeParse({
        items: [{ eventId: "not-a-uuid", version: 1 }],
      }).success,
    ).toBe(false);
  });

  it("validates response shapes and rejects extra fields", () => {
    // List response
    expect(
      listLifeEventsResponse.safeParse({
        items: [
          {
            eventId: VALID_UUID,
            version: 1,
            title: null,
            type: "baptism",
            date: "2020-01-01",
            place: "Chapel",
            notes: null,
            photoCount: 0,
            firstPhotoUrl: null,
          },
        ],
      }).success,
    ).toBe(true);

    expect(
      listLifeEventsResponse.safeParse({
        items: [],
      }).success,
    ).toBe(true);

    expect(
      listLifeEventsResponse.safeParse({
        items: [],
        extra: "not allowed",
      }).success,
    ).toBe(false);

    // Create response
    expect(
      createLifeEventResponse.safeParse({
        eventId: VALID_UUID,
        version: 1,
      }).success,
    ).toBe(true);

    expect(
      createLifeEventResponse.safeParse({
        eventId: VALID_UUID,
        version: 1,
        extra: "not allowed",
      }).success,
    ).toBe(false);

    // Update response
    expect(
      updateLifeEventResponse.safeParse({
        version: 2,
      }).success,
    ).toBe(true);

    expect(
      updateLifeEventResponse.safeParse({
        version: 2,
        extra: "not allowed",
      }).success,
    ).toBe(false);
  });

  it("requires a trimmed title of 1 to 200 characters on create and update", () => {
    const create = {
      communitySlug: "parish-au",
      personId: VALID_UUID,
      type: "baptism",
      date: "2020-01-01",
    };
    const update = {
      communitySlug: "parish-au",
      eventId: OTHER_UUID,
      version: 1,
      type: "baptism",
      date: "2020-01-01",
    };
    for (const [schema, body] of [
      [createLifeEventBody, create],
      [updateLifeEventBody, update],
    ] as const) {
      expect(schema.parse({ ...body, title: "  Baptism of Sam  " }).title).toBe("Baptism of Sam");
      expect(schema.safeParse({ ...body, title: "a".repeat(200) }).success).toBe(true);
      expect(schema.safeParse(body).success).toBe(false);
      for (const title of [null, "", "   ", "a".repeat(201)]) {
        expect(schema.safeParse({ ...body, title }).success).toBe(false);
      }
    }
  });

  it("counts title length in Unicode code points", () => {
    const create = {
      communitySlug: "parish-au",
      personId: VALID_UUID,
      type: "baptism",
      date: "2020-01-01",
    };
    const emoji = "\u{1F600}";
    expect(createLifeEventBody.safeParse({ ...create, title: emoji.repeat(200) }).success).toBe(
      true,
    );
    expect(createLifeEventBody.safeParse({ ...create, title: emoji.repeat(201) }).success).toBe(
      false,
    );
  });

  it("a child's list item is exactly the event id and version", () => {
    const item = { eventId: VALID_UUID, version: 1 };
    expect(listLifeEventsResponse.safeParse({ items: [item] }).success).toBe(true);
    for (const extra of [{ title: "Baptism" }, { title: null }, { type: "baptism" }]) {
      expect(listLifeEventsResponse.safeParse({ items: [{ ...item, ...extra }] }).success).toBe(
        false,
      );
    }
    expect(listLifeEventsResponse.safeParse({ items: [{ eventId: VALID_UUID }] }).success).toBe(
      false,
    );
  });

  it("an adult's list item carries its title, or null", () => {
    const item = {
      eventId: VALID_UUID,
      version: 1,
      type: "baptism",
      date: "2020-01-01",
      place: null,
      notes: null,
      photoCount: 0,
      firstPhotoUrl: null,
    };
    for (const title of ["Baptism of Sam", null]) {
      expect(listLifeEventsResponse.safeParse({ items: [{ ...item, title }] }).success).toBe(true);
    }
    expect(listLifeEventsResponse.safeParse({ items: [item] }).success).toBe(false);
  });
});

describe("the family list", () => {
  const item = {
    eventId: VALID_UUID,
    version: 1,
    title: null,
    type: "baptism",
    date: "2020-01-01",
    place: null,
    notes: null,
    photoCount: 0,
    firstPhotoUrl: null,
    subject: "family",
  };

  it("takes a community and a household, and nothing else", () => {
    const body = { communitySlug: "parish-au", householdId: VALID_UUID };
    expect(listFamilyLifeEventsBody.safeParse(body).success).toBe(true);
    for (const bad of [
      { communitySlug: "parish-au" },
      { ...body, personId: VALID_UUID },
      { ...body, orgId: VALID_UUID },
    ]) {
      expect(listFamilyLifeEventsBody.safeParse(bad).success).toBe(false);
    }
    // The person list takes no household.
    expect(listLifeEventsBody.safeParse(body).success).toBe(false);
  });

  it("answers items with a subject, and truncated", () => {
    for (const subject of ["family", VALID_UUID]) {
      expect(
        listFamilyLifeEventsResponse.safeParse({ items: [{ ...item, subject }], truncated: false })
          .success,
      ).toBe(true);
    }
    for (const bad of [
      { items: [item] },
      { items: [{ ...item, subject: "someone" }], truncated: false },
      { items: [{ ...item, subject: undefined }], truncated: false },
      { items: [{ eventId: VALID_UUID, version: 1 }], truncated: false },
      { items: Array.from({ length: 201 }, () => item), truncated: true },
    ]) {
      expect(listFamilyLifeEventsResponse.safeParse(bad).success).toBe(false);
    }
  });
});

describe("life event list, delete and restore route bodies", () => {
  const base = { communitySlug: "parish-au" };

  it("the list takes a person or a family, each with or without deleted true", () => {
    for (const subject of [{ personId: VALID_UUID }, { householdId: VALID_UUID }]) {
      for (const flag of [{}, { deleted: true }]) {
        expect(listLifeEventsRouteBody.safeParse({ ...base, ...subject, ...flag }).success).toBe(
          true,
        );
      }
    }
  });

  it("the list refuses both ids, neither, a malformed id and any other deleted value", () => {
    for (const bad of [
      { ...base },
      { ...base, deleted: true },
      { ...base, personId: VALID_UUID, householdId: OTHER_UUID },
      { ...base, personId: "not-a-uuid", deleted: true },
      { ...base, householdId: "not-a-uuid", deleted: true },
      { ...base, personId: VALID_UUID, deleted: false },
      { ...base, householdId: VALID_UUID, deleted: "true" },
    ]) {
      expect(listLifeEventsRouteBody.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("delete and restore take a community, an event and a version, and nothing else", () => {
    const body = { ...base, eventId: VALID_UUID, version: 1 };
    for (const schema of [deleteLifeEventBody, restoreLifeEventBody]) {
      expect(schema.safeParse(body).success).toBe(true);
      for (const bad of [
        { ...base, eventId: VALID_UUID },
        { ...base, version: 1 },
        { ...body, version: 0 },
        { ...body, eventId: "not-a-uuid" },
        { ...body, personId: OTHER_UUID },
      ]) {
        expect(schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      }
    }
  });
});

describe("life event photo contracts", () => {
  const save = {
    communitySlug: "parish-au",
    title: "Wedding",
    type: "marriage",
    date: "2020-02-02",
  };
  const ids = Array.from(
    { length: 13 },
    (_, index) => `00000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`,
  );

  it("takes up to 12 photo ids and a confirmation that is only ever true", () => {
    const shapes = [
      (extra: object) =>
        createLifeEventBody.safeParse({ ...save, householdId: VALID_UUID, ...extra }),
      (extra: object) => createLifeEventBody.safeParse({ ...save, personId: VALID_UUID, ...extra }),
      (extra: object) =>
        updateLifeEventBody.safeParse({ ...save, eventId: VALID_UUID, version: 1, ...extra }),
    ];
    for (const parse of shapes) {
      expect(parse({}).success).toBe(true);
      expect(parse({ photos: [] }).success).toBe(true);
      expect(parse({ photos: ids.slice(0, 12), noChildrenConfirmed: true }).success).toBe(true);
      expect(parse({ photos: ids }).success).toBe(false);
      expect(parse({ photos: ["not-an-id"] }).success).toBe(false);
      expect(parse({ noChildrenConfirmed: false }).success).toBe(false);
    }
  });

  it("answers a list item of an adult or a family with its count and first photo", () => {
    const item = {
      eventId: VALID_UUID,
      version: 1,
      title: null,
      type: "marriage",
      date: "2020-02-02",
      place: null,
      notes: null,
    };
    const parse = (extra: object) =>
      listLifeEventsResponse.safeParse({ items: [{ ...item, ...extra }] });
    expect(parse({ photoCount: 0, firstPhotoUrl: null }).success).toBe(true);
    expect(parse({ photoCount: 2, firstPhotoUrl: "https://files.invalid/x" }).success).toBe(true);
    expect(parse({}).success).toBe(false);
    // A child's item carries neither.
    expect(
      listLifeEventsResponse.safeParse({
        items: [{ eventId: VALID_UUID, version: 1, photoCount: 1 }],
      }).success,
    ).toBe(false);
  });

  it("asks for an event's photos by community and event, and answers ids with links", () => {
    const body = { communitySlug: "parish-au", eventId: VALID_UUID };
    expect(listLifeEventPhotosBody.safeParse(body).success).toBe(true);
    expect(listLifeEventPhotosBody.safeParse({ ...body, personId: OTHER_UUID }).success).toBe(
      false,
    );
    expect(
      listLifeEventPhotosResponse.safeParse({
        photos: [
          { fileId: VALID_UUID, url: "https://files.invalid/x" },
          { fileId: OTHER_UUID, url: null },
        ],
      }).success,
    ).toBe(true);
    expect(
      listLifeEventPhotosResponse.safeParse({ photos: [{ fileId: VALID_UUID }] }).success,
    ).toBe(false);
  });

  it("names the three refusals and nothing else", () => {
    for (const error of ["no_children_confirmation", "photo_unusable", "photo_not_allowed"]) {
      expect(lifeEventPhotoRefusal.safeParse({ error }).success, error).toBe(true);
      expect(lifeEventPhotoRefusal.safeParse({ error, fileId: VALID_UUID }).success).toBe(false);
    }
    expect(lifeEventPhotoRefusal.safeParse({ error: "other" }).success).toBe(false);
  });
});
