import { describe, expect, it, vi } from "vitest";

import { createDirectoryReader } from "./app-directory.js";

describe("the directory reader", () => {
  it("refuses to answer without a community zone, and keeps no answer", async () => {
    const checkout = vi.fn();
    const reader = createDirectoryReader({
      checkout,
      now: () => new Date("2026-12-26T00:00:00.000Z"),
      publicBaseUrl: "",
      communityHostZone: undefined,
    });

    await expect(reader.read("synthetic")).rejects.toThrow("community_host_zone_unset");
    await expect(reader.read("synthetic")).rejects.toThrow("community_host_zone_unset");
    expect(checkout).not.toHaveBeenCalled();
  });
});
