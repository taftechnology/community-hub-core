import { describe, expect, it } from "vitest";

import {
  APP_GUEST_RSVP_FIELD_NAMES,
  APP_GUEST_RSVP_STATUSES,
  EVENT_FULL_MESSAGE,
  PUBLIC_RSVP_FIELD_NAMES,
  appGuestRsvpRequest,
  publicEventRsvpFull,
  publicEventRsvpInvalid,
  publicEventRsvpRequest,
  publicEventRsvpResponse,
} from "./events-public.js";

const good = {
  community: "00000000-0000-4000-8000-0000000000aa",
  event: "00000000-0000-4000-8000-0000000000bb",
  name: "Sentinel Alpha",
  email: "sentinel.alpha@example.org",
  phone: "0491 570 101",
  status: "attending",
  under_18: false,
  turnstile_token: "synthetic-token",
};

function omit(body: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([name]) => name !== key));
}

describe("publicEventRsvpRequest", () => {
  it("accepts a well-formed body, with and without a phone", () => {
    expect(publicEventRsvpRequest.parse(good)).toEqual(good);
    const without = omit(good, "phone");
    expect(publicEventRsvpRequest.safeParse(without).success).toBe(true);
  });

  it("requires under_18 and names it, and never defaults it", () => {
    const without = omit(good, "under_18");
    const result = publicEventRsvpRequest.safeParse(without);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path[0])).toEqual(["under_18"]);
    expect(publicEventRsvpRequest.safeParse({ ...good, under_18: "false" }).success).toBe(false);
  });

  it.each([
    ["community", { community: "nope" }],
    ["event", { event: "nope" }],
    ["name blank", { name: "   " }],
    ["name over 255", { name: "a".repeat(256) }],
    ["name with a control character", { name: "Sentinel\u0000Alpha" }],
    ["email missing the domain", { email: "sentinel@" }],
    [
      "email over 254",
      { email: `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.org` },
    ],
    ["phone with letters", { phone: "0491 570 abc" }],
    ["phone too short", { phone: "12345" }],
    ["status unknown", { status: "yes" }],
    ["token empty", { turnstile_token: "" }],
    ["unknown key", { extra: 1 }],
  ])("refuses %s", (_name, over) => {
    expect(publicEventRsvpRequest.safeParse({ ...good, ...over }).success).toBe(false);
  });

  it("keeps the field names a 400 may use equal to the request's keys", () => {
    expect([...PUBLIC_RSVP_FIELD_NAMES].sort()).toEqual(Object.keys(good).sort());
  });
});

describe("public RSVP responses", () => {
  it("fixes the 200, 400 and 409 shapes", () => {
    expect(publicEventRsvpResponse.safeParse({ ok: true }).success).toBe(true);
    expect(publicEventRsvpResponse.safeParse({ ok: true, repeat: true }).success).toBe(false);
    expect(
      publicEventRsvpInvalid.safeParse({ error: "invalid", fields: ["under_18"] }).success,
    ).toBe(true);
    expect(
      publicEventRsvpInvalid.safeParse({ error: "invalid", fields: ["anything else"] }).success,
    ).toBe(false);
    expect(
      publicEventRsvpFull.safeParse({ error: "event_full", message: EVENT_FULL_MESSAGE }).success,
    ).toBe(true);
  });
});

const guest = {
  name: "Sentinel Alpha",
  email: "sentinel.alpha@example.org",
  phone: "0491 570 101",
  status: "Attending",
  under_18: false,
  turnstile_token: "synthetic-token",
};

describe("appGuestRsvpRequest", () => {
  it("accepts a well-formed body, with and without a phone, in each of the app's four labels", () => {
    expect(appGuestRsvpRequest.parse(guest)).toEqual(guest);
    expect(appGuestRsvpRequest.safeParse(omit(guest, "phone")).success).toBe(true);
    expect(APP_GUEST_RSVP_STATUSES).toEqual(["Attending", "Maybe", "Pending", "Declined"]);
    for (const status of APP_GUEST_RSVP_STATUSES) {
      expect(appGuestRsvpRequest.safeParse({ ...guest, status }).success, status).toBe(true);
    }
  });

  it.each([
    ["Going", "Going"],
    ["Not Going", "Not Going"],
    ["lower case", "attending"],
    ["upper case", "ATTENDING"],
    ["padded", " Attending"],
    ["empty", ""],
    ["a number", 1],
  ])("refuses the status %s", (_label, status) => {
    const result = appGuestRsvpRequest.safeParse({ ...guest, status });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path[0])).toEqual(["status"]);
  });

  it("requires under_18 as a boolean and never defaults it", () => {
    const result = appGuestRsvpRequest.safeParse(omit(guest, "under_18"));
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path[0])).toEqual(["under_18"]);
    for (const under_18 of ["false", 0, null, "yes"]) {
      expect(appGuestRsvpRequest.safeParse({ ...guest, under_18 }).success).toBe(false);
    }
  });

  it("takes no community or event from the body", () => {
    expect(
      appGuestRsvpRequest.safeParse({ ...guest, community: "00000000-0000-4000-8000-0000000000aa" })
        .success,
    ).toBe(false);
    expect(
      appGuestRsvpRequest.safeParse({ ...guest, event: "00000000-0000-4000-8000-0000000000bb" })
        .success,
    ).toBe(false);
    expect(APP_GUEST_RSVP_FIELD_NAMES).toEqual([
      "name",
      "email",
      "phone",
      "status",
      "under_18",
      "turnstile_token",
    ]);
  });

  it.each([
    ["name blank", { name: "   " }],
    ["name over 255", { name: "a".repeat(256) }],
    ["name with a control character", { name: "Sentinel\u0000Alpha" }],
    ["email missing the domain", { email: "sentinel@" }],
    ["email missing", { email: undefined }],
    ["phone with letters", { phone: "0491 abc 101" }],
    ["token empty", { turnstile_token: "" }],
    ["token over 2,048", { turnstile_token: "t".repeat(2_049) }],
    ["token missing", { turnstile_token: undefined }],
  ])("refuses %s, with the website's own rules", (_label, over) => {
    expect(appGuestRsvpRequest.safeParse({ ...guest, ...over }).success).toBe(false);
  });

  it("accepts a token of exactly 2,048 characters", () => {
    expect(
      appGuestRsvpRequest.safeParse({ ...guest, turnstile_token: "t".repeat(2_048) }).success,
    ).toBe(true);
  });
});
