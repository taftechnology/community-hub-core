import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpsWebsiteTemplate } from "@community-hub/contracts/website-templates";

import {
  DIALOG_CANCEL_LABEL,
  NO_TEMPLATES_MESSAGE,
  TEMPLATE_BUSY_MESSAGE,
  TEMPLATE_CHANGE_FAILED_MESSAGE,
  TEMPLATE_CHECK_FAILED_MESSAGE,
  TEMPLATE_COVER_INVALID_MESSAGE,
  TEMPLATE_COVER_LABEL,
  TEMPLATE_COVER_REMOVE_LABEL,
  TEMPLATE_CURRENT_COVER_MESSAGE,
  TEMPLATE_DELETE_CONFIRM_LABEL,
  TEMPLATE_DELETE_DESCRIPTION,
  TEMPLATE_DELETED_MESSAGE,
  TEMPLATE_EDIT_TITLE,
  TEMPLATE_FILE_LABEL,
  TEMPLATE_FILE_MISSING_MESSAGE,
  TEMPLATE_FILE_TOO_LARGE_MESSAGE,
  TEMPLATE_FILE_TYPE_MESSAGE,
  TEMPLATE_GUIDE_LINK_LABEL,
  TEMPLATE_NAME_INVALID_MESSAGE,
  TEMPLATE_NAME_LABEL,
  TEMPLATE_CHECKING_MESSAGE,
  TEMPLATE_SAVED_MESSAGE,
  TEMPLATE_STATE_FAILED,
  TEMPLATE_STATE_READY,
  TEMPLATE_UPLOAD_LABEL,
  TEMPLATE_UPLOAD_STOPPED_MESSAGE,
  TEMPLATE_UPLOAD_SUBMIT_LABEL,
  TEMPLATE_UPLOADED_MESSAGE,
  TEMPLATES_HEADING,
  TEMPLATES_LOAD_ERROR_MESSAGE,
  TEMPLATES_NOT_SET_UP_MESSAGE,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

const BASE = "/v1/ops/website-templates";
const ID = "0190a000-0000-7000-8000-000000000001";
const PIECE = 1024 * 1024;

const template = (over: Partial<OpsWebsiteTemplate> = {}): OpsWebsiteTemplate => ({
  id: ID,
  name: "Parish",
  fileName: "parish.zip",
  state: "ready",
  problem: null,
  detail: null,
  hasCover: false,
  createdAt: "2026-12-31T00:00:00.000Z",
  updatedAt: "2026-12-31T00:00:00.000Z",
  ...over,
});
const library = (...templates: OpsWebsiteTemplate[]) => ({
  status: 200,
  body: { setUp: true, templates },
});

function show(role: string, routes: StubRoutes = {}) {
  const deps = stubDeps({
    "GET /v1/ops/me": { status: 200, body: { roles: [role] } },
    [`POST ${BASE}/list`]: library(),
    [`POST ${BASE}/start`]: { status: 201, body: { id: ID } },
    [`POST ${BASE}/piece`]: () => new Response(null, { status: 204 }),
    [`POST ${BASE}/finish`]: () => new Response(null, { status: 204 }),
    [`POST ${BASE}/update`]: () => new Response(null, { status: 204 }),
    [`POST ${BASE}/delete`]: () => new Response(null, { status: 204 }),
    ...routes,
  });
  const sent = (name: string) =>
    deps.calls
      .filter((call) => call.path === `${BASE}/${name}`)
      .map((call) => call.body as Record<string, unknown>);
  return { ...renderAt("#/website-templates", deps), sent };
}

function type(dialog: HTMLElement, label: string, value: string) {
  fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
}

/** A form with everything it needs, for a zip of the given bytes. */
async function filled(bytes: Uint8Array<ArrayBuffer> = Uint8Array.from([80, 75, 3, 4])) {
  const dialog = await openDialog();
  fireEvent.change(within(dialog).getByLabelText(TEMPLATE_FILE_LABEL), {
    target: { files: [new File([bytes], "parish.zip")] },
  });
  type(dialog, TEMPLATE_NAME_LABEL, " Parish ");
  return dialog;
}

/** jsdom draws nothing, so the pictures are stood in for. */
function stubPictures() {
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ width: 2400, height: 1200, close: () => undefined })),
  );
  const context = { fillRect: vi.fn(), drawImage: vi.fn(), fillStyle: "" };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) =>
    done(new Blob([Uint8Array.from([255, 216, 255])])),
  );
  return context;
}

