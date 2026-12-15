import { describe, expect, it } from "vitest";

import { ageOn, dateOfBirthValues, isChildSubmission } from "./age.js";
import { FormsError } from "./error.js";
import { TODAY, addDays, column, definition, field, key, yearsBefore } from "./fixtures.js";

const dobField = field("date", 1, { dateKind: "date_of_birth" });
const otherField = field("date", 2, { dateKind: "other" });

function check(
  fields: Parameters<typeof definition>[0],
  answers: Record<string, unknown>,
  under18 = false,
  today = TODAY,
): boolean {
  return isChildSubmission({ definition: definition(fields), under18, answers, today });
}

describe("ageOn", () => {
  it("is 17 the day before the 18th birthday and 18 on the day", () => {
    const eighteenth = yearsBefore(TODAY, 18);
    expect(ageOn(eighteenth, addDays(eighteenth, 0))).toBe(0);
    expect(ageOn(eighteenth, TODAY)).toBe(18);
    expect(ageOn(addDays(eighteenth, 1), TODAY)).toBe(17);
    expect(ageOn(addDays(eighteenth, -1), TODAY)).toBe(18);
  });

  it("counts a 29 February birthday as reached on 1 March in a common year", () => {
    expect(ageOn("2008-02-29", "2026-02-28")).toBe(17);
    expect(ageOn("2008-02-29", "2026-03-01")).toBe(18);
    expect(ageOn("2008-02-29", "2028-02-29")).toBe(20);
  });

  it("refuses a value that is not a real day", () => {
    expect(() => ageOn("2026-13-01", TODAY)).toThrow(FormsError);
    expect(() => ageOn(TODAY, "nonsense")).toThrow(FormsError);
  });
});

describe("isChildSubmission", () => {
  it("pin 45: a yes to under 18 is a child's submission with no date of birth at all", () => {
    expect(check([field("text", 5)], {}, true)).toBe(true);
    expect(check([field("text", 5)], {}, false)).toBe(false);
  });

  it("pin 45: an adult date of birth never lowers a yes", () => {
    expect(check([dobField], { [key(1)]: yearsBefore(TODAY, 40) }, true)).toBe(true);
  });

  it("makes a child's submission from a date of birth the day before the 18th birthday", () => {
    const eighteenth = yearsBefore(TODAY, 18);
    expect(check([dobField], { [key(1)]: addDays(eighteenth, 1) })).toBe(true);
    expect(check([dobField], { [key(1)]: eighteenth })).toBe(false);
  });

  it("pin 112: a date of birth equal to the community's day makes a child's submission", () => {
    expect(check([dobField], { [key(1)]: TODAY })).toBe(true);
  });

  it("pin 112: a date of birth after the community's day is refused as invalid_answers with its key", () => {
    try {
      check([dobField], { [key(1)]: addDays(TODAY, 1) });
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(FormsError);
      expect((error as FormsError).code).toBe("invalid_answers");
      expect((error as FormsError).fields).toEqual([key(1)]);
    }
  });

  it("pin 112: a future date of birth is refused even when the visitor said yes to under 18", () => {
    expect(() => check([dobField], { [key(1)]: addDays(TODAY, 1) }, true)).toThrow(FormsError);
  });

  it("pin 99: an other date, even today or in the future, never makes a child's submission", () => {
    expect(check([otherField], { [key(2)]: TODAY })).toBe(false);
    expect(check([otherField], { [key(2)]: addDays(TODAY, 30) })).toBe(false);
    expect(check([otherField], { [key(2)]: addDays(TODAY, -1) })).toBe(false);
  });

  it("pin 99: a date of birth under 18 beside an other date makes a child's submission", () => {
    expect(
      check([dobField, otherField], {
        [key(1)]: addDays(TODAY, -100),
        [key(2)]: addDays(TODAY, -100000),
      }),
    ).toBe(true);
  });

  it("pin 100: a second repeater row under 18 makes a child's submission", () => {
    const repeater = field("repeater", 3, {
      columns: [column("text", 4), column("date", 5, { dateKind: "date_of_birth" })],
    });
    const adult = yearsBefore(TODAY, 40);
    expect(
      check([repeater], {
        [key(3)]: [
          { [key(4)]: "first", [key(5)]: adult },
          { [key(4)]: "second", [key(5)]: addDays(yearsBefore(TODAY, 18), 1) },
        ],
      }),
    ).toBe(true);
    expect(check([repeater], { [key(3)]: [{ [key(5)]: adult }, { [key(5)]: adult }] })).toBe(false);
  });

  it("pin 100: a repeater cell of an other date column never counts", () => {
    const repeater = field("repeater", 3, { columns: [column("date", 5, { dateKind: "other" })] });
    expect(check([repeater], { [key(3)]: [{ [key(5)]: TODAY }] })).toBe(false);
  });

  it("walks a date of birth inside a section", () => {
    const section = field("section", 6, { fields: [dobField] });
    expect(check([section], { [key(1)]: TODAY })).toBe(true);
  });

  it("fails closed on a date of birth that is not a real date", () => {
    expect(() => check([dobField], { [key(1)]: "2026-02-31" })).toThrow(FormsError);
    expect(() => check([dobField], { [key(1)]: 5 })).toThrow(FormsError);
  });

  it("is decided on the injected day, not the clock", () => {
    const dob = "2010-06-01";
    expect(check([dobField], { [key(1)]: dob }, false, "2028-05-31")).toBe(true);
    expect(check([dobField], { [key(1)]: dob }, false, "2028-06-01")).toBe(false);
  });
});

describe("dateOfBirthValues", () => {
  it("lists date of birth values from fields and every repeater row, keyed by their field", () => {
    const repeater = field("repeater", 3, {
      columns: [column("date", 5, { dateKind: "date_of_birth" })],
    });
    const values = dateOfBirthValues(definition([dobField, otherField, repeater]), {
      [key(1)]: "2000-01-01",
      [key(2)]: "2001-01-01",
      [key(3)]: [{ [key(5)]: "2002-02-02" }, { [key(5)]: "2003-03-03" }],
    });
    expect(values).toEqual([
      { key: key(1), value: "2000-01-01" },
      { key: key(3), value: "2002-02-02" },
      { key: key(3), value: "2003-03-03" },
    ]);
  });
});
