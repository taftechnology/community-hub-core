import { listPushesToEveryone, pushTitle, type SentPush } from "@community-hub/communications";
import { readCommunityFacts } from "@community-hub/community-info";
import { withAppTransaction } from "@community-hub/db";
import {
  dueForPictures,
  listCurrentNoticesIn,
  listPublishedBulletinsIn,
  listPublishedEventsIn,
  readPublicTitlesIn,
  readPublishedServiceTimesIn,
  type PublicBulletin,
  type PublicEvent,
  type PublicNotice,
} from "@community-hub/engagement";

import { canWrite } from "../billing-guard.js";
import { planHolds } from "../community-plan.js";
import type { GateRoute } from "../gate.js";
import { servePublicRead, type MobileHomePublicDeps } from "../mobile-home-public-routes.js";
import { readRefusal } from "./home-routes.js";
import {
  compatRoutes,
  legacyJson,
  serviceUnavailable,
  type CompatDeps,
  type CompatSpec,
} from "./router.js";

// Events, bulletins, notices, Mass Times, articles and notifications in Laravel's shapes (spec
// 2026-12-17-mobile-compat-router, "Mapping the content"). Each read is the website collection's own
// public-columns projection (`toPublic*`), through the shared `servePublicRead`: `mobile.listing`,
// read mode, the read limit. A child's data is not in any of these tables' public columns.

const CACHE = { "cache-control": "public, max-age=60" } as const;
const FALLBACK_ZONE = "Australia/Sydney";
const BULLETIN_LIMIT = 20;
const INBOX_DAYS = 60;
const INBOX_MAX = 30;
// More than are shown, because items that are no longer public are left out.
const INBOX_READ_MAX = 200;
const INBOX_PLAN_KEYS = ["communications.push"];
const INBOX_TYPE = { bulletin: "update", notice: "alert", event: "event" } as const;
const BULLETIN_DESCRIPTION = "This week's readings, announcements, and parish news";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;
const DAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

