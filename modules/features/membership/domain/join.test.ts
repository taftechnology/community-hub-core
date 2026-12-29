import { describe, expect, it } from "vitest";

import { addDays } from "./dates.js";
import { parseJoinDetails, repeatTerm, splitName } from "./join.js";
import { activeUntil, statusOf } from "./membership.js";
import { renewalTerm } from "./term.js";

const details = {
  name: "  Pat   Van Sample ",
  email: " Pat@Example.ORG ",
  phone: "(02) 9000-0000",
  notes: " a note ",
};

describe("what the joining form asks for", () => {
  it("keeps the details as a contact is held to", () => {
    expect(parseJoinDetails(details)).toEqual({
      name: "Pat Van Sample",
      email: "pat@example.org",
      phone: "02 90000000",
      notes: "a note",
    });
    expect(splitName("Pat Van Sample")).toEqual({ given: "Pat", family: "Van Sample" });
  });

  it.each([
    ["one name", { name: "Pat" }],
    ["a name of 81 characters", { name: `${"a".repeat(81)} Sample` }],
    ["no name", { name: " " }],
    ["no email", { email: "" }],
    ["no address in the email", { email: "pat.example.org" }],
    ["no phone", { phone: "" }],
    ["a phone too short", { phone: "1234" }],
    ["notes too long", { notes: "n".repeat(2001) }],
  ])("refuses %s, and says nothing of it", (_case, over) => {
    let thrown: unknown;
    try {
      parseJoinDetails({ ...details, ...over });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "invalid_input", message: "invalid_input" });
  });
});

/** A year of a repeat's months, each paid on its own first day. */
function months(anchor: string, count: number) {
  const first = renewalTerm(
    { type: "monthly", priceCents: 1000, partYearPrice: false, termStartMonth: null },
    anchor,
  );
  const terms = [{ startsOn: first.startsOn, endsOn: first.endsOn }];
  while (terms.length < count) {
    const lastEndsOn = terms.at(-1)!.endsOn;
    terms.push(repeatTerm({ anchor, lastEndsOn, paidOn: addDays(lastEndsOn, 1) }));
  }
  return terms;
}

describe("the months of a repeat", () => {
  it.each([
    [
      "2027-01-29",
      ["01-29", "02-28", "03-29", "04-29", "05-29", "06-29", "07-29", "08-29", "09-29"],
    ],
    [
      "2027-01-30",
      ["01-30", "02-28", "03-30", "04-30", "05-30", "06-30", "07-30", "08-30", "09-30"],
    ],
    [
      "2027-01-31",
      ["01-31", "02-28", "03-31", "04-30", "05-31", "06-30", "07-31", "08-31", "09-30"],
    ],
  ])("are counted from %s with no gap, over a year", (anchor, starts) => {
    const terms = months(anchor, 13);
    expect(terms.slice(0, 9).map((term) => term.startsOn.slice(5))).toEqual(starts);
    for (let index = 1; index < terms.length; index += 1) {
      expect(terms[index]!.startsOn).toBe(addDays(terms[index - 1]!.endsOn, 1));
    }
    expect(terms[12]!.startsOn).toBe(anchor.replace("2027", "2028"));
  });

  it("take the leap day as February's", () => {
    expect(months("2028-01-31", 4)).toEqual([
      { startsOn: "2028-01-31", endsOn: "2028-02-28" },
      { startsOn: "2028-02-29", endsOn: "2028-03-30" },
      { startsOn: "2028-03-31", endsOn: "2028-04-29" },
      { startsOn: "2028-04-30", endsOn: "2028-05-30" },
    ]);
    expect(months("2027-01-31", 3)).toEqual([
      { startsOn: "2027-01-31", endsOn: "2027-02-27" },
      { startsOn: "2027-02-28", endsOn: "2027-03-30" },
      { startsOn: "2027-03-31", endsOn: "2027-04-29" },
    ]);
  });

  it("pass over a month nobody paid, and no month that is still running", () => {
    const after = (paidOn: string) =>
      repeatTerm({ anchor: "2027-01-31", lastEndsOn: "2027-02-27", paidOn });
    expect(after("2027-03-30")).toEqual({ startsOn: "2027-02-28", endsOn: "2027-03-30" });
    expect(after("2027-03-31")).toEqual({ startsOn: "2027-03-31", endsOn: "2027-04-29" });
    expect(after("2027-07-15")).toEqual({ startsOn: "2027-06-30", endsOn: "2027-07-30" });
  });

  it("follow a term staff added, to the next month's date that is a month on", () => {
    expect(
      repeatTerm({ anchor: "2027-01-31", lastEndsOn: "2027-04-14", paidOn: "2027-03-31" }),
    ).toEqual({ startsOn: "2027-04-15", endsOn: "2027-05-30" });
  });
});

describe("the 3 days' grace", () => {
  const term = { endsOn: "2027-03-10" };
  it("counts for a live repeat only", () => {
    expect(activeUntil(term.endsOn, false)).toBe("2027-03-10");
    expect(activeUntil(term.endsOn, true)).toBe("2027-03-13");
    expect(statusOf("active", term, "2027-03-11")).toBe("expired");
    expect(statusOf("active", term, "2027-03-13", true)).toBe("active");
    expect(statusOf("active", term, "2027-03-14", true)).toBe("expired");
    expect(statusOf("inactive", term, "2027-03-20", true)).toBe("inactive");
  });
});
