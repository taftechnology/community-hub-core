import { civilAgeOn, sydneyYear } from "./person.js";

// The relationships the installed app offers when a parishioner adds a family member. Nothing else
// is stored in the relationship field, so a name or a note cannot be put there.
export const FAMILY_RELATIONSHIPS = [
  "Spouse",
  "Son",
  "Daughter",
  "Parent",
  "Sibling",
  "Grandparent",
  "Other",
] as const;

export type FamilyRelationship = (typeof FAMILY_RELATIONSHIPS)[number];

// A relationship that tells the server the person is an adult, with no date, year or answer.
const ADULT_RELATIONSHIPS: readonly string[] = ["Spouse", "Parent", "Grandparent"];

export type FamilyMemberFacts = {
  dateOfBirth: string | null;
  birthYear: number | null;
  /** The answer to "Is this person under 18?": undefined when it was not answered. */
  isChild: boolean | undefined;
  relationship: string;
  now: Date;
};

export type FamilyMemberRefusal =
  | "invalid_relationship"
  | "invalid_date"
  | "date_in_future"
  | "invalid_birth_year"
  | "birth_year_in_future"
  | "birth_year_not_a_child"
  | "child_date_conflict"
  | "year_needed";

export type FamilyMemberDecision =
  | { kind: "child_with_date"; dateOfBirth: string }
  | { kind: "child_with_year"; birthYear: number }
  | { kind: "adult" }
  | { kind: "refused"; code: FamilyMemberRefusal };

function refused(code: FamilyMemberRefusal): FamilyMemberDecision {
  return { kind: "refused", code };
}

// Child or adult, following the spec's table line by line; the first line that applies decides.
//
//   1. a date: the age on today's Sydney date decides. Under 18 is a child whatever else was sent.
//      18 or over is an adult, but is_child true with it is refused.
//   2. a year: a child when a person born that year can still be under 18 this year (this year or
//      up to 18 years before it). Otherwise refused.
//   3. is_child true, no date, no year: refused, the year is needed.
//   4. is_child false, no date, no year: an adult.
//   5. nothing, and Spouse, Parent or Grandparent: an adult.
//   6. nothing, and Son, Daughter, Sibling or Other: refused. The server cannot tell, so it never
//      guesses adult.
//
// The switch never overrides a date or a year that says child. Pure: it reads nothing.
export function decideFamilyMember(facts: FamilyMemberFacts): FamilyMemberDecision {
  if (!(FAMILY_RELATIONSHIPS as readonly string[]).includes(facts.relationship)) {
    return refused("invalid_relationship");
  }
  if (facts.dateOfBirth !== null) {
    const age = civilAgeOn(facts.dateOfBirth, facts.now);
    if (age.kind === "invalid") {
      return refused("invalid_date");
    }
    if (age.kind === "future") {
      return refused("date_in_future");
    }
    if (age.years < 18) {
      return { kind: "child_with_date", dateOfBirth: facts.dateOfBirth };
    }
    return facts.isChild === true ? refused("child_date_conflict") : { kind: "adult" };
  }
  if (facts.birthYear !== null) {
    const year = facts.birthYear;
    if (!Number.isInteger(year) || year < 1000 || year > 9999) {
      return refused("invalid_birth_year");
    }
    const thisYear = sydneyYear(facts.now);
    if (year > thisYear) {
      return refused("birth_year_in_future");
    }
    if (year < thisYear - 18) {
      return refused("birth_year_not_a_child");
    }
    return { kind: "child_with_year", birthYear: year };
  }
  if (facts.isChild === true) {
    return refused("year_needed");
  }
  if (facts.isChild === false) {
    return { kind: "adult" };
  }
  return ADULT_RELATIONSHIPS.includes(facts.relationship)
    ? { kind: "adult" }
    : refused("year_needed");
}
