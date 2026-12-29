import { describe, expect, it } from "vitest";

import {
  membershipsCreateBody,
  publicMembershipJoinBody,
  membershipsPlansCreateBody,
  membershipsPlansUpdateBody,
  membershipsQuoteBody,
  membershipsRenewBody,
  membershipsUpdateBody,
} from "./memberships.js";

const id = "00000000-0000-4000-8000-000000000001";
const communitySlug = "parish";

const create = {
  communitySlug,
  personId: id,
  planId: id,
  startsOn: "2027-03-01",
  status: "active",
};
const update = {
  communitySlug,
  id,
  version: 1,
  planId: id,
  startsOn: "2027-03-01",
  notes: null,
  emailsEnabled: false,
};
const renew = { communitySlug, id, version: 1, planId: id };
const plan = {
  communitySlug,
  name: "Family",
  type: "annual",
  priceCents: 12000,
  partYearPrice: false,
  status: "published",
};
const quote = { communitySlug, kind: "join", planId: id, startsOn: "2027-03-01" };

const ok = (schema: { safeParse(data: unknown): { success: boolean } }, data: unknown) =>
  schema.safeParse(data).success;

describe("the memberships bodies", () => {
  it("takes no amount and no end date: the server works out both", () => {
    const bodies = [
      [membershipsCreateBody, create],
      [membershipsUpdateBody, update],
      [membershipsRenewBody, renew],
      [membershipsQuoteBody, quote],
    ] as const;
    for (const [schema, body] of bodies) {
      expect(ok(schema, body)).toBe(true);
      for (const extra of [{ amountCents: 1 }, { amount: 1 }, { endsOn: "2030-01-01" }]) {
        expect(ok(schema, { ...body, ...extra }), JSON.stringify(extra)).toBe(false);
      }
    }
  });

  it("asks for what each quote needs", () => {
    expect(ok(membershipsQuoteBody, { ...quote, membershipId: id })).toBe(false);
    const renewal = { communitySlug, kind: "renew", membershipId: id, planId: id };
    expect(ok(membershipsQuoteBody, renewal)).toBe(true);
    expect(ok(membershipsQuoteBody, { ...renewal, startsOn: "2028-01-01" })).toBe(true);
    const edit = { ...renewal, kind: "edit" };
    expect(ok(membershipsQuoteBody, edit)).toBe(false);
    expect(ok(membershipsQuoteBody, { ...edit, startsOn: "2028-01-01" })).toBe(true);
    expect(ok(membershipsQuoteBody, { ...quote, startsOn: undefined })).toBe(false);
  });

  it("needs the notes and the email switch on an edit, so neither is cleared by leaving it out", () => {
    expect(ok(membershipsUpdateBody, { ...update, notes: undefined })).toBe(false);
    expect(ok(membershipsUpdateBody, { ...update, emailsEnabled: undefined })).toBe(false);
  });

  it("adds only Active or Pending", () => {
    expect(ok(membershipsCreateBody, { ...create, status: "pending" })).toBe(true);
    expect(ok(membershipsCreateBody, { ...create, status: "inactive" })).toBe(false);
  });

  it("takes a plan's price in whole cents, and a version on a change", () => {
    expect(ok(membershipsPlansCreateBody, plan)).toBe(true);
    expect(ok(membershipsPlansCreateBody, { ...plan, priceCents: 1.5 })).toBe(false);
    expect(ok(membershipsPlansUpdateBody, { ...plan, id, version: 1 })).toBe(true);
    expect(ok(membershipsPlansUpdateBody, { ...plan, id })).toBe(false);
  });
});

describe("the public joining body", () => {
  const join = {
    community: id,
    plan_id: id,
    name: "Pat Sample",
    email: "pat@example.org",
    phone: "0400 000 000",
    adult: true,
    return_path: "/membership/thanks",
    turnstile_token: "synthetic-token",
  };

  it("takes the fields, with notes and a start date as options", () => {
    expect(publicMembershipJoinBody.safeParse(join).success).toBe(true);
    expect(
      publicMembershipJoinBody.safeParse({ ...join, notes: "a note", starts_on: "2027-01-01" })
        .success,
    ).toBe(true);
  });

  it("refuses an amount, any other unknown field and anything but a ticked 18 box", () => {
    for (const over of [
      { amount: 100 },
      { amount_cents: 100 },
      { priceCents: 100 },
      { adult: false },
      { adult: "true" },
      { adult: undefined },
      { return_path: "//elsewhere.example" },
    ]) {
      expect(publicMembershipJoinBody.safeParse({ ...join, ...over }).success).toBe(false);
    }
  });
});
