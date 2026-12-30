import type { ContentSourceItem } from "@jellycube/server";
import { describe, expect, it } from "vitest";

import { WEBSITE_COLLECTIONS, type CollectionShape } from "./collections.js";
import { mapBulletin, mapEvent, mapNotice, mapServiceTimes, type MappedItem } from "./items.js";

const ID = "00000000-0000-4000-8000-000000000001";
const FILES = "https://files.example.org/public";

const event = {
  id: ID,
  title: "Parish Picnic",
  description: "Bring a plate.\nGames from 10:30.\n\nAll welcome * rain or shine *",
  categories: ["Community"],
  tags: ["family", "outdoors"],
  startDate: "2027-02-14",
  startTime: "10:00",
  endDate: "2027-02-14",
  endTime: "14:30",
  locationType: "physical",
  address: "12 Church St",
  city: "Sydney",
  state: "NSW",
  postcode: "2000",
  requireRsvp: true,
};

const notice = {
  id: ID,
  title: "Car park closed",
  html: "<p>The <strong>north</strong> gate is shut.</p><ul><li>Use Hill St</li></ul>",
  category: "facility",
  priority: "high",
  date: "2027-01-03",
  pinned: true,
};

const bulletin = {
  id: ID,
  title: "First Sunday",
  date: "2027-01-03",
  publishedAt: "2027-01-02T21:00:00.000Z",
};
const pdf = { ...bulletin, kind: "pdf", pdfUrl: `${FILES}/b/1.pdf` };
const text = { ...bulletin, kind: "text", html: "<h2>Welcome</h2><p>Fish &amp; chips</p>" };

function itemOf(mapped: MappedItem | null): ContentSourceItem {
  if (mapped?.kind !== "item") {
    throw new Error("no item");
  }
  return mapped.item;
}

const CONTROL = /[\u0000-\u001f\u007f]/; // eslint-disable-line no-control-regex

/** The rules Jellycube applies to each value (the SDK's collection documentation). */
function refusals(shape: CollectionShape, item: ContentSourceItem): string[] {
  const found: string[] = [];
  const known = new Map(shape.fields.map((field) => [field.name, field]));
  for (const field of shape.fields) {
    if (field.required === true && item.fields[field.name] === undefined) {
      found.push(`${field.name} is missing`);
    }
  }
  for (const [name, value] of Object.entries(item.fields)) {
    const field = known.get(name);
    const good =
      field !== undefined &&
      value !== "" &&
      (field.type === "text"
        ? typeof value === "string" && value.length <= 2_000 && !CONTROL.test(value)
        : field.type === "date"
          ? typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
          : field.type === "url" || field.type === "image"
            ? typeof value === "string" && value.length <= 2_048 && value.startsWith("https://")
            : field.type === "choice"
              ? typeof value === "string" && (field.options ?? []).includes(value)
              : field.type === "tags"
                ? Array.isArray(value) &&
                  value.length > 0 &&
                  value.length <= 100 &&
                  value.every((tag: string) => tag.length <= 100 && !CONTROL.test(tag))
                : typeof value === field.type);
    if (!good) {
      found.push(`${name} is refused`);
    }
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/.test(item.slug)) {
    found.push("slug is refused");
  }
  if ((item.body ?? "").length > 100_000) {
    found.push("body is refused");
  }
  return found;
}

describe("the collections", () => {
  const reserved = ["slug", "body", "id", "status", "version"];

  it("names four, within Jellycube's limits", () => {
    expect(Object.keys(WEBSITE_COLLECTIONS)).toEqual([
      "engagement.events",
      "engagement.notices",
      "engagement.bulletins",
      "engagement.service_times",
    ]);
    expect(WEBSITE_COLLECTIONS["engagement.events"].fields).toHaveLength(48);
    for (const shape of Object.values(WEBSITE_COLLECTIONS)) {
      const names = shape.fields.map((field) => field.name.toLowerCase());
      expect(new Set(names).size).toBe(names.length);
      expect(names.filter((name) => reserved.includes(name))).toEqual([]);
      expect(names.every((name) => /^[a-z][a-z0-9_]{0,47}$/.test(name))).toBe(true);
    }
  });
});

