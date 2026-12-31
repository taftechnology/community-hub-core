import { describe, expect, it } from "vitest";

import { isWebsiteLabel } from "./label.js";

describe("isWebsiteLabel", () => {
  it.each(["st-anne", "abc", "st-anne-2", "4u2", "a".repeat(63)])("accepts %s", (label) => {
    expect(isWebsiteLabel(label)).toBe(true);
  });

  it.each([
    "ab",
    "a".repeat(64),
    "St-Anne",
    "st--anne",
    "-st-anne",
    "st-anne-",
    "st anne",
    "st.anne",
    "2026",
    "",
  ])("refuses %s", (label) => {
    expect(isWebsiteLabel(label)).toBe(false);
  });
});
