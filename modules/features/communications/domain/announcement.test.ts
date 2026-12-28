import { newId } from "@community-hub/db";
import { describe, expect, it } from "vitest";

import { parseAnnouncementAudience, parseMessageAudience } from "./announcement.js";

const refused = expect.objectContaining({ code: "invalid_input" });
const ids = (n: number) => Array.from({ length: n }, () => newId());

describe("an announcement's audience", () => {
  it("is one of the four choices, with up to 500 contacts or 100 groups", () => {
    for (const audience of ["everyone", "all_groups"]) {
      expect(parseAnnouncementAudience({ audience, ids: [] })).toEqual({ audience, ids: [] });
    }
    expect(parseAnnouncementAudience({ audience: "contacts", ids: ids(500) }).ids).toHaveLength(
      500,
    );
    expect(parseAnnouncementAudience({ audience: "groups", ids: ids(100) }).ids).toHaveLength(100);
  });

  it("names each id once, lower case and in order", () => {
    const [a, b] = ids(2).sort() as [string, string];
    expect(parseAnnouncementAudience({ audience: "groups", ids: [b, a.toUpperCase(), a] })).toEqual(
      { audience: "groups", ids: [a, b] },
    );
  });

  it("refuses an empty choice, too many, stray ids and anything else", () => {
    for (const input of [
      { audience: "contacts", ids: [] },
      { audience: "groups", ids: [] },
      { audience: "contacts", ids: ids(501) },
      { audience: "groups", ids: ids(101) },
      { audience: "everyone", ids: ids(1) },
      { audience: "all_groups", ids: ids(1) },
      { audience: "event_rsvps", ids: ids(1) },
      { audience: "members", ids: [] },
      { audience: "nobody", ids: [] },
      { audience: "contacts", ids: ["not-an-id"] },
      { audience: "contacts", ids: undefined },
    ]) {
      expect(() => parseAnnouncementAudience(input)).toThrow(refused);
    }
  });
});

describe("a message's audience", () => {
  it("is everyone, the RSVPs of one event, or the active members", () => {
    const [eventId] = ids(1) as [string];
    expect(parseMessageAudience(undefined)).toEqual({ audience: "everyone", ids: [] });
    expect(parseMessageAudience({ audience: "event_rsvps", ids: [eventId] })).toEqual({
      audience: "event_rsvps",
      ids: [eventId],
    });
    expect(parseMessageAudience({ audience: "members", ids: [] })).toEqual({
      audience: "members",
      ids: [],
    });
    for (const value of [
      null,
      { audience: "members", ids: ids(1) },
      { audience: "event_rsvps", ids: [] },
      { audience: "event_rsvps", ids: ids(2) },
      { audience: "contacts", ids: ids(1) },
    ]) {
      expect(() => parseMessageAudience(value)).toThrow(refused);
    }
  });
});
