import { describe, expect, it } from "vitest";

import {
  createPersonBody,
  deletedPeopleListResponse,
  listPeopleBody,
  minorLifeEventViewBody,
  minorViewBody,
  minorViewErrorBody,
  minorViewNameResponse,
  minorViewValueResponse,
  peopleErrorBody,
  peopleSummaryBody,
  peopleSummaryResponse,
  personActivityBody,
  personActivityResponse,
  personFamilyBody,
  personFamilyResponse,
  personDeleteBody,
  personDeleteResponse,
  personRestoreBody,
  personRestoreResponse,
  personStatusBody,
  personStatusResponse,
  PERSON_SOURCES,
  PERSON_GENDERS,
  type AdultReadPersonResponse,
  type PersonGender,
  readPersonBody,
  updatePersonBody,
} from "./people.js";

const VALID_UUID = "00000000-0000-4000-8000-000000000001";

describe("people contract schemas (pin 2)", () => {
  it("parses valid list, read, create, and update bodies", () => {
    expect(
      listPeopleBody.safeParse({
        communitySlug: "parish-au",
        kind: "adults",
        search: "John",
        limit: 50,
      }).success,
    ).toBe(true);

    expect(
      listPeopleBody.safeParse({
        communitySlug: "parish-au",
        kind: "minors",
        cursor: "opaque-cursor-token",
      }).success,
    ).toBe(true);

    expect(
      readPersonBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
      }).success,
    ).toBe(true);

    expect(
      createPersonBody.safeParse({
        communitySlug: "parish-au",
        givenName: "Jane",
        familyName: "Doe",
        email: "jane.doe@example.com",
        phone: "+61411111111",
        dateOfBirth: "1990-01-01",
      }).success,
    ).toBe(true);

    expect(
      updatePersonBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        version: 1,
        givenName: "Janet",
        email: null,
      }).success,
    ).toBe(true);
  });

  it("strictly rejects forbidden fields: includeRestricted, isMinor, orgId, communityId (pin 2)", () => {
    for (const schema of [listPeopleBody, readPersonBody, createPersonBody, updatePersonBody]) {
      const base =
        schema === listPeopleBody
          ? { communitySlug: "slug" }
          : schema === readPersonBody
            ? { communitySlug: "slug", personId: VALID_UUID }
            : schema === createPersonBody
              ? { communitySlug: "slug", givenName: "A", familyName: "B" }
              : schema === updatePersonBody
                ? { communitySlug: "slug", personId: VALID_UUID, version: 1 }
                : { communitySlug: "slug" };

      expect(schema.safeParse({ ...base, includeRestricted: true }).success).toBe(false);
      expect(schema.safeParse({ ...base, isMinor: false }).success).toBe(false);
      expect(schema.safeParse({ ...base, orgId: VALID_UUID }).success).toBe(false);
      expect(schema.safeParse({ ...base, communityId: VALID_UUID }).success).toBe(false);
      expect(schema.safeParse({ ...base, extra: "forbidden" }).success).toBe(false);
    }
  });

  it("enforces validation constraints on fields", () => {
    // kind must be adults or minors
    expect(listPeopleBody.safeParse({ communitySlug: "slug", kind: "unknown" }).success).toBe(
      false,
    );

    // limit bounds 1 to 100
    expect(listPeopleBody.safeParse({ communitySlug: "slug", limit: 0 }).success).toBe(false);
    expect(listPeopleBody.safeParse({ communitySlug: "slug", limit: 101 }).success).toBe(false);

    // search length cap 100
    expect(
      listPeopleBody.safeParse({ communitySlug: "slug", search: "a".repeat(101) }).success,
    ).toBe(false);

    // cursor length cap 1024
    expect(
      listPeopleBody.safeParse({ communitySlug: "slug", cursor: "c".repeat(1024) }).success,
    ).toBe(true);
    expect(
      listPeopleBody.safeParse({ communitySlug: "slug", cursor: "c".repeat(1025) }).success,
    ).toBe(false);

    // names min 1 max 100
    expect(
      createPersonBody.safeParse({
        communitySlug: "slug",
        givenName: "",
        familyName: "Doe",
      }).success,
    ).toBe(false);
    expect(
      createPersonBody.safeParse({
        communitySlug: "slug",
        givenName: "a".repeat(101),
        familyName: "Doe",
      }).success,
    ).toBe(false);

    // version must be a positive integer
    expect(
      updatePersonBody.safeParse({
        communitySlug: "slug",
        personId: VALID_UUID,
        version: 0,
      }).success,
    ).toBe(false);
    expect(
      updatePersonBody.safeParse({
        communitySlug: "slug",
        personId: VALID_UUID,
        version: -1,
      }).success,
    ).toBe(false);
    expect(
      updatePersonBody.safeParse({
        communitySlug: "slug",
        personId: VALID_UUID,
        version: 1.5,
      }).success,
    ).toBe(false);

    // UUID validation
    expect(
      readPersonBody.safeParse({
        communitySlug: "slug",
        personId: "not-a-uuid",
      }).success,
    ).toBe(false);
  });

  it("fits well under the 4096-byte request body cap at maximum field lengths", () => {
    const maxCreateBody = {
      communitySlug: "a".repeat(100),
      givenName: "g".repeat(100),
      familyName: "f".repeat(100),
      email: `${"e".repeat(50)}@${"example".repeat(5)}.com`,
      phone: "+614" + "1".repeat(20),
      dateOfBirth: "1999-12-31",
    };
    expect(createPersonBody.safeParse(maxCreateBody).success).toBe(true);
    const serializedCreate = JSON.stringify(maxCreateBody);
    expect(Buffer.byteLength(serializedCreate, "utf8")).toBeLessThan(4096);

    const maxUpdateBody = {
      communitySlug: "a".repeat(100),
      personId: VALID_UUID,
      version: 999999,
      givenName: "g".repeat(100),
      familyName: "f".repeat(100),
      email: `${"e".repeat(50)}@${"example".repeat(5)}.com`,
      phone: "+614" + "1".repeat(20),
      dateOfBirth: "1999-12-31",
    };
    expect(updatePersonBody.safeParse(maxUpdateBody).success).toBe(true);
    const serializedUpdate = JSON.stringify(maxUpdateBody);
    expect(Buffer.byteLength(serializedUpdate, "utf8")).toBeLessThan(4096);
  });

  it("gender and address on adult create, update and read contracts (Task 3)", () => {
    expect(PERSON_GENDERS).toEqual(["male", "female", "other"]);

    for (const gender of ["male", "female", "other", null] as const) {
      expect(
        createPersonBody.safeParse({
          communitySlug: "parish-au",
          givenName: "Jane",
          familyName: "Doe",
          gender,
        }).success,
        String(gender),
      ).toBe(true);

      expect(
        updatePersonBody.safeParse({
          communitySlug: "parish-au",
          personId: VALID_UUID,
          version: 1,
          gender,
        }).success,
        String(gender),
      ).toBe(true);
    }

    for (const badGender of ["", "Male", "FEMALE", "nonbinary", "unknown", 123]) {
      expect(
        createPersonBody.safeParse({
          communitySlug: "parish-au",
          givenName: "Jane",
          familyName: "Doe",
          gender: badGender,
        }).success,
        String(badGender),
      ).toBe(false);

      expect(
        updatePersonBody.safeParse({
          communitySlug: "parish-au",
          personId: VALID_UUID,
          version: 1,
          gender: badGender,
        }).success,
        String(badGender),
      ).toBe(false);
    }

    const parsedCreate = createPersonBody.parse({
      communitySlug: "parish-au",
      givenName: "Jane",
      familyName: "Doe",
      gender: "female",
      address: "  42 Wattle St\nSydney NSW 2000  ",
    }) as { gender?: PersonGender | null; address?: string | null };
    expect(parsedCreate.gender).toBe("female");
    expect(parsedCreate.address).toBe("42 Wattle St\nSydney NSW 2000");

    const parsedUpdate = updatePersonBody.parse({
      communitySlug: "parish-au",
      personId: VALID_UUID,
      version: 1,
      gender: null,
      address: `  ${"a".repeat(500)}  `,
    }) as { gender?: PersonGender | null; address?: string | null };
    expect(parsedUpdate.gender).toBeNull();
    expect(parsedUpdate.address).toBe("a".repeat(500));

    // Empty / whitespace address is accepted and trimmed to ""
    const parsedBlank = updatePersonBody.parse({
      communitySlug: "parish-au",
      personId: VALID_UUID,
      version: 1,
      address: "   ",
    }) as { address?: string | null };
    expect(parsedBlank.address).toBe("");

    // Over 500 characters after trim is rejected
    expect(
      createPersonBody.safeParse({
        communitySlug: "parish-au",
        givenName: "Jane",
        familyName: "Doe",
        address: "a".repeat(501),
      }).success,
    ).toBe(false);
    expect(
      updatePersonBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        version: 1,
        address: `${"a".repeat(499)}\nbb`,
      }).success,
    ).toBe(false);

    // Contracts stay strict with new fields present
    expect(
      createPersonBody.safeParse({
        communitySlug: "parish-au",
        givenName: "Jane",
        familyName: "Doe",
        gender: "other",
        address: "10 High St",
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      updatePersonBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        version: 1,
        gender: "other",
        address: "10 High St",
        extra: true,
      }).success,
    ).toBe(false);

    // Maximum create and update bodies with 500-char address stay under 4096 bytes
    const fullCreate = {
      communitySlug: "a".repeat(100),
      givenName: "g".repeat(100),
      familyName: "f".repeat(100),
      email: `${"e".repeat(50)}@${"example".repeat(5)}.com`,
      phone: "+614" + "1".repeat(20),
      dateOfBirth: "1999-12-31",
      gender: "female",
      address: "a".repeat(500),
    };
    expect(createPersonBody.safeParse(fullCreate).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(fullCreate), "utf8")).toBeLessThan(4096);

    const readShape: AdultReadPersonResponse = {
      personId: VALID_UUID,
      householdId: null,
      isMinor: false,
      ageBasis: "declared_adult",
      birthdayMd: null,
      givenName: "Jane",
      familyName: "Doe",
      email: null,
      phone: null,
      dateOfBirth: null,
      gender: "female",
      address: "42 Wattle St\nSydney NSW 2000",
      version: 1,
      status: "active",
      source: "manual",
    };
    expect(readShape.gender).toBe("female");
    expect(readShape.address).toBe("42 Wattle St\nSydney NSW 2000");
  });

  it("listPeopleBody refuses status, source and groupId with kind minors", () => {
    // With kind minors, status, source and groupId are each refused
    expect(
      listPeopleBody.safeParse({
        communitySlug: "slug",
        kind: "minors",
        status: "active",
      }).success,
    ).toBe(false);

    expect(
      listPeopleBody.safeParse({
        communitySlug: "slug",
        kind: "minors",
        source: "manual",
      }).success,
    ).toBe(false);

    expect(
      listPeopleBody.safeParse({
        communitySlug: "slug",
        kind: "minors",
        groupId: VALID_UUID,
      }).success,
    ).toBe(false);

    // Without kind: "minors", status, source and groupId are accepted
    expect(
      listPeopleBody.safeParse({
        communitySlug: "slug",
        kind: "adults",
        status: "active",
        source: "manual",
        groupId: VALID_UUID,
      }).success,
    ).toBe(true);

    expect(
      listPeopleBody.safeParse({
        communitySlug: "slug",
        status: "inactive",
        source: "family_records",
      }).success,
    ).toBe(true);

    // Kind minors without those filters is accepted
    expect(
      listPeopleBody.safeParse({
        communitySlug: "slug",
        kind: "minors",
      }).success,
    ).toBe(true);

    // Negative cases: non-UUID groupId and unknown status
    expect(
      listPeopleBody.safeParse({
        communitySlug: "slug",
        groupId: "not-a-uuid",
      }).success,
    ).toBe(false);

    expect(
      listPeopleBody.safeParse({
        communitySlug: "slug",
        status: "unknown-status",
      }).success,
    ).toBe(false);
  });

  it("createPersonBody and updatePersonBody accept only manual and family_records as source", () => {
    // createPersonBody accepts manual and family_records
    expect(
      createPersonBody.safeParse({
        communitySlug: "slug",
        givenName: "Jane",
        familyName: "Doe",
        source: "manual",
      }).success,
    ).toBe(true);

    expect(
      createPersonBody.safeParse({
        communitySlug: "slug",
        givenName: "Jane",
        familyName: "Doe",
        source: "family_records",
      }).success,
    ).toBe(true);

    expect(
      createPersonBody.safeParse({
        communitySlug: "slug",
        givenName: "Jane",
        familyName: "Doe",
      }).success,
    ).toBe(true);

    // updatePersonBody accepts manual and family_records
    expect(
      updatePersonBody.safeParse({
        communitySlug: "slug",
        personId: VALID_UUID,
        version: 1,
        source: "manual",
      }).success,
    ).toBe(true);

    expect(
      updatePersonBody.safeParse({
        communitySlug: "slug",
        personId: VALID_UUID,
        version: 1,
        source: "family_records",
      }).success,
    ).toBe(true);

    expect(
      updatePersonBody.safeParse({
        communitySlug: "slug",
        personId: VALID_UUID,
        version: 1,
      }).success,
    ).toBe(true);

    // Both reject other sources from PERSON_SOURCES or arbitrary strings
    for (const source of [
      "website",
      "form",
      "donation",
      "event_rsvp",
      "event_booking",
      "volunteer_application",
      "mobile_app",
      "mobile_app_family",
      "newsletter",
      "membership",
      "shop",
      "auto",
      "other",
    ]) {
      expect(
        createPersonBody.safeParse({
          communitySlug: "slug",
          givenName: "Jane",
          familyName: "Doe",
          source,
        }).success,
      ).toBe(false);

      expect(
        updatePersonBody.safeParse({
          communitySlug: "slug",
          personId: VALID_UUID,
          version: 1,
          source,
        }).success,
      ).toBe(false);
    }
  });

  it("PERSON_SOURCES lists the fourteen keys in order", () => {
    expect(PERSON_SOURCES).toEqual([
      "manual",
      "family_records",
      "website",
      "form",
      "donation",
      "event_rsvp",
      "event_booking",
      "volunteer_application",
      "mobile_app",
      "mobile_app_family",
      "newsletter",
      "membership",
      "shop",
      "auto",
    ]);
  });

  it("peopleSummaryBody refuses an addedSince without an offset", () => {
    // Rejects naive datetime without timezone offset
    expect(
      peopleSummaryBody.safeParse({
        communitySlug: "parish-au",
        addedSince: "2026-10-01T00:00:00",
      }).success,
    ).toBe(false);

    // Rejects date-only string
    expect(
      peopleSummaryBody.safeParse({
        communitySlug: "parish-au",
        addedSince: "2026-10-01",
      }).success,
    ).toBe(false);

    // Accepts ISO 8601 instants with UTC offset Z
    expect(
      peopleSummaryBody.safeParse({
        communitySlug: "parish-au",
        addedSince: "2026-10-01T00:00:00Z",
      }).success,
    ).toBe(true);

    // Accepts ISO 8601 instants with numeric positive offset
    expect(
      peopleSummaryBody.safeParse({
        communitySlug: "parish-au",
        addedSince: "2026-10-01T00:00:00+11:00",
      }).success,
    ).toBe(true);

    // Accepts ISO 8601 instants with numeric negative offset
    expect(
      peopleSummaryBody.safeParse({
        communitySlug: "parish-au",
        addedSince: "2026-10-01T00:00:00-05:00",
      }).success,
    ).toBe(true);

    // Accepts ISO 8601 instants with fractional seconds
    expect(
      peopleSummaryBody.safeParse({
        communitySlug: "parish-au",
        addedSince: "2026-10-01T00:00:00.123+11:00",
      }).success,
    ).toBe(true);
  });

  it("personStatusBody parses valid bodies and strictly rejects invalid or extra fields", () => {
    expect(
      personStatusBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        version: 1,
        status: "active",
      }).success,
    ).toBe(true);

    expect(
      personStatusBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        version: 2,
        status: "inactive",
      }).success,
    ).toBe(true);

    // Rejects invalid status
    expect(
      personStatusBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        version: 1,
        status: "unknown",
      }).success,
    ).toBe(false);

    // Rejects non-positive or non-integer version
    expect(
      personStatusBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        version: 0,
        status: "active",
      }).success,
    ).toBe(false);

    expect(
      personStatusBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        version: 1.5,
        status: "active",
      }).success,
    ).toBe(false);

    // Rejects non-UUID personId
    expect(
      personStatusBody.safeParse({
        communitySlug: "parish-au",
        personId: "not-a-uuid",
        version: 1,
        status: "active",
      }).success,
    ).toBe(false);

    // Strictly rejects extra fields
    expect(
      personStatusBody.safeParse({
        communitySlug: "parish-au",
        personId: VALID_UUID,
        version: 1,
        status: "active",
        extra: "forbidden",
      }).success,
    ).toBe(false);
  });

  it("personStatusResponse parses valid responses and strictly rejects invalid or extra fields", () => {
    expect(
      personStatusResponse.safeParse({
        version: 1,
        status: "active",
      }).success,
    ).toBe(true);

    expect(
      personStatusResponse.safeParse({
        version: 5,
        status: "inactive",
      }).success,
    ).toBe(true);

    // Rejects invalid status
    expect(
      personStatusResponse.safeParse({
        version: 1,
        status: "other",
      }).success,
    ).toBe(false);

    // Rejects non-positive version
    expect(
      personStatusResponse.safeParse({
        version: 0,
        status: "active",
      }).success,
    ).toBe(false);

    // Strictly rejects extra fields
    expect(
      personStatusResponse.safeParse({
        version: 1,
        status: "active",
        extra: "forbidden",
      }).success,
    ).toBe(false);
  });

  it("peopleSummaryBody parses valid bodies and strictly rejects invalid or extra fields", () => {
    expect(
      peopleSummaryBody.safeParse({
        communitySlug: "parish-au",
        addedSince: "2026-10-01T00:00:00Z",
      }).success,
    ).toBe(true);

    // Missing addedSince
    expect(
      peopleSummaryBody.safeParse({
        communitySlug: "parish-au",
      }).success,
    ).toBe(false);

    // Missing communitySlug
    expect(
      peopleSummaryBody.safeParse({
        addedSince: "2026-10-01T00:00:00Z",
      }).success,
    ).toBe(false);

    // Empty communitySlug
    expect(
      peopleSummaryBody.safeParse({
        communitySlug: "",
        addedSince: "2026-10-01T00:00:00Z",
      }).success,
    ).toBe(false);

    // Strictly rejects extra fields
    expect(
      peopleSummaryBody.safeParse({
        communitySlug: "parish-au",
        addedSince: "2026-10-01T00:00:00Z",
        extra: "forbidden",
      }).success,
    ).toBe(false);
  });

  it("peopleSummaryResponse parses valid responses and strictly rejects invalid or extra fields", () => {
    expect(
      peopleSummaryResponse.safeParse({
        total: 10,
        active: 8,
        inactive: 2,
        addedSince: 3,
      }).success,
    ).toBe(true);

    expect(
      peopleSummaryResponse.safeParse({
        total: 10,
        active: 8,
        inactive: 2,
        addedSince: 3,
        groups: [
          { id: VALID_UUID, name: "Choir" },
          { id: "00000000-0000-4000-8000-000000000002", name: "Youth" },
        ],
      }).success,
    ).toBe(true);

    expect(
      peopleSummaryResponse.safeParse({
        total: 0,
        active: 0,
        inactive: 0,
        addedSince: 0,
        groups: [],
      }).success,
    ).toBe(true);

    // Rejects negative counts
    expect(
      peopleSummaryResponse.safeParse({
        total: -1,
        active: 0,
        inactive: 0,
        addedSince: 0,
      }).success,
    ).toBe(false);

    // Rejects non-integer counts
    expect(
      peopleSummaryResponse.safeParse({
        total: 1.5,
        active: 0,
        inactive: 0,
        addedSince: 0,
      }).success,
    ).toBe(false);

    // Rejects invalid group in groups array
    expect(
      peopleSummaryResponse.safeParse({
        total: 1,
        active: 1,
        inactive: 0,
        addedSince: 1,
        groups: [{ id: "not-a-uuid", name: "Choir" }],
      }).success,
    ).toBe(false);

    // Strictly rejects extra fields
    expect(
      peopleSummaryResponse.safeParse({
        total: 1,
        active: 1,
        inactive: 0,
        addedSince: 1,
        extra: "forbidden",
      }).success,
    ).toBe(false);
  });
});

