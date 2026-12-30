import { bulletinsCollectionItem } from "@community-hub/contracts/bulletins";
import { eventsCollectionItem, type EventsCollectionItem } from "@community-hub/contracts/events";
import { noticesCollectionItem } from "@community-hub/contracts/notices";
import { serviceTimesPublicSchema } from "@community-hub/contracts/service-times";
import type { ContentSourceItem } from "@jellycube/server";

import { SERVICE_TIMES_TITLE } from "./collections.js";
import { SERVICE_TIMES_SLUG, slugFromId } from "./slug.js";
import { bodyOfHtml, htmlOfText, oneLine, summaryOfHtml, summaryOfText } from "./text.js";

/** An item as Jellycube takes it. Only this package names the SDK. */
export type WebsiteItem = ContentSourceItem;

/** Jellycube's limit for a `url` or `image` field. */
const ADDRESS_MAX = 2_048;

/**
 * One item of a public projection as Jellycube takes it. An item that isn't what the contract
 * says is left out, so that one bad item never costs a website the others. The caller logs the
 * id of an item that was left out or shortened, and nothing else about it.
 */
export type MappedItem =
  | { readonly kind: "item"; readonly item: ContentSourceItem; readonly shortened: boolean }
  | { readonly kind: "left_out"; readonly id: string | null };

type FieldValue = string | number | boolean | readonly string[];

/** A value that is empty is left out, so that the template can hide its place. */
function fieldsOf(values: Readonly<Record<string, FieldValue | undefined>>) {
  const fields: Record<string, FieldValue> = {};
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== "" && !(Array.isArray(value) && value.length === 0)) {
      fields[name] = value;
    }
  }
  return fields;
}

function leftOut(input: unknown): MappedItem {
  const id = typeof input === "object" && input !== null && "id" in input ? input.id : null;
  return { kind: "left_out", id: typeof id === "string" ? id : null };
}

function tooLong(...addresses: readonly (string | undefined)[]): boolean {
  return addresses.some((address) => address !== undefined && address.length > ADDRESS_MAX);
}

function line(value: string | undefined): string {
  return value === undefined ? "" : oneLine(value);
}

function lines(values: readonly string[]): string[] {
  return values.map(oneLine).filter((value) => value !== "");
}

/** `19:00` as `7:00 pm`. */
function clock(time: string): string {
  const hour = Number(time.slice(0, 2));
  return `${hour % 12 === 0 ? 12 : hour % 12}:${time.slice(3)} ${hour < 12 ? "am" : "pm"}`;
}

function timeOf(event: EventsCollectionItem): string {
  if (event.startTime === undefined) {
    return "All day";
  }
  const start = clock(event.startTime);
  return event.endTime === undefined ? start : `${start} to ${clock(event.endTime)}`;
}

function joined(parts: readonly string[], separator: string): string {
  return parts.filter((part) => part !== "").join(separator);
}

/** `12 Church St, Sydney NSW 2000`, `Online (Zoom)`, or both. */
function locationOf(event: EventsCollectionItem): string {
  const town = joined([line(event.city), line(event.state), line(event.postcode)], " ");
  const place = joined([line(event.address), town], ", ");
  if (event.locationType === "physical") {
    return oneLine(place);
  }
  const platform = line(event.onlinePlatform);
  const where = platform === "" ? "" : ` (${platform})`;
  return oneLine(place === "" ? `Online${where}` : `${place} and online${where}`);
}

export function mapEvent(input: unknown): MappedItem {
  const parsed = eventsCollectionItem.safeParse(input);
  if (!parsed.success) {
    return leftOut(input);
  }
  const event = parsed.data;
  const title = oneLine(event.title);
  if (title === "") {
    return leftOut(input);
  }
  const description = event.description ?? "";
  const body = bodyOfHtml(description.trim() === "" ? "" : htmlOfText(description));
  const gallery: Record<string, string | undefined> = {};
  event.gallery?.forEach((picture, index) => {
    gallery[`gallery${index + 1}`] = picture.url;
    gallery[`galleryAlt${index + 1}`] = line(picture.alt);
  });
  return {
    kind: "item",
    shortened: body.shortened,
    item: {
      slug: slugFromId(event.id),
      fields: fieldsOf({
        title,
        eventId: event.id,
        startDate: event.startDate,
        endDate: event.endDate === event.startDate ? undefined : event.endDate,
        startTime: event.startTime,
        endTime: event.endTime,
        time: timeOf(event),
        locationType: event.locationType,
        location: locationOf(event),
        address: line(event.address),
        city: line(event.city),
        state: line(event.state),
        postcode: line(event.postcode),
        onlinePlatform: line(event.onlinePlatform),
        meetingLink: event.meetingLink,
        ticketsUrl: event.externalTicketingUrl,
        videoUrl: event.videoUrl,
        capacity: event.capacity,
        requireRsvp: event.requireRsvp,
        categories: lines(event.categories),
        tags: lines(event.tags),
        summary: summaryOfText(description),
        image: event.banner?.url,
        imageAlt: line(event.banner?.alt),
        ...gallery,
      }),
      body: body.markdown,
    },
  };
}

export function mapNotice(input: unknown): MappedItem {
  const parsed = noticesCollectionItem.safeParse(input);
  if (!parsed.success) {
    return leftOut(input);
  }
  const notice = parsed.data;
  const title = oneLine(notice.title);
  if (title === "" || tooLong(notice.link)) {
    return leftOut(input);
  }
  const body = bodyOfHtml(notice.html);
  return {
    kind: "item",
    shortened: body.shortened,
    item: {
      slug: slugFromId(notice.id),
      fields: fieldsOf({
        title,
        date: notice.date,
        category: notice.category,
        priority: notice.priority,
        pinned: notice.pinned,
        link: notice.link,
        summary: summaryOfHtml(notice.html),
      }),
      body: body.markdown,
    },
  };
}

export function mapBulletin(input: unknown): MappedItem {
  const parsed = bulletinsCollectionItem.safeParse(input);
  if (!parsed.success) {
    return leftOut(input);
  }
  const bulletin = parsed.data;
  const title = oneLine(bulletin.title);
  const pdfUrl = bulletin.kind === "pdf" ? bulletin.pdfUrl : undefined;
  if (title === "" || tooLong(pdfUrl)) {
    return leftOut(input);
  }
  const html = bulletin.kind === "text" ? bulletin.html : "";
  const body = bodyOfHtml(html);
  return {
    kind: "item",
    shortened: body.shortened,
    item: {
      slug: slugFromId(bulletin.id),
      fields: fieldsOf({
        title,
        date: bulletin.date,
        kind: bulletin.kind,
        pdfUrl,
        summary: summaryOfHtml(html),
      }),
      ...(bulletin.kind === "text" ? { body: body.markdown } : {}),
      publishedAt: bulletin.publishedAt,
    },
  };
}

/** The one Mass times item, or null when there is no text: the website then has no item. */
export function mapServiceTimes(input: unknown): MappedItem | null {
  const parsed = serviceTimesPublicSchema.safeParse(input);
  if (!parsed.success) {
    return leftOut(input);
  }
  const body = bodyOfHtml(parsed.data.html);
  if (body.markdown === "") {
    return null;
  }
  return {
    kind: "item",
    shortened: body.shortened,
    item: {
      slug: SERVICE_TIMES_SLUG,
      fields: { title: SERVICE_TIMES_TITLE },
      body: body.markdown,
    },
  };
}
