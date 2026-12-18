import {
  MOBILE_BUILTIN_KEYS,
  MOBILE_HOME_LIMITS as L,
  MOBILE_NAV_ACTIONS,
  MOBILE_NAV_ICONS,
  MOBILE_TILE_ICONS,
  MOBILE_TILE_KINDS,
  MOBILE_WELCOME_STYLES,
  type MobileItem,
  type MobileNavItem,
  type MobileRow,
  type MobileTile,
  type MobileWelcomeStyle,
} from "@community-hub/contracts/mobile-home";
import { sanitiseServiceTimesHtml } from "@community-hub/engagement";

import { CONTACT_KEY, DEFAULT_WELCOME } from "./defaults.js";

/** A refusal names each invalid field by its path, with a fixed message that holds no value. */
export type FieldErrors = Record<string, string>;

export type RefusalCode = "validation_failed" | "picture_required" | "contact_title_required";

export type Checked<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: RefusalCode; readonly errors: FieldErrors };

const KEY_RE = /^[a-z0-9_]{1,40}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

export const CONTACT_TITLE_MESSAGE =
  "Keep the word Contact in this title so the app shows call and email buttons";

function failure<T>(errors: FieldErrors, code: RefusalCode = "validation_failed"): Checked<T> {
  return { ok: false, code, errors };
}

function inList(list: readonly string[], value: string): boolean {
  return list.includes(value);
}

// ---- Latest Updates --------------------------------------------------------------------------

export interface LatestInput {
  readonly logoFileId: string | null;
  readonly welcome: {
    readonly show: boolean;
    readonly style: string;
    readonly title: string;
    readonly description: string;
    readonly showTag: boolean;
    readonly pictureFileId: string | null;
  };
}

export interface Latest {
  readonly logoFileId: string | null;
  readonly show: boolean;
  readonly style: MobileWelcomeStyle;
  /** Null when empty or equal to the default, so the app's wording can change. */
  readonly title: string | null;
  readonly description: string | null;
  readonly showTag: boolean;
  readonly pictureFileId: string | null;
}

function storedWelcomeText(value: string, fallback: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" || trimmed === fallback ? null : trimmed;
}

/** The logo and welcome banner of the Latest Updates tab. Posts are saved one at a time. */
export function validateLatest(input: LatestInput): Checked<Latest> {
  const errors: FieldErrors = {};
  const w = input.welcome;
  const style = w.style as MobileWelcomeStyle;
  if (!inList(MOBILE_WELCOME_STYLES, w.style)) {
    errors["welcome.style"] = "Choose Text banner or Picture";
  }
  const title = w.title.trim();
  if (title.length > L.welcomeTitle) {
    errors["welcome.title"] = `Use ${L.welcomeTitle} characters or fewer`;
  }
  const description = w.description.trim();
  if (description.length > L.welcomeDescription) {
    errors["welcome.description"] = `Use ${L.welcomeDescription} characters or fewer`;
  }
  if (Object.keys(errors).length > 0) {
    return failure(errors);
  }
  if (style === "picture" && w.pictureFileId === null) {
    return failure(
      { "welcome.picture": "Choose a picture, or switch back to Text banner, before saving." },
      "picture_required",
    );
  }
  return {
    ok: true,
    value: {
      logoFileId: input.logoFileId,
      show: w.show,
      style,
      title: storedWelcomeText(title, DEFAULT_WELCOME.title),
      description: storedWelcomeText(description, DEFAULT_WELCOME.description),
      showTag: w.showTag,
      pictureFileId: w.pictureFileId,
    },
  };
}

// ---- Tiles -----------------------------------------------------------------------------------

