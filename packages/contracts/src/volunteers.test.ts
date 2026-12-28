import { describe, expect, it } from "vitest";

import {
  volunteersChecksAddBody,
  volunteersCreateBody,
  volunteersDocumentsAddBody,
  volunteersUpdateBody,
} from "./volunteers.js";

const id = "00000000-0000-4000-8000-000000000001";
const communitySlug = "parish";

const check = {
  communitySlug,
  volunteerId: id,
  kind: "blue_card",
  state: "QLD",
  number: "123456/1",
  result: "cleared",
  checkedOn: "2027-03-01",
  expiresOn: "2030-03-01",
  confirmed: true,
};

const volunteer = {
  communitySlug,
  birthDate: "1990-05-01",
  ministryAreas: ["hospitality"],
  roleTitle: "Morning tea",
  worksWithChildren: false,
};

const ok = (schema: { safeParse(data: unknown): { success: boolean } }, data: unknown) =>
  schema.safeParse(data).success;

describe("the volunteers bodies", () => {
  it("needs the staff member's confirmation of a check", () => {
    expect(ok(volunteersChecksAddBody, check)).toBe(true);
    expect(ok(volunteersChecksAddBody, { ...check, confirmed: false })).toBe(false);
    expect(ok(volunteersChecksAddBody, { ...check, confirmed: undefined })).toBe(false);
  });

  it("needs an expiry date on a cleared check, except a police check and Other", () => {
    const bare = { ...check, expiresOn: undefined };
    for (const kind of ["working_with_children", "blue_card", "ochre_card", "vulnerable_people"]) {
      expect(ok(volunteersChecksAddBody, { ...bare, kind }), kind).toBe(false);
      expect(ok(volunteersChecksAddBody, { ...bare, kind, expiresOn: null }), kind).toBe(false);
    }
    expect(ok(volunteersChecksAddBody, { ...bare, kind: "other" })).toBe(true);
    expect(ok(volunteersChecksAddBody, { ...bare, kind: "police", state: null })).toBe(true);
    expect(ok(volunteersChecksAddBody, { ...bare, result: "in_progress" })).toBe(true);
  });

  it("needs the no child's details tick to add documents", () => {
    const add = {
      communitySlug,
      volunteerId: id,
      files: [{ fileId: id, name: "a.pdf" }],
      noChildDetails: true,
    };
    expect(ok(volunteersDocumentsAddBody, add)).toBe(true);
    expect(ok(volunteersDocumentsAddBody, { ...add, noChildDetails: false })).toBe(false);
    expect(ok(volunteersDocumentsAddBody, { ...add, noChildDetails: undefined })).toBe(false);
  });

  it("takes the contact's fields when adding and never when saving", () => {
    const create = { ...volunteer, fullName: "Alex Sample", email: "alex@example.com" };
    expect(ok(volunteersCreateBody, create)).toBe(true);
    expect(ok(volunteersCreateBody, { ...create, email: undefined })).toBe(false);
    expect(ok(volunteersCreateBody, { ...create, fullName: undefined })).toBe(false);
    const update = { ...volunteer, id, version: 1 };
    expect(ok(volunteersUpdateBody, update)).toBe(true);
    expect(ok(volunteersUpdateBody, { ...update, fullName: "Other Name" })).toBe(false);
    expect(ok(volunteersUpdateBody, { ...update, email: "other@example.com" })).toBe(false);
  });
});
