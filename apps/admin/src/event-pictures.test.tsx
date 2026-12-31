import { type ReactNode, useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EventForm } from "./event-form";
import { type EventDetail, type EventPicture, getEvent } from "./events-api";
import { BillingStatusContext } from "./billing-status";
import { PeopleAccessContext, usePeopleAccess } from "./people-access";
import { shrinkPicture } from "./picture-shrink";
import { beginSupportSession } from "./support-session";
import { FakeXhr } from "./test-support/bulletins-harness";
import {
  cleanup,
  CREATE,
  detailOf,
  GET,
  installApi,
  json,
  makeEvent,
  SLUG,
  UPDATE,
  type Handler,
} from "./test-support/events-harness";

vi.mock("./picture-shrink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./picture-shrink")>();
  return { ...actual, shrinkPicture: vi.fn() };
});

const UPLOADS = "/v1/files/uploads";
const COMPLETE = "/v1/files/uploads/complete";
const BOX = "I confirm that no child can be seen in these pictures.";
const UNCONFIRMED = "Confirm that no child can be seen in the pictures, or remove them.";
const ONLY_COMMUNITY =
  "Someone at the community must confirm these pictures and publish the event.";
const HIDDEN = "Only the community can see this picture until it is confirmed.";
const BROKEN = "This picture can't be shown. Reload the page to see it again.";
const NOT_UPLOADED = "A picture did not upload. Remove it, then add another.";

const fileId = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;
const signed = (n: number, turn = 1) =>
  `https://bucket.example.test/${String(n)}?t=${String(turn)}`;

const picture = (n: number, over: Partial<EventPicture> = {}): EventPicture => ({
  fileId: fileId(n),
  alt: `Picture ${String(n)} words`,
  confirmed: true,
  url: signed(n),
  ...over,
});

let completed = 0;

const uploads: Record<string, Handler> = {
  [UPLOADS]: () =>
    json(200, { uploadId: "upload-1", url: "https://store.example.test/", fields: { key: "k" } }),
  [COMPLETE]: () => {
    completed += 1;
    return json(200, { fileId: fileId(100 + completed) });
  },
};

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const heading = () => screen.getAllByRole("heading")[0]!.textContent;
const box = () => screen.getByRole("checkbox", { name: BOX }) as HTMLInputElement;

const settle = () => act(async () => {});

