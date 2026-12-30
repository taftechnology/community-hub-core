import { withAppTransaction } from "@community-hub/db";
import {
  dueForPictures,
  listCurrentNoticesIn,
  listPublishedBulletinsIn,
  listPublishedEventsIn,
  listWebsitePlacesIn,
  readPublishedServiceTimesIn,
  type WebsitePlace,
} from "@community-hub/engagement";
import { findCommunityLifecycle } from "@community-hub/tenancy";
import {
  SERVICE_TIMES_SLUG,
  idFromSlug,
  mapBulletin,
  mapEvent,
  mapNotice,
  mapServiceTimes,
  type MappedItem,
  type WebsiteCollectionKey,
  type WebsiteItem,
} from "@community-hub/website-jellycube";

import type { CommunityScope } from "./billing-guard.js";
import { planHolds } from "./community-plan.js";
import { storedZoneIn } from "./community-zone.js";
import { withDuePictures } from "./due-event-pictures.js";
import type { MobileHomePublicDeps } from "./mobile-home-public-routes.js";

// One community's public content as website items (spec 2026-12-30-public-content-api).
//
// The rule: a fault never empties a website. Jellycube keeps its last copy when core answers an
// error, and removes items when core answers an empty list or "not found". So anything that goes
// wrong here is thrown. Only a plan without the website, or an item that isn't public, is "none".

const PLAN_KEYS = ["website.jellycube", "module.engagement"];
const FALLBACK_ZONE = "Australia/Sydney";
/** Jellycube reads 20 pages at most, of at most 4 MB each. */
export const WEBSITE_PAGE_ITEMS = 100;
export const WEBSITE_PAGE_BYTES = 3_000_000;

export type WebsiteContentDeps = Pick<
  MobileHomePublicDeps,
  "checkout" | "now" | "log" | "publicBaseUrl" | "promoteEventPictures"
>;

export interface WebsiteContentPage {
  readonly items: readonly WebsiteItem[];
  /** Where the next page starts, or null on the last one. */
  readonly next: string | null;
}

export interface WebsiteContent {
  list(
    key: WebsiteCollectionKey,
    input: { readonly communityId: string; readonly cursor: string | null },
  ): Promise<WebsiteContentPage>;
  get(
    key: WebsiteCollectionKey,
    input: { readonly communityId: string; readonly slug: string },
  ): Promise<WebsiteItem | null>;
}

/** Why a read can't be answered. The code names no community and no content. */
export class WebsiteContentError extends Error {
  constructor(
    readonly code: "unknown_community" | "community_suspended" | "no_file_address" | "bad_cursor",
  ) {
    super(code);
    this.name = "WebsiteContentError";
  }
}

type AppSql = Parameters<typeof withAppTransaction>[0];
type Tx = Parameters<typeof listWebsitePlacesIn>[0];
type ItemType = Parameters<typeof listWebsitePlacesIn>[2]["type"];

const NONE: WebsiteContentPage = { items: [], next: null };

const TYPES = {
  "engagement.events": { type: "event", map: mapEvent },
  "engagement.notices": { type: "notice", map: mapNotice },
  "engagement.bulletins": { type: "bulletin", map: mapBulletin },
} as const satisfies Partial<
  Record<WebsiteCollectionKey, { type: ItemType; map: (input: unknown) => MappedItem }>
>;

const CURSOR =
  /^(\d{4}-\d{2}-\d{2})_(?:(\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)_)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

function writeCursor(place: WebsitePlace): string {
  return [place.date, place.time, place.id].filter((part) => part !== undefined).join("_");
}

/** A cursor that isn't ours is a fault, not an empty page. */
function readCursor(cursor: string): WebsitePlace {
  const [, date, time, id] = CURSOR.exec(cursor) ?? [];
  if (date === undefined || id === undefined) {
    throw new WebsiteContentError("bad_cursor");
  }
  return { date, id, ...(time === undefined ? {} : { time }) };
}