function parts(date: string): { year: number; month: number; day: number; weekday: number } {
  const [y = "1970", m = "1", d = "1"] = date.split("-");
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  return { year, month, day, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

/** PHP `l, F j, Y`: "Sunday, December 20, 2026". */
export function longDate(date: string): string {
  const p = parts(date);
  return `${DAYS[p.weekday]}, ${MONTHS[p.month - 1]} ${p.day}, ${p.year}`;
}

/** PHP `F j, Y`: "December 20, 2026". */
export function monthDate(date: string): string {
  const p = parts(date);
  return `${MONTHS[p.month - 1]} ${p.day}, ${p.year}`;
}

/** PHP `M j, Y`: "Dec 20, 2026". */
export function shortDate(date: string): string {
  const p = parts(date);
  return `${(MONTHS[p.month - 1] ?? "").slice(0, 3)} ${p.day}, ${p.year}`;
}

/** PHP `h:i A` from "HH:MM": "09:00 AM". */
export function clockTime(time: string): string {
  const [h = "0", m = "00"] = time.split(":");
  const hour = Number(h);
  const twelve = hour % 12 === 0 ? 12 : hour % 12;
  return `${String(twelve).padStart(2, "0")}:${m} ${hour < 12 ? "AM" : "PM"}`;
}

export function mapEvent(event: PublicEvent, today: string) {
  const ongoing = today >= event.startDate && today <= event.endDate;
  return {
    id: event.id,
    title: event.title,
    description: event.description ?? null,
    date: longDate(event.startDate),
    time: event.startTime === undefined ? "All Day" : clockTime(event.startTime),
    location: event.address ?? null,
    badge: ongoing ? "Ongoing" : "Upcoming",
    // Laravel sends a stock placeholder picture when an event has none. Core sends none.
    image: event.banner?.url ?? null,
    require_rsvp: event.requireRsvp,
    // Core has no price on an event: ticketing is the external address.
    is_free: true,
    external_ticketing_url: event.externalTicketingUrl ?? null,
    price: null,
    startDate: event.startDate,
    endDate: event.endDate,
  };
}

export function mapBulletin(bulletin: PublicBulletin, index: number) {
  return {
    id: bulletin.id,
    title: bulletin.title,
    date: monthDate(bulletin.date),
    description: BULLETIN_DESCRIPTION,
    pages: 4,
    badge: index === 0 ? "Current" : null,
    pdf_url: bulletin.kind === "pdf" ? (bulletin.pdfUrl ?? null) : null,
  };
}

function capitalise(value: string): string {
  return value.length === 0 ? value : value.charAt(0).toUpperCase() + value.slice(1);
}

export function mapNotice(notice: PublicNotice) {
  return {
    id: notice.id,
    title: notice.title,
    description: notice.html,
    date: shortDate(notice.date),
    category: capitalise(notice.category),
    priority: notice.priority,
    is_pinned: notice.pinned,
    link: notice.link ?? null,
  };
}

/** Laravel's inbox entry. */
function mapPush(push: SentPush, title: string) {
  return {
    id: push.id,
    title: pushTitle(push.type),
    message: title,
    type: INBOX_TYPE[push.type],
    item_type: push.type,
    item_id: push.itemId,
    sent_at: push.sentAt.toISOString().replace(/\.\d{3}Z$/, "+00:00"),
  };
}

export function contentSpecs(deps: MobileHomePublicDeps): CompatSpec[] {
  const zoneOf = async (
    tx: Parameters<typeof readCommunityFacts>[0],
    scope: Parameters<typeof readCommunityFacts>[1],
  ): Promise<string> => (await readCommunityFacts(tx, scope)).timeZone ?? FALLBACK_ZONE;

  const listEvents = (
    tx: Parameters<typeof listPublishedEventsIn>[0],
    scope: Parameters<typeof listPublishedEventsIn>[1],
    timeZone: string,
  ) =>
    listPublishedEventsIn(tx, scope, {
      now: deps.now(),
      timeZone,
      publicBaseUrl: deps.publicBaseUrl,
    });

  const events: CompatSpec["run"] = async ({ community, address }) => {
    const result = await servePublicRead(deps, {
      communityId: community.id,
      address,
      work: async (tx, scope) => {
        const timeZone = await zoneOf(tx, scope);
        const listed = await listEvents(tx, scope, timeZone);
        const due = await dueForPictures(tx, scope, deps.now(), listed.today);
        return { ...listed, scope, timeZone, due: due.length > 0 };
      },
    });
    if (result.kind !== "ok") {
      return readRefusal(result);
    }
    let listed: { readonly items: PublicEvent[]; readonly today: string } = result.body;
    const { scope, timeZone, due } = result.body;
    if (due && deps.promoteEventPictures !== undefined) {
      // A failure leaves the list as read: without the pictures, and due again for the next read.
      try {
        if (
          (await canWrite(deps, scope)) &&
          (await deps.promoteEventPictures(scope, { timeZone })) > 0
        ) {
          listed = await deps.checkout("app", (sql) =>
            withAppTransaction(sql as Parameters<typeof withAppTransaction>[0], scope, (tx) =>
              listEvents(tx, scope, timeZone),
            ),
          );
        }
      } catch (error) {
        deps.log("events.pictures.promote_failed", {
          errorClass: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    return legacyJson(
      200,
      { success: true, data: listed.items.map((event) => mapEvent(event, listed.today)) },
      CACHE,
    );
  };

  const bulletins: CompatSpec["run"] = async ({ community, address }) => {
    // Fail closed: with no https base address a bulletin's file would be a relative address.
    if (!deps.publicBaseUrl.startsWith("https://")) {
      return serviceUnavailable();
    }
    const result = await servePublicRead(deps, {
      communityId: community.id,
      address,
      work: (tx, scope) =>
        listPublishedBulletinsIn(tx, scope, {
          publicBaseUrl: deps.publicBaseUrl,
          limit: BULLETIN_LIMIT,
        }),
    });
    return result.kind === "ok"
      ? legacyJson(200, { success: true, data: result.body.map(mapBulletin) }, CACHE)
      : readRefusal(result);
  };

  const notices: CompatSpec["run"] = async ({ community, address }) => {
    const result = await servePublicRead(deps, {
      communityId: community.id,
      address,
      work: async (tx, scope) =>
        listCurrentNoticesIn(tx, scope, { now: deps.now(), timeZone: await zoneOf(tx, scope) }),
    });
    return result.kind === "ok"
      ? legacyJson(200, { success: true, data: result.body.map(mapNotice) }, CACHE)
      : readRefusal(result);
  };

  const massTimings: CompatSpec["run"] = async ({ community, address }) => {
    const result = await servePublicRead(deps, {
      communityId: community.id,
      address,
      work: async (tx) => ({ html: await readPublishedServiceTimesIn(tx) }),
    });
    return result.kind === "ok"
      ? legacyJson(200, { success: true, data: result.body.html }, CACHE)
      : readRefusal(result);
  };

  const notifications: CompatSpec["run"] = async ({ community, address }) => {
    const result = await servePublicRead(deps, {
      communityId: community.id,
      address,
      work: async (tx, scope) => {
        const now = deps.now();
        const pushes = await listPushesToEveryone(tx, scope, {
          since: new Date(now.getTime() - INBOX_DAYS * 86_400_000),
          limit: INBOX_READ_MAX,
        });
        const timeZone = await zoneOf(tx, scope);
        // Only what the public lists show now.
        const titles = new Map<string, string>();
        for (const type of ["bulletin", "notice", "event"] as const) {
          const ids = pushes.filter((push) => push.type === type).map((push) => push.itemId);
          for (const [id, title] of await readPublicTitlesIn(tx, scope, {
            type,
            ids,
            now,
            timeZone,
          })) {
            titles.set(id, title);
          }
        }
        const items = pushes.flatMap((push) => {
          const title = titles.get(push.itemId);
          return title === undefined ? [] : [mapPush(push, title)];
        });
        return { scope, items: items.slice(0, INBOX_MAX) };
      },
    });
    if (result.kind !== "ok") {
      return readRefusal(result);
    }
    const planned = await planHolds(deps, result.body.scope, INBOX_PLAN_KEYS);
    return legacyJson(200, { success: true, data: planned ? result.body.items : [] }, CACHE);
  };

  /** Articles have no source in core yet: the app shows its empty state. */
  const empty: CompatSpec["run"] = async ({ community, address }) => {
    const result = await servePublicRead(deps, {
      communityId: community.id,
      address,
      work: async () => ({}),
    });
    return result.kind === "ok"
      ? legacyJson(200, { success: true, data: [] }, CACHE)
      : readRefusal(result);
  };

  return [
    { method: "GET", path: "/mobile-app/events", run: events },
    { method: "GET", path: "/mobile-app/bulletins", run: bulletins },
    { method: "GET", path: "/mobile-app/notices", run: notices },
    { method: "GET", path: "/mobile-app/mass-timings", run: massTimings },
    { method: "GET", path: "/mobile-app/articles", run: empty },
    { method: "GET", path: "/mobile-app/notifications", run: notifications },
  ];
}

export function compatContentRoutes(deps: CompatDeps, home: MobileHomePublicDeps): GateRoute[] {
  return compatRoutes(deps, contentSpecs(home));
}
