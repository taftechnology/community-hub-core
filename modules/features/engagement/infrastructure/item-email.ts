// Reads one item as its email shows it (spec docs/specs/2026-12-23-announcement-email.md, "The
// email"). Whether it is live comes from the item's own times, never from whether a timer ran.
// The sender calls this inside the transaction that marks each person, so nothing here locks an
// item (that could deadlock with a save) or calls S3 or KMS.
import type { AppTransaction } from "@community-hub/db";

import { announcementBody, htmlToText } from "../domain/announcement-text.js";
import { eventOver, noticeLiveAt, usableZone } from "../domain/announcement-times.js";
import { todayInZone } from "../domain/bulletins.js";
import { toPublicEvents, type EventSourceRow } from "../domain/events-projection.js";
import { noticeStatus, type NoticeApproval } from "../domain/notices.js";
import type { AnnouncedItemType } from "./item-announcer.js";

export interface ItemEmailScope {
  readonly orgId: string;
  readonly communityId: string;
}

export interface ReadItemForEmailInput {
  readonly type: AnnouncedItemType;
  readonly id: string;
  /** The community's website, or null when it has none. */
  readonly website: string | null;
  readonly now: Date;
  /** The community's saved zone; anything unusable counts as Sydney. */
  readonly timeZone: string | null;
  /** The base address of the public files, for a PDF bulletin's link. */
  readonly publicBaseUrl: string;
}

export type ItemForEmail =
  | { readonly state: "live"; readonly title: string; readonly text: string }
  | { readonly state: "later"; readonly at: Date }
  | { readonly state: "gone" };

const GONE: ItemForEmail = { state: "gone" };

function live(title: string, body: Parameters<typeof announcementBody>[0]): ItemForEmail {
  return { state: "live", title, text: announcementBody(body) };
}

async function readBulletin(
  tx: AppTransaction,
  scope: ItemEmailScope,
  input: ReadItemForEmailInput,
): Promise<ItemForEmail> {
  const rows = await tx<
    {
      title: string;
      kind: "pdf" | "text";
      body_html: string | null;
      status: string;
      publish_at: Date | null;
      public_object_key: string | null;
    }[]
  >`
    select title, kind, body_html, status, publish_at, public_object_key
    from app.bulletins
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${input.id}::uuid
  `;
  const row = rows[0];
  if (row === undefined || (row.status !== "published" && row.status !== "scheduled")) {
    return GONE;
  }
  if (row.status === "scheduled") {
    if (row.publish_at === null) {
      return GONE;
    }
    if (row.publish_at.getTime() > input.now.getTime()) {
      return { state: "later", at: row.publish_at };
    }
    // Due, and not published yet: a PDF has no public copy to link to before it is.
    if (row.kind === "pdf") {
      return { state: "later", at: new Date(input.now.getTime() + 60_000) };
    }
  }
  const base = input.publicBaseUrl.replace(/\/+$/, "");
  return live(row.title, {
    title: row.title,
    details: [],
    text: htmlToText(row.body_html ?? ""),
    links:
      row.kind === "pdf" && row.public_object_key !== null && base !== ""
        ? [`Read the PDF: ${base}/${row.public_object_key}`]
        : [],
    website: input.website,
  });
}

async function readNotice(
  tx: AppTransaction,
  scope: ItemEmailScope,
  input: ReadItemForEmailInput,
): Promise<ItemForEmail> {
  const rows = await tx<
    {
      title: string;
      body_html: string;
      link: string | null;
      approval_status: NoticeApproval;
      is_active: boolean;
      publish_date: string;
      expiry_date: string | null;
    }[]
  >`
    select title, body_html, link, approval_status, is_active,
           publish_date::text as publish_date, expiry_date::text as expiry_date
    from app.notices
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${input.id}::uuid
  `;
  const row = rows[0];
  if (row === undefined) {
    return GONE;
  }
  const zone = usableZone(input.timeZone);
  const status = noticeStatus(
    {
      approval: row.approval_status,
      isActive: row.is_active,
      publishDate: row.publish_date,
      expiryDate: row.expiry_date,
    },
    todayInZone(input.now, zone),
  );
  if (status !== "live" && status !== "scheduled") {
    return GONE;
  }
  const at = noticeLiveAt(row.publish_date, zone);
  if (at.getTime() > input.now.getTime()) {
    return { state: "later", at };
  }
  return live(row.title, {
    title: row.title,
    details: [],
    text: htmlToText(row.body_html),
    links: row.link === null ? [] : [`More information: ${row.link}`],
    website: input.website,
  });
}

