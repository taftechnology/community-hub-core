import { describe, expect, it } from "vitest";

import { communityLabel } from "./user-communities.js";

describe("communityLabel", () => {
  it("prefers the Site Title, then the ops name, then the slug", () => {
    expect(communityLabel("Site Title", "Ops Name", "the-slug")).toBe("Site Title");
    expect(communityLabel(null, "Ops Name", "the-slug")).toBe("Ops Name");
    expect(communityLabel(null, null, "the-slug")).toBe("the-slug");
    expect(communityLabel(undefined, undefined, "the-slug")).toBe("the-slug");
  });

  it("treats a blank title or name as not set", () => {
    expect(communityLabel("   ", "Ops Name", "the-slug")).toBe("Ops Name");
    expect(communityLabel("", "  ", "the-slug")).toBe("the-slug");
  });

  it("trims what it returns", () => {
    expect(communityLabel("  Padded  ", null, "s")).toBe("Padded");
  });
});
