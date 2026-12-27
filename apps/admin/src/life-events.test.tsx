import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LifeEvent, LifeEventType } from "./api";
import { ChildViewProvider } from "./child-view";
import { CommunityProvider, useCommunity } from "./community";
import { childRow, LifeEventsPanel } from "./life-events";
import { communitiesLoaded, installCommunitiesList } from "./test-support/communities-list";

function resultIds(
  results: axe.AxeResults,
  bucket: "passes" | "violations" | "incomplete" | "inapplicable",
): string[] {
  return results[bucket].map((entry) => entry.id);
}

const SLUG = "test-community";
const PERSON_ID = "00000000-0000-4000-8000-000000000010";
const TOKEN = "synthetic.access.token";

describe("LifeEventsPanel unit and accessibility tests", () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", TOKEN);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function renderPanel(
    props: {
      personId?: string;
      personName?: string;
      isReadOnly?: boolean;
      canManage?: boolean;
      slug?: string;
    } = {},
  ) {
    sessionStorage.setItem("community-hub.community", props.slug ?? SLUG);
    installCommunitiesList([props.slug ?? SLUG]);
    return render(
      <CommunityProvider>
        <LifeEventsPanel
          personId={props.personId ?? PERSON_ID}
          personName={props.personName ?? "Arthur Clarke"}
          isReadOnly={props.isReadOnly ?? false}
          canManage={props.canManage ?? true}
        />
      </CommunityProvider>,
    );
  }

  it("empty state displays 'No life events recorded' and passes axe", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });

    const { container } = renderPanel();

    expect(await screen.findByText("No life events recorded")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Add life event/i })).toBeTruthy();

    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(resultIds(results, "violations")).toEqual([]);
  });

  it("lists life events for a member and passes axe", async () => {
    const sampleEvents: LifeEvent[] = [
      {
        eventId: "00000000-0000-4000-8000-000000000001",
        version: 1,
        title: "Synthetic baptism title",
        type: "baptism",
        date: "2010-04-15",
        place: "St Stephen Parish",
        notes: "Godparents present",
        photoCount: 0,
        firstPhotoUrl: null,
      },
      {
        eventId: "00000000-0000-4000-8000-000000000002",
        version: 1,
        title: "Synthetic first communion title",
        type: "first_communion",
        date: "2018-05-20",
        place: null,
        notes: null,
        photoCount: 0,
        firstPhotoUrl: null,
      },
    ];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return new Response(JSON.stringify({ items: sampleEvents }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });

    const { container } = renderPanel();

    expect(await screen.findByText("Baptism")).toBeTruthy();
    expect(screen.getByText("2010-04-15")).toBeTruthy();
    expect(screen.getByText("St Stephen Parish")).toBeTruthy();
    expect(screen.getByText("Godparents present")).toBeTruthy();
    expect(screen.getByText("First Communion")).toBeTruthy();
    expect(screen.getByText("2018-05-20")).toBeTruthy();

    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(resultIds(results, "violations")).toEqual([]);
  });

  it("retry state on a failed load displays 'Failed to load life events' with retry button", async () => {
    let attempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        attempts += 1;
        if (attempts === 1) {
          return new Response(null, { status: 500 });
        }
        return new Response(
          JSON.stringify({
            items: [
              {
                eventId: "00000000-0000-4000-8000-000000000001",
                version: 1,
                title: "Synthetic baptism title",
                type: "baptism",
                date: "2010-04-15",
                place: null,
                notes: null,
                photoCount: 0,
                firstPhotoUrl: null,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    });

    const { container } = renderPanel();

    expect(await screen.findByText("Failed to load life events")).toBeTruthy();
    const retryBtn = screen.getByRole("button", { name: "Retry" });
    expect(retryBtn).toBeTruthy();

    fireEvent.click(retryBtn);

    expect(await screen.findByText("Baptism")).toBeTruthy();
    expect(attempts).toBe(2);

    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(resultIds(results, "violations")).toEqual([]);
  });

  it("add form submits type, date, place, notes and updates list", async () => {
    let currentEvents: LifeEvent[] = [];
    const calls: { path: string; body: unknown }[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (info, init) => {
      const url = String(info);
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      if (url.includes("/v1/people/life-events/list")) {
        calls.push({ path: "list", body });
        return new Response(JSON.stringify({ items: currentEvents }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/v1/people/life-events/create")) {
        calls.push({ path: "create", body });
        const b = body as {
          title: string;
          type: LifeEventType;
          date: string;
          place?: string;
          notes?: string;
        };
        currentEvents = [
          {
            eventId: "00000000-0000-4000-8000-000000000099",
            version: 1,
            title: b.title,
            type: b.type,
            date: b.date,
            place: b.place ?? null,
            notes: b.notes ?? null,
            photoCount: 0,
            firstPhotoUrl: null,
          },
        ];
        return new Response(
          JSON.stringify({
            eventId: "00000000-0000-4000-8000-000000000099",
            version: 1,
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    });

    const { container } = renderPanel();
    expect(await screen.findByText("No life events recorded")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Add life event/i }));

    const typeSelect = screen.getByLabelText(/Event type/i);
    const dateInput = screen.getByLabelText(/Date/i);
    const placeInput = screen.getByLabelText(/Place/i);
    const notesInput = screen.getByLabelText(/Notes/i);

    fireEvent.change(typeSelect, { target: { value: "marriage" } });
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Synthetic title" } });
    fireEvent.change(dateInput, { target: { value: "2015-08-20" } });
    fireEvent.change(placeInput, { target: { value: "St Mary Cathedral" } });
    fireEvent.change(notesInput, { target: { value: "Witnesses signed" } });

    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(resultIds(results, "violations")).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Save life event" }));

    expect(await screen.findByText("2015-08-20")).toBeTruthy();
    expect(screen.getByText("Marriage")).toBeTruthy();
    expect(screen.getByText("St Mary Cathedral")).toBeTruthy();
    expect(screen.getByText("Witnesses signed")).toBeTruthy();

    const createCall = calls.find((c) => c.path === "create");
    expect(createCall?.body).toEqual({
      communitySlug: SLUG,
      personId: PERSON_ID,
      title: "Synthetic title",
      type: "marriage",
      date: "2015-08-20",
      place: "St Mary Cathedral",
      notes: "Witnesses signed",
    });
  });

  it("edit form submits with version and updates list", async () => {
    let currentEvents: LifeEvent[] = [
      {
        eventId: "00000000-0000-4000-8000-000000000001",
        version: 1,
        title: "Synthetic baptism title",
        type: "baptism",
        date: "2010-04-15",
        place: "Old Church",
        notes: "Old notes",
        photoCount: 0,
        firstPhotoUrl: null,
      },
    ];
    const calls: { path: string; body: unknown }[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (info, init) => {
      const url = String(info);
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      if (url.includes("/v1/people/life-events/list")) {
        return new Response(JSON.stringify({ items: currentEvents }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/v1/people/life-events/update")) {
        calls.push({ path: "update", body });
        const b = body as {
          eventId: string;
          version: number;
          title: string;
          type: LifeEventType;
          date: string;
          place?: string;
          notes?: string;
        };
        currentEvents = [
          {
            eventId: b.eventId,
            version: b.version + 1,
            title: b.title,
            type: b.type,
            date: b.date,
            place: b.place ?? null,
            notes: b.notes ?? null,
            photoCount: 0,
            firstPhotoUrl: null,
          },
        ];
        return new Response(JSON.stringify({ version: b.version + 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });

    const { container } = renderPanel();
    expect(await screen.findByText("Baptism")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Edit/i }));

    const placeInput = screen.getByLabelText(/Place/i);
    fireEvent.change(placeInput, { target: { value: "Corrected Church" } });
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "  Corrected title  " } });

    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(resultIds(results, "violations")).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByText("Corrected Church")).toBeTruthy();

    const updateCall = calls.find((c) => c.path === "update");
    expect(updateCall?.body).toEqual({
      communitySlug: SLUG,
      eventId: "00000000-0000-4000-8000-000000000001",
      version: 1,
      title: "Corrected title",
      type: "baptism",
      date: "2010-04-15",
      place: "Corrected Church",
      notes: "Old notes",
    });
  });

  it("409 conflict on update shows refresh prompt", async () => {
    let listCount = 0;
    const initialEvent: LifeEvent = {
      eventId: "00000000-0000-4000-8000-000000000001",
      version: 1,
      title: "Synthetic baptism title",
      type: "baptism",
      date: "2010-04-15",
      place: "Old Church",
      notes: null,
      photoCount: 0,
      firstPhotoUrl: null,
    };
    const refreshedEvent: LifeEvent = {
      ...initialEvent,
      version: 2,
      place: "Church updated by another user",
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        listCount += 1;
        return new Response(
          JSON.stringify({ items: [listCount === 1 ? initialEvent : refreshedEvent] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/v1/people/life-events/update")) {
        return new Response(null, { status: 409 });
      }
      return new Response(null, { status: 404 });
    });

    renderPanel();
    expect(await screen.findByText("Baptism")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Edit/i }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(
      await screen.findByText(/This record was modified by someone else|modified by another user/i),
    ).toBeTruthy();
    const refreshBtn = screen.getByRole("button", { name: "Refresh" });
    expect(refreshBtn).toBeTruthy();

    fireEvent.click(refreshBtn);

    expect(await screen.findByText("Church updated by another user")).toBeTruthy();
    expect(listCount).toBe(2);
  });

  const DATE_HINT = "Check the date: it cannot be in the future or before 1900.";
  const GENERIC = "Failed to save life event";
  const existingEvent: LifeEvent = {
    eventId: "00000000-0000-4000-8000-000000000001",
    version: 1,
    title: "Synthetic baptism title",
    type: "baptism",
    date: "2010-04-15",
    place: "Old Church",
    notes: null,
    photoCount: 0,
    firstPhotoUrl: null,
  };

  function mockSave(route: "create" | "update", saveStatus: number | "network") {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return new Response(JSON.stringify({ items: route === "update" ? [existingEvent] : [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes(`/v1/people/life-events/${route}`)) {
        if (saveStatus === "network") throw new TypeError("network down");
        return new Response(null, { status: saveStatus });
      }
      return new Response(null, { status: 404 });
    });
  }

  async function submit(route: "create" | "update") {
    renderPanel();
    if (route === "create") {
      expect(await screen.findByText("No life events recorded")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /Add life event/i }));
      fireEvent.change(screen.getByLabelText(/Event type/i), { target: { value: "baptism" } });
      fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Synthetic title" } });
      fireEvent.change(screen.getByLabelText(/Date/i), { target: { value: "2020-01-01" } });
      fireEvent.click(screen.getByRole("button", { name: "Save life event" }));
    } else {
      expect(await screen.findByText("Baptism")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /Edit/i }));
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    }
  }

  for (const route of ["create", "update"] as const) {
    it(`400 on ${route} keeps the form open and explains the date`, async () => {
      mockSave(route, 400);
      await submit(route);
      expect(await screen.findByText(DATE_HINT)).toBeTruthy();
      expect(screen.queryByText(GENERIC)).toBeNull();
      expect(
        screen.getByRole("button", {
          name: route === "create" ? "Save life event" : "Save changes",
        }),
      ).toBeTruthy();
    });

    for (const failure of [500, "network"] as const) {
      it(`${failure} on ${route} still shows the generic message`, async () => {
        mockSave(route, failure);
        await submit(route);
        expect(await screen.findByText(GENERIC)).toBeTruthy();
        expect(screen.queryByText(DATE_HINT)).toBeNull();
      });
    }
  }

  it("a failing request displays no event content in the DOM text of an error", async () => {
    const sensitivePlace = "SecretChapelLocation123";
    const sensitiveNotes = "ConfidentialNotesText456";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/v1/people/life-events/create")) {
        return new Response(null, { status: 500 });
      }
      return new Response(null, { status: 404 });
    });

    renderPanel();
    expect(await screen.findByText("No life events recorded")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Add life event/i }));

    fireEvent.change(screen.getByLabelText(/Event type/i), { target: { value: "baptism" } });
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Synthetic title" } });
    fireEvent.change(screen.getByLabelText(/Date/i), { target: { value: "2020-01-01" } });
    fireEvent.change(screen.getByLabelText(/Place/i), { target: { value: sensitivePlace } });
    fireEvent.change(screen.getByLabelText(/Notes/i), { target: { value: sensitiveNotes } });

    fireEvent.click(screen.getByRole("button", { name: "Save life event" }));

    expect(await screen.findByText("Failed to save life event")).toBeTruthy();

    const errorAlert = screen.getByRole("alert");
    expect(errorAlert.textContent).not.toContain(sensitivePlace);
    expect(errorAlert.textContent).not.toContain(sensitiveNotes);
  });

  it("drops in-flight requests on community switch", async () => {
    let resolveFirstList: (value: Response) => void;
    const firstListPromise = new Promise<Response>((resolve) => {
      resolveFirstList = resolve;
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (info, init) => {
      const url = String(info);
      const body = init?.body ? JSON.parse(init.body as string) : {};
      if (url.includes("/v1/people/life-events/list")) {
        if (body.communitySlug === "comm-one") {
          return firstListPromise;
        }
        return new Response(
          JSON.stringify({
            items: [
              {
                eventId: "00000000-0000-4000-8000-000000000002",
                version: 1,
                title: "Synthetic funeral title",
                type: "funeral",
                date: "2021-03-01",
                place: null,
                notes: null,
                photoCount: 0,
                firstPhotoUrl: null,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    });

    function Switcher() {
      const { setSlug } = useCommunity();
      return (
        <div>
          <button type="button" onClick={() => setSlug("comm-two")}>
            Switch to comm-two
          </button>
          <LifeEventsPanel
            personId={PERSON_ID}
            personName="Arthur Clarke"
            isReadOnly={false}
            canManage={true}
          />
        </div>
      );
    }

    sessionStorage.setItem("community-hub.community", "comm-one");
    installCommunitiesList(["comm-one", "comm-two"]);
    render(
      <CommunityProvider>
        <Switcher />
      </CommunityProvider>,
    );
    await communitiesLoaded();

    fireEvent.click(screen.getByRole("button", { name: "Switch to comm-two" }));

    expect(await screen.findByText("Funeral")).toBeTruthy();

    await act(async () => {
      resolveFirstList(
        new Response(
          JSON.stringify({
            items: [
              {
                eventId: "00000000-0000-4000-8000-000000000001",
                version: 1,
                title: "Synthetic baptism title",
                type: "baptism",
                date: "2010-01-01",
                place: null,
                notes: null,
                photoCount: 0,
                firstPhotoUrl: null,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(screen.queryByText("Baptism")).toBeNull();
    expect(screen.getByText("Funeral")).toBeTruthy();
  });

  it("select lists nine event types with Title Case labels in exact order", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });

    renderPanel({ canManage: true, isReadOnly: false });

    expect(await screen.findByText("No life events recorded")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add life event" }));

    const select = screen.getByLabelText(/Event type/i) as HTMLSelectElement;
    expect(select).toBeTruthy();

    const expected = [
      { value: "baptism", label: "Baptism" },
      { value: "first_communion", label: "First Communion" },
      { value: "marriage", label: "Marriage" },
      { value: "funeral", label: "Funeral" },
      { value: "birth", label: "Birth" },
      { value: "death", label: "Death" },
      { value: "graduation", label: "Graduation" },
      { value: "anniversary", label: "Anniversary" },
      { value: "other", label: "Other" },
    ];

    const options = Array.from(select.options);
    expect(options).toHaveLength(9);
    expect(
      options.map((opt) => ({
        value: opt.value,
        label: opt.textContent?.trim(),
      })),
    ).toEqual(expected);
  });

  it("Pin 22: canManage and isReadOnly independently control Add life event and Edit buttons", async () => {
    const sampleEvents: LifeEvent[] = [
      {
        eventId: "00000000-0000-4000-8000-000000000001",
        version: 1,
        title: "Synthetic baptism title",
        type: "baptism",
        date: "2010-04-15",
        place: "St Timothy Chapel",
        notes: "Recorded by parish registrar",
        photoCount: 0,
        firstPhotoUrl: null,
      },
    ];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return new Response(JSON.stringify({ items: sampleEvents }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });

    // 1. canManage: true, isReadOnly: false -> shows Add life event and Edit button
    const { unmount: unmount1 } = renderPanel({ canManage: true, isReadOnly: false });
    expect(await screen.findByText("Baptism")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add life event" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Edit/i })).toBeTruthy();
    unmount1();
    cleanup();

    // 2. canManage: false, isReadOnly: false -> shows neither
    const { unmount: unmount2 } = renderPanel({ canManage: false, isReadOnly: false });
    expect(await screen.findByText("Baptism")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add life event" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Edit/i })).toBeNull();
    unmount2();
    cleanup();

    // 3. canManage: true, isReadOnly: true -> shows neither
    renderPanel({ canManage: true, isReadOnly: true });
    expect(await screen.findByText("Baptism")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add life event" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Edit/i })).toBeNull();
  });

  it("shows 'None' in muted-foreground for null place and null notes, and no dash", async () => {
    const sampleEvents: LifeEvent[] = [
      {
        eventId: "00000000-0000-4000-8000-000000000001",
        version: 1,
        title: "Synthetic baptism title",
        type: "baptism",
        date: "2010-04-15",
        place: null,
        notes: null,
        photoCount: 0,
        firstPhotoUrl: null,
      },
    ];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return new Response(JSON.stringify({ items: sampleEvents }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });

    renderPanel();
    expect(await screen.findByText("Baptism")).toBeTruthy();

    const noneElements = screen.getAllByText("None");
    expect(noneElements).toHaveLength(2);
    for (const el of noneElements) {
      expect(el.className).toContain("text-muted-foreground");
    }
    expect(screen.queryByText("-")).toBeNull();
  });

  it("renders h4 panel heading with person name and h5 add form heading", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });

    renderPanel({ personName: "Rowan Vance", canManage: true, isReadOnly: false });
    expect(await screen.findByText("No life events recorded")).toBeTruthy();

    const panelHeading = screen.getByRole("heading", {
      level: 4,
      name: "Life events: Rowan Vance",
    });
    expect(panelHeading).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add life event" }));

    const formHeading = screen.getByRole("heading", { level: 5, name: "Add Life Event" });
    expect(formHeading).toBeTruthy();
  });

  it("renders aria-hidden skeleton and sr-only plain span loading words while pending", async () => {
    let resolveList!: (value: Response) => void;
    const listPromise = new Promise<Response>((resolve) => {
      resolveList = resolve;
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return listPromise;
      }
      return new Response(null, { status: 404 });
    });

    const { container } = renderPanel();
    await communitiesLoaded();

    const skeleton = container.querySelector('[data-slot="skeleton"]');
    expect(skeleton).not.toBeNull();
    expect(skeleton?.getAttribute("aria-hidden")).toBe("true");

    const loadingSpan = screen.getByText("Loading life events...");
    expect(loadingSpan.tagName).toBe("SPAN");
    expect(loadingSpan.className).toContain("sr-only");
    expect(loadingSpan.getAttribute("role")).toBeNull();
    expect(loadingSpan.getAttribute("aria-live")).toBeNull();

    await act(async () => {
      resolveList(
        new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });

    expect(await screen.findByText("No life events recorded")).toBeTruthy();
  });

  it("renders Select and Textarea with data-slot and stable control ids in the add form", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });

    renderPanel({ personId: PERSON_ID, canManage: true, isReadOnly: false });
    expect(await screen.findByText("No life events recorded")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add life event" }));

    const typeSelect = screen.getByLabelText(/Event type/i);
    expect(typeSelect.tagName).toBe("SELECT");
    expect(typeSelect.getAttribute("data-slot")).toBe("select");
    expect(typeSelect.id).toBe(`life-event-type-${PERSON_ID}`);

    const notesTextarea = screen.getByLabelText(/Notes/i);
    expect(notesTextarea.tagName).toBe("TEXTAREA");
    expect(notesTextarea.getAttribute("data-slot")).toBe("textarea");
    expect(notesTextarea.id).toBe(`life-event-notes-${PERSON_ID}`);

    const dateInput = screen.getByLabelText(/Date/i);
    expect(dateInput.id).toBe(`life-event-date-${PERSON_ID}`);

    const placeInput = screen.getByLabelText(/Place/i);
    expect(placeInput.id).toBe(`life-event-place-${PERSON_ID}`);
  });

  it("assigns each cell a data-label from column headers with no sensitive or row values", async () => {
    const sampleEvents: LifeEvent[] = [
      {
        eventId: "00000000-0000-4000-8000-000000000001",
        version: 1,
        title: "Synthetic baptism title",
        type: "baptism",
        date: "2010-04-15",
        place: "St Timothy Chapel",
        notes: "Recorded by parish registrar",
        photoCount: 0,
        firstPhotoUrl: null,
      },
    ];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return new Response(JSON.stringify({ items: sampleEvents }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });

    renderPanel({ personName: "Rowan Vance", canManage: true, isReadOnly: false });
    expect(await screen.findByText("Baptism")).toBeTruthy();

    const cells = screen.getAllByRole("cell");
    expect(cells.length).toBeGreaterThan(0);

    const allowedHeaders = ["Title", "Type", "Date", "Place", "Notes", "Actions"];
    for (const cell of cells) {
      const label = cell.getAttribute("data-label");
      expect(allowedHeaders).toContain(label);
      expect(label).not.toBe("Rowan Vance");
      expect(label).not.toBe("St Timothy Chapel");
      expect(label).not.toBe("Recorded by parish registrar");
    }
  });

  it("renders the date in a span with whitespace-nowrap", async () => {
    const sampleEvent: LifeEvent = {
      eventId: "e-1",
      version: 1,
      title: "Synthetic baptism title",
      type: "baptism",
      date: "2024-05-12",
      place: "St Jude",
      notes: "First note",
      photoCount: 0,
      firstPhotoUrl: null,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return new Response(JSON.stringify({ items: [sampleEvent] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });

    renderPanel();
    const dateElement = await screen.findByText("2024-05-12");
    expect(dateElement.tagName.toLowerCase()).toBe("span");
    expect(dateElement.className).toContain("whitespace-nowrap");
  });

  it("uses the small size for buttons inside table rows", async () => {
    const sampleEvent: LifeEvent = {
      eventId: "00000000-0000-4000-8000-000000000001",
      version: 1,
      title: "Synthetic baptism title",
      type: "baptism",
      date: "2010-04-15",
      place: "St Timothy Chapel",
      notes: "Recorded by parish registrar",
      photoCount: 0,
      firstPhotoUrl: null,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return new Response(JSON.stringify({ items: [sampleEvent] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });

    renderPanel({ personName: "Rowan Vance", canManage: true, isReadOnly: false });
    const table = await screen.findByRole("table", { name: "Life events for Rowan Vance" });
    const buttons = table.querySelectorAll("button");
    expect(buttons.length).toBeGreaterThan(0);
    for (const btn of buttons) {
      expect(btn.className).toContain("h-(--ch-size-control-sm)");
    }
  });
});

describe("LifeEventsPanel for a child (ADR 0017)", () => {
  const CHILD_ID = "00000000-0000-4000-8000-000000000021";
  const EVENT_1 = "00000000-0000-4000-8000-000000000041";
  const EVENT_2 = "00000000-0000-4000-8000-000000000042";
  // Synthetic values the panel must show only after a View.
  const PLACE = "Quillon Chapel";

  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    sessionStorage.setItem("community-hub.community", SLUG);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function renderChild(props: { withProvider?: boolean; canManage?: boolean } = {}) {
    const panel = (
      <LifeEventsPanel
        personId={CHILD_ID}
        personName="Child 1"
        canManage={props.canManage ?? true}
        child
      />
    );
    installCommunitiesList([SLUG]);
    return render(
      <CommunityProvider>
        {props.withProvider === false ? panel : <ChildViewProvider>{panel}</ChildViewProvider>}
      </CommunityProvider>,
    );
  }

  function install(answers: Response[] = []) {
    const calls: { path: string; body: Record<string, unknown> }[] = [];
    let next = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (info, init) => {
      const path = String(info).replace(/^https?:\/\/[^/]+/, "");
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      calls.push({ path, body });
      if (path === "/v1/people/life-events/list") {
        // A child's list is ids only. The fields here are what a mistaken answer might carry.
        return new Response(
          JSON.stringify({
            items: [
              { eventId: EVENT_1, type: "baptism", date: "2010-04-15", place: "Leaky Parish" },
              { eventId: EVENT_2, version: 3, notes: "Leaky notes" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (path === "/v1/people/minors/life-events/view") {
        const answer = answers[next];
        next += 1;
        return answer ?? new Response(null, { status: 500 });
      }
      if (path === "/v1/people/life-events/create") {
        return new Response(JSON.stringify({ eventId: EVENT_2, version: 1 }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });
    return calls;
  }

  it("lists a child's events as ids with every field hidden, and ignores what else the list carries", async () => {
    install();
    const { container } = renderChild();

    const table = await screen.findByRole("table", { name: "Life events for Child 1" });
    expect(screen.getByRole("heading", { name: "Life events: Child 1", level: 5 })).toBeTruthy();
    expect(table.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(screen.getAllByText("Hidden")).toHaveLength(10);
    expect(document.body.textContent).not.toContain("Leaky");
    expect(document.body.textContent).not.toContain("Baptism");
    expect(document.body.textContent).not.toContain("2010-04-15");

    // A button for each field of each event, named for the field, the event and the child.
    for (const field of ["title", "type", "date", "place", "notes"]) {
      for (const n of [1, 2]) {
        expect(
          screen.getByRole("button", { name: `View ${field} of life event ${n} for Child 1` }),
        ).toBeTruthy();
      }
    }
    // Nothing to edit: there is no value on screen to change.
    expect(screen.queryByRole("button", { name: /^Edit/ })).toBeNull();

    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(resultIds(results, "violations")).toEqual([]);
  });

  it("shows one field after its View, in the words of a Title Case type, and hides it with Hide", async () => {
    const calls = install([
      new Response(JSON.stringify({ value: "first_communion" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      new Response(JSON.stringify({ value: PLACE }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ]);
    renderChild();

    fireEvent.click(
      await screen.findByRole("button", { name: "View type of life event 2 for Child 1" }),
    );
    expect(await screen.findByText("First Communion")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "View place of life event 1 for Child 1" }));
    expect(await screen.findByText(PLACE)).toBeTruthy();
    expect(screen.queryByText("First Communion")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Hide place of life event 1 for Child 1" }));
    expect(screen.queryByText(PLACE)).toBeNull();

    expect(
      calls
        .filter((call) => call.path === "/v1/people/minors/life-events/view")
        .map((call) => call.body),
    ).toEqual([
      { communitySlug: SLUG, personId: CHILD_ID, lifeEventId: EVENT_2, field: "type" },
      { communitySlug: SLUG, personId: CHILD_ID, lifeEventId: EVENT_1, field: "place" },
    ]);
  });

  it("adds an event for a child and reads the list again, still showing ids only", async () => {
    const calls = install();
    renderChild();

    fireEvent.click(await screen.findByRole("button", { name: "Add life event" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Synthetic title" } });
    fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2012-05-06" } });
    fireEvent.click(screen.getByRole("button", { name: "Save life event" }));

    await vi.waitFor(() =>
      expect(calls.filter((call) => call.path === "/v1/people/life-events/list")).toHaveLength(2),
    );
    expect(calls.some((call) => call.path === "/v1/people/life-events/create")).toBe(true);
    expect(await screen.findByRole("table", { name: "Life events for Child 1" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("Leaky");
  });

  it("outside a section that can run a View there is nothing to ask for and nothing to show", async () => {
    install();
    renderChild({ withProvider: false });

    await screen.findByRole("table", { name: "Life events for Child 1" });
    expect(screen.getAllByText("Hidden")).toHaveLength(10);
    expect(screen.queryByRole("button", { name: /^View / })).toBeNull();
  });
});

describe("LifeEventsPanel parity: title, delete, restore and the family mode", () => {
  const HOUSEHOLD = "00000000-0000-4000-8000-000000000051";
  const ADULT = "00000000-0000-4000-8000-000000000052";
  const CHILD = "00000000-0000-4000-8000-000000000053";
  const EVENT = "00000000-0000-4000-8000-000000000061";
  const BODY = "It is hidden now and can be restored for 30 days. After that it is erased.";
  const WARNING = "Don't record a child's details here. Add them to the child's own record.";

  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    sessionStorage.setItem("community-hub.community", SLUG);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  type Call = { path: string; body: Record<string, unknown> };

  function json(status: number, value: unknown): Response {
    return new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  function event(over: Record<string, unknown> = {}) {
    return {
      eventId: EVENT,
      version: 4,
      title: "Silver jubilee",
      type: "anniversary",
      date: "2020-02-02",
      place: null,
      notes: null,
      photoCount: 0,
      firstPhotoUrl: null,
      ...over,
    };
  }

  function install(options: {
    items?: unknown[];
    deleted?: unknown[];
    truncated?: boolean;
    remove?: () => Response;
    restore?: () => Response;
    create?: () => Response;
    views?: unknown[];
  }) {
    const calls: Call[] = [];
    let items = options.items ?? [];
    let deleted = options.deleted ?? [];
    let viewed = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (info, init) => {
      const path = String(info).replace(/^https?:\/\/[^/]+/, "");
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      calls.push({ path, body });
      if (path === "/v1/people/life-events/list") {
        return json(200, {
          items: body.deleted === true ? deleted : items,
          ...(options.truncated === undefined ? {} : { truncated: options.truncated }),
        });
      }
      if (path === "/v1/people/life-events/delete") {
        const response = options.remove?.() ?? new Response(null, { status: 204 });
        if (response.status === 204) items = [];
        return response;
      }
      if (path === "/v1/people/life-events/restore") {
        const response = options.restore?.() ?? new Response(null, { status: 204 });
        if (response.status === 204) deleted = [];
        return response;
      }
      if (path === "/v1/people/life-events/create") {
        return options.create?.() ?? json(201, { eventId: EVENT, version: 1 });
      }
      if (path === "/v1/people/minors/life-events/view") {
        const value = options.views?.[viewed];
        viewed += 1;
        return json(200, { value });
      }
      return new Response(null, { status: 404 });
    });
    return calls;
  }

  function renderWith(panel: ReactNode) {
    installCommunitiesList([SLUG]);
    return render(
      <CommunityProvider>
        <ChildViewProvider>{panel}</ChildViewProvider>
      </CommunityProvider>,
    );
  }

  const family = (props: { canManage?: boolean; canDelete?: boolean; isReadOnly?: boolean } = {}) =>
    renderWith(
      <LifeEventsPanel
        householdId={HOUSEHOLD}
        adults={[{ personId: ADULT, name: "Arthur Clarke" }]}
        canManage={props.canManage ?? true}
        canDelete={props.canDelete ?? true}
        isReadOnly={props.isReadOnly ?? false}
      />,
    );

  const childPanel = (props: { canDelete?: boolean } = {}) =>
    renderWith(
      <LifeEventsPanel
        personId={CHILD}
        personName="Child 1"
        canManage
        canDelete={props.canDelete ?? true}
        child
      />,
    );

  const writes = (calls: Call[], name: string) =>
    calls.filter((call) => call.path === `/v1/people/life-events/${name}`);

  it("lists a family's events with title, subject and 'Family' or the adult's name", async () => {
    const calls = install({
      items: [
        event({ subject: "family" }),
        event({ eventId: "e-2", title: "Retreat", subject: ADULT }),
      ],
      truncated: false,
    });
    family();

    expect(await screen.findByText("Silver jubilee")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Life events" })).toBeTruthy();
    expect(screen.getByText("Family")).toBeTruthy();
    expect(screen.getByText("Arthur Clarke")).toBeTruthy();
    expect(screen.queryByText("Showing the newest 200")).toBeNull();
    expect(writes(calls, "list")[0]?.body).toEqual({
      communitySlug: SLUG,
      householdId: HOUSEHOLD,
    });
  });

  it("an old event with no title shows its type label marked 'No title saved'", async () => {
    install({ items: [event({ title: null, subject: "family" })] });
    family();

    expect(await screen.findByText("No title saved")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit Anniversary for Family" })).toBeTruthy();
  });

  it("says 'Showing the newest 200' when the list is truncated", async () => {
    install({ items: [event({ subject: "family" })], truncated: true });
    family();
    expect(await screen.findByText("Showing the newest 200")).toBeTruthy();
  });

  it("shows the empty state with an Add life event button, and none to a reader", async () => {
    install({});
    family();
    expect(await screen.findByText("No life events recorded")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add life event" })).toBeTruthy();
    cleanup();

    install({});
    family({ canManage: false, canDelete: false });
    expect(await screen.findByText("No life events recorded")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add life event" })).toBeNull();
  });

  it("offers no Delete and no Deleted filter without the delete permission", async () => {
    install({ items: [event({ subject: "family" })] });
    family({ canDelete: false });
    await screen.findByText("Silver jubilee");
    expect(screen.getByRole("button", { name: /^Edit/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Delete/ })).toBeNull();
    expect(screen.queryByLabelText(/^Show life events/)).toBeNull();
  });

  it("while writes are held back, the Deleted filter stays and Delete and Restore do not", async () => {
    install({
      items: [event({ subject: "family" })],
      deleted: [event({ subject: "family", deletedAt: "2026-05-01T00:00:00.000Z" })],
    });
    family({ isReadOnly: true });
    await screen.findByText("Silver jubilee");
    expect(screen.queryByRole("button", { name: /^Delete/ })).toBeNull();
    fireEvent.change(screen.getByLabelText(/^Show life events/), { target: { value: "deleted" } });
    expect(await screen.findByText("1 May 2026")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Restore/ })).toBeNull();
  });

  it("adds a family event by default, or an adult's, with a required trimmed title", async () => {
    const calls = install({});
    family();
    fireEvent.click(await screen.findByRole("button", { name: "Add life event" }));

    const who = screen.getByLabelText("Who is it about") as HTMLSelectElement;
    expect([...who.options].map((option) => option.textContent)).toEqual([
      "Family",
      "Arthur Clarke",
    ]);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Save life event" }));
    expect(await screen.findByText("Enter a title of 1 to 200 characters.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "x".repeat(201) } });
    fireEvent.click(screen.getByRole("button", { name: "Save life event" }));
    expect(writes(calls, "create")).toHaveLength(0);

    // 200 code points that are 400 UTF-16 units are accepted, as the server counts them.
    const long = "\u{1F54A}".repeat(200);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: `  ${long}  ` } });
    fireEvent.click(screen.getByRole("button", { name: "Save life event" }));
    await vi.waitFor(() => expect(writes(calls, "create")).toHaveLength(1));
    expect(writes(calls, "create")[0]?.body).toMatchObject({
      householdId: HOUSEHOLD,
      title: long,
    });
    expect(writes(calls, "create")[0]?.body).not.toHaveProperty("personId");

    fireEvent.click(await screen.findByRole("button", { name: "Add life event" }));
    fireEvent.change(screen.getByLabelText("Who is it about"), { target: { value: ADULT } });
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Retreat" } });
    fireEvent.click(screen.getByRole("button", { name: "Save life event" }));
    await vi.waitFor(() => expect(writes(calls, "create")).toHaveLength(2));
    expect(writes(calls, "create")[1]?.body).toMatchObject({ personId: ADULT });
    expect(writes(calls, "create")[1]?.body).not.toHaveProperty("householdId");
  });

  it("warns about children below notes for a family event only", async () => {
    install({
      items: [event({ eventId: "e-2", title: "Retreat", subject: ADULT })],
    });
    family();
    await screen.findByText("Retreat");

    fireEvent.click(screen.getByRole("button", { name: "Add life event" }));
    const warning = screen.getByText(WARNING);
    const notes = screen.getByLabelText("Notes");
    expect(Boolean(notes.compareDocumentPosition(warning) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    );
    expect(notes.getAttribute("aria-describedby")).toContain(warning.id);
    fireEvent.change(screen.getByLabelText("Who is it about"), { target: { value: ADULT } });
    expect(screen.queryByText(WARNING)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // An adult's event keeps its subject: no choice and no warning on edit.
    fireEvent.click(screen.getByRole("button", { name: "Edit Retreat for Arthur Clarke" }));
    expect(screen.queryByLabelText("Who is it about")).toBeNull();
    expect(screen.queryByText(WARNING)).toBeNull();
  });

  it("warns when a family event is edited", async () => {
    install({ items: [event({ subject: "family" })] });
    family();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Silver jubilee for Family" }));
    expect(screen.getByText(WARNING)).toBeTruthy();
    expect(screen.queryByLabelText("Who is it about")).toBeNull();
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Silver jubilee");
  });

  it("says there are already 50 life events when a create answers 409", async () => {
    install({ create: () => new Response(null, { status: 409 }) });
    family();
    fireEvent.click(await screen.findByRole("button", { name: "Add life event" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Retreat" } });
    fireEvent.click(screen.getByRole("button", { name: "Save life event" }));
    expect(
      await screen.findByText("There are already 50 life events. Delete one to add another."),
    ).toBeTruthy();
  });

  it("defaults the add form to today in Sydney, not the UTC date", async () => {
    // 20:00 UTC on 31 December is already 1 January in Sydney.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2025-12-31T20:00:00.000Z"));
    install({});
    family();
    fireEvent.click(await screen.findByRole("button", { name: "Add life event" }));
    expect((screen.getByLabelText("Date") as HTMLInputElement).value).toBe("2026-01-01");
  });

  for (const [label, item, dialogTitle] of [
    ["a titled family event", { subject: "family" }, "Delete Silver jubilee?"],
    ["an adult's event", { subject: ADULT, title: "Retreat" }, "Delete Retreat?"],
    ["an old row", { subject: "family", title: null }, "Delete Anniversary?"],
  ] as const) {
    it(`deletes ${label} after a dialog that names it`, async () => {
      const calls = install({ items: [event(item)] });
      family();
      fireEvent.click(await screen.findByRole("button", { name: /^Delete/ }));

      const dialog = await screen.findByRole("dialog", { name: dialogTitle });
      expect(within(dialog).getByText(BODY)).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete life event" }));

      expect(await screen.findByText("Life event deleted")).toBeTruthy();
      const heading = screen.getByRole("heading", { name: "Life events" });
      await vi.waitFor(() => expect(document.activeElement).toBe(heading));
      expect(heading.getAttribute("tabindex")).toBe("-1");
      expect(screen.getByText("Life event deleted").getAttribute("aria-live")).toBe("polite");
      expect(writes(calls, "delete")[0]?.body).toEqual({
        communitySlug: SLUG,
        eventId: EVENT,
        version: 4,
      });
      expect(await screen.findByText("No life events recorded")).toBeTruthy();
    });
  }

  it("shows the refresh-on-conflict state when a delete answers 409", async () => {
    const calls = install({
      items: [event({ subject: "family" })],
      remove: () => new Response(null, { status: 409 }),
    });
    family();
    fireEvent.click(await screen.findByRole("button", { name: /^Delete/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete life event" }));

    expect(await screen.findByText(/modified by someone else/)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await vi.waitFor(() => expect(writes(calls, "list")).toHaveLength(2));
  });

  it("says a life event is no longer there when a delete answers 404, and reloads", async () => {
    const calls = install({
      items: [event({ subject: "family" })],
      remove: () => new Response(null, { status: 404 }),
    });
    family();
    fireEvent.click(await screen.findByRole("button", { name: /^Delete/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete life event" }));

    expect(await screen.findByText("This life event is no longer there.")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    await vi.waitFor(() => expect(writes(calls, "list")).toHaveLength(2));
  });

  it("keeps the dialog open and says so when a delete fails", async () => {
    install({
      items: [event({ subject: "family" })],
      remove: () => new Response(null, { status: 500 }),
    });
    family();
    fireEvent.click(await screen.findByRole("button", { name: /^Delete/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete life event" }));

    expect(await within(dialog).findByText("Failed to delete life event")).toBeTruthy();
    expect(screen.queryByText("Life event deleted")).toBeNull();
  });

  it("reloads after a refused restore, so the next Restore sends the new version", async () => {
    const hidden = { subject: "family", deletedAt: "2026-05-01T00:00:00.000Z" };
    const deleted = [event(hidden)];
    let attempts = 0;
    const calls = install({
      deleted,
      restore: () => {
        attempts += 1;
        if (attempts > 1) return new Response(null, { status: 204 });
        // Someone else changed the event: the next list carries its new version.
        deleted[0] = event({ ...hidden, version: 5 });
        return new Response(null, { status: 409 });
      },
    });
    family();
    await screen.findByText("No life events recorded");
    fireEvent.change(screen.getByLabelText(/^Show life events/), { target: { value: "deleted" } });
    fireEvent.click(await screen.findByRole("button", { name: /^Restore/ }));

    const message =
      "This life event could not be restored. It has changed, or there are already 50 life events.";
    expect(await screen.findByText(message)).toBeTruthy();
    await vi.waitFor(() => expect(writes(calls, "list")).toHaveLength(3));
    expect(screen.getByText(message)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: /^Restore/ }));

    expect(await screen.findByText("Life event restored")).toBeTruthy();
    expect(writes(calls, "restore").map((call) => call.body.version)).toEqual([4, 5]);
  });

  it("puts a child's form heading one level below the panel heading", async () => {
    install({ items: [] });
    childPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Add life event" }));

    expect(screen.getByRole("heading", { name: "Life events: Child 1", level: 5 })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Add Life Event", level: 6 })).toBeTruthy();
  });

  it("restores from the Deleted filter and moves focus to the heading", async () => {
    const calls = install({
      deleted: [event({ subject: "family", deletedAt: "2026-05-01T00:00:00.000Z" })],
    });
    family();
    await screen.findByText("No life events recorded");
    fireEvent.change(screen.getByLabelText(/^Show life events/), { target: { value: "deleted" } });

    expect(await screen.findByText("Silver jubilee")).toBeTruthy();
    expect(screen.getByText("1 May 2026")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Edit/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add life event" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restore Silver jubilee for Family" }));

    expect(await screen.findByText("Life event restored")).toBeTruthy();
    const heading = screen.getByRole("heading", { name: "Life events" });
    await vi.waitFor(() => expect(document.activeElement).toBe(heading));
    expect(writes(calls, "restore")[0]?.body).toEqual({
      communitySlug: SLUG,
      eventId: EVENT,
      version: 4,
    });
    expect(await screen.findByText("No deleted life events")).toBeTruthy();
    expect(writes(calls, "list").at(-1)?.body).toMatchObject({ deleted: true });
  });

  for (const [label, response, message] of [
    [
      "subject_hidden",
      () => json(409, { code: "subject_hidden" }),
      "Restore the person or family first, then restore this life event.",
    ],
    [
      "an empty 409",
      () => new Response(null, { status: 409 }),
      "This life event could not be restored. It has changed, or there are already 50 life events.",
    ],
    [
      "404",
      () => new Response(null, { status: 404 }),
      "This life event can no longer be restored.",
    ],
  ] as const) {
    it(`says why in plain words when a restore answers ${label}`, async () => {
      install({
        deleted: [event({ subject: "family", deletedAt: "2026-05-01T00:00:00.000Z" })],
        restore: response,
      });
      family();
      await screen.findByText("No life events recorded");
      fireEvent.change(screen.getByLabelText(/^Show life events/), {
        target: { value: "deleted" },
      });
      fireEvent.click(await screen.findByRole("button", { name: /^Restore/ }));
      expect(await screen.findByText(message)).toBeTruthy();
      expect(screen.queryByText("Life event restored")).toBeNull();
    });
  }

  it("a child item carrying a type and a title shows neither without a View", async () => {
    install({
      items: [{ eventId: EVENT, version: 2, type: "baptism", title: "Leaky title" }],
    });
    childPanel();
    await screen.findByRole("table", { name: "Life events for Child 1" });
    expect(screen.getByText("Life event 1")).toBeTruthy();
    expect(document.body.textContent).not.toContain("Leaky title");
    expect(document.body.textContent).not.toContain("Baptism");
    expect(screen.queryByRole("button", { name: /^Edit/ })).toBeNull();
  });

  it("an old child event's title View says 'No title saved'", async () => {
    install({ items: [{ eventId: EVENT, version: 2 }], views: [null] });
    childPanel();
    fireEvent.click(
      await screen.findByRole("button", { name: "View title of life event 1 for Child 1" }),
    );
    expect(await screen.findByText("No title saved")).toBeTruthy();
  });

  it("deletes a child's event by its number, sending the version from the list", async () => {
    const calls = install({ items: [{ eventId: EVENT, version: 2 }] });
    childPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Delete life event 1 for Child 1" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete life event 1" });
    expect(within(dialog).getByText(BODY)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete life event" }));

    expect(await screen.findByText("Life event deleted")).toBeTruthy();
    const heading = screen.getByRole("heading", { name: "Life events: Child 1" });
    await vi.waitFor(() => expect(document.activeElement).toBe(heading));
    expect(writes(calls, "delete")[0]?.body).toMatchObject({ eventId: EVENT, version: 2 });
  });

  it("a child's hidden event shows its number, the date and Restore, and no View", async () => {
    const calls = install({
      deleted: [{ eventId: EVENT, version: 3, deletedAt: "2026-05-01T00:00:00.000Z" }],
    });
    childPanel();
    await screen.findByText("No life events recorded");
    fireEvent.change(screen.getByLabelText(/^Show life events/), { target: { value: "deleted" } });
    expect(await screen.findByText("Life event 1")).toBeTruthy();
    expect(screen.getByText("1 May 2026")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^View/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restore life event 1 for Child 1" }));
    expect(await screen.findByText("Life event restored")).toBeTruthy();
    expect(writes(calls, "restore")[0]?.body).toMatchObject({ version: 3 });
  });

  it("a child's Deleted list takes only the id, version and hidden date from an item", async () => {
    const kept = { eventId: EVENT, version: 3, deletedAt: "2026-05-01T00:00:00.000Z" };
    // None of these belongs in a child's list: they are what a mistaken answer might carry.
    const extra = {
      type: "baptism",
      title: "Leaky title",
      date: "1999-03-04",
      place: "Leaky place",
      notes: "Leaky notes",
    };
    expect(childRow({ ...kept, ...extra })).toStrictEqual([kept]);

    install({ deleted: [{ ...kept, ...extra }] });
    childPanel();
    await screen.findByText("No life events recorded");
    fireEvent.change(screen.getByLabelText(/^Show life events/), { target: { value: "deleted" } });
    expect(await screen.findByText("Life event 1")).toBeTruthy();
    for (const value of [...Object.values(extra), "Baptism", "4 Mar 1999"]) {
      expect(document.body.innerHTML).not.toContain(value);
    }
  });

  const TITLE_MESSAGE = "Enter a title of 1 to 200 characters.";
  const DATE_MESSAGE = "Check the date: it cannot be in the future or before 1900.";
  const HIDDEN = { subject: "family", deletedAt: "2026-05-01T00:00:00.000Z" };

  async function focused(element: () => Element) {
    await vi.waitFor(() => expect(document.activeElement).toBe(element()));
  }

  const listHeading = (name = "Life events") => screen.getByRole("heading", { name });
  const alertWith = (message: string) =>
    screen.getByText(message).closest('[role="alert"]') as Element;

  function expectLinkedError(field: HTMLElement, message: string) {
    expect(field.getAttribute("aria-invalid")).toBe("true");
    const ids = (field.getAttribute("aria-describedby") ?? "").split(" ");
    expect(ids.map((id) => document.getElementById(id)?.textContent)).toContain(message);
  }

  for (const [panel, render_] of [
    ["household", () => family()],
    ["child", () => childPanel()],
  ] as const) {
    it(`shows the app's own title and date errors, not the browser's, in the ${panel} panel`, async () => {
      const calls = install({});
      render_();
      fireEvent.click(await screen.findByRole("button", { name: "Add life event" }));
      const save = screen.getByRole("button", { name: "Save life event" });
      expect(save.closest("form")?.noValidate).toBe(true);
      fireEvent.change(screen.getByLabelText("Date"), { target: { value: "" } });
      fireEvent.click(save);

      expectLinkedError(screen.getByLabelText("Title"), TITLE_MESSAGE);
      expectLinkedError(screen.getByLabelText("Date"), DATE_MESSAGE);
      await focused(() => screen.getByLabelText("Title"));
      expect(writes(calls, "create")).toHaveLength(0);
    });
  }

  it("shows the app's own title error when an edit is saved with a blank title", async () => {
    const calls = install({ items: [event({ subject: "family", title: null })] });
    family();
    fireEvent.click(await screen.findByRole("button", { name: /^Edit/ }));
    const save = screen.getByRole("button", { name: "Save changes" });
    expect(save.closest("form")?.noValidate).toBe(true);
    fireEvent.click(save);

    expectLinkedError(screen.getByLabelText("Title"), TITLE_MESSAGE);
    expect(writes(calls, "update")).toHaveLength(0);
  });

  it("links the service's date refusal to the date field and focuses it", async () => {
    install({ create: () => new Response(null, { status: 400 }) });
    family();
    fireEvent.click(await screen.findByRole("button", { name: "Add life event" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Synthetic title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save life event" }));

    expect(await screen.findByText(DATE_MESSAGE)).toBeTruthy();
    expectLinkedError(screen.getByLabelText("Date"), DATE_MESSAGE);
    await focused(() => screen.getByLabelText("Date"));
  });

  it("keeps the Save button focusable while a save is on its way, and sends one save", async () => {
    const calls = install({});
    family();
    fireEvent.click(await screen.findByRole("button", { name: "Add life event" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Synthetic title" } });
    const save = screen.getByRole("button", { name: "Save life event" });
    fireEvent.click(save);
    expect(save.getAttribute("aria-disabled")).toBe("true");
    expect(save.hasAttribute("disabled")).toBe(false);
    fireEvent.click(save);

    await focused(() => listHeading());
    expect(writes(calls, "create")).toHaveLength(1);
  });

  it("returns focus to Add life event after Cancel", async () => {
    install({});
    family();
    fireEvent.click(await screen.findByRole("button", { name: "Add life event" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await focused(() => screen.getByRole("button", { name: "Add life event" }));
  });

  it("returns focus to the row's Edit button after Cancel", async () => {
    install({ items: [event({ subject: "family" })] });
    family();
    const edit = await screen.findByRole("button", { name: /^Edit/ });
    fireEvent.click(edit);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await focused(() => edit);
  });

  it("moves focus to the heading after Retry, and to the message when it fails again", async () => {
    let attempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      if (!String(info).includes("/v1/people/life-events/list")) {
        return new Response(null, { status: 404 });
      }
      attempts += 1;
      return attempts < 3 ? new Response(null, { status: 500 }) : json(200, { items: [] });
    });
    family();
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(retry.parentElement?.className).toContain("gap-2");
    fireEvent.click(retry);
    await vi.waitFor(() => expect(attempts).toBe(2));
    await focused(() => alertWith("Failed to load life events"));

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No life events recorded")).toBeTruthy();
    await focused(() => listHeading());
  });

  for (const [label, response, message] of [
    [
      "subject_hidden",
      () => json(409, { code: "subject_hidden" }),
      "Restore the person or family first, then restore this life event.",
    ],
    [
      "an empty 409",
      () => new Response(null, { status: 409 }),
      "This life event could not be restored. It has changed, or there are already 50 life events.",
    ],
    [
      "404",
      () => new Response(null, { status: 404 }),
      "This life event can no longer be restored.",
    ],
    ["500", () => new Response(null, { status: 500 }), "Failed to restore life event"],
  ] as const) {
    it(`moves focus to the message when a restore answers ${label}`, async () => {
      install({ deleted: [event(HIDDEN)], restore: response });
      family();
      await screen.findByText("No life events recorded");
      fireEvent.change(screen.getByLabelText(/^Show life events/), {
        target: { value: "deleted" },
      });
      fireEvent.click(await screen.findByRole("button", { name: /^Restore/ }));
      expect(await screen.findByText(message)).toBeTruthy();
      await focused(() => alertWith(message));
    });
  }

  it("moves focus to the message when a delete answers 404", async () => {
    const calls = install({
      items: [event({ subject: "family" })],
      remove: () => new Response(null, { status: 404 }),
    });
    family();
    fireEvent.click(await screen.findByRole("button", { name: /^Delete/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete life event" }));

    await vi.waitFor(() => expect(writes(calls, "list")).toHaveLength(2));
    await focused(() => alertWith("This life event is no longer there."));
  });

  it("keeps focus in the dialog when a delete fails", async () => {
    install({
      items: [event({ subject: "family" })],
      remove: () => new Response(null, { status: 500 }),
    });
    family();
    fireEvent.click(await screen.findByRole("button", { name: /^Delete/ }));
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Delete life event" });
    confirm.focus();
    fireEvent.click(confirm);

    expect(await within(dialog).findByText("Failed to delete life event")).toBeTruthy();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("moves focus to the heading after an edit conflict is refreshed", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (info) => {
      const url = String(info);
      if (url.includes("/v1/people/life-events/list")) {
        return json(200, { items: [event({ subject: "family" })] });
      }
      return new Response(null, { status: url.includes("/update") ? 409 : 404 });
    });
    family();
    fireEvent.click(await screen.findByRole("button", { name: /^Edit/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Refresh" }));
    await focused(() => listHeading());
  });

  const childEvents = (ids: number[], over: Record<string, unknown> = {}) =>
    ids.map((id) => ({
      eventId: `00000000-0000-7000-8000-00000000000${id}`,
      version: 1,
      ...over,
    }));

  const rowNames = () =>
    within(screen.getByRole("table"))
      .getAllByRole("row")
      .slice(1)
      .map((row) => within(row).getAllByRole("cell")[0]?.textContent);

  it("keeps a child's event number when it moves to the Deleted filter", async () => {
    // Newest first, as a list may answer: the number follows the id, not the position.
    let items = childEvents([3, 2, 1]);
    let deleted: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (info, init) => {
      const url = String(info);
      const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
      if (url.includes("/v1/people/life-events/list")) {
        return json(200, { items: body.deleted === true ? deleted : items });
      }
      if (url.includes("/v1/people/life-events/delete")) {
        deleted = childEvents([2], { deletedAt: "2026-05-01T00:00:00.000Z" });
        items = childEvents([3, 1]);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    });
    childPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Delete life event 2 for Child 1" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete life event 2" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete life event" }));
    expect(await screen.findByText("Life event deleted")).toBeTruthy();
    await vi.waitFor(() => expect(rowNames()).toEqual(["Life event 3", "Life event 1"]));

    fireEvent.change(screen.getByLabelText(/^Show life events/), { target: { value: "deleted" } });
    expect(
      await screen.findByRole("button", { name: "Restore life event 2 for Child 1" }),
    ).toBeTruthy();
    expect(rowNames()).toEqual(["Life event 2"]);
  });
});
