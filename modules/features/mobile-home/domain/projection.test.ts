import {
  mobileHomePublicResponse,
  mobileScreenPublicResponse,
} from "@community-hub/contracts/mobile-home";
import { describe, expect, it, vi } from "vitest";

import { defaultNavigation, defaultTiles } from "./defaults.js";
import { FORM_ID, item, nav, row, tile, tilesWith } from "../test/fixtures/index.js";
import { projectHome, projectScreen, type AppContact, type HomeRow } from "./projection.js";

const BASE = "https://media.example.test/";
const NO_CONTACT: AppContact = {
  logoPublicKey: null,
  physicalAddress: null,
  phone: null,
  emergencyPhone: null,
  generalEmail: null,
};
const CTX = { publicBaseUrl: BASE, fallbackLogoKey: null };

function stored(over: Partial<HomeRow> = {}): HomeRow {
  return {
    logoPublicKey: null,
    welcomeShow: true,
    welcomeStyle: "text",
    welcomeTitle: null,
    welcomeDescription: null,
    welcomeShowTag: true,
    welcomePicturePublicKey: null,
    tiles: defaultTiles(),
    navigation: defaultNavigation(),
    ...over,
  };
}

describe("projectHome", () => {
  it("sends the defaults when there is no row, in the spec's shape", () => {
    const out = projectHome(null, [], CTX);
    expect(mobileHomePublicResponse.safeParse(out).success).toBe(true);
    expect(out.logoUrl).toBeNull();
    expect(out.welcome).toEqual({
      show: true,
      style: "text",
      title: "Welcome Home",
      description: "Connect, engage, and grow with your local community.",
      showTag: true,
      pictureUrl: null,
    });
    expect(out.tiles).toHaveLength(12);
    expect(out.navigation.map((n) => n.action)).toEqual([
      "home",
      "events",
      "schedule",
      "donate",
      "my_parish",
    ]);
    expect(out.posts).toEqual([]);
  });

  it("fills an empty title and description with the defaults, never empty", () => {
    const out = projectHome(stored({ welcomeTitle: "  ", welcomeDescription: "" }), [], CTX);
    expect(out.welcome.title).toBe("Welcome Home");
    expect(out.welcome.description).toBe("Connect, engage, and grow with your local community.");
    const own = projectHome(
      stored({ welcomeTitle: "St Synthetic", welcomeDescription: "Hi" }),
      [],
      CTX,
    );
    expect(own.welcome).toMatchObject({ title: "St Synthetic", description: "Hi" });
  });

  it("uses the app logo, else the Community Info logo, else null", () => {
    expect(
      projectHome(stored({ logoPublicKey: "p/app.png" }), [], {
        ...CTX,
        fallbackLogoKey: "p/ci.png",
      }).logoUrl,
    ).toBe("https://media.example.test/p/app.png");
    expect(projectHome(stored(), [], { ...CTX, fallbackLogoKey: "p/ci.png" }).logoUrl).toBe(
      "https://media.example.test/p/ci.png",
    );
    expect(projectHome(stored(), [], CTX).logoUrl).toBeNull();
  });

  it("sends the picture only when the style is picture", () => {
    const picture = projectHome(
      stored({ welcomeStyle: "picture", welcomePicturePublicKey: "p/b.webp" }),
      [],
      CTX,
    );
    expect(picture.welcome.pictureUrl).toBe("https://media.example.test/p/b.webp");
    const text = projectHome(
      stored({ welcomeStyle: "text", welcomePicturePublicKey: "p/b.webp" }),
      [],
      CTX,
    );
    expect(text.welcome.pictureUrl).toBeNull();
  });

  it("keeps disabled tiles, with enabled false", () => {
    const tiles = defaultTiles().map((t) => (t.key === "gift_shop" ? { ...t, enabled: false } : t));
    const out = projectHome(stored({ tiles }), [], CTX);
    expect(out.tiles).toHaveLength(12);
    expect(out.tiles.find((t) => t.key === "gift_shop")?.enabled).toBe(false);
  });

  it("sends the link only for a Website link", () => {
    const tiles = tilesWith(
      tile({ key: "custom_link0001", kind: "link", link: "https://example.org" }),
    );
    const out = projectHome(stored({ tiles }), [], CTX);
    expect(out.tiles.at(-1)).toMatchObject({ kind: "link", link: "https://example.org" });
    expect(out.tiles[0]?.link).toBeNull();
  });

  it("reads an empty saved bar as the default bar", () => {
    const out = projectHome(stored({ navigation: [] }), [], CTX);
    expect(out.navigation.map((n) => n.key)).toEqual(defaultNavigation().map((n) => n.key));
  });

  it("drops an invalid tile and an invalid bar item, logging the class only", () => {
    const note = vi.fn();
    const bad = { ...tile({ key: "custom_bad00001" }), icon: "Church" };
    const out = projectHome(
      stored({
        tiles: [...defaultTiles(), bad, { nonsense: true }, "text"],
        navigation: [nav(), { ...nav({ key: "nav_b" }), action: "bogus" }],
      }),
      [],
      { ...CTX, note },
    );
    expect(out.tiles).toHaveLength(12);
    expect(out.navigation).toHaveLength(1);
    expect(note.mock.calls.map((c) => c[0] as string).sort()).toEqual([
      "navigation_dropped",
      "tile_dropped",
      "tile_dropped",
      "tile_dropped",
    ]);
    for (const call of note.mock.calls) {
      expect(JSON.stringify(call)).not.toContain("Church");
    }
  });

  it("survives stored data that is not an array", () => {
    const out = projectHome(stored({ tiles: { a: 1 }, navigation: "x" }), [], CTX);
    expect(out.tiles).toEqual([]);
    expect(out.navigation).toHaveLength(5);
  });

  it("shapes the posts with the picture url and an ISO time", () => {
    const out = projectHome(
      stored(),
      [
        {
          id: FORM_ID,
          title: "Hello",
          text: "Body",
          picturePublicKey: "p/post.png",
          createdAt: new Date("2026-12-17T01:02:03.000Z"),
        },
      ],
      CTX,
    );
    expect(out.posts).toEqual([
      {
        id: FORM_ID,
        title: "Hello",
        text: "Body",
        pictureUrl: "https://media.example.test/p/post.png",
        createdAt: "2026-12-17T01:02:03.000Z",
      },
    ]);
  });
});

