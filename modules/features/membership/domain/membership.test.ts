import { describe, expect, it } from "vitest";

import { todayIn } from "./dates.js";
import { MembershipError } from "./error.js";
import { fillIn, fillValues, unknownFillIns } from "./fill-ins.js";
import {
  canSetStatus,
  formatInvoiceNumber,
  formatMembershipNumber,
  parseMembershipNumber,
  parseNotes,
  parseStartDate,
  statusOf,
} from "./membership.js";

const TERM = { endsOn: "2027-06-30" };

describe("status", () => {
  it("is Active on the last day and Expired the next, by the community's own day", () => {
    const moment = new Date("2027-06-30T14:30:00Z");
    expect(statusOf("active", TERM, todayIn(moment, "Australia/Perth"))).toBe("active");
    expect(statusOf("active", TERM, todayIn(moment, "Australia/Sydney"))).toBe("expired");
  });

  it("leaves Pending and Inactive as they are, whatever the date", () => {
    expect(statusOf("pending", TERM, "2028-01-01")).toBe("pending");
    expect(statusOf("inactive", TERM, "2028-01-01")).toBe("inactive");
  });

  it.each([
    ["pending", "active", "2027-06-30", true],
    ["inactive", "active", "2027-06-30", true],
    ["active", "active", "2027-06-30", false],
    ["pending", "active", "2027-07-01", false],
    ["inactive", "active", "2027-07-01", false],
    ["active", "inactive", "2027-06-30", true],
    ["active", "inactive", "2028-01-01", true],
    ["pending", "inactive", "2027-06-30", true],
    ["inactive", "inactive", "2027-06-30", false],
  ] as const)("from %s to %s on %s: %s", (from, to, today, allowed) => {
    expect(canSetStatus(from, to, TERM, today)).toBe(allowed);
  });
});

describe("numbers", () => {
  it("shows six digits and more when needed", () => {
    expect(formatMembershipNumber(1)).toBe("MEM000001");
    expect(formatInvoiceNumber(1234567)).toBe("INV1234567");
  });

  it("reads a number however it is typed, and nothing else", () => {
    for (const term of ["MEM000012", "mem12", "000012", "12"]) {
      expect(parseMembershipNumber(term)).toBe(12);
    }
    for (const term of ["INV000012", "Sam", "12a", "MEM", "99999999999"]) {
      expect(parseMembershipNumber(term)).toBeNull();
    }
  });
});

function codeOf(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (error instanceof MembershipError) {
      return error.code;
    }
    throw error;
  }
  return "done";
}

describe("membership fields", () => {
  it("keeps the line breaks of notes, up to 2,000 characters", () => {
    expect(parseNotes(" a\r\nb ")).toBe("a\nb");
    expect(parseNotes("  ")).toBeNull();
    expect(parseNotes(null)).toBeNull();
    expect(codeOf(() => parseNotes("a".repeat(2001)))).toBe("invalid_input");
  });

  it("takes a start date in the past, and up to a year ahead", () => {
    expect(parseStartDate("2001-05-01", "2027-03-10")).toBe("2001-05-01");
    expect(parseStartDate("2028-03-10", "2027-03-10")).toBe("2028-03-10");
    expect(codeOf(() => parseStartDate("2028-03-11", "2027-03-10"))).toBe("invalid_input");
    expect(parseStartDate("2029-02-28", "2028-02-29")).toBe("2029-02-28");
    expect(codeOf(() => parseStartDate("2029-03-01", "2028-02-29"))).toBe("invalid_input");
    for (const value of ["2027-02-30", "10/03/2027", "", "1899-12-31"]) {
      expect(codeOf(() => parseStartDate(value, "2027-03-10"))).toBe("invalid_input");
    }
  });
});

describe("fill-ins", () => {
  const values = fillValues({
    memberName: "Sam {{start_date}}",
    membershipNumber: 7,
    startsOn: "2026-07-01",
    endsOn: "2027-06-30",
  });

  it("stands for the name, number and dates of the last term", () => {
    expect(values).toEqual({
      member_name: "Sam {{start_date}}",
      membership_number: "MEM000007",
      start_date: "1 July 2026",
      renewal_date: "1 July 2027",
      expiration_date: "30 June 2027",
    });
  });

  it("is never read twice", () => {
    expect(fillIn("{{member_name}}: {{expiration_date}} $&", values)).toBe(
      "Sam {{start_date}}: 30 June 2027 $&",
    );
  });

  it("names every other fill-in", () => {
    expect(
      unknownFillIns("{{member_name}} {{amount}} {{ start_date }} {{amount}} {{toString}}"),
    ).toEqual(["{{amount}}", "{{ start_date }}", "{{toString}}"]);
    expect(unknownFillIns("No braces { here }")).toEqual([]);
  });
});
