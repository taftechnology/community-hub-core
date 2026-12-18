import {
  MOBILE_NAV_ACTIONS,
  MOBILE_NAV_ICONS,
  MOBILE_TILE_ICONS,
} from "@community-hub/contracts/mobile-home";
import { describe, expect, it } from "vitest";

import { defaultTiles } from "./defaults.js";
import { FORM_ID, item, nav, row, tile, tilesWith } from "../test/fixtures/index.js";
import {
  CONTACT_TITLE_MESSAGE,
  validateLatest,
  validateNavigation,
  validatePost,
  validateTile,
  validateTiles,
} from "./validate.js";

const welcome = {
  show: true,
  style: "text",
  title: "",
  description: "",
  showTag: true,
  pictureFileId: null,
};

function errorsOf(result: ReturnType<typeof validateTiles>): Record<string, string> {
  if (result.ok) {
    throw new Error("expected a refusal");
  }
  return result.errors;
}

describe("validateLatest", () => {
  it("stores empty text, and text equal to the default, as null", () => {
    const empty = validateLatest({ logoFileId: null, welcome });
    expect(empty).toMatchObject({ ok: true, value: { title: null, description: null } });
    const same = validateLatest({
      logoFileId: null,
      welcome: {
        ...welcome,
        title: " Welcome Home ",
        description: "Connect, engage, and grow with your local community.",
      },
    });
    expect(same).toMatchObject({ ok: true, value: { title: null, description: null } });
    const own = validateLatest({ logoFileId: null, welcome: { ...welcome, title: "Hello" } });
    expect(own).toMatchObject({ ok: true, value: { title: "Hello" } });
  });

  it("holds the title to 80 and the description to 300 characters", () => {
    expect(
      validateLatest({ logoFileId: null, welcome: { ...welcome, title: "x".repeat(80) } }).ok,
    ).toBe(true);
    const long = validateLatest({
      logoFileId: null,
      welcome: { ...welcome, title: "x".repeat(81), description: "y".repeat(301) },
    });
    expect(long).toMatchObject({
      ok: false,
      errors: { "welcome.title": expect.any(String), "welcome.description": expect.any(String) },
    });
  });

  it("refuses an unknown style", () => {
    const result = validateLatest({ logoFileId: null, welcome: { ...welcome, style: "video" } });
    expect(result).toMatchObject({ ok: false, errors: { "welcome.style": expect.any(String) } });
  });

  it("needs a picture for the Picture style and none for Text", () => {
    const needs = validateLatest({ logoFileId: null, welcome: { ...welcome, style: "picture" } });
    expect(needs).toMatchObject({ ok: false, code: "picture_required" });
    const has = validateLatest({
      logoFileId: null,
      welcome: { ...welcome, style: "picture", pictureFileId: FORM_ID },
    });
    expect(has.ok).toBe(true);
    const keeps = validateLatest({
      logoFileId: null,
      welcome: { ...welcome, style: "text", pictureFileId: FORM_ID },
    });
    expect(keeps).toMatchObject({ ok: true, value: { pictureFileId: FORM_ID, style: "text" } });
  });
});

