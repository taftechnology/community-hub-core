import type {
  MobileHomePublicResponse,
  MobileNavItem,
  MobilePublicNavItem,
  MobilePublicTile,
  MobileScreenItem,
  MobileScreenPublicResponse,
  MobileTile,
  MobileWelcomeStyle,
} from "@community-hub/contracts/mobile-home";
import { sanitiseServiceTimesHtml } from "@community-hub/engagement";

import { CONTACT_KEY, DEFAULT_WELCOME, defaultNavigation, defaultTiles } from "./defaults.js";
import { validateNavigation, validateTile } from "./validate.js";

/** What the public read needs from the stored row. Pictures are stored as public object keys. */
export interface HomeRow {
  readonly logoPublicKey: string | null;
  readonly welcomeShow: boolean;
  readonly welcomeStyle: MobileWelcomeStyle;
  readonly welcomeTitle: string | null;
  readonly welcomeDescription: string | null;
  readonly welcomeShowTag: boolean;
  readonly welcomePicturePublicKey: string | null;
  readonly tiles: unknown;
  readonly navigation: unknown;
}

export interface PostRow {
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly picturePublicKey: string | null;
  readonly createdAt: Date;
}

/** The Community Info values the contact screen adds. Each is null when unset. */
export interface AppContact {
  readonly logoPublicKey: string | null;
  readonly physicalAddress: string | null;
  readonly phone: string | null;
  readonly emergencyPhone: string | null;
  readonly generalEmail: string | null;
}

/** A published form of the community, by id. */
export interface PublishedFormRef {
  readonly id: string;
  readonly slug: string;
}

/** What happened to stored data that did not parse. The class only: never a field's text. */
export type ProjectionNote = "tile_dropped" | "navigation_dropped";

