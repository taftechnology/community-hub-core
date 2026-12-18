import { describe, expect, it } from "vitest";

import {
  MOBILE_BUILTIN_KEYS,
  MOBILE_HOME_LIMITS,
  MOBILE_NAV_ACTIONS,
  MOBILE_NAV_ICONS,
  MOBILE_TILE_ICONS,
  MOBILE_WELCOME_DEFAULTS,
  mobileHomeConflict,
  mobileHomeFieldErrors,
  mobileHomeGetBody,
  mobileHomePublicResponse,
  mobileHomeQuery,
  mobileHomeSaveBody,
  mobilePostCreateBody,
  mobilePostDeleteBody,
  mobilePostUpdateBody,
  mobileScreenPublicResponse,
  mobileScreenQuery,
} from "./mobile-home.js";

const ID = "5b0a4f76-8d2e-4b52-9f43-0d8d5ec1f0a1";

const tile = {
  key: "events",
  title: "Events",
  subtitle: "Upcoming parish events",
  icon: "Calendar",
  kind: "builtin",
  enabled: true,
  link: null,
  items: [],
  rows: [],
  formId: null,
};
const nav = { key: "nav_home", label: "Home", icon: "Home", action: "home", enabled: true };

describe("mobile home contracts", () => {
  it("holds the app's tile icon list exactly", () => {
    expect([...MOBILE_TILE_ICONS]).toEqual([
      "Calendar",
      "FileText",
      "Shield",
      "Bell",
      "Home",
      "BookOpen",
      "Users",
      "Droplet",
      "Heart",
      "ShoppingBag",
      "UserPlus",
      "Phone",
      "Star",
      "MessageSquare",
      "MapPin",
      "Info",
      "Clock",
      "Music",
      "Sun",
      "Globe",
      "Briefcase",
      "Smartphone",
    ]);
  });

  it("holds the app's navigation icon list and action list exactly", () => {
    expect(MOBILE_NAV_ICONS).toHaveLength(24);
    expect(MOBILE_NAV_ICONS).toContain("BookUser");
    expect([...MOBILE_NAV_ACTIONS]).toEqual([
      "home",
      "events",
      "services",
      "sacraments",
      "schedule",
      "donate",
      "my_parish",
      "bulletins",
      "notices",
      "articles",
      "registration",
      "gift_shop",
    ]);
    expect(MOBILE_NAV_ACTIONS).not.toContain("give");
    expect(MOBILE_NAV_ACTIONS).not.toContain("parish");
  });

  it("names the seven app screen tiles and the limits of the spec", () => {
    expect([...MOBILE_BUILTIN_KEYS]).toEqual([
      "events",
      "bulletin",
      "notices",
      "mass_timings",
      "articles",
      "donate",
      "gift_shop",
    ]);
    expect(MOBILE_HOME_LIMITS).toMatchObject({
      welcomeTitle: 80,
      welcomeDescription: 300,
      tiles: 40,
      items: 50,
      rows: 30,
      navItems: 6,
      navLabel: 20,
      posts: 200,
      publicPosts: 50,
      postTitle: 120,
      postText: 5000,
    });
    expect(MOBILE_WELCOME_DEFAULTS.title).toBe("Welcome Home");
  });

  it("takes a slug for get and refuses extra keys", () => {
    expect(mobileHomeGetBody.safeParse({ communitySlug: "a" }).success).toBe(true);
    expect(mobileHomeGetBody.safeParse({ communitySlug: "a", x: 1 }).success).toBe(false);
  });

  it("takes one save body per tab and refuses a mixed one", () => {
    const base = { communitySlug: "a", version: 1 };
    expect(
      mobileHomeSaveBody.safeParse({
        ...base,
        tab: "latest",
        logoFileId: null,
        welcome: {
          show: true,
          style: "text",
          title: "",
          description: "",
          showTag: true,
          pictureFileId: null,
        },
      }).success,
    ).toBe(true);
    expect(mobileHomeSaveBody.safeParse({ ...base, tab: "screens", tiles: [tile] }).success).toBe(
      true,
    );
    expect(
      mobileHomeSaveBody.safeParse({ ...base, tab: "navigation", navigation: [nav] }).success,
    ).toBe(true);
    // The Screens tab sends no bar and no banner.
    expect(
      mobileHomeSaveBody.safeParse({ ...base, tab: "screens", tiles: [tile], navigation: [nav] })
        .success,
    ).toBe(false);
    expect(mobileHomeSaveBody.safeParse({ ...base, tab: "other" }).success).toBe(false);
    expect(
      mobileHomeSaveBody.safeParse({ ...base, tab: "navigation", navigation: [], version: null })
        .success,
    ).toBe(true);
  });

  it("takes the post bodies", () => {
    const fields = { communitySlug: "a", title: "T", text: "X", pictureFileId: null };
    expect(mobilePostCreateBody.safeParse(fields).success).toBe(true);
    expect(mobilePostUpdateBody.safeParse({ ...fields, id: ID }).success).toBe(true);
    expect(mobilePostUpdateBody.safeParse({ ...fields, id: "nope" }).success).toBe(false);
    expect(mobilePostDeleteBody.safeParse({ communitySlug: "a", id: ID }).success).toBe(true);
  });

  it("names the community by id on both public reads", () => {
    expect(mobileHomeQuery.safeParse({ community: ID }).success).toBe(true);
    expect(mobileHomeQuery.safeParse({ community: "a-slug" }).success).toBe(false);
    expect(mobileScreenQuery.safeParse({ community: ID, screen: "services" }).success).toBe(true);
    expect(mobileScreenQuery.safeParse({ community: ID }).success).toBe(false);
  });

  it("shapes the public home as the spec says", () => {
    const body = {
      logoUrl: null,
      welcome: {
        show: true,
        style: "text",
        title: "Welcome Home",
        description: "x",
        showTag: true,
        pictureUrl: null,
      },
      tiles: [
        {
          key: "events",
          title: "Events",
          subtitle: "s",
          icon: "Calendar",
          kind: "builtin",
          link: null,
          enabled: true,
        },
      ],
      navigation: [{ key: "nav_home", label: "Home", icon: "Home", action: "home", enabled: true }],
      posts: [
        { id: ID, title: "T", text: "X", pictureUrl: null, createdAt: "2026-12-17T00:00:00Z" },
      ],
    };
    expect(mobileHomePublicResponse.safeParse(body).success).toBe(true);
    expect(
      mobileHomePublicResponse.safeParse({ ...body, welcome: { ...body.welcome, title: "" } })
        .success,
    ).toBe(false);
    expect(mobileHomePublicResponse.safeParse({ ...body, extra: 1 }).success).toBe(false);
  });

  it("shapes the public screen as the spec says", () => {
    const body = {
      key: "services",
      kind: "cards",
      title: "Services",
      items: [
        {
          id: "a",
          title: "T",
          subtitle: null,
          icon: "Info",
          descriptionHtml: "<p>x</p>",
          value: null,
          subtext: null,
          form: { id: ID, slug: "enquiry" },
        },
      ],
      form: null,
      emergencyPhone: null,
    };
    expect(mobileScreenPublicResponse.safeParse(body).success).toBe(true);
    expect(mobileScreenPublicResponse.safeParse({ ...body, kind: "link" }).success).toBe(false);
  });

  it("shapes the error answers", () => {
    expect(mobileHomeConflict.safeParse({ error: "version_conflict" }).success).toBe(true);
    expect(
      mobileHomeFieldErrors.safeParse({
        error: "validation_failed",
        fields: { "tiles.0.title": "Enter a title" },
      }).success,
    ).toBe(true);
    expect(mobileHomeFieldErrors.safeParse({ error: "nope", fields: {} }).success).toBe(false);
    expect(mobileHomeFieldErrors.safeParse({ error: "invalid", fields: {} }).success).toBe(false);
  });
});