describe("contact delete contracts", () => {
  const listed = {
    id: VALID_UUID,
    givenName: "Gina",
    familyName: "Example",
    deletedAt: "2026-11-23T01:02:03.456Z",
    purgeAfter: "2026-12-23T01:02:03.456Z",
    version: 3,
  };

  it("the list body refuses status deleted with source, groupId or kind minors", () => {
    expect(listPeopleBody.safeParse({ communitySlug: "slug", status: "deleted" }).success).toBe(
      true,
    );
    expect(
      listPeopleBody.safeParse({
        communitySlug: "slug",
        kind: "adults",
        status: "deleted",
        search: "Gin",
        limit: 20,
        cursor: "opaque",
      }).success,
    ).toBe(true);
    expect(
      listPeopleBody.safeParse({ communitySlug: "slug", status: "deleted", source: "manual" })
        .success,
    ).toBe(false);
    expect(
      listPeopleBody.safeParse({ communitySlug: "slug", status: "deleted", groupId: VALID_UUID })
        .success,
    ).toBe(false);
    expect(
      listPeopleBody.safeParse({ communitySlug: "slug", kind: "minors", status: "deleted" })
        .success,
    ).toBe(false);
    // The other statuses still take source and groupId.
    expect(
      listPeopleBody.safeParse({
        communitySlug: "slug",
        status: "active",
        source: "manual",
        groupId: VALID_UUID,
      }).success,
    ).toBe(true);
  });

  it("delete and restore bodies take a person id and a version only", () => {
    for (const schema of [personDeleteBody, personRestoreBody]) {
      expect(
        schema.safeParse({ communitySlug: "slug", personId: VALID_UUID, version: 1 }).success,
      ).toBe(true);
      expect(schema.safeParse({ communitySlug: "slug", personId: VALID_UUID }).success).toBe(false);
      expect(
        schema.safeParse({ communitySlug: "slug", personId: VALID_UUID, version: 0 }).success,
      ).toBe(false);
      expect(
        schema.safeParse({ communitySlug: "slug", personId: "not-a-uuid", version: 1 }).success,
      ).toBe(false);
      expect(
        schema.safeParse({
          communitySlug: "slug",
          personId: VALID_UUID,
          version: 1,
          extra: "forbidden",
        }).success,
      ).toBe(false);
    }
  });

  it("delete and restore responses are strict", () => {
    expect(
      personDeleteResponse.safeParse({
        personId: VALID_UUID,
        version: 2,
        purgeAfter: "2026-12-23T01:02:03.456Z",
      }).success,
    ).toBe(true);
    expect(
      personDeleteResponse.safeParse({ personId: VALID_UUID, version: 2, purgeAfter: "soon" })
        .success,
    ).toBe(false);
    expect(personDeleteResponse.safeParse({ personId: VALID_UUID, version: 2 }).success).toBe(
      false,
    );
    expect(personRestoreResponse.safeParse({ personId: VALID_UUID, version: 3 }).success).toBe(
      true,
    );
    expect(
      personRestoreResponse.safeParse({ personId: VALID_UUID, version: 3, extra: 1 }).success,
    ).toBe(false);
  });

  it("the deleted list response carries names and dates only", () => {
    expect(deletedPeopleListResponse.safeParse({ items: [listed], nextCursor: null }).success).toBe(
      true,
    );
    expect(
      deletedPeopleListResponse.safeParse({ items: [listed], nextCursor: "opaque" }).success,
    ).toBe(true);
    expect(
      deletedPeopleListResponse.safeParse({
        items: [{ ...listed, email: "gina@example.test" }],
        nextCursor: null,
      }).success,
    ).toBe(false);
    expect(
      deletedPeopleListResponse.safeParse({
        items: [{ ...listed, deletedAt: "yesterday" }],
        nextCursor: null,
      }).success,
    ).toBe(false);
    expect(deletedPeopleListResponse.safeParse({ items: [listed] }).success).toBe(false);
  });

  it("the error body is a code from the five refusals and nothing else", () => {
    for (const code of [
      "linked_user",
      "pending_invitation",
      "sole_guardian",
      "duplicate_deleted",
      "subject_hidden",
    ]) {
      expect(peopleErrorBody.safeParse({ code }).success).toBe(true);
    }
    expect(peopleErrorBody.safeParse({ code: "conflict" }).success).toBe(false);
    expect(peopleErrorBody.safeParse({}).success).toBe(false);
    expect(peopleErrorBody.safeParse({ code: "linked_user", message: "x" }).success).toBe(false);
  });
});