function dayText(date: string): string {
  return new Intl.DateTimeFormat("en-AU", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00.000Z`));
}

function clockText(time: string): string {
  const hour = Number(time.slice(0, 2));
  return `${hour % 12 === 0 ? 12 : hour % 12}:${time.slice(3, 5)} ${hour < 12 ? "am" : "pm"}`;
}

function eventWhen(row: EventSourceRow): string {
  const moment = (date: string, time: string | null): string =>
    time === null ? dayText(date) : `${dayText(date)}, ${clockText(time)}`;
  if (row.start_date === null) {
    return "";
  }
  const start = moment(row.start_date, row.start_time);
  if (row.end_date === null || row.end_date === row.start_date) {
    return row.end_time === null || row.start_time === null
      ? start
      : `${start} to ${clockText(row.end_time)}`;
  }
  return `${start} to ${moment(row.end_date, row.end_time)}`;
}

function eventPlace(row: EventSourceRow): string[] {
  const lines: string[] = [];
  if (row.location_type !== "online") {
    const locality = [row.city, row.state, row.postcode].filter(Boolean).join(" ");
    const address = [row.address, locality].filter(Boolean).join(", ");
    if (address !== "") {
      lines.push(address);
    }
  }
  if (row.location_type !== "physical") {
    lines.push(row.online_platform === null ? "Online" : `Online: ${row.online_platform}`);
  }
  return lines;
}

async function readEvent(
  tx: AppTransaction,
  scope: ItemEmailScope,
  input: ReadItemForEmailInput,
): Promise<ItemForEmail> {
  const rows = await tx<EventSourceRow[]>`
    select id, title, description, categories, tags,
           start_date::text as start_date, to_char(start_time, 'HH24:MI') as start_time,
           end_date::text as end_date, to_char(end_time, 'HH24:MI') as end_time,
           location_type, address, city, state, postcode, online_platform, meeting_link,
           capacity, require_rsvp, external_ticketing_url, video_url, status, publish_at
    from app.events
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${input.id}::uuid
  `;
  const row = rows[0];
  if (row === undefined || row.status !== "published" || row.publish_at === null) {
    return GONE;
  }
  const zone = usableZone(input.timeZone);
  if (
    eventOver(
      { startDate: row.start_date, endDate: row.end_date, endTime: row.end_time },
      input.now,
      zone,
    )
  ) {
    return GONE;
  }
  if (row.publish_at.getTime() > input.now.getTime()) {
    return { state: "later", at: row.publish_at };
  }
  // The meeting link and the ticket link exactly as the public event shows them.
  const shown = toPublicEvents([row], input.now, todayInZone(input.now, zone))[0];
  const links: string[] = [];
  if (shown?.externalTicketingUrl !== undefined) {
    links.push(`Tickets: ${shown.externalTicketingUrl}`);
  }
  if (shown?.meetingLink !== undefined) {
    links.push(`Join online: ${shown.meetingLink}`);
  }
  return live(row.title, {
    title: row.title,
    details: [eventWhen(row), ...eventPlace(row)].filter((line) => line !== ""),
    text: row.description ?? "",
    links,
    website: input.website,
  });
}

export function readItemForEmail(
  tx: AppTransaction,
  scope: ItemEmailScope,
  input: ReadItemForEmailInput,
): Promise<ItemForEmail> {
  switch (input.type) {
    case "bulletin":
      return readBulletin(tx, scope, input);
    case "notice":
      return readNotice(tx, scope, input);
    case "event":
      return readEvent(tx, scope, input);
  }
}

/**
 * Contacts whose RSVP to this event is attending, maybe or pending; with `personId`, about that
 * person alone. None for a deleted event: its RSVPs go with it.
 */
export async function eventRsvpPersonIds(
  tx: AppTransaction,
  scope: ItemEmailScope,
  input: { readonly eventId: string; readonly personId?: string },
): Promise<string[]> {
  const rows = await tx<{ person_id: string }[]>`
    select person_id::text as person_id
    from app.event_rsvps
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and event_id = ${input.eventId}::uuid
      and status in ('attending', 'maybe', 'pending')
      ${input.personId === undefined ? tx`` : tx`and person_id = ${input.personId}::uuid`}
  `;
  return rows.map((row) => row.person_id);
}

/** Whether the event is still there: false once it is deleted. It locks nothing. */
export async function eventExists(
  tx: AppTransaction,
  scope: ItemEmailScope,
  input: { readonly eventId: string },
): Promise<boolean> {
  const rows = await tx`
    select 1
    from app.events
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${input.eventId}::uuid
  `;
  return rows.length > 0;
}

/** Whether this community has the item, whatever its state. */
export async function itemExists(
  tx: AppTransaction,
  scope: ItemEmailScope,
  input: { readonly type: AnnouncedItemType; readonly id: string },
): Promise<boolean> {
  const table = { bulletin: "app.bulletins", notice: "app.notices", event: "app.events" }[
    input.type
  ];
  const rows = await tx`
    select 1 from ${tx(table)}
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${input.id}::uuid
  `;
  return rows.length > 0;
}
