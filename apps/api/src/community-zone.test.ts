import { describe, expect, it } from "vitest";

import { withZone } from "./community-zone.js";

describe("withZone", () => {
  it("replaces the body's zone with the community's own", () => {
    expect(withZone({ id: "a", timeZone: "Australia/Sydney" }, "Australia/Perth")).toEqual({
      id: "a",
      timeZone: "Australia/Perth",
    });
  });

  it("leaves the body as it came when the community has no saved zone", () => {
    const body = { id: "a", timeZone: "Australia/Sydney" };
    expect(withZone(body, null)).toBe(body);
  });

  it("leaves a body with no zone alone", () => {
    const body = { id: "a" };
    expect(withZone(body, "Australia/Perth")).toBe(body);
  });
});
