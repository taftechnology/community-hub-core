import { describe, expect, it } from "vitest";

import {
  EVENT_CSV_HEADER,
  RSVP_CSV_HEADER,
  eventsCsv,
  rsvpsCsv,
  type EventCsvRow,
  type RsvpCsvRow,
} from "./events-csv.js";

const AUTHOR_ID = "00000000-0000-4000-8000-0000000000a1";
const OTHER_ID = "00000000-0000-4000-8000-0000000000a2";
const PERSON_ID = "00000000-0000-4000-8000-0000000000b1";

const names = new Map<string, string>([[AUTHOR_ID, "Pat Example"]]);

function eventRow(overrides: Partial<EventCsvRow> = {}): EventCsvRow {
  return {
    title: "Parish Picnic",
    categories: ["Social", "Family"],
    status: "published",
    startDate: "2026-03-08",
    startTime: "11:30",
    endDate: "2026-03-08",
    endTime: "14:30",
    locationType: "physical",
    address: "12 Church St",
    onlinePlatform: null,
    seatsTaken: 3,
    capacity: 120,
    authorUserId: AUTHOR_ID,
    ...overrides,
  };
}

function rsvpRow(overrides: Partial<RsvpCsvRow> = {}): RsvpCsvRow {
  return {
    kind: "contact",
    name: "Sam Example",
    appliedAt: "2026-03-08",
    phone: "0412 345 678",
    email: "sam@example.test",
    status: "attending",
    ...overrides,
  };
}

const EVENT_HEADER_LINE =
  '"Title","Categories","Status","Start Date","Start Time","End Date","End Time","Location","Cost","RSVP Count","Capacity","Organizer"\n';

const RSVP_HEADER_LINE = '"Name Applicant","Date Of Apply","Phone Number","Email","RSVP Status"\n';

describe("eventsCsv", () => {
  it("pin 34: eventsCsv writes exact header, plain dates, Free cost and neutralises formula cells", () => {
    expect(EVENT_CSV_HEADER).toEqual([
      "Title",
      "Categories",
      "Status",
      "Start Date",
      "Start Time",
      "End Date",
      "End Time",
      "Location",
      "Cost",
      "RSVP Count",
      "Capacity",
      "Organizer",
    ]);

    expect(eventsCsv([eventRow()], names)).toBe(
      EVENT_HEADER_LINE +
        '"Parish Picnic","Social, Family","Published","2026-03-08","11:30","2026-03-08","14:30","12 Church St","Free","3","120","Pat Example"\n',
    );

    const formulas = ["=SUM(A1)", "+1", "-1", "@x", "\tx", "\uff1dSUM(A1)"];
    const lines = eventsCsv(
      formulas.map((title) => eventRow({ title })),
      names,
    ).split("\n");
    formulas.forEach((title, idx) => {
      expect(lines[idx + 1]?.startsWith(`"'${title}"`)).toBe(true);
    });

    const quoted = eventsCsv([eventRow({ title: 'Say "hi"' })], names);
    expect(quoted).toContain('"Say ""hi"""');
  });

  it("writes only the header for empty rows, formats online/hybrid/unlimited/draft/unknown", () => {
    expect(eventsCsv([], names)).toBe(EVENT_HEADER_LINE);

    const out = eventsCsv(
      [
        eventRow({
          status: "draft",
          startDate: null,
          startTime: null,
          endDate: null,
          endTime: null,
          locationType: "online",
          address: null,
          onlinePlatform: "Zoom",
          capacity: null,
          authorUserId: OTHER_ID,
        }),
        eventRow({
          status: "scheduled",
          locationType: "online",
          address: null,
          onlinePlatform: null,
          startTime: "09:00:00",
          endTime: "10:30:00",
        }),
        eventRow({
          locationType: "hybrid",
          address: "12 Church St",
          onlinePlatform: "Teams",
        }),
      ],
      names,
    );

    const lines = out.split("\n");
    expect(lines[1]).toBe(
      '"Parish Picnic","Social, Family","Draft","","","","","Zoom","Free","3","Unlimited","Unknown"',
    );
    expect(lines[2]).toContain('"Scheduled","2026-03-08","09:00","2026-03-08","10:30","Online"');
    expect(lines[3]).toContain('"12 Church St","Free"');
    expect(out).not.toContain(OTHER_ID);
  });

  it("neutralises formula characters in categories, location and organizer, and never emits ids", () => {
    const withExtras = { ...eventRow({ categories: ["=1+1"], address: "@hall" }), id: "EVT-ID" };
    const out = eventsCsv([withExtras], new Map([[AUTHOR_ID, "+Boss"]]));
    expect(out).toContain(`"'=1+1"`);
    expect(out).toContain(`"'@hall"`);
    expect(out).toContain(`"'+Boss"`);
    expect(out).not.toContain("EVT-ID");
    expect(out).not.toContain(AUTHOR_ID);
  });
});

describe("rsvpsCsv", () => {
  it("pin 35: rsvpsCsv writes exact header, plain dates, empty cells for removed contacts and neutralises formula cells", () => {
    expect(RSVP_CSV_HEADER).toEqual([
      "Name Applicant",
      "Date Of Apply",
      "Phone Number",
      "Email",
      "RSVP Status",
    ]);

    expect(
      rsvpsCsv([
        rsvpRow(),
        rsvpRow({
          kind: "removed",
          name: "Removed contact",
          phone: "0400 000 000",
          email: "hidden@example.test",
          status: "maybe",
        }),
      ]),
    ).toBe(
      RSVP_HEADER_LINE +
        '"Sam Example","2026-03-08","0412 345 678","sam@example.test","Attending"\n' +
        '"","2026-03-08","","","Maybe"\n',
    );

    const formulas = ["=SUM(A1)", "+1", "-1", "@x", "\tx", "\uff1dSUM(A1)"];
    const lines = rsvpsCsv(formulas.map((name) => rsvpRow({ name }))).split("\n");
    formulas.forEach((name, idx) => {
      expect(lines[idx + 1]?.startsWith(`"'${name}"`)).toBe(true);
    });

    const quoted = rsvpsCsv([rsvpRow({ name: 'Sam "Buddy" Example' })]);
    expect(quoted).toContain('"Sam ""Buddy"" Example"');
  });

  it("writes only the header for empty rows, handles missing phone/email and never emits ids", () => {
    expect(rsvpsCsv([])).toBe(RSVP_HEADER_LINE);

    const withId = {
      ...rsvpRow({ phone: null, email: null, status: "declined" }),
      id: "RSVP-ID",
      personId: PERSON_ID,
    };
    const out = rsvpsCsv([withId, rsvpRow({ status: "pending" })]);
    const lines = out.split("\n");
    expect(lines[1]).toBe('"Sam Example","2026-03-08","","","Declined"');
    expect(lines[2]).toContain('"Pending"');
    expect(out).not.toContain("RSVP-ID");
    expect(out).not.toContain(PERSON_ID);
  });
});
