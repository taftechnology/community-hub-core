import type { AppTransaction } from "@community-hub/db";

import {
  toPublicBulletins,
  type BulletinSourceRow,
  type PublicBulletin,
} from "../domain/bulletins-projection.js";
import { todayInZone } from "../domain/bulletins.js";
import {
  toPublicEvents,
  type EventPictureSourceRow,
  type EventSourceRow,
  type PublicEvent,
} from "../domain/events-projection.js";
import {
  toPublicNotices,
  type NoticeSourceRow,
  type PublicNotice,
} from "../domain/notices-projection.js";
import { getPublishedServiceTimes } from "./service-times.js";

// The public reads, inside a transaction the caller holds for one community (the Parish Hub app's
// compatibility router, spec 2026-12-17-mobile-compat-router). Each selects only the columns of its
// projection's allow-list (PUBLIC_*_COLUMNS and PUBLIC_*_STRUCTURAL_COLUMNS) and passes the rows
// through the existing `toPublic*` projection, so a column that is not public cannot leave by way of
// the app. They write nothing: a scheduled bulletin that has come due is promoted by the website's
// own read, never here.

export interface PublicReadScope {
  readonly orgId: string;
  readonly communityId: string;
}

/** Upcoming and ongoing published events, soonest first, as the website collection lists them. */
export async function listPublishedEventsIn(
  tx: AppTransaction,
  scope: PublicReadScope,
  context: {
    readonly now: Date;
    readonly timeZone: string;
    readonly ids?: readonly string[];
    /** Given, the items carry their pictures' addresses. */
    readonly publicBaseUrl?: string;
  },
): Promise<{ readonly items: PublicEvent[]; readonly today: string }> {
  // Only these items when given, so a single item is judged by the list's own rule.
  const only = context.ids === undefined ? null : [...context.ids];
  const today = todayInZone(context.now, context.timeZone);
  const rows = await tx<EventSourceRow[]>`
    select id, title, description, categories, tags,
           start_date::text as start_date,
           to_char(start_time, 'HH24:MI') as start_time,
           end_date::text as end_date,
           to_char(end_time, 'HH24:MI') as end_time,
           location_type, address, city, state, postcode,
           online_platform, meeting_link, capacity, require_rsvp,
           external_ticketing_url, video_url, status, publish_at
    from app.events
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and status = 'published'
      and publish_at is not null
      and publish_at <= ${context.now}::timestamptz
      and start_date is not null
      and end_date is not null
      and end_date >= ${today}::date
      and (${only}::uuid[] is null or id = any(${only}::uuid[]))
    order by start_date asc, start_time asc nulls last, id asc
  `;
  if (context.publicBaseUrl === undefined || rows.length === 0) {
    return { items: toPublicEvents(rows, context.now, today), today };
  }
  const pictures = await tx<EventPictureSourceRow[]>`
    select event_id, role, position, alt, public_object_key
    from app.event_pictures
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and event_id = any(${rows.map((row) => row.id)}::uuid[])
      and public_object_key is not null
  `;
  const media = { publicBaseUrl: context.publicBaseUrl, pictures };
  return { items: toPublicEvents(rows, context.now, today, media), today };
}

/** The latest published bulletins, newest first, at most `limit`. */
export async function listPublishedBulletinsIn(
  tx: AppTransaction,
  scope: PublicReadScope,
  context: {
    readonly publicBaseUrl: string;
    readonly limit: number;
    readonly ids?: readonly string[];
  },
): Promise<PublicBulletin[]> {
  // Only these items when given, so a single item is judged by the list's own rule.
  const only = context.ids === undefined ? null : [...context.ids];
  const rows = await tx<BulletinSourceRow[]>`
    select id, title, kind, body_html, status, publish_date::text as publish_date,
           published_at, public_object_key
    from app.bulletins
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and status = 'published'
      and (${only}::uuid[] is null or id = any(${only}::uuid[]))
    order by publish_date desc, published_at desc
    limit ${context.limit}
  `;
  return toPublicBulletins(rows, context.publicBaseUrl);
}

/** Current notices, pinned first, then newest. */
export async function listCurrentNoticesIn(
  tx: AppTransaction,
  scope: PublicReadScope,
  context: { readonly now: Date; readonly timeZone: string; readonly ids?: readonly string[] },
): Promise<PublicNotice[]> {
  // Only these items when given, so a single item is judged by the list's own rule.
  const only = context.ids === undefined ? null : [...context.ids];
  const today = todayInZone(context.now, context.timeZone);
  const rows = await tx<NoticeSourceRow[]>`
    select id, title, body_html, link, category, priority,
           publish_date::text as publish_date, expiry_date::text as expiry_date,
           is_active, approval_status, pinned_at
    from app.notices
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and approval_status = 'approved'
      and is_active
      and publish_date <= ${today}::date
      and (expiry_date is null or expiry_date >= ${today}::date)
      and (${only}::uuid[] is null or id = any(${only}::uuid[]))
    order by pinned_at desc nulls last, publish_date desc, id
  `;
  return toPublicNotices(rows, today);
}

