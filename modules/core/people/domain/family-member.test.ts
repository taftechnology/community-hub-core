import { describe, expect, it } from "vitest";

import {
  decideFamilyMember,
  FAMILY_RELATIONSHIPS,
  type FamilyMemberFacts,
} from "./family-member.js";

// 2026-10-11 in Sydney, a Sunday morning: it is still the 10th in UTC.
const NOW = new Date("2026-10-11T08:00:00+11:00");

function facts(over: Partial<FamilyMemberFacts>): FamilyMemberFacts {
  return {
    dateOfBirth: null,
    birthYear: null,
    isChild: undefined,
    relationship: "Spouse",
    now: NOW,
    ...over,
  };
}

describe("family member: child or adult", () => {
  it("offers the seven relationships the app offers", () => {
    expect([...FAMILY_RELATIONSHIPS]).toEqual([
      "Spouse",
      "Son",
      "Daughter",
      "Parent",
      "Sibling",
      "Grandparent",
      "Other",
    ]);
  });

  it("refuses a relationship that is not one of the seven", () => {
    expect(decideFamilyMember(facts({ relationship: "Cousin" }))).toEqual({
      kind: "refused",
      code: "invalid_relationship",
    });
    expect(decideFamilyMember(facts({ relationship: "spouse" }))).toEqual({
      kind: "refused",
      code: "invalid_relationship",
    });
  });

  describe("a date of birth decides first", () => {
    it("is a child under 18 whatever else was sent", () => {
      for (const isChild of [true, false, undefined]) {
        for (const relationship of ["Spouse", "Parent", "Son"]) {
          expect(
            decideFamilyMember(facts({ dateOfBirth: "2015-03-04", isChild, relationship })),
          ).toEqual({ kind: "child_with_date", dateOfBirth: "2015-03-04" });
        }
      }
    });

    it("beats a year that would say adult", () => {
      expect(decideFamilyMember(facts({ dateOfBirth: "2015-03-04", birthYear: 1980 }))).toEqual({
        kind: "child_with_date",
        dateOfBirth: "2015-03-04",
      });
    });

    it("is an adult at 18 or over", () => {
      expect(decideFamilyMember(facts({ dateOfBirth: "1980-01-01" }))).toEqual({ kind: "adult" });
      expect(decideFamilyMember(facts({ dateOfBirth: "1980-01-01", isChild: false }))).toEqual({
        kind: "adult",
      });
    });

    it("refuses is_child true with an adult's date", () => {
      expect(decideFamilyMember(facts({ dateOfBirth: "1980-01-01", isChild: true }))).toEqual({
        kind: "refused",
        code: "child_date_conflict",
      });
    });

    it("turns 18 on the Sydney date, not the UTC date", () => {
      // 18 on 2026-10-11 Sydney. At 08:00 Sydney the UTC date is still the 10th.
      expect(decideFamilyMember(facts({ dateOfBirth: "2008-10-11" }))).toEqual({ kind: "adult" });
      expect(decideFamilyMember(facts({ dateOfBirth: "2008-10-12" }))).toEqual({
        kind: "child_with_date",
        dateOfBirth: "2008-10-12",
      });
      // Just after midnight Sydney on the 11th, the UTC date is the 10th.
      const justAfter = new Date("2026-10-11T00:30:00+11:00");
      expect(decideFamilyMember(facts({ dateOfBirth: "2008-10-11", now: justAfter }))).toEqual({
        kind: "adult",
      });
      const justBefore = new Date("2026-10-10T23:30:00+11:00");
      expect(decideFamilyMember(facts({ dateOfBirth: "2008-10-11", now: justBefore }))).toEqual({
        kind: "child_with_date",
        dateOfBirth: "2008-10-11",
      });
    });

    it("refuses a date in the future and a date that is not a date", () => {
      expect(decideFamilyMember(facts({ dateOfBirth: "2026-10-12" }))).toEqual({
        kind: "refused",
        code: "date_in_future",
      });
      expect(decideFamilyMember(facts({ dateOfBirth: "2026-02-30" }))).toEqual({
        kind: "refused",
        code: "invalid_date",
      });
      expect(decideFamilyMember(facts({ dateOfBirth: "04/03/2015" }))).toEqual({
        kind: "refused",
        code: "invalid_date",
      });
    });
  });

  describe("a year of birth, with no date", () => {
    it("is a child this year, next year is refused", () => {
      expect(decideFamilyMember(facts({ birthYear: 2026 }))).toEqual({
        kind: "child_with_year",
        birthYear: 2026,
      });
      expect(decideFamilyMember(facts({ birthYear: 2027 }))).toEqual({
        kind: "refused",
        code: "birth_year_in_future",
      });
    });

    it("is a child 18 years ago, and not 19 years ago", () => {
      expect(decideFamilyMember(facts({ birthYear: 2008 }))).toEqual({
        kind: "child_with_year",
        birthYear: 2008,
      });
      expect(decideFamilyMember(facts({ birthYear: 2007 }))).toEqual({
        kind: "refused",
        code: "birth_year_not_a_child",
      });
    });

    it("uses the Sydney year at the new year", () => {
      // 1 January 2027 in Sydney is still 31 December 2026 in UTC.
      const newYear = new Date("2027-01-01T09:00:00+11:00");
      expect(decideFamilyMember(facts({ birthYear: 2027, now: newYear }))).toEqual({
        kind: "child_with_year",
        birthYear: 2027,
      });
      expect(decideFamilyMember(facts({ birthYear: 2008, now: newYear }))).toEqual({
        kind: "refused",
        code: "birth_year_not_a_child",
      });
    });

    it("is a child whatever the switch or the relationship says", () => {
      for (const isChild of [true, false, undefined]) {
        for (const relationship of ["Spouse", "Parent", "Grandparent"]) {
          expect(decideFamilyMember(facts({ birthYear: 2015, isChild, relationship }))).toEqual({
            kind: "child_with_year",
            birthYear: 2015,
          });
        }
      }
    });

    it("refuses a year that is not a whole number of four digits", () => {
      for (const birthYear of [0, 999, 10000, 2015.5, Number.NaN]) {
        expect(decideFamilyMember(facts({ birthYear }))).toEqual({
          kind: "refused",
          code: "invalid_birth_year",
        });
      }
    });
  });

  describe("neither a date nor a year", () => {
    it("is_child true needs the year", () => {
      for (const relationship of ["Spouse", "Son", "Other"]) {
        expect(decideFamilyMember(facts({ isChild: true, relationship }))).toEqual({
          kind: "refused",
          code: "year_needed",
        });
      }
    });

    it("is_child false is an adult, whatever the relationship", () => {
      for (const relationship of FAMILY_RELATIONSHIPS) {
        expect(decideFamilyMember(facts({ isChild: false, relationship }))).toEqual({
          kind: "adult",
        });
      }
    });

    it("Spouse, Parent and Grandparent are adults declared by the person adding them", () => {
      for (const relationship of ["Spouse", "Parent", "Grandparent"]) {
        expect(decideFamilyMember(facts({ relationship }))).toEqual({ kind: "adult" });
      }
    });

    it("never guesses adult for a Son, Daughter, Sibling or Other with nothing sent", () => {
      for (const relationship of ["Son", "Daughter", "Sibling", "Other"]) {
        expect(decideFamilyMember(facts({ relationship }))).toEqual({
          kind: "refused",
          code: "year_needed",
        });
      }
    });
  });
});