describe("the View contracts for a child's fields", () => {
  const OTHER_UUID = "00000000-0000-4000-8000-000000000002";
  const person = { communitySlug: "parish-au", personId: VALID_UUID };
  const lifeEvent = { ...person, lifeEventId: OTHER_UUID };
  const PERSON_FIELDS = ["name", "dateOfBirth", "email", "phone", "gender", "address"];
  const EVENT_FIELDS = ["type", "date", "place", "notes", "title"];

  it("pin 72: each View body takes only its own fields; the person route refuses notes", () => {
    expect(minorViewBody.safeParse({ ...person, field: "notes" }).success).toBe(false);
    for (const field of PERSON_FIELDS) {
      expect(minorViewBody.safeParse({ ...person, field }).success, field).toBe(true);
    }
    for (const field of EVENT_FIELDS) {
      expect(minorLifeEventViewBody.safeParse({ ...lifeEvent, field }).success, field).toBe(true);
    }
    for (const field of [...EVENT_FIELDS, "givenName", "birthdayMd", "all", "", null]) {
      expect(minorViewBody.safeParse({ ...person, field }).success, String(field)).toBe(false);
    }
    for (const field of [...PERSON_FIELDS, "all", "", null]) {
      expect(minorLifeEventViewBody.safeParse({ ...lifeEvent, field }).success, String(field)).toBe(
        false,
      );
    }
  });

  it("each View body is strict: one field, the ids as uuids, and nothing else", () => {
    // One field per View: a list of fields is refused.
    expect(minorViewBody.safeParse({ ...person, field: ["name", "email"] }).success).toBe(false);
    expect(minorViewBody.safeParse(person).success).toBe(false);
    expect(minorViewBody.safeParse({ ...person, personId: "child-1", field: "name" }).success).toBe(
      false,
    );
    expect(minorViewBody.safeParse({ personId: VALID_UUID, field: "name" }).success).toBe(false);
    for (const extra of [
      { lifeEventId: OTHER_UUID },
      { includeRestricted: true },
      { childView: "admin" },
      { orgId: OTHER_UUID },
    ]) {
      expect(minorViewBody.safeParse({ ...person, field: "name", ...extra }).success).toBe(false);
    }
    expect(minorLifeEventViewBody.safeParse({ ...person, field: "type" }).success).toBe(false);
    expect(
      minorLifeEventViewBody.safeParse({ ...lifeEvent, lifeEventId: "first", field: "type" })
        .success,
    ).toBe(false);
    expect(
      minorLifeEventViewBody.safeParse({ ...lifeEvent, field: "type", eventId: OTHER_UUID })
        .success,
    ).toBe(false);
  });

  it("a name View answers its two parts, each of which may be empty, and nothing else", () => {
    for (const value of [
      { given: "Zephyrine", family: "Quillonwick" },
      { given: null, family: "Quillonwick" },
      { given: "Zephyrine", family: null },
      { given: null, family: null },
    ]) {
      expect(minorViewNameResponse.safeParse({ value }).success).toBe(true);
    }
    for (const answer of [
      { value: null },
      { value: "Zephyrine" },
      { value: { given: "Zephyrine" } },
      { value: { given: "Zephyrine", family: null, dateOfBirth: "2018-05-05" } },
      { value: { given: null, family: null }, personId: VALID_UUID },
    ]) {
      expect(minorViewNameResponse.safeParse(answer).success, JSON.stringify(answer)).toBe(false);
    }
  });

  it("every other View answers one string or null, and nothing else", () => {
    expect(minorViewValueResponse.safeParse({ value: "2018-05-05" }).success).toBe(true);
    expect(minorViewValueResponse.safeParse({ value: null }).success).toBe(true);
    for (const answer of [
      {},
      { value: 505 },
      { value: { given: null, family: null } },
      { value: "a", field: "email" },
    ]) {
      expect(minorViewValueResponse.safeParse(answer).success, JSON.stringify(answer)).toBe(false);
    }
  });

  it("the View error body is fresh_required or recovery_session and nothing else", () => {
    for (const code of ["fresh_required", "recovery_session"]) {
      expect(minorViewErrorBody.safeParse({ code }).success, code).toBe(true);
    }
    expect(minorViewErrorBody.safeParse({ code: "forbidden" }).success).toBe(false);
    expect(minorViewErrorBody.safeParse({ code: "not_fresh" }).success).toBe(false);
    expect(
      minorViewErrorBody.safeParse({ code: "fresh_required", personId: VALID_UUID }).success,
    ).toBe(false);
    expect(minorViewErrorBody.safeParse({}).success).toBe(false);
  });
});

