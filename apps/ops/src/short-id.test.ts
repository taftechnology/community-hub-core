import { describe, expect, it } from "vitest";

import { shortId } from "./short-id.js";

describe("shortId", () => {
  it("returns the first 12 characters of a long ID", () => {
    expect(shortId("11111111-1111-4111-8111-111111111111")).toBe("11111111-111");
    expect(shortId("abcdefghijklmnop")).toBe("abcdefghijkl");
  });

  it("returns a value of 12 characters or fewer whole", () => {
    expect(shortId("abcdefghijkl")).toBe("abcdefghijkl");
    expect(shortId("short")).toBe("short");
    expect(shortId("")).toBe("");
  });
});
