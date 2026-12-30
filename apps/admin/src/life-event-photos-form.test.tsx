import { type ReactNode, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LifeEvent } from "./api";
import { CommunityProvider } from "./community";
import { LifeEventsPanel, type LifeEventsPanelProps } from "./life-events";
import { BillingStatusContext } from "./billing-status";
import { PeopleAccessContext, usePeopleAccess } from "./people-access";
import { shrinkPicture } from "./picture-shrink";
import { FakeXhr } from "./test-support/bulletins-harness";
import { chooseCommunity, installCommunitiesList } from "./test-support/communities-list";
import { ChooseCommunityControls } from "./test-support/test-shell";

vi.mock("./picture-shrink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./picture-shrink")>();
  return { ...actual, shrinkPicture: vi.fn() };
});

const SLUG = "test-community";
const HOUSEHOLD = "00000000-0000-4000-8000-000000000051";
const ADULT = "00000000-0000-4000-8000-000000000052";
const EVENT_ID = "00000000-0000-4000-8000-000000000061";

const LIST = "/v1/people/life-events/list";
const CREATE = "/v1/people/life-events/create";
const UPDATE = "/v1/people/life-events/update";
const PHOTOS = "/v1/people/life-events/photos";
const UPLOADS = "/v1/files/uploads";
const COMPLETE = "/v1/files/uploads/complete";

const BOX = "I confirm that no child can be seen in these photos.";
const BOX_HINT = "Children's photos can't be kept on life events.";
const UNCONFIRMED = "Confirm that no child can be seen in the photos, or remove them.";
const NOT_LOADED = "The photos could not be loaded. Try again.";
const NOT_UPLOADED = "A photo did not upload. Remove it, then add another.";
const UNUSABLE = "One of the photos can't be used. Remove it and add it again.";

const fileId = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;
const signed = (n: number, turn = 1) =>
  `https://bucket.example.test/${String(n)}?t=${String(turn)}`;