describe("mapEvent", () => {
  it("sends the fields a website shows, and leaves out what is empty", () => {
    expect(mapEvent(event)).toEqual({
      kind: "item",
      shortened: false,
      item: {
        slug: ID,
        fields: {
          title: "Parish Picnic",
          eventId: ID,
          startDate: "2027-02-14",
          startTime: "10:00",
          endTime: "14:30",
          time: "10:00 am to 2:30 pm",
          locationType: "physical",
          location: "12 Church St, Sydney NSW 2000",
          address: "12 Church St",
          city: "Sydney",
          state: "NSW",
          postcode: "2000",
          requireRsvp: true,
          categories: ["Community"],
          tags: ["family", "outdoors"],
          summary: "Bring a plate. Games from 10:30. All welcome * rain or shine *",
        },
        body: "Bring a plate.\\\nGames from 10:30.\n\nAll welcome \\* rain or shine \\*",
      },
    });
  });

  it.each([
    [{ startTime: "00:00", endTime: "12:00" }, "12:00 am to 12:00 pm"],
    [{ startTime: "19:05", endTime: undefined }, "7:05 pm"],
    [{ startTime: undefined, endTime: undefined }, "All day"],
  ])("words the time %o as %s", (times, expected) => {
    expect(itemOf(mapEvent({ ...event, ...times })).fields.time).toBe(expected);
  });

  it("sends an end date only for another day", () => {
    expect(itemOf(mapEvent(event)).fields).not.toHaveProperty("endDate");
    const long = itemOf(mapEvent({ ...event, endDate: "2027-02-16" }));
    expect(long.fields.endDate).toBe("2027-02-16");
  });

  it("words an online and a mixed place", () => {
    const online = {
      ...event,
      locationType: "online",
      address: undefined,
      city: undefined,
      state: undefined,
      postcode: undefined,
      onlinePlatform: "Zoom",
      meetingLink: "https://example.org/meet",
    };
    expect(itemOf(mapEvent(online)).fields).toMatchObject({
      location: "Online (Zoom)",
      meetingLink: "https://example.org/meet",
    });
    const plain = itemOf(mapEvent({ ...online, onlinePlatform: undefined }));
    expect(plain.fields.location).toBe("Online");
    const both = mapEvent({ ...event, locationType: "hybrid", onlinePlatform: "Zoom" });
    expect(itemOf(both).fields.location).toBe("12 Church St, Sydney NSW 2000 and online (Zoom)");
    const named = mapEvent({ ...event, locationType: "hybrid", address: "Cafe and Online Hub" });
    expect(itemOf(named).fields.location).toBe("Cafe and Online Hub, Sydney NSW 2000 and online");
  });

  it("puts an address of several lines on one line", () => {
    const item = itemOf(mapEvent({ ...event, address: "Parish Hall\r\n12 Church St\t" }));
    expect(item.fields.address).toBe("Parish Hall 12 Church St");
    expect(refusals(WEBSITE_COLLECTIONS["engagement.events"], item)).toEqual([]);
  });

  it("sends the banner and the gallery in order, each with its own description", () => {
    const item = itemOf(
      mapEvent({
        ...event,
        banner: { url: `${FILES}/e/banner.jpg`, alt: "The hall" },
        gallery: [{ url: `${FILES}/e/1.jpg` }, { url: `${FILES}/e/2.jpg`, alt: "The lawn" }],
      }),
    );
    expect(item.fields).toMatchObject({
      image: `${FILES}/e/banner.jpg`,
      imageAlt: "The hall",
      gallery1: `${FILES}/e/1.jpg`,
      gallery2: `${FILES}/e/2.jpg`,
      galleryAlt2: "The lawn",
    });
    expect(item.fields).not.toHaveProperty("galleryAlt1");
    expect(item.fields).not.toHaveProperty("gallery3");
  });

  it("keeps typed HTML and an event with no description as they are", () => {
    const typed = itemOf(mapEvent({ ...event, description: "<b>Hi</b> & bye" }));
    expect(typed.fields.summary).toBe("<b>Hi</b> & bye");
    expect(typed.body).not.toMatch(/(^|[^\\])</);
    const none = itemOf(mapEvent({ ...event, description: undefined }));
    expect(none.body).toBe("");
    expect(none.fields).not.toHaveProperty("summary");
  });

  it("fits Jellycube's limits when every value is as long as core allows", () => {
    const wide = "\u{1f389}".repeat(255);
    const link = `https://example.org/${"a".repeat(2_028)}`;
    const picture = { url: link, alt: "\u{1f389}".repeat(200) };
    const item = itemOf(
      mapEvent({
        ...event,
        title: wide,
        description: "*".repeat(5_000),
        categories: Array.from({ length: 20 }, () => "\u{1f389}".repeat(50)),
        endDate: "2027-02-15",
        locationType: "hybrid",
        address: wide,
        city: wide,
        state: wide,
        postcode: "9".repeat(20),
        onlinePlatform: wide,
        meetingLink: link,
        capacity: 100_000,
        externalTicketingUrl: link,
        videoUrl: link,
        banner: picture,
        gallery: Array.from({ length: 12 }, () => picture),
      }),
    );
    expect(Object.keys(item.fields)).toHaveLength(48);
    expect(refusals(WEBSITE_COLLECTIONS["engagement.events"], item)).toEqual([]);
  });
});

