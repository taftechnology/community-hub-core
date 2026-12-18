import { describe, expect, it } from "vitest";

import { DEFAULT_CUSTOM_KEYS, defaultNavigation, defaultTiles, newCustomKey } from "./defaults.js";

describe("defaults", () => {
  it("has Laravel's twelve tiles in its order, with Mass Timings on Clock", () => {
    expect(defaultTiles().map((t) => [t.key, t.title, t.subtitle, t.icon, t.kind])).toEqual([
      ["events", "Events", "Upcoming parish events", "Calendar", "builtin"],
      ["bulletin", "Bulletin", "Weekly announcements", "FileText", "builtin"],
      ["services", "Services", "Sacraments & more", "Shield", "cards"],
      ["notices", "Notices", "Alerts", "Bell", "builtin"],
      ["mass_timings", "Mass Timings", "Service schedules", "Clock", "builtin"],
      ["articles", "Articles", "Faith & reflections", "BookOpen", "builtin"],
      ["ministries", "Ministries", "Get involved", "Users", "cards"],
      ["sacraments", "Sacraments", "Holy sacraments", "Droplet", "cards"],
      ["donate", "Donate", "Support our mission", "Heart", "builtin"],
      ["gift_shop", "Gift Shop", "Parish merchandise", "ShoppingBag", "builtin"],
      ["parish_registration", "Parish Registration", "Join our community", "UserPlus", "contact"],
      ["contact_info", "Contact information", "Get in touch", "Phone", "contact"],
    ]);
    expect(defaultTiles().every((t) => t.enabled)).toBe(true);
  });

  it("has Laravel's bar, with Schedule opening Mass Times", () => {
    expect(defaultNavigation().map((n) => [n.label, n.icon, n.action])).toEqual([
      ["Home", "Home", "home"],
      ["Events", "Calendar", "events"],
      ["Schedule", "Clock", "schedule"],
      ["Give", "Heart", "donate"],
      ["My Parish", "BookUser", "my_parish"],
    ]);
  });

  it("names the five default custom screens", () => {
    expect([...DEFAULT_CUSTOM_KEYS]).toEqual([
      "services",
      "ministries",
      "sacraments",
      "parish_registration",
      "contact_info",
    ]);
  });

  it("generates custom keys of custom_ and eight lowercase letters or digits", () => {
    for (let i = 0; i < 50; i += 1) {
      expect(newCustomKey()).toMatch(/^custom_[a-z0-9]{8}$/);
    }
    expect(newCustomKey(() => 0)).toBe("custom_aaaaaaaa");
  });

  it("returns a fresh copy each time, so a caller cannot change the defaults", () => {
    const first = defaultTiles();
    first[0]!.title = "Changed";
    expect(defaultTiles()[0]!.title).toBe("Events");
  });
});
