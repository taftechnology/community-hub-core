import { describe, expect, it } from "vitest";

import {
  addDays,
  cleanFileName,
  hourIn,
  isDateOnly,
  parseRecord,
  periodRange,
  statusOn,
  todayIn,
  type RecordState,
} from "./record.js";

const open = { state: "open" as const, dueDate: "2027-03-10", notifyBeforeDays: 5 };

describe("statusOn", () => {
  it.each([
    ["2027-03-04", "upcoming"],
    ["2027-03-05", "due"],
    ["2027-03-10", "due"],
    ["2027-03-11", "overdue"],
  ])("on %s is %s", (today, status) => {
    expect(statusOn(open, today)).toBe(status);
  });

  it("with no notify days is due only on the due date", () => {
    const record = { ...open, notifyBeforeDays: 0 };
    expect(statusOn(record, "2027-03-09")).toBe("upcoming");
    expect(statusOn(record, "2027-03-10")).toBe("due");
    expect(statusOn(record, "2027-03-11")).toBe("overdue");
  });

  it("with 365 notify days is due from a year before", () => {
    const record = { ...open, notifyBeforeDays: 365 };
    expect(statusOn(record, "2026-03-09")).toBe("upcoming");
    expect(statusOn(record, "2026-03-10")).toBe("due");
  });

  it.each(["completed", "renewed"] satisfies RecordState[])("keeps %s on any day", (state) => {
    for (const today of ["2027-01-01", "2027-03-10", "2028-01-01"]) {
      expect(statusOn({ ...open, state }, today)).toBe(state);
    }
  });
});

describe("dates", () => {
  it("accepts real calendar dates only", () => {
    expect(isDateOnly("2028-02-29")).toBe(true);
    for (const value of ["2027-02-29", "2027-13-01", "2027-1-1", "1899-01-01", "", 20270101]) {
      expect(isDateOnly(value), String(value)).toBe(false);
    }
  });

  it("adds days across months and years", () => {
    expect(addDays("2027-03-01", -1)).toBe("2027-02-28");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("gives the day and hour of a time zone, not of the machine", () => {
    const now = new Date("2026-12-31T21:30:00Z");
    expect([todayIn(now, "Australia/Sydney"), hourIn(now, "Australia/Sydney")]).toEqual([
      "2027-01-01",
      8,
    ]);
    expect([todayIn(now, "Australia/Perth"), hourIn(now, "Australia/Perth")]).toEqual([
      "2027-01-01",
      5,
    ]);
    expect(hourIn(new Date("2026-12-31T13:00:00Z"), "Australia/Sydney")).toBe(0);
  });
});

describe("parseRecord", () => {
  const body = { title: "Building insurance", dueDate: "2027-03-10", autoRenewal: false };

  it("fills the defaults", () => {
    expect(parseRecord(body)).toEqual({ ...body, notifyBeforeDays: 5, state: "open" });
  });

  it("takes notify 0 and 365 and refuses outside that", () => {
    expect(parseRecord({ ...body, notifyBeforeDays: 0 })?.notifyBeforeDays).toBe(0);
    expect(parseRecord({ ...body, notifyBeforeDays: 365 })?.notifyBeforeDays).toBe(365);
    for (const notifyBeforeDays of [-1, 366, 1.5]) {
      expect(parseRecord({ ...body, notifyBeforeDays })).toBeNull();
    }
  });

  it("trims the title, removes control characters and takes 1 to 255 characters", () => {
    expect(parseRecord({ ...body, title: "  Fire\r\n\u0000 safety  " })?.title).toBe("Fire safety");
    expect(parseRecord({ ...body, title: "é".repeat(255) })).not.toBeNull();
    expect(parseRecord({ ...body, title: "x".repeat(256) })).toBeNull();
    expect(parseRecord({ ...body, title: " \n " })).toBeNull();
  });

  it("refuses a date that does not exist and an unknown state", () => {
    expect(parseRecord({ ...body, dueDate: "2027-02-30" })).toBeNull();
    expect(parseRecord({ ...body, state: "due" })).toBeNull();
  });
});

describe("periodRange", () => {
  it.each([
    ["today", "2027-03-10", "2027-03-10"],
    ["week", "2027-03-08", "2027-03-10"],
    ["month", "2027-03-01", "2027-03-10"],
    ["year", "2027-01-01", "2027-03-10"],
  ] as const)("%s runs from %s", (period, from, to) => {
    // 10 March 2027 is a Wednesday.
    expect(periodRange(period, "2027-03-10")).toEqual({ from, to });
  });

  it("starts a week on Monday, also on a Monday and a Sunday", () => {
    expect(periodRange("week", "2027-03-08").from).toBe("2027-03-08");
    expect(periodRange("week", "2027-03-14").from).toBe("2027-03-08");
  });
});

describe("cleanFileName", () => {
  it("removes control characters and keeps 1 to 255 characters", () => {
    expect(cleanFileName(" Po\u0000li\ncy.pdf ")).toBe("Policy.pdf");
    expect(cleanFileName("x".repeat(255))).toHaveLength(255);
    expect(cleanFileName("x".repeat(256))).toBeNull();
    expect(cleanFileName("\n\t")).toBeNull();
  });
});