describe("validateTiles", () => {
  it("accepts the twelve defaults", () => {
    expect(validateTiles(defaultTiles()).ok).toBe(true);
  });

  it("holds the list to 40 tiles", () => {
    const extra = Array.from({ length: 28 }, (_, i) =>
      tile({ key: `custom_${String(i).padStart(8, "0")}` }),
    );
    expect(validateTiles(tilesWith(...extra)).ok).toBe(true);
    const over = [...extra, tile({ key: "custom_zzzzzzzz" })];
    expect(errorsOf(validateTiles(tilesWith(...over)))).toHaveProperty("tiles");
  });

  it("holds the title to 60, the subtitle to 80, and needs a title", () => {
    const base = defaultTiles();
    expect(
      validateTiles(tilesWith(tile({ title: "x".repeat(60), subtitle: "y".repeat(80) }))).ok,
    ).toBe(true);
    const errors = errorsOf(
      validateTiles([...base, tile({ title: "x".repeat(61), subtitle: "y".repeat(81) })]),
    );
    expect(errors["tiles.12.title"]).toBeDefined();
    expect(errors["tiles.12.subtitle"]).toBeDefined();
    expect(errorsOf(validateTiles(tilesWith(tile({ title: "  " }))))["tiles.12.title"]).toBe(
      "Enter a title",
    );
  });

  it("holds a cards screen to 50 items and each item's fields to their limits", () => {
    const fifty = Array.from({ length: 50 }, (_, i) => item({ id: `i${i}` }));
    expect(validateTiles(tilesWith(tile({ items: fifty }))).ok).toBe(true);
    const over = [...fifty, item({ id: "i50" })];
    expect(
      errorsOf(validateTiles(tilesWith(tile({ items: over }))))["tiles.12.items"],
    ).toBeDefined();
    const bad = errorsOf(
      validateTiles(
        tilesWith(
          tile({
            items: [
              item({
                title: "x".repeat(81),
                subtitle: "y".repeat(121),
                description: "z".repeat(5001),
              }),
            ],
          }),
        ),
      ),
    );
    expect(bad["tiles.12.items.0.title"]).toBeDefined();
    expect(bad["tiles.12.items.0.subtitle"]).toBeDefined();
    expect(bad["tiles.12.items.0.description"]).toBeDefined();
    expect(
      errorsOf(validateTiles(tilesWith(tile({ items: [item({ title: "" })] }))))[
        "tiles.12.items.0.title"
      ],
    ).toBe("Enter a title");
  });

  it("holds a contact screen to 30 rows and each row's fields to their limits", () => {
    const thirty = Array.from({ length: 30 }, (_, i) => row({ id: `r${i}` }));
    const contact = (rows: ReturnType<typeof row>[]) => tile({ kind: "contact", rows });
    expect(validateTiles(tilesWith(contact(thirty))).ok).toBe(true);
    expect(
      errorsOf(validateTiles(tilesWith(contact([...thirty, row({ id: "r30" })]))))["tiles.12.rows"],
    ).toBeDefined();
    const bad = errorsOf(
      validateTiles(
        tilesWith(
          contact([
            row({ title: "x".repeat(81), value: "y".repeat(201), subtext: "z".repeat(121) }),
          ]),
        ),
      ),
    );
    expect(bad["tiles.12.rows.0.title"]).toBeDefined();
    expect(bad["tiles.12.rows.0.value"]).toBeDefined();
    expect(bad["tiles.12.rows.0.subtext"]).toBeDefined();
  });

  it("offers exactly the tile icon list and refuses any other icon", () => {
    for (const icon of MOBILE_TILE_ICONS) {
      expect(validateTiles(tilesWith(tile({ icon }))).ok, icon).toBe(true);
    }
    expect(
      errorsOf(validateTiles(tilesWith(tile({ icon: "Church" }))))["tiles.12.icon"],
    ).toBeDefined();
    expect(
      errorsOf(validateTiles(tilesWith(tile({ items: [item({ icon: "Mail" })] }))))[
        "tiles.12.items.0.icon"
      ],
    ).toBeDefined();
  });

  it("needs an http or https address for a Website link, and none for other types", () => {
    const link = (address: string | null) => tile({ kind: "link", link: address });
    expect(validateTiles(tilesWith(link("https://example.org/a?b=1"))).ok).toBe(true);
    expect(validateTiles(tilesWith(link("http://example.org"))).ok).toBe(true);
    for (const bad of [
      null,
      "",
      "example.org",
      "ftp://example.org",
      "javascript:alert(1)",
      "https://a b.org",
    ]) {
      expect(
        errorsOf(validateTiles(tilesWith(link(bad))))["tiles.12.link"],
        String(bad),
      ).toBeDefined();
    }
    const tooLong = `https://example.org/${"a".repeat(2040)}`;
    expect(errorsOf(validateTiles(tilesWith(link(tooLong))))["tiles.12.link"]).toBeDefined();
    expect(
      errorsOf(validateTiles(tilesWith(tile({ link: "https://example.org" }))))["tiles.12.link"],
    ).toBeDefined();
  });

  it("keeps the app screen tiles: none can be deleted or change type", () => {
    const withoutEvents = defaultTiles().filter((t) => t.key !== "events");
    expect(errorsOf(validateTiles(withoutEvents))).toHaveProperty("tiles");
    const changed = defaultTiles().map((t) => (t.key === "donate" ? { ...t, kind: "cards" } : t));
    expect(errorsOf(validateTiles(changed))["tiles.8.kind"]).toBeDefined();
    const fake = tilesWith(tile({ key: "custom_aaaaaaaa", kind: "builtin" }));
    expect(errorsOf(validateTiles(fake))["tiles.12.kind"]).toBeDefined();
  });

  it("lets the five default custom screens be deleted", () => {
    const without = defaultTiles().filter(
      (t) =>
        !["services", "ministries", "sacraments", "parish_registration", "contact_info"].includes(
          t.key,
        ),
    );
    expect(without).toHaveLength(7);
    expect(validateTiles(without).ok).toBe(true);
  });

  it("keeps the word Contact in the Contact information title", () => {
    const retitled = defaultTiles().map((t) =>
      t.key === "contact_info" ? { ...t, title: "Get in touch" } : t,
    );
    const result = validateTiles(retitled);
    expect(result).toMatchObject({ ok: false, code: "contact_title_required" });
    expect(errorsOf(result)["tiles.11.title"]).toBe(CONTACT_TITLE_MESSAGE);
    const fine = defaultTiles().map((t) =>
      t.key === "contact_info" ? { ...t, title: "CONTACT us" } : t,
    );
    expect(validateTiles(fine).ok).toBe(true);
    // Another contact screen is free to use any title.
    expect(validateTiles(tilesWith(tile({ kind: "contact", title: "Reach us" }))).ok).toBe(true);
  });

  it("refuses duplicate keys, bad keys, duplicate item ids and a form on the wrong type", () => {
    expect(
      errorsOf(validateTiles(tilesWith(tile({ key: "services" }))))["tiles.12.key"],
    ).toBeDefined();
    expect(
      errorsOf(validateTiles(tilesWith(tile({ key: "Bad Key" }))))["tiles.12.key"],
    ).toBeDefined();
    const dup = tile({ items: [item({ id: "a" }), item({ id: "a" })] });
    expect(errorsOf(validateTiles(tilesWith(dup)))["tiles.12.items.1.id"]).toBeDefined();
    expect(
      errorsOf(validateTiles(tilesWith(tile({ formId: FORM_ID }))))["tiles.12.formId"],
    ).toBeDefined();
    expect(validateTiles(tilesWith(tile({ kind: "contact", formId: FORM_ID }))).ok).toBe(true);
  });

  it("refuses an unknown type", () => {
    expect(
      errorsOf(validateTiles(tilesWith(tile({ kind: "video" }))))["tiles.12.kind"],
    ).toBeDefined();
  });

  it("comes out clean: a description with script, onerror and a javascript link", () => {
    const dirty = [
      "<p>Hello</p>",
      "<script>alert(1)</script>",
      '<img src=x onerror="alert(1)">',
      '<p><a href="javascript:alert(1)" onclick="x()">link</a></p>',
      '<p onmouseover="x()"><strong>bold</strong></p>',
    ].join("");
    const result = validateTiles(tilesWith(tile({ items: [item({ description: dirty })] })));
    expect(result.ok).toBe(true);
    if (result.ok) {
      const html = result.value[12]!.items[0]!.description;
      expect(html).toContain("<strong>bold</strong>");
      expect(html).not.toMatch(/script|onerror|onclick|onmouseover|javascript|<img|<a /i);
    }
  });

  it("validates one tile on its own", () => {
    expect(validateTile(tile()).ok).toBe(true);
    expect(validateTile(tile({ title: "" })).ok).toBe(false);
  });
});