async function openDialog(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: TEMPLATE_UPLOAD_LABEL }));
  return screen.findByRole("dialog", { name: TEMPLATE_UPLOAD_LABEL });
}

function choose(
  dialog: HTMLElement,
  name: string,
  {
    size,
    type = "",
    label = TEMPLATE_FILE_LABEL,
  }: { size?: number; type?: string; label?: string } = {},
) {
  const file = new File(["x"], name, { type });
  if (size !== undefined) Object.defineProperty(file, "size", { value: size });
  fireEvent.change(within(dialog).getByLabelText(label), {
    target: { files: [file] },
  });
}

function submit(dialog: HTMLElement) {
  // The Upload button belongs to the form by its `form` attribute, which one test checks.
  fireEvent.submit(dialog.querySelector("form")!);
}

describe("Website templates", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("starts with no templates and offers the upload to an admin", async () => {
    const { container } = show("platform_admin");
    expect(await screen.findByRole("heading", { level: 1, name: TEMPLATES_HEADING })).toBeTruthy();
    expect(await screen.findByText(NO_TEMPLATES_MESSAGE)).toBeTruthy();
    expect(screen.getByRole("button", { name: TEMPLATE_UPLOAD_LABEL })).toBeTruthy();
    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  it("lets support look but not upload, and sends security to the directory", async () => {
    const support = show("platform_support");
    expect(await screen.findByText(NO_TEMPLATES_MESSAGE)).toBeTruthy();
    expect(screen.queryByRole("button", { name: TEMPLATE_UPLOAD_LABEL })).toBeNull();
    support.unmount();

    show("platform_security");
    await waitFor(() => expect(window.location.hash).toBe("#/"));
    expect(screen.queryByText(NO_TEMPLATES_MESSAGE)).toBeNull();
  });

  it("links to the public guide in a new tab, and closes with nothing kept", async () => {
    show("platform_admin");
    let dialog = await openDialog();
    const link = within(dialog).getByRole("link", { name: new RegExp(TEMPLATE_GUIDE_LINK_LABEL) });
    expect(link.getAttribute("href")).toBe("https://dash.jellycube.app/docs/templates");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");

    fireEvent.change(within(dialog).getByLabelText(TEMPLATE_NAME_LABEL), {
      target: { value: "Half typed" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: DIALOG_CANCEL_LABEL }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    dialog = await openDialog();
    const name = within(dialog).getByLabelText(TEMPLATE_NAME_LABEL) as HTMLInputElement;
    expect(name.value).toBe("");
  });

  it("refuses a missing file, another kind of file, one that is too large, and no name", async () => {
    const { sent } = show("platform_admin");
    const dialog = await openDialog();
    expect(
      within(dialog)
        .getByRole("button", { name: TEMPLATE_UPLOAD_SUBMIT_LABEL })
        .getAttribute("form"),
    ).toBe(dialog.querySelector("form")!.id);
    submit(dialog);
    expect(within(dialog).getByText(TEMPLATE_FILE_MISSING_MESSAGE)).toBeTruthy();
    expect(within(dialog).getByText(TEMPLATE_NAME_INVALID_MESSAGE)).toBeTruthy();

    choose(dialog, "parish.rar");
    submit(dialog);
    expect(within(dialog).getByText(TEMPLATE_FILE_TYPE_MESSAGE)).toBeTruthy();

    choose(dialog, "parish.zip", { size: 64 * 1024 * 1024 + 1 });
    submit(dialog);
    expect(within(dialog).getByText(TEMPLATE_FILE_TOO_LARGE_MESSAGE)).toBeTruthy();
    expect(sent("start")).toEqual([]);
  });

  it("takes a cover image or none, refuses another kind of file, and lets it be removed", async () => {
    show("platform_admin");
    const dialog = await openDialog();
    const cover = { label: TEMPLATE_COVER_LABEL };
    choose(dialog, "cover.gif", { ...cover, type: "image/gif" });
    expect(within(dialog).getByText(TEMPLATE_COVER_INVALID_MESSAGE)).toBeTruthy();
    choose(dialog, "cover.png", { ...cover, type: "image/png", size: 2 * 1024 * 1024 + 1 });
    expect(within(dialog).getByText(TEMPLATE_COVER_INVALID_MESSAGE)).toBeTruthy();

    choose(dialog, "cover.png", { ...cover, type: "image/png" });
    expect(within(dialog).queryByText(TEMPLATE_COVER_INVALID_MESSAGE)).toBeNull();
    expect(within(dialog).getByText("cover.png")).toBeTruthy();
    const results = await axe.run(dialog, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: TEMPLATE_COVER_REMOVE_LABEL }));
    expect(within(dialog).queryByText("cover.png")).toBeNull();
  });

  it("sends the name and every byte of the zip, then shows it being checked", async () => {
    const { sent } = show("platform_admin", {
      [`POST ${BASE}/list`]: [library(), library(template({ state: "checking" }))],
    });
    const bytes = new Uint8Array(PIECE + 3).fill(7);
    submit(await filled(bytes));

    expect(await screen.findByText(TEMPLATE_UPLOADED_MESSAGE)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent("start")).toEqual([
      {
        name: "Parish",
        fileName: "parish.zip",
        sizeBytes: PIECE + 3,
        cover: null,
      },
    ]);
    const pieces = sent("piece");
    expect(pieces.map(({ id, position }) => [id, position])).toEqual([
      [ID, 0],
      [ID, 1],
    ]);
    const received = Buffer.concat(pieces.map((p) => Buffer.from(p.bytes as string, "base64")));
    expect(received.equals(bytes)).toBe(true);
    expect(sent("finish")).toEqual([{ id: ID }]);

    expect(await screen.findByRole("heading", { level: 3, name: "Parish" })).toBeTruthy();
    expect(screen.getByText(TEMPLATE_CHECKING_MESSAGE)).toBeTruthy();
  });

  it("sends the cover as a smaller JPEG, and says when it can't be read as a picture", async () => {
    const context = stubPictures();
    const { sent } = show("platform_admin");
    const cover = { label: TEMPLATE_COVER_LABEL, type: "image/png" };
    let dialog = await filled();
    choose(dialog, "cover.png", cover);
    submit(dialog);
    await screen.findByText(TEMPLATE_UPLOADED_MESSAGE);
    expect(sent("start")[0]?.cover).toBe(Buffer.from([255, 216, 255]).toString("base64"));
    expect(context.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 1200, 600);

    vi.mocked(createImageBitmap).mockRejectedValue(new Error("synthetic"));
    dialog = await filled();
    choose(dialog, "cover.png", cover);
    submit(dialog);
    expect(await within(dialog).findByText(TEMPLATE_COVER_INVALID_MESSAGE)).toBeTruthy();
    expect(sent("start")).toHaveLength(1);
  });

  it("shows saved templates with their cover, state and what went wrong", async () => {
    const context = stubPictures();
    const { container, sent } = show("platform_support", {
      [`POST ${BASE}/list`]: library(
        template({ hasCover: true }),
        template({
          id: "0190a000-0000-7000-8000-000000000002",
          name: "Chapel",
          state: "failed",
          problem: "check_failed",
          detail: "The index page is missing.",
        }),
      ),
      [`POST ${BASE}/cover`]: { status: 200, body: { cover: "/9j/" } },
    });
    await screen.findByRole("heading", { level: 3, name: "Chapel" });
    expect(screen.getByText(TEMPLATE_STATE_READY)).toBeTruthy();
    expect(screen.getByText(TEMPLATE_STATE_FAILED)).toBeTruthy();
    expect(
      screen.getByText(`${TEMPLATE_CHECK_FAILED_MESSAGE} The index page is missing.`),
    ).toBeTruthy();
    await waitFor(() => expect(context.drawImage).toHaveBeenCalledOnce());
    expect(sent("cover")).toEqual([{ id: ID }]);
    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  it("shows a template that is being checked as busy, with nothing to change on it yet", async () => {
    const { container } = show("platform_admin", {
      [`POST ${BASE}/list`]: library(template({ state: "sending" })),
    });
    const card = (await screen.findByRole("heading", { level: 3, name: "Parish" })).closest("li")!;
    const status = within(card).getByRole("status");
    expect(within(status).getByText(TEMPLATE_CHECKING_MESSAGE)).toBeTruthy();
    expect(status.querySelector(".animate-spin")).toBeTruthy();
    expect(within(card).queryAllByRole("button")).toEqual([]);
    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  it("offers no changes to support", async () => {
    show("platform_support", { [`POST ${BASE}/list`]: library(template()) });
    const card = (await screen.findByRole("heading", { level: 3, name: "Parish" })).closest("li")!;
    expect(within(card).queryAllByRole("button")).toEqual([]);
  });

  it("edits the name with a ticket, and offers no other file", async () => {
    const { sent } = show("platform_admin", {
      [`POST ${BASE}/list`]: [library(template()), library(template({ name: "Chapel" }))],
      [`POST ${BASE}/update`]: [
        { status: 503, body: { error: "unreachable" } },
        () => new Response(null, { status: 204 }),
      ],
    });
    fireEvent.click(await screen.findByRole("button", { name: "Edit Parish" }));
    const dialog = await screen.findByRole("dialog", { name: TEMPLATE_EDIT_TITLE });
    expect(within(dialog).queryByLabelText(TEMPLATE_FILE_LABEL)).toBeNull();
    const name = within(dialog).getByLabelText(TEMPLATE_NAME_LABEL) as HTMLInputElement;
    expect(name.value).toBe("Parish");
    type(dialog, TEMPLATE_NAME_LABEL, " ");
    submit(dialog);
    expect(within(dialog).getByText(TEMPLATE_NAME_INVALID_MESSAGE)).toBeTruthy();
    expect(within(dialog).getByText(TICKET_INVALID_MESSAGE)).toBeTruthy();
    expect(sent("update")).toEqual([]);

    type(dialog, TEMPLATE_NAME_LABEL, " Chapel ");
    type(dialog, TICKET_LABEL, "OPS-1234");
    const results = await axe.run(dialog, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations).toEqual([]);
    submit(dialog);
    expect(await within(dialog).findByText(TEMPLATE_CHANGE_FAILED_MESSAGE)).toBeTruthy();
    submit(dialog);
    expect(await screen.findByText(TEMPLATE_SAVED_MESSAGE)).toBeTruthy();
    // No cover in the body: the one it has stays.
    expect(sent("update")[1]).toEqual({ id: ID, ticketReference: "OPS-1234", name: "Chapel" });
    expect(await screen.findByRole("heading", { level: 3, name: "Chapel" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("replaces the cover or takes it away, and reads the new one", async () => {
    stubPictures();
    const later = "2026-12-31T01:00:00.000Z";
    const { sent } = show("platform_admin", {
      [`POST ${BASE}/list`]: [
        library(template({ hasCover: true })),
        library(template({ hasCover: true, updatedAt: later })),
      ],
      [`POST ${BASE}/cover`]: { status: 200, body: { cover: "/9j/" } },
    });
    const open = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Edit Parish" }));
      const dialog = await screen.findByRole("dialog", { name: TEMPLATE_EDIT_TITLE });
      type(dialog, TICKET_LABEL, "OPS-1234");
      return dialog;
    };
    const removeCover = (dialog: HTMLElement) =>
      fireEvent.click(within(dialog).getByRole("button", { name: TEMPLATE_COVER_REMOVE_LABEL }));

    let dialog = await open();
    choose(dialog, "new.png", { label: TEMPLATE_COVER_LABEL, type: "image/png" });
    const before = sent("cover").length;
    submit(dialog);
    await waitFor(() => expect(sent("update")).toHaveLength(1));
    expect(sent("update")[0]?.cover).toBe(Buffer.from([255, 216, 255]).toString("base64"));
    await waitFor(() => expect(sent("cover").length).toBeGreaterThan(before));

    // Taking back the new picture shows the saved one again. A second click takes that away.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    dialog = await open();
    choose(dialog, "new.png", { label: TEMPLATE_COVER_LABEL, type: "image/png" });
    removeCover(dialog);
    expect(within(dialog).getByText(TEMPLATE_CURRENT_COVER_MESSAGE)).toBeTruthy();
    removeCover(dialog);
    expect(within(dialog).queryByText(TEMPLATE_CURRENT_COVER_MESSAGE)).toBeNull();
    submit(dialog);
    await waitFor(() => expect(sent("update")).toHaveLength(2));
    expect(sent("update")[1]?.cover).toBeNull();
  });

  it("deletes only after a confirmation that says live websites are safe", async () => {
    const { sent } = show("platform_admin", {
      [`POST ${BASE}/list`]: [library(template()), library()],
      [`POST ${BASE}/delete`]: [
        { status: 503, body: { error: "unreachable" } },
        () => new Response(null, { status: 204 }),
      ],
    });
    const ask = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Delete Parish" }));
      return screen.findByRole("dialog", { name: "Delete Parish?" });
    };
    let dialog = await ask();
    expect(within(dialog).getByText(TEMPLATE_DELETE_DESCRIPTION)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: DIALOG_CANCEL_LABEL }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent("delete")).toEqual([]);

    dialog = await ask();
    const confirm = within(dialog).getByRole("button", { name: TEMPLATE_DELETE_CONFIRM_LABEL });
    fireEvent.click(confirm);
    expect(await within(dialog).findByText(TEMPLATE_CHANGE_FAILED_MESSAGE)).toBeTruthy();
    fireEvent.click(confirm);
    expect(await screen.findByText(TEMPLATE_DELETED_MESSAGE)).toBeTruthy();
    expect(sent("delete")).toEqual([{ id: ID }, { id: ID }]);
    expect(await screen.findByText(NO_TEMPLATES_MESSAGE)).toBeTruthy();
  });

  it("asks again while a template is being checked, and stops when it is ready", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { sent } = show("platform_support", {
        [`POST ${BASE}/list`]: [
          library(template({ state: "checking" })),
          { status: 503, body: { error: "unavailable" } },
          library(template()),
        ],
      });
      await screen.findByText(TEMPLATE_CHECKING_MESSAGE);
      await vi.advanceTimersByTimeAsync(5_000);
      // One failed read keeps the list on the screen.
      expect(screen.getByText(TEMPLATE_CHECKING_MESSAGE)).toBeTruthy();
      await waitFor(() => expect(sent("list")).toHaveLength(2));
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await screen.findByText(TEMPLATE_STATE_READY)).toBeTruthy();
      const reads = sent("list").length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sent("list")).toHaveLength(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the form when the upload is refused or stops, and asks again for a lost piece", async () => {
    let lost = true;
    const { sent } = show("platform_admin", {
      [`POST ${BASE}/start`]: [
        { status: 409, body: { error: "busy" } },
        { status: 500 },
        { status: 201, body: { id: ID } },
      ],
      [`POST ${BASE}/piece`]: () => {
        const status = lost ? 503 : 204;
        lost = false;
        return new Response(null, { status });
      },
    });
    const dialog = await filled();
    submit(dialog);
    expect(await within(dialog).findByText(TEMPLATE_BUSY_MESSAGE)).toBeTruthy();
    submit(dialog);
    expect(await within(dialog).findByText(TEMPLATE_UPLOAD_STOPPED_MESSAGE)).toBeTruthy();
    submit(dialog);
    expect(await screen.findByText(TEMPLATE_UPLOADED_MESSAGE, {}, { timeout: 3_000 })).toBeTruthy();
    expect(sent("piece")).toHaveLength(2);
  });

  it("stops sending when it is cancelled", async () => {
    let answer: (response: Response) => void = () => undefined;
    const { sent } = show("platform_admin", {
      [`POST ${BASE}/piece`]: () => new Promise<Response>((resolve) => (answer = resolve)),
    });
    const dialog = await filled(new Uint8Array(PIECE + 1));
    submit(dialog);
    await waitFor(() => expect(sent("piece")).toHaveLength(1));
    expect(within(dialog).getByRole("progressbar")).toBeTruthy();
    const button = within(dialog).getByRole("button", { name: TEMPLATE_UPLOAD_SUBMIT_LABEL });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: DIALOG_CANCEL_LABEL }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    answer(new Response(null, { status: 204 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent("piece")).toHaveLength(1);
    expect(sent("finish")).toEqual([]);
  });

  it("offers another try when the list can't be read, and no upload where Jellycube isn't set up", async () => {
    show("platform_admin", {
      [`POST ${BASE}/list`]: [
        { status: 503, body: { error: "unavailable" } },
        { status: 200, body: { setUp: false, templates: [] } },
      ],
    });
    expect(await screen.findByText(TEMPLATES_LOAD_ERROR_MESSAGE)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: TRY_AGAIN_BUTTON_LABEL }));
    expect(await screen.findByText(TEMPLATES_NOT_SET_UP_MESSAGE)).toBeTruthy();
    expect(screen.queryByRole("button", { name: TEMPLATE_UPLOAD_LABEL })).toBeNull();
  });
});
