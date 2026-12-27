import { describe, expect, it } from "vitest";

import {
  recordsCreateBody,
  recordsDocumentsAddBody,
  recordsDocumentsListBody,
  recordsUpdateBody,
} from "./records.js";

const id = "00000000-0000-4000-8000-000000000001";
const communitySlug = "parish";

describe("the records bodies", () => {
  const add = {
    communitySlug,
    recordId: id,
    files: [{ fileId: id, name: "Policy.pdf" }],
    noChildDetails: true,
  };

  it("needs the no child's details tick to add documents", () => {
    expect(recordsDocumentsAddBody.safeParse(add).success).toBe(true);
    const untouched = { communitySlug, recordId: id, files: add.files };
    expect(recordsDocumentsAddBody.safeParse(untouched).success).toBe(false);
    expect(recordsDocumentsAddBody.safeParse({ ...add, noChildDetails: false }).success).toBe(
      false,
    );
  });

  it("takes 1 to 10 files", () => {
    const files = (n: number) => Array.from({ length: n }, () => add.files[0]);
    expect(recordsDocumentsAddBody.safeParse({ ...add, files: files(10) }).success).toBe(true);
    for (const n of [0, 11]) {
      expect(recordsDocumentsAddBody.safeParse({ ...add, files: files(n) }).success).toBe(false);
    }
  });

  it("refuses a field it does not know", () => {
    const record = { communitySlug, title: "Lease", dueDate: "2027-01-01", autoRenewal: false };
    expect(recordsCreateBody.safeParse(record).success).toBe(true);
    expect(recordsCreateBody.safeParse({ ...record, status: "due" }).success).toBe(false);
    expect(recordsUpdateBody.safeParse({ ...record, id, version: 1 }).success).toBe(false);
    expect(
      recordsUpdateBody.safeParse({ ...record, id, version: 1, state: "renewed" }).success,
    ).toBe(true);
  });

  it("takes one date filter at most", () => {
    expect(recordsDocumentsListBody.safeParse({ communitySlug, period: "week" }).success).toBe(
      true,
    );
    expect(
      recordsDocumentsListBody.safeParse({ communitySlug, period: "week", day: "2027-01-01" })
        .success,
    ).toBe(false);
  });
});