const event = (over: Partial<LifeEvent> = {}): LifeEvent => ({
  eventId: EVENT_ID,
  version: 3,
  title: "Silver jubilee",
  type: "anniversary",
  date: "2020-02-02",
  place: null,
  notes: null,
  subject: "family",
  photoCount: 0,
  firstPhotoUrl: null,
  ...over,
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const saved = (...ids: number[]) =>
  json(200, { photos: ids.map((n) => ({ fileId: fileId(n), url: signed(n) })) });

type Handler = () => Response | Promise<Response>;

let completed = 0;

function installApi(items: LifeEvent[], handlers: Record<string, Handler> = {}) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const all: Record<string, Handler> = {
    [LIST]: () => json(200, { items }),
    [CREATE]: () => json(200, { eventId: EVENT_ID, version: 1 }),
    [UPDATE]: () => json(200, { version: 4 }),
    [UPLOADS]: () =>
      json(200, { uploadId: "upload-1", url: "https://store.example.test/", fields: { key: "k" } }),
    [COMPLETE]: () => {
      completed += 1;
      return json(200, { fileId: fileId(100 + completed) });
    },
    ...handlers,
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (info, init) => {
    const path = new URL(String(info), "https://api.example.test").pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    calls.push({ path, body });
    const handler = all[path];
    return handler ? handler() : new Response(null, { status: 404 });
  });
  return {
    bodies: (path: string) => calls.filter((call) => call.path === path).map((call) => call.body),
    count: (path: string) => calls.filter((call) => call.path === path).length,
  };
}

let stopWriting: (mode: "suspended" | "read_only") => void = () => undefined;
const billingRefresh = vi.fn(async () => {});

/** Lets a test stop writing while the form is open. */
function Writes({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<"ok" | "suspended" | "read_only">("ok");
  stopWriting = setMode;
  const people = usePeopleAccess();
  return (
    <PeopleAccessContext.Provider
      value={{ ...people, access: { ...people.access, suspended: mode === "suspended" } }}
    >
      <BillingStatusContext.Provider
        value={{
          status: {
            state: mode === "read_only" ? "read_only" : "ok",
            trial_end: null,
            grace_until: null,
            canView: true,
            canManage: true,
          },
          readiness: "ready",
          refresh: billingRefresh,
          returnMessage: null,
        }}
      >
        {children}
      </BillingStatusContext.Provider>
    </PeopleAccessContext.Provider>
  );
}

function open(items: LifeEvent[] = [], handlers: Record<string, Handler> = {}, props = {}) {
  const api = installApi(items, handlers);
  installCommunitiesList([SLUG, "other-community"]);
  const all: LifeEventsPanelProps = {
    householdId: HOUSEHOLD,
    adults: [{ personId: ADULT, name: "Ada Lovelace" }],
    canManage: true,
    ...props,
  };
  const view = render(
    <CommunityProvider>
      <ChooseCommunityControls />
      <Writes>
        <LifeEventsPanel {...all} />
      </Writes>
    </CommunityProvider>,
  );
  return { api, ...view };
}

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const box = () => screen.getByRole("checkbox", { name: BOX }) as HTMLInputElement;
const noBox = () => expect(screen.queryByRole("checkbox", { name: BOX })).toBeNull();
const settle = () => act(async () => {});
const tiles = () => screen.queryAllByRole("group", { name: /^Photo \d+$/ });
const sources = () => tiles().map((tile) => within(tile).getByRole("img").getAttribute("src"));

async function addForm(handlers: Record<string, Handler> = {}, props = {}) {
  const opened = open([], handlers, props);
  await screen.findByText("No life events recorded");
  press("Add life event");
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Silver jubilee" } });
  return opened;
}

async function editForm(item: LifeEvent, handlers: Record<string, Handler> = {}) {
  const opened = open([item], handlers);
  press((await screen.findAllByRole("button", { name: /^Edit/ }))[0]!.getAttribute("aria-label")!);
  await settle();
  await settle();
  return opened;
}

function choose(count = 1) {
  const files = Array.from(
    { length: count },
    (_, n) => new File(["synthetic"], `synthetic-${String(n)}.png`, { type: "image/png" }),
  );
  fireEvent.change(screen.getByLabelText("Photo files"), { target: { files } });
}

/** Sends every upload that is waiting on the store. */
async function arrive(status = 204) {
  for (;;) {
    await settle();
    const waiting = FakeXhr.instances.filter((xhr) => xhr.status === 0 && xhr.body !== null);
    if (waiting.length === 0) {
      return;
    }
    await act(async () => {
      for (const xhr of waiting) {
        xhr.finish(status);
      }
    });
  }
}

async function added(count = 1) {
  choose(count);
  await arrive();
}

async function save(name = "Save life event") {
  press(name);
  await settle();
  await settle();
}

async function violations(container: Element): Promise<string[]> {
  const results = await axe.run(container, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  return results.violations.map((violation) => violation.id);
}

describe("Photos on the life event form", () => {
  let previews = 0;
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", "synthetic.access.token");
    sessionStorage.setItem("community-hub.community", SLUG);
    completed = 0;
    previews = 0;
    FakeXhr.reset();
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    // Node's own createObjectURL cannot read a jsdom file.
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:synthetic-${++previews}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.mocked(shrinkPicture).mockImplementation(() =>
      Promise.resolve({
        kind: "ok",
        file: new File(["jpeg"], "picture.jpg", { type: "image/jpeg" }),
      }),
    );
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uploads photos, asks for the confirmation and sends both", async () => {
    const { api, container } = await addForm();
    expect(screen.getByRole("group", { name: "Photos (optional)" })).toBeTruthy();
    expect(screen.getByText("The first photo is the one on the card.")).toBeTruthy();
    noBox();
    expect(await violations(container)).toEqual([]);

    await added(2);
    expect(api.bodies(UPLOADS)[0]).toEqual({
      communitySlug: SLUG,
      purpose: "life_event_photo",
      contentType: "image/jpeg",
      size: 4,
    });
    expect(sources()).toEqual(["blob:synthetic-1", "blob:synthetic-2"]);
    expect(screen.queryByLabelText(/describe/i)).toBeNull();
    expect(box().checked).toBe(false);
    expect(screen.getByText(BOX_HINT)).toBeTruthy();
    expect(await violations(container)).toEqual([]);

    await save();
    expect(api.count(CREATE)).toBe(0);
    expect(screen.getByRole("alert").textContent).toBe(UNCONFIRMED);
    expect(document.activeElement).toBe(box());
    expect(box().getAttribute("aria-invalid")).toBe("true");
    expect(await violations(container)).toEqual([]);

    fireEvent.click(box());
    await save();
    expect(api.bodies(CREATE)[0]).toMatchObject({
      householdId: HOUSEHOLD,
      photos: [fileId(101), fileId(102)],
      noChildrenConfirmed: true,
    });
  });

  it.each(["suspended", "read_only"] as const)(
    "locks the photos of an open form when %s",
    async (mode) => {
      await addForm();
      await added(2);
      choose(1);
      await arrive(500);
      act(() => {
        stopWriting(mode);
      });
      for (const name of [/^Add photos$/, /^Remove/, /^Move/, /^Try again/]) {
        expect(screen.queryAllByRole("button", { name }), String(name)).toHaveLength(0);
      }
      expect(screen.queryByLabelText("Photo files")).toBeNull();
      expect(tiles()).toHaveLength(3);
      expect(screen.getAllByRole("img")).toHaveLength(2);
      expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Silver jubilee");
    },
  );

  it.each([
    [423, UPLOADS, "This community is suspended, so nothing was changed.", 0],
    [402, UPLOADS, "Your subscription is read-only, so nothing was changed.", 1],
    [423, COMPLETE, "This community is suspended, so nothing was changed.", 0],
    [402, COMPLETE, "Your subscription is read-only, so nothing was changed.", 1],
  ])("says why an upload was refused with %i at %s", async (status, path, words, reads) => {
    billingRefresh.mockClear();
    await addForm({ [path]: () => json(status, { error: "refused" }) });
    await added();
    const card = screen.getByRole("group", { name: "Photo 1" });
    expect(within(card).getByRole("alert").textContent).toBe(words);
    expect(screen.queryByRole("button", { name: /^Try again/ })).toBeNull();
    expect(billingRefresh).toHaveBeenCalledTimes(reads);
  });

  it("sends neither key when no photo was added", async () => {
    const { api } = await addForm();
    await save();
    expect(api.bodies(CREATE)[0]).not.toHaveProperty("photos");
    expect(api.bodies(CREATE)[0]).not.toHaveProperty("noChildrenConfirmed");
  });

  it("unticks the box for each new photo and each time the form opens", async () => {
    await addForm();
    await added();
    expect(box().checked).toBe(false);
    fireEvent.click(box());
    expect(box().checked).toBe(true);
    await added();
    expect(box().checked).toBe(false);

    fireEvent.click(box());
    press("Cancel");
    press("Add life event");
    expect(tiles()).toHaveLength(0);
    noBox();
    await added();
    expect(box().checked).toBe(false);
  });

  it("reorders and removes saved photos by button, keeps focus and asks for nothing", async () => {
    const { api } = await editForm(event({ photoCount: 3, firstPhotoUrl: signed(1) }), {
      [PHOTOS]: () => saved(1, 2, 3),
    });
    expect(api.bodies(PHOTOS)).toEqual([{ communitySlug: SLUG, eventId: EVENT_ID }]);
    expect(sources()).toEqual([signed(1), signed(2), signed(3)]);
    noBox();
    expect(button("Move earlier, photo 1").disabled).toBe(true);
    expect(button("Move later, photo 3").disabled).toBe(true);

    button("Move later, photo 1").focus();
    press("Move later, photo 1");
    expect(sources()).toEqual([signed(2), signed(1), signed(3)]);
    expect(document.activeElement).toBe(button("Move later, photo 2"));
    expect(screen.getByText("Photo moved to position 2 of 3")).toBeTruthy();
    press("Move later, photo 2");
    expect(document.activeElement).toBe(button("Move earlier, photo 3"));
    press("Remove photo 1");
    expect(sources()).toEqual([signed(3), signed(1)]);
    expect(document.activeElement).toBe(button("Remove photo 1"));
    expect(screen.getByText("Photo removed")).toBeTruthy();

    await save("Save changes");
    expect(api.bodies(UPDATE)[0]).toMatchObject({ photos: [fileId(3), fileId(1)] });
    expect(api.bodies(UPDATE)[0]).not.toHaveProperty("noChildrenConfirmed");
  });

  it("sends an empty list when every photo is taken off", async () => {
    const { api } = await editForm(event({ photoCount: 1 }), { [PHOTOS]: () => saved(1) });
    press("Remove photo 1");
    expect(document.activeElement).toBe(button("Add photos"));
    await save("Save changes");
    expect(api.bodies(UPDATE)[0]).toMatchObject({ photos: [] });
  });

  it("leaves photos out when they are as saved", async () => {
    const { api } = await editForm(event({ photoCount: 2 }), { [PHOTOS]: () => saved(1, 2) });
    press("Move later, photo 1");
    press("Move earlier, photo 2");
    await save("Save changes");
    expect(api.bodies(UPDATE)[0]).not.toHaveProperty("photos");
  });

  it("asks for no photos of an event that has none", async () => {
    const { api } = await editForm(event());
    await save("Save changes");
    expect(api.count(PHOTOS)).toBe(0);
    expect(api.bodies(UPDATE)[0]).not.toHaveProperty("photos");
  });

  it("takes 12 photos and no more", async () => {
    await editForm(event({ photoCount: 11 }), {
      [PHOTOS]: () => saved(...Array.from({ length: 11 }, (_, n) => n + 1)),
    });
    expect(button("Add photos").disabled).toBe(false);
    await added(3);
    expect(tiles()).toHaveLength(12);
    expect(FakeXhr.instances).toHaveLength(1);
    expect(button("Add photos").disabled).toBe(true);
    expect(screen.getByText("You can add up to 12 photos.")).toBeTruthy();
  });

  it("says what failed beside the photo, keeps the others and tries again", async () => {
    const { api, container } = await addForm();
    await added();
    choose();
    await arrive(500);
    const failed = screen.getByRole("group", { name: "Photo 2" });
    const message = within(failed).getByRole("alert");
    expect(message.textContent).toBe("The photo could not be uploaded. Try again.");
    expect(failed.getAttribute("aria-describedby")).toBe(message.id);
    expect(tiles()).toHaveLength(2);
    expect(await violations(container)).toEqual([]);

    fireEvent.click(box());
    await save();
    expect(api.count(CREATE)).toBe(0);
    expect(screen.getByText(NOT_UPLOADED)).toBeTruthy();
    expect(document.activeElement).toBe(button("Try again, photo 2"));

    press("Try again, photo 2");
    expect(document.activeElement).toBe(button("Remove photo 2"));
    await arrive();
    expect(screen.queryByRole("alert")).toBeNull();
    await save();
    expect(api.bodies(CREATE)[0]?.photos).toEqual([fileId(101), fileId(102)]);
  });

  it("points at Remove for a file that can't be opened", async () => {
    vi.mocked(shrinkPicture).mockResolvedValue({ kind: "refused", message: "Cannot open it." });
    await addForm();
    await added();
    expect(screen.queryByRole("button", { name: /^Try again/ })).toBeNull();
    await save();
    expect(document.activeElement).toBe(button("Remove photo 1"));
  });

  it("waits for uploads before it saves", async () => {
    const { api } = await addForm();
    choose();
    await settle();
    expect(button("Save life event").getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("Photos are uploading.")).toBeTruthy();
    fireEvent.submit(screen.getByLabelText("Title").closest("form")!);
    await settle();
    expect(api.count(CREATE)).toBe(0);
    await arrive();
    expect(screen.queryByText("Photos are uploading.")).toBeNull();
  });

  it("saves the rest, without photos, while the saved ones load or when they fail", async () => {
    let answer: (response: Response) => void = () => undefined;
    let attempts = 0;
    const { api } = await editForm(event({ photoCount: 2 }), {
      [PHOTOS]: () => {
        attempts += 1;
        return attempts === 1
          ? new Promise<Response>((done) => {
              answer = done;
            })
          : saved(1, 2);
      },
      [UPDATE]: () => json(500, {}),
    });
    expect(screen.getByText("Loading photos")).toBeTruthy();
    expect(button("Add photos").disabled).toBe(true);
    await save("Save changes");
    expect(api.bodies(UPDATE)[0]).not.toHaveProperty("photos");

    await act(async () => {
      answer(json(500, {}));
    });
    await settle();
    expect(screen.getByText(NOT_LOADED)).toBeTruthy();
    expect(button("Add photos").disabled).toBe(true);
    await save("Save changes");
    expect(api.bodies(UPDATE)[1]).not.toHaveProperty("photos");

    press("Try again");
    expect(document.activeElement).toBe(screen.getByText("Photos (optional)"));
    await settle();
    await settle();
    expect(screen.queryByText(NOT_LOADED)).toBeNull();
    expect(sources()).toEqual([signed(1), signed(2)]);
    expect(button("Add photos").disabled).toBe(false);
  });

  it("keeps the photos in the form when the server refuses the save", async () => {
    const answers = [
      json(422, { error: "photo_unusable" }),
      json(422, { error: "no_children_confirmation" }),
      json(409, {}),
    ];
    const { api } = await editForm(event({ photoCount: 2 }), {
      [PHOTOS]: () => saved(1, 2),
      [UPDATE]: () => answers.shift()!,
    });
    press("Move later, photo 1");

    await save("Save changes");
    expect(screen.getByRole("alert").textContent).toBe(UNUSABLE);
    expect(tiles()).toHaveLength(2);

    // The form thinks every photo is confirmed; the server knows better.
    noBox();
    await save("Save changes");
    expect(box().checked).toBe(false);
    expect(screen.getByRole("alert").textContent).toBe(UNCONFIRMED);
    expect(document.activeElement).toBe(box());

    fireEvent.click(box());
    await save("Save changes");
    expect(api.bodies(UPDATE)[2]).toMatchObject({ noChildrenConfirmed: true });
    expect(screen.getByRole("alert").textContent).toContain("modified by someone else");
    expect(sources()).toEqual([signed(2), signed(1)]);
  });

  it("keeps the photos when the event becomes an adult's", async () => {
    const { api } = await addForm();
    await added();
    fireEvent.change(screen.getByLabelText("Who is it about"), { target: { value: ADULT } });
    expect(tiles()).toHaveLength(1);
    fireEvent.click(box());
    await save();
    expect(api.bodies(CREATE)[0]).toMatchObject({ personId: ADULT, photos: [fileId(101)] });
  });

  it("gives a child's form no Photos part", async () => {
    const { api } = open(
      [],
      {},
      { householdId: undefined, personId: ADULT, personName: "Synthetic Child", child: true },
    );
    await screen.findByText("No life events recorded");
    press("Add life event");
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Baptism" } });
    expect(screen.queryByRole("group", { name: "Photos (optional)" })).toBeNull();
    expect(screen.queryByLabelText("Photo files")).toBeNull();
    await save();
    expect(api.bodies(CREATE)[0]).not.toHaveProperty("photos");
    expect(api.bodies(CREATE)[0]).not.toHaveProperty("noChildrenConfirmed");
  });

  it.each([
    ["Cancel", () => press("Cancel")],
    ["a change of community", () => chooseCommunity("other-community")],
  ])("stops uploads and frees previews on %s", async (_name, leave) => {
    await addForm();
    await added();
    choose();
    await settle();
    await settle();
    const running = FakeXhr.instances[1]!;
    expect(running.body).not.toBeNull();
    await act(async () => {
      leave();
    });
    await settle();
    expect(running.aborted).toBe(true);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:synthetic-1");
    expect(screen.queryByRole("group", { name: "Photos (optional)" })).toBeNull();
  });

  it("stops uploads and frees previews when the panel goes away", async () => {
    const { unmount } = await addForm();
    await added();
    choose();
    await settle();
    await settle();
    unmount();
    expect(FakeXhr.instances[1]!.aborted).toBe(true);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:synthetic-1");
  });

  it("asks for an expired link once, then says the photo can't be shown", async () => {
    let turn = 0;
    const { api } = await editForm(event({ photoCount: 1 }), {
      [PHOTOS]: () => {
        turn += 1;
        return json(200, { photos: [{ fileId: fileId(1), url: signed(1, turn) }] });
      },
    });
    fireEvent.error(within(tiles()[0]!).getByRole("img"));
    await settle();
    await settle();
    expect(sources()).toEqual([signed(1, 2)]);
    fireEvent.error(within(tiles()[0]!).getByRole("img"));
    const tile = within(tiles()[0]!);
    await waitFor(() => expect(tile.getByText("This photo can't be shown.")).toBeTruthy());
    expect(api.count(PHOTOS)).toBe(2);
  });

  it("still offers Remove for saved photos that have no link", async () => {
    const { api } = await editForm(event({ photoCount: 1 }), {
      [PHOTOS]: () => json(200, { photos: [{ fileId: fileId(1), url: null }] }),
    });
    expect(screen.queryByText(NOT_LOADED)).toBeNull();
    press("Remove photo 1");
    await save("Save changes");
    expect(api.bodies(UPDATE)[0]).toMatchObject({ photos: [] });
  });

  it("lays the photos out in one column on a phone", async () => {
    await addForm();
    await added(2);
    const list = tiles()[0]!.closest("ul")!;
    expect(list.classList.contains("grid")).toBe(true);
    expect(list.classList.contains("sm:grid-cols-2")).toBe(true);
    expect(button("Remove photo 1").parentElement!.classList.contains("flex-wrap")).toBe(true);
  });

  it("has no form at all without people.manage", async () => {
    open([event({ photoCount: 1 })], {}, { canManage: false });
    await screen.findByText("Silver jubilee");
    expect(screen.queryByRole("button", { name: /^(Add|Edit)/ })).toBeNull();
  });
});