describe("mapNotice", () => {
  it("sends the fields and the formatted text", () => {
    expect(itemOf(mapNotice({ ...notice, link: "https://example.org/map" }))).toEqual({
      slug: ID,
      fields: {
        title: "Car park closed",
        date: "2027-01-03",
        category: "facility",
        priority: "high",
        pinned: true,
        link: "https://example.org/map",
        summary: "The north gate is shut. Use Hill St",
      },
      body: "The **north** gate is shut.\n\n- Use Hill St",
    });
  });

  it("says when a notice is not pinned", () => {
    expect(itemOf(mapNotice({ ...notice, pinned: false })).fields.pinned).toBe(false);
  });

  it("leaves out a notice whose link Jellycube would refuse", () => {
    const link = `https://example.org/${"a".repeat(2_048)}`;
    expect(mapNotice({ ...notice, link })).toEqual({ kind: "left_out", id: ID });
  });
});

describe("mapBulletin", () => {
  it("sends a PDF as a link, without a body", () => {
    expect(itemOf(mapBulletin(pdf))).toEqual({
      slug: ID,
      fields: {
        title: "First Sunday",
        date: "2027-01-03",
        kind: "pdf",
        pdfUrl: `${FILES}/b/1.pdf`,
      },
      publishedAt: "2027-01-02T21:00:00.000Z",
    });
  });

  it("sends a text bulletin with its words", () => {
    expect(itemOf(mapBulletin(text))).toEqual({
      slug: ID,
      fields: {
        title: "First Sunday",
        date: "2027-01-03",
        kind: "text",
        summary: "Welcome Fish & chips",
      },
      body: "## Welcome\n\nFish & chips",
      publishedAt: "2027-01-02T21:00:00.000Z",
    });
  });

  it("shortens a text over the limit at a whole paragraph, and says so", () => {
    const html = "<p>* * * * * * * * * *</p>".repeat(4_000);
    const mapped = mapBulletin({ ...text, html });
    expect(mapped).toMatchObject({ kind: "item", shortened: true });
    const body = itemOf(mapped).body ?? "";
    expect(body.length).toBeGreaterThan(99_000);
    expect(body.length).toBeLessThanOrEqual(100_000);
    const paragraphs = new Set(body.split("\n\n"));
    expect(paragraphs.size).toBe(1);
  });
});

describe("mapServiceTimes", () => {
  it("sends one item at a fixed address", () => {
    expect(itemOf(mapServiceTimes({ html: "<p>Sunday 9:00 am</p>" }))).toEqual({
      slug: "service-times",
      fields: { title: "Mass Times" },
      body: "Sunday 9:00 am",
    });
  });

  it("sends none when the text is empty", () => {
    expect(mapServiceTimes({ html: "" })).toBeNull();
    expect(mapServiceTimes({ html: "<p><br></p>" })).toBeNull();
  });
});

describe("what is not public", () => {
  const cases = [
    ["event", mapEvent, event],
    ["notice", mapNotice, notice],
    ["PDF bulletin", mapBulletin, pdf],
    ["text bulletin", mapBulletin, text],
  ] as const;

  it.each(cases)("never passes on a value outside the contract: %s", (_, map, good) => {
    expect(map(good).kind).toBe("item");
    for (const extra of [
      { guardian_notes: "restricted value" },
      { organiser: "Ava Testchild, 4" },
      { author_user_id: ID },
      { views: 9 },
      { status: "draft" },
    ]) {
      const mapped = map({ ...good, ...extra });
      expect(mapped).toEqual({ kind: "left_out", id: ID });
    }
  });

  it("never passes on a value outside the contract: Mass times", () => {
    expect(mapServiceTimes({ html: "<p>Sunday</p>", updated_by: ID })).toEqual({
      kind: "left_out",
      id: null,
    });
  });

  it.each(cases)("sends only declared fields, each one valid: %s", (name, map, good) => {
    const shape =
      name === "event"
        ? WEBSITE_COLLECTIONS["engagement.events"]
        : name === "notice"
          ? WEBSITE_COLLECTIONS["engagement.notices"]
          : WEBSITE_COLLECTIONS["engagement.bulletins"];
    expect(refusals(shape, itemOf(map(good)))).toEqual([]);
  });

  it("leaves out an item with a broken value, and never throws", () => {
    for (const broken of [
      null,
      undefined,
      7,
      {},
      { id: 7 },
      { ...event, title: " \n " },
      { ...event, startDate: "14/02/2027" },
      { ...event, meetingLink: "javascript:alert(1)" },
    ]) {
      expect(mapEvent(broken).kind).toBe("left_out");
      expect(mapNotice(broken).kind).toBe("left_out");
      expect(mapBulletin(broken).kind).toBe("left_out");
    }
  });
});
