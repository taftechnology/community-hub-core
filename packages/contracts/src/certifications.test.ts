import { describe, expect, it } from "vitest";

import {
  CERTIFICATION_CHILD_FIELDS,
  certificationsAttachBody,
  certificationsChildFieldViewBody,
  certificationsListBody,
  certificationsListResponse,
  certificationsStatusBody,
} from "./certifications.js";

const id = "11111111-1111-4111-8111-111111111111";

describe("certification contracts", () => {
  it("accepts a list body with no status or one of the five, and nothing else", () => {
    expect(certificationsListBody.safeParse({ communitySlug: "st-marys" }).success).toBe(true);
    expect(
      certificationsListBody.safeParse({ communitySlug: "st-marys", status: "REJECTED" }).success,
    ).toBe(true);
    expect(
      certificationsListBody.safeParse({ communitySlug: "st-marys", status: "DONE" }).success,
    ).toBe(false);
    expect(certificationsListBody.safeParse({ communitySlug: "x", extra: 1 }).success).toBe(false);
  });

  it("bounds the estimated days to a whole number from 0 to 365", () => {
    const body = (estimatedDays: unknown) =>
      certificationsStatusBody.safeParse({
        communitySlug: "x",
        id,
        status: "PROCESSING",
        estimatedDays,
      }).success;
    expect([0, 5, 365].map(body)).toEqual([true, true, true]);
    expect([-1, 366, 2.5, "5", null].map(body)).toEqual([false, false, false, false, false]);
  });

  it("names a child's field from a closed list and an id only", () => {
    for (const field of CERTIFICATION_CHILD_FIELDS) {
      expect(
        certificationsChildFieldViewBody.safeParse({ communitySlug: "x", id, field }).success,
      ).toBe(true);
    }
    expect(
      certificationsChildFieldViewBody.safeParse({ communitySlug: "x", id, field: "email" })
        .success,
    ).toBe(false);
    expect(
      certificationsAttachBody.safeParse({ communitySlug: "x", id, fileId: "no" }).success,
    ).toBe(false);
  });

  it("refuses a list row that carries a person or a purpose", () => {
    const row = {
      id,
      referenceNo: "REQ-ABC123",
      isChild: true,
      documentType: null,
      deliveryMethod: "EMAIL",
      status: "PENDING",
      estimatedDays: 5,
      hasPdf: false,
      createdAt: "2026-12-19T00:00:00.000Z",
      requester: { name: null, email: null, deleted: false },
    };
    const wrap = (r: object) => ({
      rows: [r],
      truncated: false,
      stats: { total: 1, pending: 1, processing: 0, completed: 0 },
      timeZone: null,
    });
    expect(certificationsListResponse.safeParse(wrap(row)).success).toBe(true);
    expect(certificationsListResponse.safeParse(wrap({ ...row, person: "x" })).success).toBe(false);
    expect(certificationsListResponse.safeParse(wrap({ ...row, purpose: "x" })).success).toBe(
      false,
    );
  });
});