function choose(label: "Banner file" | "Gallery files", count = 1) {
  const files = Array.from(
    { length: count },
    (_, n) => new File(["synthetic"], `synthetic-${String(n)}.png`, { type: "image/png" }),
  );
  fireEvent.change(screen.getByLabelText(label), { target: { files } });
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

async function added(label: "Banner file" | "Gallery files", count = 1) {
  choose(label, count);
  await arrive();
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

/** A stored event, opened at the Media step. */
async function open(over: Partial<EventDetail> = {}, handlers: Record<string, Handler> = {}) {
  const detail: EventDetail = {
    ...detailOf(makeEvent({ title: "Parish Fete", status: "published" })),
    ...over,
  };
  const api = installApi({
    [GET]: () => json(200, detail),
    [UPDATE]: () => json(200, detail),
    ...uploads,
    ...handlers,
  });
  const view = render(
    <Writes>
      <EventForm
        communitySlug={SLUG}
        editingId={detail.id}
        onSaved={vi.fn()}
        onCancel={vi.fn()}
        timeZone="Australia/Sydney"
      />
    </Writes>,
  );
  await screen.findByDisplayValue(detail.title);
  for (let step = 0; step < 4; step += 1) {
    press("Next");
  }
  expect(heading()).toBe("Media");
  return { api, detail, ...view };
}

const altOf = (name: string) =>
  within(screen.getByRole("group", { name })).getByLabelText(
    "Describe this picture",
  ) as HTMLInputElement;

const order = () =>
  screen.queryAllByRole("group", { name: /^Picture \d+$/ }).map((group) => {
    return (within(group).getByLabelText("Describe this picture") as HTMLInputElement).value;
  });

describe("Event pictures", () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", "test-token");
    completed = 0;
    FakeXhr.reset();
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    // Node's own createObjectURL cannot read a jsdom file.
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:synthetic");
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

  it("uploads the redrawn picture, describes it and saves it", async () => {
    const { api } = await open({ status: "draft" });
    await added("Banner file");
    expect(api.bodies(UPLOADS)).toEqual([
      { communitySlug: SLUG, purpose: "event_picture", contentType: "image/jpeg", size: 4 },
    ]);
    fireEvent.change(altOf("Banner"), { target: { value: "  Tables under trees " } });
    await added("Gallery files", 2);
    press("Save draft");
    await waitFor(() => expect(api.count(UPDATE)).toBe(1));
    expect(api.bodies(UPDATE)[0]).toMatchObject({
      banner: { fileId: fileId(101), alt: "Tables under trees" },
      gallery: [
        { fileId: fileId(102), alt: null },
        { fileId: fileId(103), alt: null },
      ],
    });
    expect(api.bodies(UPDATE)[0]).not.toHaveProperty("noChildrenConfirmed");
  });

  it("leaves the picture keys out when nothing about the pictures changed", async () => {
    const { api } = await open({ banner: picture(1), gallery: [picture(2)] });
    press("Next");
    expect(screen.queryByRole("checkbox", { name: BOX })).toBeNull();
    press("Save changes");
    await waitFor(() => expect(api.count(UPDATE)).toBe(1));
    expect(api.bodies(UPDATE)[0]).not.toHaveProperty("banner");
    expect(api.bodies(UPDATE)[0]).not.toHaveProperty("gallery");
  });

  it.each(["suspended", "read_only"] as const)(
    "locks the pictures of an open form when %s",
    async (mode) => {
      await open({ status: "draft", banner: picture(1), gallery: [picture(2)] });
      await added("Gallery files");
      choose("Gallery files");
      await arrive(500);
      fireEvent.change(altOf("Picture 2"), { target: { value: "Typed words" } });
      act(() => {
        stopWriting(mode);
      });
      for (const name of [/^Add pictures$/, /banner$/i, /^Remove/, /^Move/, /^Try again/]) {
        expect(screen.queryAllByRole("button", { name }), String(name)).toHaveLength(0);
      }
      expect(screen.queryByLabelText("Gallery files")).toBeNull();
      expect(screen.getByRole("group", { name: "Banner" })).toBeTruthy();
      expect(order()).toEqual(["Picture 2 words", "Typed words", ""]);
      expect(screen.getAllByRole("img").length).toBeGreaterThanOrEqual(3);
    },
  );

  it.each([
    [423, UPLOADS, "This community is suspended, so nothing was changed.", 0],
    [402, UPLOADS, "Your subscription is read-only, so nothing was changed.", 1],
    [423, COMPLETE, "This community is suspended, so nothing was changed.", 0],
    [402, COMPLETE, "Your subscription is read-only, so nothing was changed.", 1],
  ])("says why an upload was refused with %i at %s", async (status, path, words, reads) => {
    billingRefresh.mockClear();
    await open({ status: "draft" }, { [path]: () => json(status, { error: "refused" }) });
    await added("Gallery files");
    const card = screen.getByRole("group", { name: "Picture 1" });
    expect(within(card).getByRole("alert").textContent).toBe(words);
    expect(screen.queryByRole("button", { name: /^Try again/ })).toBeNull();
    expect(billingRefresh).toHaveBeenCalledTimes(reads);
  });

  it("removes a banner", async () => {
    const { api } = await open({ status: "draft", banner: picture(1) });
    press("Remove banner");
    expect(document.activeElement).toBe(button("Choose banner"));
    press("Save draft");
    await waitFor(() => expect(api.count(UPDATE)).toBe(1));
    expect(api.bodies(UPDATE)[0]).toMatchObject({ banner: null });
    expect(api.bodies(UPDATE)[0]).not.toHaveProperty("gallery");
  });

  it("reorders and removes by button, and keeps focus", async () => {
    const { api } = await open({ status: "draft", gallery: [picture(1), picture(2), picture(3)] });
    expect(button("Move earlier, picture 1").disabled).toBe(true);
    expect(button("Move later, picture 3").disabled).toBe(true);

    button("Move later, picture 1").focus();
    press("Move later, picture 1");
    expect(order()).toEqual(["Picture 2 words", "Picture 1 words", "Picture 3 words"]);
    expect(document.activeElement).toBe(button("Move later, picture 2"));
    expect(screen.getByText("Picture moved to position 2 of 3")).toBeTruthy();
    // At the end its own button is off, so focus goes to the other one.
    press("Move later, picture 2");
    expect(document.activeElement).toBe(button("Move earlier, picture 3"));

    press("Remove picture 1");
    expect(order()).toEqual(["Picture 3 words", "Picture 1 words"]);
    expect(document.activeElement).toBe(button("Remove picture 1"));
    press("Remove picture 2");
    expect(document.activeElement).toBe(button("Remove picture 1"));
    press("Remove picture 1");
    expect(document.activeElement).toBe(button("Add pictures"));
    press("Save draft");
    await waitFor(() => expect(api.count(UPDATE)).toBe(1));
    expect(api.bodies(UPDATE)[0]).toMatchObject({ gallery: [] });
  });

  it("takes 12 gallery pictures and no more", async () => {
    await open({ gallery: Array.from({ length: 11 }, (_, n) => picture(n + 1)) });
    expect(button("Add pictures").disabled).toBe(false);
    await added("Gallery files", 3);
    expect(order()).toHaveLength(12);
    expect(FakeXhr.instances).toHaveLength(1);
    expect(button("Add pictures").disabled).toBe(true);
    expect(screen.getByText("You can add up to 12 pictures.")).toBeTruthy();
  });

  it("says what failed beside the picture, keeps the others and tries again", async () => {
    const { api } = await open({ status: "draft" });
    await added("Gallery files");
    choose("Gallery files");
    await arrive(500);
    const failed = screen.getByRole("group", { name: "Picture 2" });
    const message = within(failed).getByRole("alert");
    expect(message.textContent).toBe("The picture could not be uploaded. Try again.");
    expect(failed.getAttribute("aria-describedby")).toBe(message.id);
    expect(order()).toHaveLength(2);

    press("Next");
    press("Save draft");
    await settle();
    expect(api.count(UPDATE)).toBe(0);
    expect(heading()).toBe("Media");
    expect(document.activeElement).toBe(button("Try again, picture 2"));

    press("Try again, picture 2");
    await arrive();
    expect(screen.queryByRole("alert")).toBeNull();
    press("Save draft");
    await waitFor(() => expect(api.count(UPDATE)).toBe(1));
    expect(api.bodies(UPDATE)[0]?.gallery).toHaveLength(2);
  });

  it("says why a picture can't be opened and keeps the banner there was", async () => {
    vi.mocked(shrinkPicture).mockResolvedValue({ kind: "refused", message: "Cannot open it." });
    const { api } = await open({ status: "draft", banner: picture(1) });
    choose("Banner file");
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Cannot open it.");
    expect(screen.queryByRole("button", { name: /Try again/ })).toBeNull();
    expect(altOf("Banner").value).toBe("Picture 1 words");
    expect(api.count(UPLOADS)).toBe(0);
    press("Dismiss");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.activeElement).toBe(button("Change banner"));
  });

  it("keeps focus on a button that stays while a new banner is tried again", async () => {
    await open({ status: "draft", banner: picture(1) });
    choose("Banner file");
    await arrive(500);
    press("Try again, new banner");
    expect(document.activeElement).toBe(button("Change banner"));
    await arrive();
    expect(document.activeElement).toBe(button("Change banner"));
    expect(screen.queryByRole("group", { name: "New banner" })).toBeNull();
  });

  it("holds Next, Save draft and Publish until the uploads finish", async () => {
    const { api } = await open({ status: "draft" });
    choose("Gallery files");
    await settle();
    expect(screen.getByText("Uploading")).toBeTruthy();
    for (const name of ["Next", "Save draft"]) {
      expect(button(name).getAttribute("aria-disabled")).toBe("true");
      press(name);
    }
    expect(heading()).toBe("Media");
    expect(api.count(UPDATE)).toBe(0);
    await arrive();
    press("Next");
    expect(heading()).toBe("Publish Settings");
  });

  it("The box is unticked when the form opens", async () => {
    const draft = { status: "draft" as const, banner: picture(1, { confirmed: false }) };
    await open(draft);
    press("Next");
    expect(box().checked).toBe(false);
    expect(screen.getByText("Pictures on your website can be seen by anyone.")).toBeTruthy();
    fireEvent.click(box());
    cleanup();
    await open(draft);
    press("Next");
    expect(box().checked).toBe(false);
  });

  it("asks for the box before publishing, and again after a new picture", async () => {
    const { api } = await open({ status: "draft", banner: picture(1, { confirmed: false }) });
    press("Next");
    press("Publish event");
    await settle();
    expect(api.count(UPDATE)).toBe(0);
    const error = screen.getByText(UNCONFIRMED);
    expect(box().getAttribute("aria-invalid")).toBe("true");
    expect(box().getAttribute("aria-describedby")).toContain(error.id);
    expect(document.activeElement).toBe(box());
    expect(error.getAttribute("role")).toBe("alert");

    fireEvent.click(box());
    expect(screen.queryByText(UNCONFIRMED)).toBeNull();
    press("Previous");
    await added("Gallery files");
    press("Next");
    expect(box().checked).toBe(false);
    fireEvent.click(box());
    press("Publish event");
    await waitFor(() => expect(api.count(UPDATE)).toBe(1));
    expect(api.bodies(UPDATE)[0]).toMatchObject({ noChildrenConfirmed: true });
  });

  it("asks for the box when a picture is added to a published event", async () => {
    await open({ banner: picture(1) });
    await added("Gallery files");
    press("Next");
    expect(box().checked).toBe(false);
  });

  it("asks for the box on a new event with a picture", async () => {
    const api = installApi({
      [CREATE]: () => json(200, detailOf(makeEvent())),
      ...uploads,
    });
    render(
      <EventForm
        communitySlug={SLUG}
        editingId={null}
        onSaved={vi.fn()}
        onCancel={vi.fn()}
        timeZone="Australia/Sydney"
      />,
    );
    const type = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    type("Event title", "Parish Fete");
    type("Description", "Stalls and games.");
    type("Categories", "Social");
    fireEvent.keyDown(screen.getByLabelText("Categories"), { key: "Enter" });
    press("Next");
    type("Start date", "2026-03-08");
    type("Start time", "11:30");
    type("End date", "2026-03-08");
    type("End time", "14:30");
    press("Next");
    type("Address", "12 Church St");
    type("City", "Sydney");
    type("State", "NSW");
    type("Postcode", "2000");
    press("Next");
    press("Next");
    await added("Banner file");
    press("Next");
    press("Publish event");
    await settle();
    expect(api.count(CREATE)).toBe(0);
    fireEvent.click(box());
    press("Publish event");
    await waitFor(() => expect(api.count(CREATE)).toBe(1));
    expect(api.bodies(CREATE)[0]).toMatchObject({
      banner: { fileId: fileId(101), alt: null },
      noChildrenConfirmed: true,
    });
    expect(api.bodies(CREATE)[0]).not.toHaveProperty("gallery");
  });

  it("shows the server's own refusals where they belong", async () => {
    let answer = { status: 422, error: "confirm_no_children" };
    const { api } = await open(
      { banner: picture(1) },
      { [UPDATE]: () => json(answer.status, { error: answer.error }) },
    );
    press("Next");
    press("Save changes");
    expect(await screen.findByText(UNCONFIRMED)).toBeTruthy();
    expect(box().checked).toBe(false);

    fireEvent.click(box());
    answer = { status: 502, error: "pictures_failed" };
    press("Save changes");
    expect(await screen.findByText("The pictures could not be published. Try again.")).toBeTruthy();
    answer = { status: 422, error: "picture_invalid" };
    press("Save changes");
    expect(
      await screen.findByText("A picture could not be used. Remove it and add it again."),
    ).toBeTruthy();
    expect(heading()).toBe("Media");
    expect(api.count(UPDATE)).toBe(3);
  });

  it("reads the event once more when a private link has run out, then says so", async () => {
    let turn = 0;
    const detail = detailOf(makeEvent({ title: "Parish Fete" }), {
      banner: picture(1),
      gallery: [picture(2)],
    });
    const { api } = await open(detail, {
      [GET]: () => {
        turn += 1;
        return json(200, {
          ...detail,
          banner: picture(1, { url: signed(1, turn) }),
          gallery: [picture(2, { url: signed(2, turn) })],
        });
      },
    });
    const images = () => screen.getAllByRole("img") as HTMLImageElement[];
    await act(async () => {
      for (const image of images()) {
        fireEvent.error(image);
      }
    });
    await waitFor(() => expect(images()[0]!.src).toBe(signed(1, 2)));
    expect(api.count(GET)).toBe(2);
    fireEvent.error(images()[0]!);
    expect(
      screen.getByText("This picture can't be shown. Reload the page to see it again."),
    ).toBeTruthy();
    expect(images()).toHaveLength(1);
    expect(api.count(GET)).toBe(2);
  });

  it("moves to the card's own button when a failed picture can't be tried again", async () => {
    vi.mocked(shrinkPicture).mockResolvedValue({ kind: "refused", message: "Cannot open it." });
    const { api } = await open({ status: "draft" });
    choose("Gallery files");
    await settle();
    press("Next");
    press("Save draft");
    await settle();
    expect(heading()).toBe("Media");
    expect(screen.getByText(NOT_UPLOADED)).toBeTruthy();
    expect(document.activeElement).toBe(button("Remove picture 1"));
    press("Remove picture 1");

    choose("Banner file");
    await settle();
    press("Next");
    press("Save draft");
    await settle();
    expect(document.activeElement).toBe(button("Dismiss"));
    expect(api.count(UPDATE)).toBe(0);
  });

  it("stops a banner's upload when another is chosen over it", async () => {
    const { api } = await open({ status: "draft" });
    choose("Banner file");
    await settle();
    choose("Banner file");
    await arrive();
    expect(FakeXhr.instances.map((xhr) => xhr.aborted)).toEqual([true, false]);
    expect(api.count(COMPLETE)).toBe(1);
    press("Save draft");
    await waitFor(() => expect(api.count(UPDATE)).toBe(1));
    expect(api.bodies(UPDATE)[0]).toMatchObject({ banner: { fileId: fileId(101) } });
  });

  it("says a picture with no link can't be shown", async () => {
    await open({ banner: picture(1, { url: null }), gallery: [] });
    const banner = screen.getByRole("group", { name: "Banner" });
    expect(within(banner).getByText(BROKEN)).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("reads an answer without banner or gallery as no pictures, and refuses a malformed one", async () => {
    const old: Record<string, unknown> = { ...detailOf(makeEvent()) };
    delete old.banner;
    delete old.gallery;
    let body: unknown = old;
    installApi({ [GET]: () => json(200, body) });
    const read = () => getEvent(SLUG, String(old.id), "Australia/Sydney", () => true);
    expect(await read()).toMatchObject({ kind: "ok", data: { banner: null, gallery: [] } });
    for (const bad of [
      { banner: "x" },
      { gallery: null },
      { gallery: [{ fileId: fileId(1) }] },
      { banner: { ...picture(1), url: 5 } },
    ]) {
      body = { ...old, ...bad };
      expect((await read()).kind, JSON.stringify(bad)).not.toBe("ok");
    }
  });

  describe("in a support session", () => {
    const support = () => {
      beginSupportSession("support-token", { slug: SLUG, name: "Parish Test" });
    };
    const unconfirmed = () => picture(1, { confirmed: false, url: null });

    it("has no box, and Publish stops at the words that say who confirms", async () => {
      support();
      const { api } = await open({ status: "draft", banner: unconfirmed() });
      expect(screen.getByText(HIDDEN)).toBeTruthy();
      press("Next");
      expect(screen.queryByRole("checkbox", { name: BOX })).toBeNull();
      const words = screen.getByText(ONLY_COMMUNITY);
      expect(words.getAttribute("role")).toBeNull();
      press("Publish event");
      await settle();
      expect(document.activeElement).toBe(screen.getByText(ONLY_COMMUNITY));
      expect(screen.getByRole("alert").textContent).toBe(ONLY_COMMUNITY);
      expect(api.count(UPDATE)).toBe(0);
      press("Save draft");
      await waitFor(() => expect(api.count(UPDATE)).toBe(1));
      expect(api.bodies(UPDATE)[0]).not.toHaveProperty("noChildrenConfirmed");
    });

    it("stops for a picture the operator added, and saves one left alone", async () => {
      support();
      const { api } = await open({ banner: picture(1) });
      expect(screen.queryByText(HIDDEN)).toBeNull();
      press("Next");
      expect(screen.queryByText(ONLY_COMMUNITY)).toBeNull();
      press("Save changes");
      await waitFor(() => expect(api.count(UPDATE)).toBe(1));
      cleanup();

      const again = await open({ banner: picture(1) });
      await added("Gallery files");
      press("Next");
      press("Save changes");
      await settle();
      expect(again.api.count(UPDATE)).toBe(0);
      expect(document.activeElement).toBe(screen.getByText(ONLY_COMMUNITY));
    });

    it("says a confirmed picture with no link can't be shown", async () => {
      support();
      await open({ banner: picture(1, { url: null }) });
      expect(screen.getByText(BROKEN)).toBeTruthy();
      expect(screen.queryByText(HIDDEN)).toBeNull();
    });
  });

  it("has no axe violations on the Media step or with the box", async () => {
    const { container } = await open({
      status: "draft",
      banner: picture(1, { confirmed: false }),
      gallery: [picture(2), picture(3)],
    });
    choose("Gallery files");
    await arrive(500);
    const scan = async () =>
      (await axe.run(container, { rules: { "color-contrast": { enabled: false } } })).violations;
    expect(await scan()).toEqual([]);
    press("Remove picture 3");
    press("Next");
    press("Publish event");
    await settle();
    expect(await scan()).toEqual([]);
  });
});