describe("validateNavigation", () => {
  it("accepts every action and icon the app has, and an empty bar", () => {
    for (const action of MOBILE_NAV_ACTIONS) {
      expect(validateNavigation([nav({ action })]).ok, action).toBe(true);
    }
    expect(MOBILE_NAV_ACTIONS).toContain("donate");
    for (const icon of MOBILE_NAV_ICONS) {
      expect(validateNavigation([nav({ icon })]).ok, icon).toBe(true);
    }
    expect(validateNavigation([])).toEqual({ ok: true, value: [] });
  });

  it("refuses an unknown action, the app's synonyms and an unknown icon", () => {
    for (const action of ["bogus", "give", "parish", ""]) {
      expect(validateNavigation([nav({ action })])).toMatchObject({
        ok: false,
        errors: { "navigation.0.action": expect.any(String) },
      });
    }
    expect(validateNavigation([nav({ icon: "Church" })])).toMatchObject({
      ok: false,
      errors: { "navigation.0.icon": expect.any(String) },
    });
  });

  it("holds the bar to 6 items and each label to 20 characters", () => {
    const six = Array.from({ length: 6 }, (_, i) => nav({ key: `nav_${i}` }));
    expect(validateNavigation(six).ok).toBe(true);
    expect(validateNavigation([...six, nav({ key: "nav_6" })])).toMatchObject({
      ok: false,
      errors: { navigation: expect.any(String) },
    });
    expect(validateNavigation([nav({ label: "x".repeat(20) })]).ok).toBe(true);
    expect(validateNavigation([nav({ label: "x".repeat(21) })]).ok).toBe(false);
    expect(validateNavigation([nav({ label: " " })])).toMatchObject({
      ok: false,
      errors: { "navigation.0.label": "Enter a label" },
    });
  });

  it("refuses duplicate keys", () => {
    expect(validateNavigation([nav(), nav()]).ok).toBe(false);
  });

  it("names an ordinary field refusal validation_failed", () => {
    expect(validateNavigation([nav({ label: " " })])).toMatchObject({
      ok: false,
      code: "validation_failed",
    });
  });
});

describe("validatePost", () => {
  it("needs a title and text, within 120 and 5000 characters", () => {
    expect(validatePost({ title: " Hello ", text: " Body " })).toEqual({
      ok: true,
      value: { title: "Hello", text: "Body" },
    });
    expect(validatePost({ title: "x".repeat(120), text: "y".repeat(5000) }).ok).toBe(true);
    expect(validatePost({ title: "", text: "" })).toMatchObject({
      ok: false,
      errors: { title: "Enter a title", text: "Enter some text" },
    });
    expect(validatePost({ title: "x".repeat(121), text: "y".repeat(5001) })).toMatchObject({
      ok: false,
      errors: { title: expect.any(String), text: expect.any(String) },
    });
  });
});
