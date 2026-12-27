import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LifeEvent } from "./api";
import { CommunityProvider } from "./community";
import { LifeEventsPanel, type LifeEventsPanelProps } from "./life-events";
import { chooseCommunity, installCommunitiesList } from "./test-support/communities-list";
import { ChooseCommunityControls } from "./test-support/test-shell";

const SLUG = "test-community";
const HOUSEHOLD = "00000000-0000-4000-8000-000000000051";
const ADULT = "00000000-0000-4000-8000-000000000052";

const LIST = "/v1/people/life-events/list";
const UPDATE = "/v1/people/life-events/update";
const RESTORE = "/v1/people/life-events/restore";
const PHOTOS = "/v1/people/life-events/photos";

const NOT_LOADED = "The photos could not be loaded. Try again.";
const BROKEN = "This photo can't be shown.";

const eventId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const signed = (name: string, turn = 1) => `https://bucket.example.test/${name}?t=${String(turn)}`;

const event = (n: number, over: Partial<LifeEvent> = {}): LifeEvent => ({
  eventId: eventId(n),
  version: 3,
  title: n === 1 ? "Silver jubilee" : "Golden jubilee",
  type: "anniversary",
  date: "2020-02-02",
  place: null,
  notes: null,
  subject: "family",
  photoCount: 1,
  firstPhotoUrl: signed(`card-${String(n)}`),
  ...over,
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const saved = (name: string, count: number, turn = 1) =>
  json(200, {
    photos: Array.from({ length: count }, (_, n) => ({
      fileId: eventId(900 + n),
      url: signed(`${name}-${String(n + 1)}`, turn),
    })),
  });

// `householdId: undefined` turns the panel into one person's.
type Props = { [K in keyof LifeEventsPanelProps]?: LifeEventsPanelProps[K] | undefined };

type Handler = (body: Record<string, unknown>) => Response | Promise<Response>;

/** An answer the test gives when it chooses. */
function later() {
  let answer: (response: Response) => void = () => undefined;
  const response = new Promise<Response>((done) => {
    answer = done;
  });
  return {
    response,
    answer: async (value: Response) => {
      await act(async () => {
        answer(value);
      });
      await settle();
    },
  };
}

function installApi(handlers: Record<string, Handler>) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (info, init) => {
    const path = new URL(String(info), "https://api.example.test").pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    calls.push({ path, body });
    const handler = handlers[path];
    return handler ? handler(body) : new Response(null, { status: 404 });
  });
  return {
    bodies: (path: string) => calls.filter((call) => call.path === path).map((call) => call.body),
    count: (path: string) => calls.filter((call) => call.path === path).length,
  };
}

function open(
  items: LifeEvent[] | (() => LifeEvent[]),
  handlers: Record<string, Handler> = {},
  props: Props = {},
) {
  const api = installApi({
    [LIST]: () => json(200, { items: typeof items === "function" ? items() : items }),
    ...handlers,
  });
  installCommunitiesList([SLUG, "other-community"]);
  const panel = (over: Props) => (
    <CommunityProvider>
      <ChooseCommunityControls />
      <LifeEventsPanel
        householdId={HOUSEHOLD}
        canManage
        canDelete
        adults={[{ personId: ADULT, name: "Ada Lovelace" }]}
        {...(over as LifeEventsPanelProps)}
      />
    </CommunityProvider>
  );
  const view = render(panel(props));
  return { api, ...view, change: (over: Props) => view.rerender(panel(over)) };
}

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const settle = () => act(async () => {});
const SEVERAL = "3 photos of Silver jubilee for Family";
const single = () => button("Photo 1 of 1, Silver jubilee");
const dialog = () => screen.getByRole("dialog");
const inDialog = () => within(dialog());
const position = () => inDialog().getByRole("status").textContent;
const shown = () => inDialog().getByRole("img").getAttribute("src");
const images = () => screen.queryAllByRole("img");

async function press_(element: HTMLElement) {
  element.focus();
  fireEvent.click(element);
  await settle();
  await settle();
}