describe("the activity contracts", () => {
  const entry = {
    id: VALID_UUID,
    kind: "updated",
    detail: { fields: ["phone", "address"] },
    actorName: "Aurelia Marchetti",
    actorKind: "staff",
    occurredAt: "2026-12-06T01:02:03.000Z",
  };

  it("the body takes a community slug and a person id and nothing else", () => {
    expect(
      personActivityBody.safeParse({ communitySlug: "parish-au", personId: VALID_UUID }).success,
    ).toBe(true);
    for (const body of [
      { communitySlug: "parish-au" },
      { communitySlug: "parish-au", personId: "nope" },
      { communitySlug: "parish-au", personId: VALID_UUID, limit: 5 },
      { communitySlug: "parish-au", personId: VALID_UUID, childView: "admin" },
    ]) {
      expect(personActivityBody.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });

  it("the response carries ids, kinds, field names and a who, at most 100 entries", () => {
    expect(personActivityResponse.safeParse({ items: [] }).success).toBe(true);
    expect(personActivityResponse.safeParse({ items: [entry] }).success).toBe(true);
    expect(
      personActivityResponse.safeParse({
        items: [
          { ...entry, kind: "created", detail: null, actorName: null, actorKind: "system" },
          {
            ...entry,
            kind: "group_role_changed",
            detail: { groupId: VALID_UUID, groupName: "Choir", role: "leader" },
          },
          { ...entry, kind: "group_removed", detail: { groupId: VALID_UUID, groupName: null } },
          { ...entry, kind: "household_joined", detail: { householdId: VALID_UUID } },
          { ...entry, kind: "life_event_added", detail: { lifeEventId: VALID_UUID } },
          { ...entry, kind: "status_changed", detail: { status: "inactive" } },
        ],
      }).success,
    ).toBe(true);
    expect(
      personActivityResponse.safeParse({ items: Array.from({ length: 101 }, () => entry) }).success,
    ).toBe(false);
  });

  it("the response accepts an event_rsvp line with ids and the response-only title", () => {
    for (const detail of [
      { eventId: VALID_UUID, action: "added", source: "public" },
      { eventId: VALID_UUID, action: "added", source: "app_guest" },
      { eventId: VALID_UUID, action: "removed", source: "staff", eventTitle: "Christmas Mass" },
    ]) {
      expect(
        personActivityResponse.safeParse({ items: [{ ...entry, kind: "event_rsvp", detail }] })
          .success,
        JSON.stringify(detail),
      ).toBe(true);
    }
  });

  it("the response accepts the four volunteer lines, with a volunteer id only", () => {
    for (const kind of [
      "volunteer_added",
      "volunteer_approved",
      "volunteer_rejected",
      "volunteer_archived",
    ] as const) {
      const parse = (detail: unknown) =>
        personActivityResponse.safeParse({ items: [{ ...entry, kind, detail }] }).success;
      expect(parse({ volunteerId: VALID_UUID }), kind).toBe(true);
      expect(parse({ volunteerId: "x" }), kind).toBe(false);
      expect(parse({ volunteerId: VALID_UUID, roleTitle: "Reader" }), kind).toBe(false);
    }
  });

  it("the response accepts the four membership lines, with no amount", () => {
    const named = { membershipId: VALID_UUID, planName: "Family plan" };
    const parse = (kind: string, detail: unknown) =>
      personActivityResponse.safeParse({ items: [{ ...entry, kind, detail }] }).success;
    for (const kind of [
      "membership_added",
      "membership_renewed",
      "membership_expired",
      "membership_status_changed",
    ]) {
      expect(parse(kind, named), kind).toBe(true);
      expect(parse(kind, { ...named, membershipId: "x" }), kind).toBe(false);
      expect(parse(kind, { ...named, planName: "" }), kind).toBe(false);
      expect(parse(kind, { ...named, amountCents: 100 }), kind).toBe(false);
    }
    expect(parse("membership_status_changed", { ...named, status: "inactive" })).toBe(true);
  });

  it("the response accepts a statement line, with no amount", () => {
    const parse = (detail: unknown) =>
      personActivityResponse.safeParse({
        items: [{ ...entry, kind: "giving_statement_sent", detail }],
      }).success;
    expect(parse({ financialYear: 2027 })).toBe(true);
    expect(parse({ financialYear: 27 })).toBe(false);
    expect(parse({ financialYear: 2027, amountCents: 100 })).toBe(false);
  });

  it("the response accepts an order line, with no amount", () => {
    const parse = (detail: unknown) =>
      personActivityResponse.safeParse({ items: [{ ...entry, kind: "order_placed", detail }] })
        .success;
    expect(parse({ orderId: VALID_UUID, number: 12 })).toBe(true);
    expect(parse({ orderId: "x", number: 12 })).toBe(false);
    expect(parse({ orderId: VALID_UUID, number: 0 })).toBe(false);
    expect(parse({ orderId: VALID_UUID, number: 12, amountCents: 100 })).toBe(false);
  });

  it("the response accepts a form_submission line with the response-only title, and a sign-up line", () => {
    for (const [kind, detail] of [
      ["form_submission", { submissionId: VALID_UUID }],
      ["form_submission", { submissionId: VALID_UUID, formTitle: "Volunteer" }],
      ["newsletter_signed_up", { signUpId: VALID_UUID }],
    ] as const) {
      expect(
        personActivityResponse.safeParse({ items: [{ ...entry, kind, detail }] }).success,
        JSON.stringify(detail),
      ).toBe(true);
    }
    for (const detail of [
      { submissionId: "x" },
      { submissionId: VALID_UUID, formTitle: "" },
      { submissionId: VALID_UUID, title: "Volunteer" },
      { signUpId: VALID_UUID, email: "a@example.test" },
    ]) {
      expect(
        personActivityResponse.safeParse({
          items: [{ ...entry, kind: "form_submission", detail }],
        }).success,
        JSON.stringify(detail),
      ).toBe(false);
    }
  });

  it("the family body and answer are strict", () => {
    const body = { communitySlug: "a", personId: VALID_UUID };
    expect(personFamilyBody.safeParse(body).success).toBe(true);
    expect(personFamilyBody.safeParse({ ...body, householdId: VALID_UUID }).success).toBe(false);
    expect(personFamilyBody.safeParse({ ...body, personId: "x" }).success).toBe(false);
    for (const answer of [
      { family: null },
      { family: { label: null } },
      { family: { label: "Example Family" } },
    ]) {
      expect(personFamilyResponse.safeParse(answer).success).toBe(true);
    }
    for (const answer of [{}, { family: { label: "x", householdId: VALID_UUID } }]) {
      expect(personFamilyResponse.safeParse(answer).success).toBe(false);
    }
  });

  it("pin 47: the response refuses a value, a family label, a guardian kind or an extra key", () => {
    for (const bad of [
      { ...entry, detail: { fields: ["phone"], value: "+61400555101" } },
      { ...entry, detail: { fields: ["notes"] } },
      { ...entry, detail: { fields: [] } },
      {
        ...entry,
        kind: "household_joined",
        detail: { householdId: VALID_UUID, label: "Marchetti" },
      },
      {
        ...entry,
        kind: "household_joined",
        detail: { householdId: VALID_UUID, householdLabel: "M" },
      },
      { ...entry, kind: "guardian_linked", detail: null },
      { ...entry, kind: "guardian_unlinked", detail: null },
      { ...entry, kind: "event_rsvp", detail: { eventId: VALID_UUID, title: "Christmas Mass" } },
      { ...entry, kind: "event_rsvp", detail: { eventId: VALID_UUID, action: "toggled" } },
      { ...entry, kind: "event_rsvp", detail: { eventId: VALID_UUID, source: "web" } },
      { ...entry, actorKind: "user" },
      { ...entry, actorUserId: VALID_UUID },
      { ...entry, label: "Marchetti" },
    ]) {
      expect(personActivityResponse.safeParse({ items: [bad] }).success, JSON.stringify(bad)).toBe(
        false,
      );
    }
    expect(personActivityResponse.safeParse({ items: [], extra: 1 }).success).toBe(false);
  });
});
