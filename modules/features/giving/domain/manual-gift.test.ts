import { describe, expect, it } from "vitest";

import { oldestReceivedOn, parseManualGift, type ManualGiftFields } from "./manual-gift.js";

const ID = "0197a000-0000-7000-8000-000000000001";

const fields = (over: Partial<ManualGiftFields> = {}): ManualGiftFields => ({
  id: ID,
  campaignId: ID,
  amountCents: 5000,
  method: "cash",
  receivedOn: "2026-12-31",
  donor: { kind: "none" },
  anonymous: false,
  note: null,
  emailReceipt: false,
  confirmDuplicate: false,
  ...over,
});

const TODAY = "2026-12-31";

describe("a gift added by hand", () => {
  it("takes the amounts of an online gift", () => {
    for (const amountCents of [100, 10_000_000]) {
      expect(parseManualGift(fields({ amountCents }), TODAY).amountCents).toBe(amountCents);
    }
    for (const amountCents of [99, 10_000_001, 100.5]) {
      expect(() => parseManualGift(fields({ amountCents }), TODAY)).toThrow("invalid_input");
    }
  });

  it("is not in the future and not more than 7 years old", () => {
    expect(oldestReceivedOn("2026-12-31")).toBe("2019-12-31");
    expect(oldestReceivedOn("2028-02-29")).toBe("2021-02-28");
    expect(parseManualGift(fields({ receivedOn: "2019-12-31" }), TODAY).receivedOn).toBe(
      "2019-12-31",
    );
    for (const receivedOn of ["2027-01-01", "2019-12-30"]) {
      expect(() => parseManualGift(fields({ receivedOn }), TODAY)).toThrow("date_out_of_range");
    }
    for (const receivedOn of ["2026-02-29", "2026-13-01", "31-12-2026", ""]) {
      expect(() => parseManualGift(fields({ receivedOn }), TODAY)).toThrow("invalid_input");
    }
  });

  it("trims the name, the email and the note, and drops an empty note", () => {
    const parsed = parseManualGift(
      fields({
        donor: { kind: "other", name: "  Synthetic Donor ", email: " Donor@Example.test " },
        note: "   ",
      }),
      TODAY,
    );
    expect(parsed.donor).toEqual({
      kind: "other",
      name: "Synthetic Donor",
      email: "donor@example.test",
    });
    expect(parsed.note).toBeNull();
  });

  it("refuses a name with a line break or another control character", () => {
    // The name goes into a plain-text email.
    for (const control of ["\n", "\r", "\t", "\u0000", "\u007f", "\u0085", "\u2028", "\u2029"]) {
      const donor = { kind: "other" as const, name: `Synthetic${control}Donor`, email: null };
      expect(() => parseManualGift(fields({ donor }), TODAY)).toThrow("invalid_input");
    }
  });

  it("refuses a missing name, a bad address, a long note and another method", () => {
    const other = (name: string, email: string | null) =>
      fields({ donor: { kind: "other", name, email } });
    for (const bad of [
      other("  ", null),
      other("x".repeat(201), null),
      other("Synthetic", "not an address"),
      other("Synthetic", "a@b.test, c@d.test"),
      fields({ note: "x".repeat(201) }),
      fields({ method: "card" as "cash" }),
      fields({ donor: { kind: "contact", personId: "nobody" } }),
      fields({ id: "1" }),
    ]) {
      expect(() => parseManualGift(bad, TODAY)).toThrow("invalid_input");
    }
  });
});