async function violations(): Promise<string[]> {
  // The dialog is in a portal, so the whole document is checked. A component on its own has no
  // page landmarks or level-one heading.
  const results = await axe.run(document.body, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  return results.violations.map((violation) => violation.id);
}

describe("Photos on the Life Events tab", () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", "synthetic.access.token");
    sessionStorage.setItem("community-hub.community", SLUG);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows one photo as the button, and asks for the photos only when it is pressed", async () => {
    const { api } = open([event(1)], { [PHOTOS]: () => saved("full", 1) });
    const picture = await screen.findByRole("img");
    expect(picture.getAttribute("alt")).toBe("Photo 1 of 1, Silver jubilee");
    expect(picture.getAttribute("loading")).toBe("lazy");
    expect(picture.getAttribute("src")).toBe(signed("card-1"));
    for (const fixed of ["h-24", "w-32"]) {
      expect(picture.classList.contains(fixed)).toBe(true);
    }
    expect(picture.closest("button")).toBe(single());
    expect(screen.queryByRole("button", { name: /photos/ })).toBeNull();
    // The button is as tall as the picture, on a touch screen too.
    expect(single().classList.contains("h-auto")).toBe(true);
    expect(single().classList.contains("touch:h-auto")).toBe(true);
    expect(single().classList.contains("touch:h-(--ch-size-touch)")).toBe(false);
    expect(await violations()).toEqual([]);
    expect(api.count(PHOTOS)).toBe(0);

    await press_(single());
    expect(api.bodies(PHOTOS)).toEqual([{ communitySlug: SLUG, eventId: eventId(1) }]);
    expect(inDialog().getByRole("heading").textContent).toBe("Photos of Silver jubilee");
    expect(position()).toBe("Photo 1 of 1");
    expect(shown()).toBe(signed("full-1"));
    expect(inDialog().getByRole("img").getAttribute("alt")).toBe("Photo 1 of 1, Silver jubilee");
    // One photo has nowhere to go.
    expect(inDialog().queryByRole("button", { name: "Previous" })).toBeNull();
    expect(inDialog().queryByRole("button", { name: "Next" })).toBeNull();
  });

  it("shows several with a button, and moves through them without losing focus", async () => {
    open([event(1, { photoCount: 3 })], { [PHOTOS]: () => saved("full", 3) });
    const picture = await screen.findByRole("img");
    expect(picture.getAttribute("alt")).toBe("Photo 1 of 3, Silver jubilee");
    expect(picture.closest("button")).toBeNull();
    const opener = button(SEVERAL);
    expect(opener.textContent).toBe("3 photos");
    expect(await violations()).toEqual([]);

    await press_(opener);
    expect(position()).toBe("Photo 1 of 3");
    expect(inDialog().getByRole("status").getAttribute("aria-live")).toBe("polite");
    expect(await violations()).toEqual([]);
    expect(button("Previous").getAttribute("aria-disabled")).toBe("true");
    // Off looks off: the button is kept focusable, so `disabled:` never applies to it.
    for (const step of [button("Previous"), button("Next")]) {
      for (const muted of ["cursor-not-allowed", "bg-muted", "text-muted-foreground"]) {
        expect(step.classList.contains(`aria-disabled:${muted}`)).toBe(true);
      }
    }

    await press_(button("Next"));
    expect(position()).toBe("Photo 2 of 3");
    expect(shown()).toBe(signed("full-2"));
    await press_(button("Next"));
    expect(position()).toBe("Photo 3 of 3");
    expect(inDialog().getByRole("img").getAttribute("alt")).toBe("Photo 3 of 3, Silver jubilee");
    expect(button("Next").getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button("Next"));
    fireEvent.click(button("Next"));
    expect(position()).toBe("Photo 3 of 3");
    await press_(button("Previous"));
    await press_(button("Previous"));
    expect(position()).toBe("Photo 1 of 3");
    expect(document.activeElement).toBe(button("Previous"));

    press("Close");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(button(SEVERAL)));
  });

  it("names a photo by the type of an event with no title", async () => {
    open([event(1, { title: null })]);
    expect((await screen.findByRole("img")).getAttribute("alt")).toBe("Photo 1 of 1, Anniversary");
  });

  it("shows nothing for an event without photos", async () => {
    // An item from before the release has neither key.
    const bare: Partial<LifeEvent> = event(1);
    delete bare.photoCount;
    delete bare.firstPhotoUrl;
    open([bare as LifeEvent, event(2, { photoCount: 0, firstPhotoUrl: null })]);
    await screen.findByText("Silver jubilee");
    expect(screen.queryByRole("columnheader", { name: "Photos" })).toBeNull();
    expect(images()).toHaveLength(0);
    expect(screen.queryByText(BROKEN)).toBeNull();
  });

  it("leaves the cell of an event without photos empty", async () => {
    open([event(1), event(2, { photoCount: 0, firstPhotoUrl: null })]);
    await screen.findByRole("img");
    const cells = screen.getAllByRole("cell").filter((cell) => cell.dataset.label === "Photos");
    expect(cells).toHaveLength(2);
    expect(cells[1]!.childElementCount).toBe(0);
    expect(cells[1]!.classList.contains("max-sm:hidden")).toBe(true);
  });

  it("says a photo can't be shown when there is no link, and still opens the dialog", async () => {
    let attempts = 0;
    open([event(1, { firstPhotoUrl: null })], {
      [PHOTOS]: () => {
        attempts += 1;
        return attempts === 1 ? json(503, {}) : saved("full", 1);
      },
    });
    await screen.findByText(BROKEN);
    expect(images()).toHaveLength(0);
    expect(await violations()).toEqual([]);

    await press_(button(/This photo can't be shown\. Photo 1 of 1, Silver jubilee/));
    expect(inDialog().getByText(NOT_LOADED)).toBeTruthy();
    expect(await violations()).toEqual([]);
    await press_(button("Try again"));
    expect(shown()).toBe(signed("full-1"));
    expect(dialog().contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(inDialog().getByRole("status"));
  });

  it("says it is loading, and copes with photos that have gone", async () => {
    const first = later();
    open([event(1)], { [PHOTOS]: () => first.response });
    await screen.findByRole("img");
    await press_(single());
    expect(inDialog().getByText("Loading photos")).toBeTruthy();
    await first.answer(json(200, { photos: [] }));
    expect(inDialog().getByText("There are no photos to show.")).toBeTruthy();
    expect(inDialog().queryByRole("button", { name: "Next" })).toBeNull();
  });

  it("asks once for new card links, without reloading the list on screen", async () => {
    const renewal = later();
    let reads = 0;
    const { api } = open([], {
      [LIST]: () => {
        reads += 1;
        return reads === 1
          ? json(200, { items: [event(1), event(2)] })
          : (renewal.response as Promise<Response>);
      },
    });
    await screen.findByText("Silver jubilee");
    press("Add life event");
    const title = screen.getByLabelText("Title");
    fireEvent.change(title, { target: { value: "Half written" } });
    title.focus();
    const table = screen.getByRole("table");

    for (const picture of images()) {
      fireEvent.error(picture);
    }
    await settle();
    expect(api.count(LIST)).toBe(2);
    expect(screen.getByRole("table")).toBe(table);

    await renewal.answer(
      json(200, {
        items: [
          event(1, { firstPhotoUrl: signed("card-1", 2) }),
          event(2, { firstPhotoUrl: signed("card-2", 2) }),
        ],
      }),
    );
    expect(images().map((picture) => picture.getAttribute("src"))).toEqual([
      signed("card-1", 2),
      signed("card-2", 2),
    ]);
    expect(screen.getByRole("table")).toBe(table);
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Half written");
    expect(document.activeElement).toBe(title);

    fireEvent.error(images()[0]!);
    await settle();
    expect(screen.getByText(BROKEN)).toBeTruthy();
    expect(images()).toHaveLength(1);
    expect(api.count(LIST)).toBe(2);
    expect(api.count(PHOTOS)).toBe(0);
  });

  const linkless = (...urls: (string | null)[]) =>
    json(200, { photos: urls.map((url, n) => ({ fileId: eventId(900 + n), url })) });

  it("treats photos with no link at all as not loaded, and tries again", async () => {
    let attempts = 0;
    open([event(1, { photoCount: 2, firstPhotoUrl: null })], {
      [PHOTOS]: () => {
        attempts += 1;
        return attempts === 1 ? linkless(null, null) : saved("full", 2);
      },
    });
    await screen.findByText(BROKEN);
    await press_(button("2 photos of Silver jubilee for Family"));
    expect(inDialog().getByRole("alert").textContent).toContain(NOT_LOADED);
    expect(inDialog().queryByText(BROKEN)).toBeNull();
    await press_(button("Try again"));
    expect(shown()).toBe(signed("full-1"));
    expect(position()).toBe("Photo 1 of 2");
  });

  it("shows the photos when some have a link", async () => {
    open([event(1, { photoCount: 2 })], { [PHOTOS]: () => linkless(null, signed("full-2")) });
    await screen.findByRole("img");
    await press_(button("2 photos of Silver jubilee for Family"));
    expect(inDialog().queryByRole("alert")).toBeNull();
    expect(inDialog().getByText(BROKEN)).toBeTruthy();
    await press_(button("Next"));
    expect(shown()).toBe(signed("full-2"));
  });

  it("keeps what is on screen when renewed links all come back missing", async () => {
    let attempts = 0;
    open([event(1, { photoCount: 2 })], {
      [PHOTOS]: () => {
        attempts += 1;
        return attempts === 1 ? saved("full", 2) : linkless(null, null);
      },
    });
    await screen.findByRole("img");
    await press_(button("2 photos of Silver jubilee for Family"));
    await press_(button("Next"));
    fireEvent.error(inDialog().getByRole("img"));
    await settle();
    await settle();
    expect(attempts).toBe(2);
    expect(inDialog().queryByRole("alert")).toBeNull();
    expect(position()).toBe("Photo 2 of 2");
    await press_(button("Previous"));
    expect(shown()).toBe(signed("full-1"));
  });

  it("renews the dialog's links once through the photos route", async () => {
    let turn = 0;
    const { api } = open([event(1)], { [PHOTOS]: () => saved("full", 1, ++turn) });
    await screen.findByRole("img");
    await press_(single());
    fireEvent.error(inDialog().getByRole("img"));
    await settle();
    await settle();
    expect(shown()).toBe(signed("full-1", 2));
    fireEvent.error(inDialog().getByRole("img"));
    await settle();
    expect(inDialog().getByText(BROKEN)).toBeTruthy();
    expect(api.count(PHOTOS)).toBe(2);
    expect(api.count(LIST)).toBe(1);
  });

  it.each([1, 0])("keeps focus in the dialog when a renewal leaves %i photo", async (left) => {
    let attempts = 0;
    open([event(1, { photoCount: 3 })], {
      [PHOTOS]: () => {
        attempts += 1;
        return saved("full", attempts === 1 ? 3 : left);
      },
    });
    await screen.findByRole("img");
    await press_(button(SEVERAL));
    await press_(button("Next"));
    expect(document.activeElement).toBe(button("Next"));
    fireEvent.error(inDialog().getByRole("img"));
    await settle();
    await settle();
    expect(inDialog().queryByRole("button", { name: "Next" })).toBeNull();
    expect(document.activeElement).toBe(inDialog().getByRole("status"));
    expect(position()).toBe(left === 1 ? "Photo 1 of 1" : "");
  });

  it("never shows one event's late photos under another's title", async () => {
    const first = later();
    const second = later();
    open([event(1), event(2)], {
      [PHOTOS]: (body) => (body.eventId === eventId(1) ? first.response : second.response),
    });
    await screen.findByText("Golden jubilee");
    await press_(single());
    press("Close");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await press_(button("Photo 1 of 1, Golden jubilee"));
    await second.answer(saved("second", 1));
    await first.answer(saved("first", 3));
    expect(inDialog().getByRole("heading").textContent).toBe("Photos of Golden jubilee");
    expect(shown()).toBe(signed("second-1"));
    expect(position()).toBe("Photo 1 of 1");
  });

  it("drops a late answer after the dialog is closed", async () => {
    const first = later();
    open([event(1)], { [PHOTOS]: () => first.response });
    await screen.findByRole("img");
    await press_(single());
    press("Close");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await first.answer(saved("first", 1));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["community", () => chooseCommunity("other-community")],
    ["person", null],
  ])("closes, and drops a late answer, when the %s changes", async (_name, leave) => {
    const first = later();
    const view = open(
      [event(1)],
      { [PHOTOS]: () => first.response },
      { householdId: undefined, personId: ADULT, personName: "Ada Lovelace" },
    );
    await screen.findByRole("img");
    await press_(single());
    await act(async () => {
      if (leave) {
        leave();
      } else {
        view.change({ householdId: undefined, personId: eventId(77), personName: "Grace" });
      }
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await first.answer(saved("first", 1));
    expect(screen.queryByRole("dialog")).toBeNull();
    // The button that opened it went with the list.
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.activeElement?.textContent).toMatch(/Life events/);
  });

  it("shows only the count in the Deleted list, and the photo again after a restore", async () => {
    let restored = false;
    open([], {
      [LIST]: (body) =>
        body.deleted === true
          ? json(200, {
              items: restored
                ? []
                : [
                    event(1, {
                      photoCount: 3,
                      firstPhotoUrl: null,
                      deletedAt: "2026-05-01T00:00:00Z",
                    }),
                    event(2, { firstPhotoUrl: null, deletedAt: "2026-05-01T00:00:00Z" }),
                  ],
            })
          : json(200, { items: restored ? [event(1, { photoCount: 3 })] : [] }),
      [RESTORE]: () => {
        restored = true;
        return new Response(null, { status: 204 });
      },
    });
    await screen.findByText("No life events recorded");
    fireEvent.change(screen.getByLabelText(/^Show life events/), { target: { value: "deleted" } });
    expect(await screen.findByText("3 photos")).toBeTruthy();
    expect(screen.getByText("1 photo")).toBeTruthy();
    expect(images()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /photo/i })).toBeNull();
    expect(screen.queryByText(BROKEN)).toBeNull();

    press("Restore Silver jubilee for Family");
    await screen.findByText("No deleted life events");
    fireEvent.change(screen.getByLabelText(/^Show life events/), { target: { value: "current" } });
    expect((await screen.findByRole("img")).getAttribute("src")).toBe(signed("card-1"));
    expect(button(SEVERAL)).toBeTruthy();
  });

  it("shows the new first photo and count after a save", async () => {
    let changed = false;
    open(
      () => [
        changed
          ? event(1, { photoCount: 1, firstPhotoUrl: signed("new") })
          : event(1, { photoCount: 2 }),
      ],
      {
        [PHOTOS]: () => saved("full", 2),
        [UPDATE]: () => {
          changed = true;
          return json(200, { version: 4 });
        },
      },
    );
    await screen.findByRole("img");
    // An old link that would not load is forgotten with the old list.
    fireEvent.error(screen.getByRole("img"));
    await settle();
    fireEvent.error(screen.getByRole("img"));
    await settle();
    expect(screen.getByText(BROKEN)).toBeTruthy();

    press("Edit Silver jubilee for Family");
    await settle();
    await settle();
    press("Remove photo 1");
    press("Save changes");
    await waitFor(() => expect(single()).toBeTruthy());
    expect(screen.getByRole("img").getAttribute("src")).toBe(signed("new"));
  });

  it("shows the photo in a person's list", async () => {
    const personEvent = event(1);
    delete personEvent.subject;
    open(
      [personEvent],
      {},
      {
        householdId: undefined,
        personId: ADULT,
        personName: "Ada Lovelace",
      },
    );
    expect((await screen.findByRole("img")).getAttribute("src")).toBe(signed("card-1"));
    expect(single()).toBeTruthy();
  });

  it("keeps the dialog and its picture within a phone's screen", async () => {
    open([event(1, { photoCount: 3 })], { [PHOTOS]: () => saved("full", 3) });
    await screen.findByRole("img");
    await press_(button(SEVERAL));
    expect(dialog().classList.contains("w-[92vw]")).toBe(true);
    const picture = inDialog().getByRole("img");
    for (const bound of ["max-w-full", "max-h-full", "object-contain"]) {
      expect(picture.classList.contains(bound)).toBe(true);
    }
    expect(button("Next").parentElement!.classList.contains("flex-wrap")).toBe(true);
  });
});