export function createWebsiteContent(deps: WebsiteContentDeps): WebsiteContent {
  /** The community to read, or null when its plan has no website. */
  async function scopeOf(communityId: string): Promise<CommunityScope | null> {
    const community = await deps.checkout("platform", (sql) =>
      findCommunityLifecycle(sql as Parameters<typeof findCommunityLifecycle>[0], communityId),
    );
    if (community === null) {
      throw new WebsiteContentError("unknown_community");
    }
    if (community.suspended) {
      throw new WebsiteContentError("community_suspended");
    }
    const scope = { orgId: community.organisationId, communityId };
    return (await planHolds(deps, scope, PLAN_KEYS)) ? scope : null;
  }

  function inCommunity<T>(scope: CommunityScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    return deps.checkout("app", (sql) => withAppTransaction(sql as AppSql, scope, work));
  }

  /** The chosen items, judged and built by the app's own lists, in core's order. */
  async function readItems(
    tx: Tx,
    scope: CommunityScope,
    type: ItemType,
    ids: readonly string[],
    timeZone: string,
  ): Promise<{ items: readonly { readonly id: string }[]; due: boolean }> {
    const now = deps.now();
    switch (type) {
      case "event": {
        const listed = await listPublishedEventsIn(tx, scope, {
          now,
          timeZone,
          ids,
          publicBaseUrl: deps.publicBaseUrl,
        });
        const due = await dueForPictures(tx, scope, now, listed.today);
        return { items: listed.items, due: due.length > 0 };
      }
      case "notice":
        return {
          items: await listCurrentNoticesIn(tx, scope, { now, timeZone, ids }),
          due: false,
        };
      case "bulletin":
        // Fail closed: with no https base address a bulletin's file would be a relative address.
        if (!deps.publicBaseUrl.startsWith("https://")) {
          throw new WebsiteContentError("no_file_address");
        }
        return {
          items: await listPublishedBulletinsIn(tx, scope, {
            publicBaseUrl: deps.publicBaseUrl,
            limit: ids.length,
            ids,
          }),
          due: false,
        };
    }
  }

  async function readChosen(
    scope: CommunityScope,
    type: ItemType,
    choice: { readonly limit: number; readonly after?: WebsitePlace; readonly id?: string },
  ) {
    const read = () =>
      inCommunity(scope, async (tx) => {
        const timeZone = (await storedZoneIn(tx, scope)) ?? FALLBACK_ZONE;
        const places = await listWebsitePlacesIn(tx, scope, {
          type,
          now: deps.now(),
          timeZone,
          ...choice,
        });
        const ids = places.map((place) => place.id);
        const { items, due } =
          ids.length === 0
            ? { items: [], due: false }
            : await readItems(tx, scope, type, ids, timeZone);
        return { places, items, due, timeZone };
      });
    const first = await read();
    return withDuePictures(deps, { scope, timeZone: first.timeZone, due: first.due }, first, read);
  }

  /** The item, or null when it is left out. Logs name an item by its id only. */
  function accept(key: WebsiteCollectionKey, mapped: MappedItem): WebsiteItem | null {
    if (mapped.kind === "left_out") {
      deps.log("website.item.left_out", { collection: key, itemId: mapped.id });
      return null;
    }
    if (mapped.shortened) {
      deps.log("website.item.shortened", {
        collection: key,
        itemId: idFromSlug(mapped.item.slug) ?? mapped.item.slug,
      });
    }
    return mapped.item;
  }

  async function serviceTimes(scope: CommunityScope): Promise<WebsiteItem | null> {
    const html = await inCommunity(scope, (tx) => readPublishedServiceTimesIn(tx));
    const mapped = mapServiceTimes({ html });
    return mapped === null ? null : accept("engagement.service_times", mapped);
  }

  return {
    async list(key, { communityId, cursor }) {
      const scope = await scopeOf(communityId);
      if (scope === null) {
        return NONE;
      }
      if (key === "engagement.service_times") {
        const item = await serviceTimes(scope);
        return item === null ? NONE : { items: [item], next: null };
      }
      const { type, map } = TYPES[key];
      // One more than a page holds, to know whether another page follows.
      const { places, items } = await readChosen(scope, type, {
        limit: WEBSITE_PAGE_ITEMS + 1,
        ...(cursor === null ? {} : { after: readCursor(cursor) }),
      });
      const listed = new Map(items.map((item) => [item.id, item]));
      const taken = new Map<string, WebsiteItem>();
      let last: WebsitePlace | null = null;
      let bytes = 0;
      let complete = true;
      for (const [index, place] of places.entries()) {
        const source = index < WEBSITE_PAGE_ITEMS ? listed.get(place.id) : undefined;
        const item = source === undefined ? null : accept(key, map(source));
        const size = item === null ? 0 : Buffer.byteLength(JSON.stringify(item));
        if (index === WEBSITE_PAGE_ITEMS || (last !== null && bytes + size > WEBSITE_PAGE_BYTES)) {
          complete = false;
          break;
        }
        if (item !== null) {
          taken.set(place.id, item);
        }
        bytes += size;
        last = place;
      }
      return {
        items: items.flatMap((item) => taken.get(item.id) ?? []),
        next: complete || last === null ? null : writeCursor(last),
      };
    },

    async get(key, { communityId, slug }) {
      const scope = await scopeOf(communityId);
      if (scope === null) {
        return null;
      }
      if (key === "engagement.service_times") {
        return slug === SERVICE_TIMES_SLUG ? serviceTimes(scope) : null;
      }
      const id = idFromSlug(slug);
      if (id === null) {
        return null;
      }
      const { type, map } = TYPES[key];
      const { items } = await readChosen(scope, type, { limit: 1, id });
      const item = items[0];
      return item === undefined ? null : accept(key, map(item));
    },
  };
}
