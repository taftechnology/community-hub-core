import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PERSON_SOURCE_LABELS, PERSON_SOURCES } from "./all-contacts";
import { NewsletterStatus } from "./newsletter-status";
import { click, noViolations, settle } from "./test-support/announcement-harness";
import * as broadcasts from "./test-support/broadcasts-harness";
import * as events from "./test-support/events-harness";
import * as notices from "./test-support/notices-harness";

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem("community-hub.access-token", "test-token");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const EVENT_ID = "00000000-0000-4000-8000-0000000000e1";
const FOR = "People who RSVP'd to Parish Fete";

describe("Send message on the RSVP report", () => {
  async function open(send: boolean) {
    const event = events.detailOf(events.makeEvent({ id: EVENT_ID, title: "Parish Fete" }));
    events.installApi({
      [events.LIST]: () => events.json(200, events.listBody([event])),
      [events.RSVPS_LIST]: () => events.json(200, events.reportBody(event, [])),
    });
    const access = {
      ...events.manager,
      permissions: { ...events.manager.permissions, "broadcasts.send": send },
      entitlements: { ...events.manager.entitlements, "communications.email": true },
    };
    const view = events.renderEvents(access);
    await settle();
    await click(`RSVP report for ${event.title}`);
    return view;
  }

  it("opens Broadcast Messages with the event, keeping it out of the address", async () => {
    const { router } = await open(true);
    await noViolations();
    const classes = screen.getByRole("link", { name: "Send message" }).className.split(" ");
    expect(classes).toContain("border-control-border");
    expect(classes).not.toContain("border-transparent");
    fireEvent.click(screen.getByRole("link", { name: "Send message" }));
    await settle();
    expect(router.state.location.pathname).toBe("/communication/broadcasts");
    expect(router.state.location.search).toBe("");
    expect(router.state.location.state).toEqual({
      rsvpEvent: { id: EVENT_ID, title: "Parish Fete" },
    });
  });

  it("is not offered without broadcasts.send", async () => {
    await open(false);
    expect(screen.queryByRole("link", { name: "Send message" })).toBeNull();
  });
});

describe("Broadcast Messages for an event's RSVPs", () => {
  it("counts them, queues with the event and clears the request", async () => {
    const api = notices.installApi({
      [broadcasts.LIST]: () => notices.json(200, broadcasts.listBody([])),
      [broadcasts.COUNT]: () => notices.json(200, { recipients: 12, unsubscribed: 0 }),
      [broadcasts.CREATE]: () => notices.json(200, { id: EVENT_ID }),
    });
    const { router } = broadcasts.renderBroadcasts(broadcasts.accessFor(), {
      rsvpEvent: { id: EVENT_ID, title: "Parish Fete" },
    });
    await settle();
    expect(screen.getByText(`To: ${FOR}`)).toBeTruthy();
    expect(api.bodies(broadcasts.COUNT)[0]!.eventId).toBe(EVENT_ID);
    expect(router.state.location.state).toBeNull();
    await noViolations();
    fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Hello" } });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "See you there" } });
    await click("Send message");
    await click("Send");
    expect(api.bodies(broadcasts.CREATE)[0]!.eventId).toBe(EVENT_ID);
  });

  it("says who each message was for, in the list and on the message", async () => {
    const rows = [
      broadcasts.makeRow({ audience: { audience: "event_rsvps", eventTitle: "Parish Fete" } }),
      broadcasts.makeRow({ audience: { audience: "everyone" } }),
      broadcasts.makeRow({
        status: "stopped",
        stopReason: "event_deleted",
        audience: { audience: "event_rsvps", eventTitle: null },
      }),
    ];
    notices.installApi({
      [broadcasts.LIST]: () => notices.json(200, broadcasts.listBody(rows)),
      [broadcasts.READ]: () => notices.json(200, broadcasts.detailOf(rows[0]!)),
    });
    broadcasts.renderBroadcasts();
    await settle();
    expect(screen.getByText(FOR)).toBeTruthy();
    expect(screen.getByText("Everyone")).toBeTruthy();
    expect(screen.getByText("People who RSVP'd to a deleted event")).toBeTruthy();
    expect(screen.getByText("The event was deleted")).toBeTruthy();
    await click(`Actions for ${rows[0]!.subject}`);
    fireEvent.click(screen.getByRole("menuitem", { name: "View" }));
    await settle();
    expect(screen.getByText("Who it was for")).toBeTruthy();
    expect(screen.getByText(FOR)).toBeTruthy();
    await noViolations();
  });
});

describe("the newsletter line on Contact Details", () => {
  const STATUS = "/v1/newsletter/contact-status";

  async function open(answer: () => Response) {
    const api = notices.installApi({ [STATUS]: answer });
    const view = render(<NewsletterStatus communitySlug="parish-test" personId={EVENT_ID} />);
    await settle();
    return { api, view };
  }

  it("says when the newsletter was confirmed and that they unsubscribed", async () => {
    const { api } = await open(() =>
      notices.json(200, {
        newsletterConfirmedAt: "2026-12-24T12:00:00.000Z",
        unsubscribed: true,
      }),
    );
    expect(screen.getByText("Newsletter: confirmed 24 December 2026")).toBeTruthy();
    expect(screen.getByText("Unsubscribed from emails")).toBeTruthy();
    expect(api.bodies(STATUS)).toEqual([{ communitySlug: "parish-test", personId: EVENT_ID }]);
    await noViolations();
  });

  it.each([
    [
      "nothing to say",
      () => notices.json(200, { newsletterConfirmedAt: null, unsubscribed: false }),
    ],
    ["a failed read", () => notices.json(500)],
  ])("shows nothing for %s", async (_, answer) => {
    const { view } = await open(answer);
    expect(view.container.textContent).toBe("");
  });
});

describe("the Newsletter contact source", () => {
  it("can be shown and filtered", () => {
    expect(PERSON_SOURCES).toContain("newsletter");
    expect(PERSON_SOURCE_LABELS.newsletter).toBe("Newsletter");
  });
});
