import { describe, expect, it } from "vitest";

import {
  contactNames,
  emergencyContacts,
  householdLabels,
  massTimesText,
  minorBirthDate,
} from "./synthetic.js";

describe("synthetic people", () => {
  it("gives a minor a date of birth that is a valid past date under 18", () => {
    const now = new Date(2026, 11, 6, 12, 0, 0);
    const dob = minorBirthDate(now);
    expect(dob).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const born = new Date(`${dob}T12:00:00`);
    const years = (now.getTime() - born.getTime()) / (365.25 * 24 * 3600 * 1000);
    expect(years).toBeGreaterThan(4);
    expect(years).toBeLessThan(13);
  });

  it("makes two emergency contacts with the fictional phone range and no email", () => {
    const contacts = emergencyContacts();
    expect(contacts).toHaveLength(2);
    for (const contact of contacts) {
      expect(contact.phone).toMatch(/^0491 570 \d{3}$/);
      expect(JSON.stringify(contact)).not.toContain("@");
      expect(contact.name).toMatch(/^[A-Za-z ]+$/);
    }
    expect(contacts[0]?.name).not.toBe(contacts[1]?.name);
  });

  it("puts the run id in every name, so a re-run never meets last run's rows", () => {
    const names = contactNames("abcdefgh");
    expect(names.family).toContain("abcdefgh".charAt(0).toUpperCase());
    expect(names.family.toLowerCase()).toContain("abcdefgh");
    const labels = householdLabels("abcdefgh");
    expect(labels.main).not.toBe(labels.spare);
    expect(labels.main.toLowerCase()).toContain("abcdefgh");
    expect(labels.spare.toLowerCase()).toContain("abcdefgh");
    expect(massTimesText("abcdefgh").toLowerCase()).toContain("abcdefgh");
  });

  it("holds no at-sign, so nothing here could pass for a real address", () => {
    const all = JSON.stringify([
      contactNames("abcdefgh"),
      householdLabels("abcdefgh"),
      massTimesText("abcdefgh"),
      emergencyContacts(),
    ]);
    expect(all).not.toContain("@");
  });
});
