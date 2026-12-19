import type {
  MobileHomePublicResponse,
  MobileScreenPublicResponse,
} from "@community-hub/contracts/mobile-home";
import { describe, expect, it } from "vitest";

import { mapHome, mapScreen } from "./home-routes.js";

const tile = (
  key: string,
  kind: MobileHomePublicResponse["tiles"][number]["kind"],
  link: string | null,
) => ({
  key,
  title: `T ${key}`,
  subtitle: "s",
  icon: "Home",
  kind,
  link,
  enabled: key !== "off",
});

const home = (style: "text" | "picture"): MobileHomePublicResponse => ({
  logoUrl: "https://files.example.test/logo.png",
  welcome: {
    show: true,
    style,
    title: "Hello",
    description: "Desc",
    showTag: false,
    pictureUrl: "https://files.example.test/w.jpg",
  },
  tiles: [
    tile("events", "builtin", null),
    tile("custom_1", "cards", null),
    tile("contact_info", "contact", null),
    tile("site", "link", "https://parish.example.org"),
    tile("off", "builtin", null),
  ],
  navigation: [{ key: "nav_home", label: "Home", icon: "Home", action: "home", enabled: true }],
  posts: [
    {
      id: "00000000-0000-4000-8000-000000000001",
      title: "P",
      text: "Body",
      pictureUrl: null,
      createdAt: "2026-12-14T02:00:00.000Z",
    },
  ],
});

describe("mapHome", () => {
  it("maps the settings keys, the navigation, every tile kind and the posts", () => {
    const data = mapHome(home("text"));
    expect(data).toMatchObject({
      logo: "https://files.example.test/logo.png",
      welcome_title: "Hello",
      welcome_description: "Desc",
      show_welcome: true,
      show_welcome_tag: false,
      welcome_image: null,
      push_notifications: false,
      navigation: [{ id: "nav_home", label: "Home", icon: "Home", action: "home", enabled: true }],
      posts: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          title: "P",
          text: "Body",
          image: null,
          timestamp: "2026-12-14T02:00:00.000Z",
        },
      ],
    });
    expect(
      data.cards.map((c) => [c.id, c.type, c.is_custom, c.link, c.enabled, c.content]),
    ).toEqual([
      ["events", "cards", false, null, true, null],
      ["custom_1", "cards", true, null, true, null],
      ["contact_info", "contact", true, null, true, null],
      ["site", "link", true, "https://parish.example.org", true, null],
      ["off", "cards", false, null, false, null],
    ]);
  });

  it("sends the welcome picture only for the picture style", () => {
    expect(mapHome(home("picture")).welcome_image).toBe("https://files.example.test/w.jpg");
    expect(mapHome(home("text")).welcome_image).toBeNull();
  });
});

describe("mapScreen", () => {
  it("maps items, the form's slug and the emergency number", () => {
    const screen: MobileScreenPublicResponse = {
      key: "custom_1",
      kind: "cards",
      title: "Groups",
      items: [
        {
          id: "i1",
          title: "Choir",
          subtitle: "Sundays",
          icon: "Music",
          descriptionHtml: "<p>x</p>",
          value: null,
          subtext: null,
          form: null,
        },
      ],
      form: { id: "00000000-0000-4000-8000-000000000002", slug: "join" },
      emergencyPhone: "0491 570 156",
    };
    expect(mapScreen(screen)).toEqual({
      cards: [
        {
          id: "i1",
          title: "Choir",
          subtitle: "Sundays",
          icon: "Music",
          value: null,
          subtext: null,
          description: "<p>x</p>",
        },
      ],
      form_id: "join",
      emergency_ext: "0491 570 156",
    });
  });
});
