import { describe, expect, it } from "vitest";

import { PeopleError } from "./error.js";
import { validateLifeEventInput } from "./life-event.js";

const NOW = new Date("2026-11-01T00:00:00+11:00");

describe("life event domain validation", () => {
  it("accepts valid life event types, dates, places, and notes", () => {
    const validTypes = [
      "baptism",
      "first_communion",
      "marriage",
      "funeral",
      "birth",
      "death",
      "graduation",
      "anniversary",
      "other",
    ] as const;
    for (const type of validTypes) {
      const result = validateLifeEventInput(
        {
          title: "Parish record",
          type,
          date: "2026-10-01",
          place: "St Mary's Church",
          notes: "Recorded by parish secretary",
        },
        NOW,
      );
      expect(result).toEqual({
        title: "Parish record",
        type,
        date: "2026-10-01",
        place: "St Mary's Church",
        notes: "Recorded by parish secretary",
      });
    }

    const minDateResult = validateLifeEventInput(
      {
        title: "Parish record",
        type: "baptism",
        date: "1900-01-01",
        place: null,
        notes: null,
      },
      NOW,
    );
    expect(minDateResult.date).toBe("1900-01-01");
    expect(minDateResult.place).toBeNull();
    expect(minDateResult.notes).toBeNull();

    // Today's date in Sydney
    const todayResult = validateLifeEventInput(
      {
        title: "Parish record",
        type: "baptism",
        date: "2026-11-01",
      },
      NOW,
    );
    expect(todayResult.date).toBe("2026-11-01");
  });

  it("rejects a future date relative to now (Pin 12)", () => {
    expect(() =>
      validateLifeEventInput(
        {
          title: "Parish record",
          type: "baptism",
          date: "2026-11-02",
        },
        NOW,
      ),
    ).toThrowError(new PeopleError("invalid_life_event"));
  });

  it("rejects dates before 1900 (Pin 12)", () => {
    expect(() =>
      validateLifeEventInput(
        {
          title: "Parish record",
          type: "baptism",
          date: "1899-12-31",
        },
        NOW,
      ),
    ).toThrowError(new PeopleError("invalid_life_event"));
  });

  it("rejects invalid calendar dates (Pin 12)", () => {
    expect(() =>
      validateLifeEventInput(
        {
          title: "Parish record",
          type: "baptism",
          date: "2026-02-30",
        },
        NOW,
      ),
    ).toThrowError(new PeopleError("invalid_life_event"));

    expect(() =>
      validateLifeEventInput(
        {
          title: "Parish record",
          type: "baptism",
          date: "not-a-date",
        },
        NOW,
      ),
    ).toThrowError(new PeopleError("invalid_life_event"));
  });

  it("rejects unknown event types (Pin 12)", () => {
    expect(() =>
      validateLifeEventInput(
        {
          title: "Parish record",
          type: "confirmation",
          date: "2026-05-01",
        },
        NOW,
      ),
    ).toThrowError(new PeopleError("invalid_life_event"));

    expect(() =>
      validateLifeEventInput(
        {
          title: "Parish record",
          type: "",
          date: "2026-05-01",
        },
        NOW,
      ),
    ).toThrowError(new PeopleError("invalid_life_event"));
  });

  it("rejects place longer than 200 characters (Pin 12)", () => {
    expect(() =>
      validateLifeEventInput(
        {
          title: "Parish record",
          type: "baptism",
          date: "2026-05-01",
          place: "a".repeat(201),
        },
        NOW,
      ),
    ).toThrowError(new PeopleError("invalid_life_event"));
  });

  it("rejects notes longer than 2,000 characters (Pin 12)", () => {
    expect(() =>
      validateLifeEventInput(
        {
          title: "Parish record",
          type: "baptism",
          date: "2026-05-01",
          notes: "b".repeat(2001),
        },
        NOW,
      ),
    ).toThrowError(new PeopleError("invalid_life_event"));
  });

  it("requires a title, trims it and bounds it to 200 characters", () => {
    const base = { type: "baptism", date: "2026-05-01" };
    expect(validateLifeEventInput({ ...base, title: "  Baptism of Sam  " }, NOW).title).toBe(
      "Baptism of Sam",
    );
    expect(validateLifeEventInput({ ...base, title: "a".repeat(200) }, NOW).title).toHaveLength(
      200,
    );
    // The bound is on the trimmed title.
    expect(
      validateLifeEventInput({ ...base, title: ` ${"a".repeat(200)} ` }, NOW).title,
    ).toHaveLength(200);
    for (const title of [undefined, null, "", "   ", "a".repeat(201)]) {
      expect(() => validateLifeEventInput({ ...base, title }, NOW)).toThrowError(
        new PeopleError("invalid_life_event"),
      );
    }
  });

  it("counts title length in Unicode code points, as the contract does", () => {
    const base = { type: "baptism", date: "2026-05-01" };
    const emoji = "\u{1F600}";
    expect(validateLifeEventInput({ ...base, title: emoji.repeat(200) }, NOW).title).toBe(
      emoji.repeat(200),
    );
    expect(() => validateLifeEventInput({ ...base, title: emoji.repeat(201) }, NOW)).toThrowError(
      new PeopleError("invalid_life_event"),
    );
  });
});