const PUBLISHED = new Map([[FORM_ID, { id: FORM_ID, slug: "enquiry" }]]);

describe("projectScreen", () => {
  it("serves a default custom screen and a created one, in the spec's shape", () => {
    const tiles = tilesWith(
      tile({ key: "custom_cards001", title: "Groups", items: [item({ formId: FORM_ID })] }),
    );
    const out = projectScreen(tiles, "custom_cards001", PUBLISHED, NO_CONTACT);
    expect(mobileScreenPublicResponse.safeParse(out).success).toBe(true);
    expect(out).toMatchObject({
      key: "custom_cards001",
      kind: "cards",
      title: "Groups",
      form: null,
      emergencyPhone: null,
    });
    expect(out?.items[0]).toMatchObject({
      id: "item-1",
      title: "Baptism",
      subtitle: "For babies",
      icon: "Droplet",
      descriptionHtml: "<p>Contact the office.</p>",
      value: null,
      subtext: null,
      form: { id: FORM_ID, slug: "enquiry" },
    });
    expect(projectScreen(defaultTiles(), "services", PUBLISHED, NO_CONTACT)).toMatchObject({
      kind: "cards",
      items: [],
    });
    expect(
      projectScreen(defaultTiles(), "parish_registration", PUBLISHED, NO_CONTACT),
    ).toMatchObject({
      kind: "contact",
      items: [],
      emergencyPhone: null,
    });
  });

  it("does not serve an app screen, a link, a disabled tile or an unknown key", () => {
    const tiles = tilesWith(
      tile({ key: "custom_link0001", kind: "link", link: "https://example.org" }),
      tile({ key: "custom_off00001", enabled: false }),
    );
    for (const key of ["events", "donate", "custom_link0001", "custom_off00001", "nope", ""]) {
      expect(projectScreen(tiles, key, PUBLISHED, NO_CONTACT), key).toBeNull();
    }
  });

  it("leaves a form out when it is not published", () => {
    const tiles = tilesWith(
      tile({ key: "custom_cards001", items: [item({ formId: FORM_ID })] }),
      tile({ key: "custom_cont0001", kind: "contact", formId: FORM_ID }),
    );
    const none = new Map<string, { id: string; slug: string }>();
    expect(projectScreen(tiles, "custom_cards001", none, NO_CONTACT)?.items[0]?.form).toBeNull();
    expect(projectScreen(tiles, "custom_cont0001", none, NO_CONTACT)?.form).toBeNull();
    expect(projectScreen(tiles, "custom_cont0001", PUBLISHED, NO_CONTACT)?.form).toEqual({
      id: FORM_ID,
      slug: "enquiry",
    });
  });

  it("puts the Community Info rows first on the contact screen, with Laravel's titles", () => {
    const tiles = defaultTiles().map((t) =>
      t.key === "contact_info"
        ? { ...t, rows: [row({ id: "own-1", title: "Office hours", value: "9 to 5" })] }
        : t,
    );
    const contact: AppContact = {
      ...NO_CONTACT,
      physicalAddress: "1 Church St",
      phone: "02 9000 0000",
      emergencyPhone: "0400 000 000",
      generalEmail: "office@example.org",
    };
    const out = projectScreen(tiles, "contact_info", PUBLISHED, contact);
    expect(out?.items.map((i) => [i.id, i.title, i.value, i.icon])).toEqual([
      ["community_address", "Parish address", "1 Church St", "MapPin"],
      ["community_phone", "Phone", "02 9000 0000", "Phone"],
      ["community_email", "Email", "office@example.org", "Mail"],
      ["own-1", "Office hours", "9 to 5", "Phone"],
    ]);
    expect(out?.emergencyPhone).toBe("0400 000 000");
  });

  it("leaves out unset Community Info rows and blank values", () => {
    const out = projectScreen(defaultTiles(), "contact_info", PUBLISHED, {
      ...NO_CONTACT,
      phone: "02 9000 0000",
      generalEmail: "   ",
    });
    expect(out?.items.map((i) => i.id)).toEqual(["community_phone"]);
    expect(out?.emergencyPhone).toBeNull();
  });

  it("adds the Community Info rows and the emergency phone to the contact screen only", () => {
    const tiles = tilesWith(tile({ key: "custom_cont0002", kind: "contact", rows: [row()] }));
    const contact: AppContact = {
      ...NO_CONTACT,
      phone: "02 9000 0000",
      emergencyPhone: "0400 000 000",
    };
    const other = projectScreen(tiles, "custom_cont0002", PUBLISHED, contact);
    expect(other?.items.map((i) => i.id)).toEqual(["row-1"]);
    expect(other?.emergencyPhone).toBeNull();
    expect(
      projectScreen(tiles, "parish_registration", PUBLISHED, contact)?.emergencyPhone,
    ).toBeNull();
  });

  it("sanitises a description again on read", () => {
    const tiles = tilesWith(
      tile({
        key: "custom_dirty001",
        items: [item({ description: '<p onclick="x()">Hi</p><script>alert(1)</script>' })],
      }),
    );
    // A row written by something other than a save: the read does not trust it.
    const out = projectScreen(tiles, "custom_dirty001", PUBLISHED, NO_CONTACT);
    expect(out?.items[0]?.descriptionHtml).toBe("<p>Hi</p>");
  });

  it("sends a null description for an empty one", () => {
    const tiles = tilesWith(
      tile({ key: "custom_empty001", items: [item({ description: "<p></p>", subtitle: "" })] }),
    );
    const out = projectScreen(tiles, "custom_empty001", PUBLISHED, NO_CONTACT);
    expect(out?.items[0]).toMatchObject({ descriptionHtml: null, subtitle: null });
  });
});