/**
 * The titles, by id, of those of these items that the public lists show now. One missing is not
 * public: unpublished, deleted, expired, over, or a PDF bulletin with no public copy.
 */
export async function readPublicTitlesIn(
  tx: AppTransaction,
  scope: PublicReadScope,
  input: {
    readonly type: "bulletin" | "notice" | "event";
    readonly ids: readonly string[];
    readonly now: Date;
    readonly timeZone: string;
  },
): Promise<Map<string, string>> {
  const { now, timeZone, ids } = input;
  if (ids.length === 0) {
    return new Map();
  }
  let items: readonly { readonly id: string; readonly title: string }[];
  switch (input.type) {
    case "bulletin":
      // The base address only builds links, which are not read here.
      items = await listPublishedBulletinsIn(tx, scope, {
        publicBaseUrl: "",
        limit: ids.length,
        ids,
      });
      break;
    case "notice":
      items = await listCurrentNoticesIn(tx, scope, { now, timeZone, ids });
      break;
    case "event":
      items = (await listPublishedEventsIn(tx, scope, { now, timeZone, ids })).items;
      break;
  }
  return new Map(items.map((item) => [item.id, item.title]));
}

/** The stored, sanitised service times HTML; empty when none is saved. */
export async function readPublishedServiceTimesIn(tx: AppTransaction): Promise<string> {
  return (await getPublishedServiceTimes(tx)).html;
}

// ---- The website's pages (spec 2026-12-30-public-content-api) ---------------------------------
//
// A website reads a list page by page. A page starts after the last item's own place in the order,
// never at a number, so nothing is skipped when content changes in between. A place is made of
// public values that a save doesn't usually change: not the pin, whose time isn't public either.
// These reads only choose the items. The lists above then judge and build them.

/** A website shows the newest 500 bulletins at most, and an older one is not found. */
export const WEBSITE_BULLETINS_MAX = 500;

export interface WebsitePlace {
  /** YYYY-MM-DD: an event's start, or the publish date. */
  readonly date: string;
  /** Events only. An event with no start time comes last on its day, as `24:00:00`. */
  readonly time?: string;
  readonly id: string;
}

/** The places after `after`, or the first ones. With `id`, that item's own place if it is listed. */
export async function listWebsitePlacesIn(
  tx: AppTransaction,
  scope: PublicReadScope,
  input: {
    readonly type: "event" | "notice" | "bulletin";
    readonly now: Date;
    readonly timeZone: string;
    readonly limit: number;
    readonly after?: WebsitePlace;
    readonly id?: string;
  },
): Promise<WebsitePlace[]> {
  const today = todayInZone(input.now, input.timeZone);
  const only = input.id ?? null;
  const date = input.after?.date ?? null;
  const time = input.after?.time ?? "24:00:00";
  const id = input.after?.id ?? null;
  switch (input.type) {
    case "event":
      return tx<WebsitePlace[]>`
        select start_date::text as date,
               coalesce(start_time, '24:00'::time)::text as time,
               id
        from app.events
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and status = 'published'
          and publish_at <= ${input.now}::timestamptz
          and start_date is not null
          and end_date >= ${today}::date
          and (${only}::uuid is null or id = ${only}::uuid)
          and (${date}::date is null
               or (start_date, coalesce(start_time, '24:00'::time), id)
                  > (${date}::date, ${time}::time, ${id}::uuid))
        order by start_date, coalesce(start_time, '24:00'::time), id
        limit ${input.limit}
      `;
    case "notice":
      return tx<WebsitePlace[]>`
        select publish_date::text as date, id
        from app.notices
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and approval_status = 'approved'
          and is_active
          and publish_date <= ${today}::date
          and (expiry_date is null or expiry_date >= ${today}::date)
          and (${only}::uuid is null or id = ${only}::uuid)
          and (${date}::date is null
               or (publish_date, id) < (${date}::date, ${id}::uuid))
        order by publish_date desc, id desc
        limit ${input.limit}
      `;
    case "bulletin":
      return tx<WebsitePlace[]>`
        with newest as (
          select publish_date, id
          from app.bulletins
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and status = 'published'
            and published_at is not null
            and (kind = 'text' or public_object_key is not null)
          order by publish_date desc, id desc
          limit ${WEBSITE_BULLETINS_MAX}
        )
        select publish_date::text as date, id
        from newest
        where (${only}::uuid is null or id = ${only}::uuid)
          and (${date}::date is null
               or (publish_date, id) < (${date}::date, ${id}::uuid))
        order by newest.publish_date desc, id desc
        limit ${input.limit}
      `;
  }
}
