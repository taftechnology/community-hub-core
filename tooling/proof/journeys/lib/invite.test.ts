import { describe, expect, it } from "vitest";

import { isInviteFragment } from "./invite.js";

describe("isInviteFragment", () => {
  it("accepts the product's invitation fragment", () => {
    expect(isInviteFragment("#invite=abc-DEF_123.xyz~")).toBe(true);
  });

  it("refuses anything that could change the page or the path", () => {
    for (const bad of [
      "",
      "#invite=",
      "#other=abc",
      "#invite=a b",
      "#invite=a/b",
      "#invite=a?b",
      "invite=abc",
      "#invite=abc#x",
      "#invite=<x>",
    ]) {
      expect(isInviteFragment(bad)).toBe(false);
    }
  });
});