function isHttpAddress(value: string): boolean {
  if (value.length > L.link || /\s/.test(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.host !== "";
  } catch {
    return false;
  }
}

function checkItem(item: MobileItem, at: string, errors: FieldErrors): MobileItem {
  const title = item.title.trim();
  if (title === "" || title.length > L.itemTitle) {
    errors[`${at}.title`] =
      title === "" ? "Enter a title" : `Use ${L.itemTitle} characters or fewer`;
  }
  const subtitle = item.subtitle.trim();
  if (subtitle.length > L.itemSubtitle) {
    errors[`${at}.subtitle`] = `Use ${L.itemSubtitle} characters or fewer`;
  }
  if (!inList(MOBILE_TILE_ICONS, item.icon)) {
    errors[`${at}.icon`] = "Choose an icon from the list";
  }
  if (item.description.length > L.itemDescription) {
    errors[`${at}.description`] = `Use ${L.itemDescription} characters or fewer`;
  }
  if (!ID_RE.test(item.id)) {
    errors[`${at}.id`] = "This item has no valid id";
  }
  return {
    id: item.id,
    title,
    icon: item.icon,
    subtitle,
    // Stripped to the notices allow-list, so a script or a link never reaches the app.
    description: sanitiseServiceTimesHtml(item.description),
    formId: item.formId,
  };
}

function checkRow(row: MobileRow, at: string, errors: FieldErrors): MobileRow {
  const title = row.title.trim();
  if (title === "" || title.length > L.rowTitle) {
    errors[`${at}.title`] =
      title === "" ? "Enter a title" : `Use ${L.rowTitle} characters or fewer`;
  }
  const value = row.value.trim();
  if (value.length > L.rowValue) {
    errors[`${at}.value`] = `Use ${L.rowValue} characters or fewer`;
  }
  const subtext = row.subtext.trim();
  if (subtext.length > L.rowSubtext) {
    errors[`${at}.subtext`] = `Use ${L.rowSubtext} characters or fewer`;
  }
  if (!inList(MOBILE_TILE_ICONS, row.icon)) {
    errors[`${at}.icon`] = "Choose an icon from the list";
  }
  if (!ID_RE.test(row.id)) {
    errors[`${at}.id`] = "This row has no valid id";
  }
  return { id: row.id, title, value, subtext, icon: row.icon };
}

function checkTile(tile: MobileTile, at: string, errors: FieldErrors): MobileTile {
  if (!KEY_RE.test(tile.key)) {
    errors[`${at}.key`] = "This screen has no valid key";
  }
  const title = tile.title.trim();
  if (title === "" || title.length > L.tileTitle) {
    errors[`${at}.title`] =
      title === "" ? "Enter a title" : `Use ${L.tileTitle} characters or fewer`;
  }
  const subtitle = tile.subtitle.trim();
  if (subtitle.length > L.tileSubtitle) {
    errors[`${at}.subtitle`] = `Use ${L.tileSubtitle} characters or fewer`;
  }
  if (!inList(MOBILE_TILE_ICONS, tile.icon)) {
    errors[`${at}.icon`] = "Choose an icon from the list";
  }
  if (!inList(MOBILE_TILE_KINDS, tile.kind)) {
    errors[`${at}.kind`] = "Choose a screen type";
  }
  const kind = tile.kind;
  const builtinKey = inList(MOBILE_BUILTIN_KEYS, tile.key);
  if (kind === "builtin" && !builtinKey) {
    errors[`${at}.kind`] = "Only the app's own screens can use this type";
  }
  if (kind !== "builtin" && builtinKey) {
    errors[`${at}.kind`] = "This screen's type cannot change";
  }

  let link: string | null = null;
  if (kind === "link") {
    const address = (tile.link ?? "").trim();
    if (!isHttpAddress(address)) {
      errors[`${at}.link`] = "Enter a web address that starts with http:// or https://";
    }
    link = address;
  } else if (tile.link !== null) {
    errors[`${at}.link`] = "Only a Website link has an address";
  }

  const items: MobileItem[] = [];
  const rows: MobileRow[] = [];
  if (kind === "cards") {
    if (tile.items.length > L.items) {
      errors[`${at}.items`] = `Use ${L.items} items or fewer`;
    }
    const seen = new Set<string>();
    tile.items.slice(0, L.items + 1).forEach((item, index) => {
      if (seen.has(item.id)) {
        errors[`${at}.items.${index}.id`] = "Two items share an id";
      }
      seen.add(item.id);
      items.push(checkItem(item, `${at}.items.${index}`, errors));
    });
  } else if (tile.items.length > 0) {
    errors[`${at}.items`] = "This type has no list items";
  }
  if (kind === "contact") {
    if (tile.rows.length > L.rows) {
      errors[`${at}.rows`] = `Use ${L.rows} rows or fewer`;
    }
    const seen = new Set<string>();
    tile.rows.slice(0, L.rows + 1).forEach((row, index) => {
      if (seen.has(row.id)) {
        errors[`${at}.rows.${index}.id`] = "Two rows share an id";
      }
      seen.add(row.id);
      rows.push(checkRow(row, `${at}.rows.${index}`, errors));
    });
  } else if (tile.rows.length > 0) {
    errors[`${at}.rows`] = "This type has no contact rows";
  }
  if (kind !== "contact" && tile.formId !== null) {
    errors[`${at}.formId`] = "Only a Contact + Form screen has a form";
  }

  return {
    key: tile.key,
    title,
    subtitle,
    icon: tile.icon,
    kind,
    enabled: tile.enabled,
    link,
    items,
    rows,
    formId: kind === "contact" ? tile.formId : null,
  };
}

/** One tile on its own: what a save and a public read both ask of every tile. */
export function validateTile(tile: MobileTile): Checked<MobileTile> {
  const errors: FieldErrors = {};
  const value = checkTile(tile, "tile", errors);
  return Object.keys(errors).length > 0 ? failure(errors) : { ok: true, value };
}

/** The Screens tab: the whole list of tiles and their content. */
export function validateTiles(tiles: readonly MobileTile[]): Checked<MobileTile[]> {
  const errors: FieldErrors = {};
  if (tiles.length > L.tiles) {
    return failure({ tiles: `Use ${L.tiles} screens or fewer` });
  }
  const keys = new Set<string>();
  const value = tiles.map((tile, index) => {
    if (keys.has(tile.key)) {
      errors[`tiles.${index}.key`] = "Two screens share a key";
    }
    keys.add(tile.key);
    return checkTile(tile, `tiles.${index}`, errors);
  });
  // The app opens its own screen for each of these, so each stays, as an app screen.
  for (const key of MOBILE_BUILTIN_KEYS) {
    const found = value.find((tile) => tile.key === key);
    if (found === undefined) {
      errors.tiles = "The app's own screens cannot be deleted";
    }
  }
  let contactTitle = false;
  value.forEach((tile, index) => {
    if (tile.key === CONTACT_KEY && !/contact/i.test(tile.title) && tile.title !== "") {
      errors[`tiles.${index}.title`] = CONTACT_TITLE_MESSAGE;
      contactTitle = true;
    }
  });
  if (Object.keys(errors).length > 0) {
    // A title that lost its word is its own refusal only when nothing else is wrong.
    const onlyContact = contactTitle && Object.keys(errors).length === 1;
    return failure(errors, onlyContact ? "contact_title_required" : "validation_failed");
  }
  return { ok: true, value };
}

// ---- Navigation ------------------------------------------------------------------------------

/** The Navigation tab: the bottom bar. An empty list is valid, and the app then shows the default bar. */
export function validateNavigation(items: readonly MobileNavItem[]): Checked<MobileNavItem[]> {
  if (items.length > L.navItems) {
    return failure({ navigation: `Use ${L.navItems} items or fewer` });
  }
  const errors: FieldErrors = {};
  const keys = new Set<string>();
  const value = items.map((item, index) => {
    const at = `navigation.${index}`;
    if (!KEY_RE.test(item.key) || keys.has(item.key)) {
      errors[`${at}.key`] = "This item has no valid key";
    }
    keys.add(item.key);
    const label = item.label.trim();
    if (label === "" || label.length > L.navLabel) {
      errors[`${at}.label`] =
        label === "" ? "Enter a label" : `Use ${L.navLabel} characters or fewer`;
    }
    if (!inList(MOBILE_NAV_ICONS, item.icon)) {
      errors[`${at}.icon`] = "Choose an icon from the list";
    }
    if (!inList(MOBILE_NAV_ACTIONS, item.action)) {
      errors[`${at}.action`] = "Choose an action from the list";
    }
    return { key: item.key, label, icon: item.icon, action: item.action, enabled: item.enabled };
  });
  if (Object.keys(errors).length > 0) {
    return failure(errors);
  }
  return { ok: true, value };
}

// ---- Posts -----------------------------------------------------------------------------------

export interface Post {
  readonly title: string;
  readonly text: string;
}

export function validatePost(input: Post): Checked<Post> {
  const errors: FieldErrors = {};
  const title = input.title.trim();
  if (title === "" || title.length > L.postTitle) {
    errors.title = title === "" ? "Enter a title" : `Use ${L.postTitle} characters or fewer`;
  }
  const text = input.text.trim();
  if (text === "" || text.length > L.postText) {
    errors.text = text === "" ? "Enter some text" : `Use ${L.postText} characters or fewer`;
  }
  if (Object.keys(errors).length > 0) {
    return failure(errors);
  }
  return { ok: true, value: { title, text } };
}