function urlOf(base: string, key: string | null): string | null {
  return key === null ? null : `${base.replace(/\/+$/, "")}/${key}`;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const TILE_SHAPE = [
  "key",
  "title",
  "subtitle",
  "icon",
  "kind",
  "enabled",
  "link",
  "items",
  "rows",
  "formId",
];
const NAV_SHAPE = ["key", "label", "icon", "action", "enabled"];

function hasShape(value: unknown, keys: readonly string[]): boolean {
  return isObject(value) && keys.every((key) => key in value);
}

/**
 * Re-parses the stored tiles one at a time, so one bad tile is left out and the rest are served.
 * A tile is checked on its own, the way a save checks it.
 */
function storedTiles(value: unknown, note: (n: ProjectionNote) => void): MobileTile[] {
  const out: MobileTile[] = [];
  for (const candidate of asArray(value)) {
    const checked = hasShape(candidate, TILE_SHAPE) ? validateTile(candidate as MobileTile) : null;
    if (checked !== null && checked.ok) {
      out.push(checked.value);
    } else {
      note("tile_dropped");
    }
  }
  return out;
}

function storedNavigation(value: unknown, note: (n: ProjectionNote) => void): MobileNavItem[] {
  const out: MobileNavItem[] = [];
  for (const candidate of asArray(value)) {
    const checked = hasShape(candidate, NAV_SHAPE)
      ? validateNavigation([candidate as MobileNavItem])
      : null;
    const first = checked !== null && checked.ok ? checked.value[0] : undefined;
    if (first !== undefined) {
      out.push(first);
    } else {
      note("navigation_dropped");
    }
  }
  return out;
}

function publicTile(tile: MobileTile): MobilePublicTile {
  return {
    key: tile.key,
    title: tile.title,
    subtitle: tile.subtitle,
    icon: tile.icon,
    kind: tile.kind as MobilePublicTile["kind"],
    link: tile.kind === "link" ? tile.link : null,
    enabled: tile.enabled,
  };
}

function publicNav(item: MobileNavItem): MobilePublicNavItem {
  return {
    key: item.key,
    label: item.label,
    icon: item.icon,
    action: item.action,
    enabled: item.enabled,
  };
}

/**
 * The public home, from the stored row or from the defaults when the community has not saved yet.
 * Disabled tiles are sent with `enabled: false`. `pictureUrl` is null unless the style is `picture`.
 */
export function projectHome(
  row: HomeRow | null,
  posts: readonly PostRow[],
  context: {
    readonly publicBaseUrl: string;
    readonly fallbackLogoKey: string | null;
    readonly note?: (n: ProjectionNote) => void;
  },
): MobileHomePublicResponse {
  const note = context.note ?? (() => undefined);
  const base = context.publicBaseUrl;
  const logoKey = row?.logoPublicKey ?? context.fallbackLogoKey;
  const style: MobileWelcomeStyle = row?.welcomeStyle ?? "text";
  const tiles = row === null ? defaultTiles() : storedTiles(row.tiles, note);
  let navigation = row === null ? defaultNavigation() : storedNavigation(row.navigation, note);
  if (navigation.length === 0) {
    navigation = defaultNavigation();
  }
  return {
    logoUrl: urlOf(base, logoKey),
    welcome: {
      show: row?.welcomeShow ?? true,
      style,
      title: row?.welcomeTitle?.trim() || DEFAULT_WELCOME.title,
      description: row?.welcomeDescription?.trim() || DEFAULT_WELCOME.description,
      showTag: row?.welcomeShowTag ?? true,
      pictureUrl: style === "picture" ? urlOf(base, row?.welcomePicturePublicKey ?? null) : null,
    },
    tiles: tiles.map(publicTile),
    navigation: navigation.map(publicNav),
    posts: posts.map((post) => ({
      id: post.id,
      title: post.title,
      text: post.text,
      pictureUrl: urlOf(base, post.picturePublicKey),
      createdAt: post.createdAt.toISOString(),
    })),
  };
}

/** The community rows of the contact screen, in Laravel's order and with its titles. */
function communityRows(contact: AppContact): MobileScreenItem[] {
  const rows: MobileScreenItem[] = [];
  const add = (id: string, title: string, value: string | null, icon: string) => {
    const trimmed = (value ?? "").trim();
    if (trimmed !== "") {
      rows.push({
        id,
        title,
        subtitle: null,
        icon,
        descriptionHtml: null,
        value: trimmed,
        subtext: "",
        form: null,
      });
    }
  };
  add("community_address", "Parish address", contact.physicalAddress, "MapPin");
  add("community_phone", "Phone", contact.phone, "Phone");
  add("community_email", "Email", contact.generalEmail, "Mail");
  return rows;
}

/**
 * One custom screen, or null for a key that is not served: an unknown key, a disabled tile, and a
 * tile that is an app screen or a link. A form that is not published is left out (`form` is null).
 */
export function projectScreen(
  tilesValue: unknown,
  key: string,
  published: ReadonlyMap<string, PublishedFormRef>,
  contact: AppContact,
  note: (n: ProjectionNote) => void = () => undefined,
): MobileScreenPublicResponse | null {
  const tile = storedTiles(tilesValue, note).find((candidate) => candidate.key === key);
  if (tile === undefined || !tile.enabled) {
    return null;
  }
  const formOf = (id: string | null) => {
    const found = id === null ? undefined : published.get(id);
    return found === undefined ? null : { id: found.id, slug: found.slug };
  };
  if (tile.kind === "cards") {
    return {
      key,
      kind: "cards",
      title: tile.title,
      items: tile.items.map((item) => ({
        id: item.id,
        title: item.title,
        subtitle: item.subtitle === "" ? null : item.subtitle,
        icon: item.icon,
        // Sanitised again on read: the stored copy was clean when saved, and a read never trusts it.
        descriptionHtml: sanitiseServiceTimesHtml(item.description) || null,
        value: null,
        subtext: null,
        form: formOf(item.formId),
      })),
      form: null,
      emergencyPhone: null,
    };
  }
  if (tile.kind === "contact") {
    const isContact = key === CONTACT_KEY;
    const own: MobileScreenItem[] = tile.rows.map((row) => ({
      id: row.id,
      title: row.title,
      subtitle: null,
      icon: row.icon,
      descriptionHtml: null,
      value: row.value,
      subtext: row.subtext,
      form: null,
    }));
    const emergency = (contact.emergencyPhone ?? "").trim();
    return {
      key,
      kind: "contact",
      title: tile.title,
      items: isContact ? [...communityRows(contact), ...own] : own,
      form: formOf(tile.formId),
      emergencyPhone: isContact && emergency !== "" ? emergency : null,
    };
  }
  return null;
}
