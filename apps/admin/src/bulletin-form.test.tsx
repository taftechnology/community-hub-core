import "./test-support/prosemirror-dom";

import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  cleanup,
  detailOf,
  FakeXhr,
  FILES_COMPLETE,
  FILES_UPLOADS,
  GET,
  installApi,
  json,
  LIST,
  listBody,
  makeRow,
  renderBulletins,
  SAVE,
  SLUG,
} from "./test-support/bulletins-harness";

type EditorInstance = Parameters<
  NonNullable<import("@community-hub/ui/rich-text-editor").RichTextEditorProps["onEditorReady"]>
>[0];

const captured = vi.hoisted(() => ({ editor: null as EditorInstance | null }));

vi.mock("@community-hub/ui/rich-text-editor", async (importOriginal) => {
  const React = await import("react");
  const actual = await importOriginal<typeof import("@community-hub/ui/rich-text-editor")>();
  const Wrapped = React.forwardRef<
    import("@community-hub/ui/rich-text-editor").RichTextEditorHandle,
    import("@community-hub/ui/rich-text-editor").RichTextEditorProps
  >((props, ref) =>
    React.createElement(actual.RichTextEditor, {
      ...props,
      ref,
      onEditorReady: (ed) => {
        captured.editor = ed;
        props.onEditorReady?.(ed);
      },
    }),
  );
  return { ...actual, RichTextEditor: Wrapped };
});

const FILE_ID = "11111111-1111-4111-8111-111111111111";
const UPLOAD_ID = "22222222-2222-4222-8222-222222222222";
const PRESIGN = {
  uploadId: UPLOAD_ID,
  url: "https://uploads.example.test/",
  fields: { key: "uploads/abc", policy: "p", "x-amz-signature": "s" },
  expiresAt: "2026-12-06T01:00:00.000Z",
};

function pdf(name = "bulletin.pdf", size = 2048): File {
  const file = new File(["x"], name, { type: "application/pdf" });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

function choose(file: File) {
  fireEvent.change(screen.getByLabelText("PDF file"), { target: { files: [file] } });
}

async function openCreate(extra: Parameters<typeof installApi>[0] = {}) {
  const api = installApi({ [LIST]: () => json(200, listBody([])), ...extra });
  const rendered = renderBulletins();
  await screen.findByText("No bulletins yet");
  fireEvent.click(screen.getAllByRole("button", { name: "Create bulletin" })[0]!);
  await screen.findByLabelText("Title");
  return Object.assign(api, { container: rendered.container });
}

async function uploaded(api: Awaited<ReturnType<typeof openCreate>>) {
  choose(pdf());
  await waitFor(() => expect(FakeXhr.instances).toHaveLength(1));
  await act(async () => {
    FakeXhr.instances[0]!.finish(204);
  });
  await screen.findByText(/bulletin\.pdf/);
  return api;
}

const uploadHandlers = {
  [FILES_UPLOADS]: () => json(200, PRESIGN),
  [FILES_COMPLETE]: () => json(200, { fileId: FILE_ID }),
};

describe("Bulletin form", () => {
  beforeEach(() => {
    sessionStorage.clear();
    FakeXhr.reset();
    captured.editor = null;
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("requires a title", async () => {
    const api = await openCreate();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Enter a title")).toBeTruthy();
    expect(api.calledPaths()).not.toContain(SAVE);
  });

  it("refuses a title over 255 characters and accepts exactly 255", async () => {
    const api = await openCreate();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "a".repeat(256) } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("The title must be 255 characters or fewer")).toBeTruthy();
    expect(api.calledPaths()).not.toContain(SAVE);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "a".repeat(255) } });
    expect(screen.queryByText("The title must be 255 characters or fewer")).toBeNull();
  });

  it("refuses a .png before any request and says why", async () => {
    const api = await openCreate();
    const before = api.calls.length;
    choose(new File(["x"], "picture.png", { type: "image/png" }));
    expect(await screen.findByText("Only PDF files can be uploaded")).toBeTruthy();
    expect(api.calls.length).toBe(before);
    expect(FakeXhr.instances).toHaveLength(0);
  });

  it("refuses a 60 MB file before any request and says why", async () => {
    const api = await openCreate();
    const before = api.calls.length;
    choose(pdf("big.pdf", 60 * 1024 * 1024));
    expect(await screen.findByText("The file is larger than 50 MB")).toBeTruthy();
    expect(api.calls.length).toBe(before);
    expect(FakeXhr.instances).toHaveLength(0);
  });

  it("shows progress while uploading and sends only the presigned URL and fields, with the file last", async () => {
    await openCreate(uploadHandlers);
    choose(pdf());
    await waitFor(() => expect(FakeXhr.instances).toHaveLength(1));
    const xhr = FakeXhr.instances[0]!;
    act(() => xhr.progress(512, 2048));
    expect(screen.getByRole("progressbar", { name: "Upload progress" }).getAttribute("value")).toBe(
      "25",
    );
    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe(PRESIGN.url);
    expect(xhr.headers).toEqual([]);
    expect([...xhr.body!.keys()]).toEqual(["key", "policy", "x-amz-signature", "file"]);
    expect(xhr.body!.get("key")).toBe("uploads/abc");
  });

  it("asks for the upload with the purpose, type and size, and nothing about the name", async () => {
    const api = await openCreate(uploadHandlers);
    choose(pdf("secret name.pdf", 4096));
    await waitFor(() => expect(api.calledPaths()).toContain(FILES_UPLOADS));
    expect(api.calls.find((c) => c.path === FILES_UPLOADS)!.body).toEqual({
      communitySlug: SLUG,
      purpose: "bulletin_pdf",
      contentType: "application/pdf",
      size: 4096,
    });
  });

  it("can cancel an upload: the request is aborted and the file is never completed", async () => {
    const api = await openCreate(uploadHandlers);
    choose(pdf());
    await waitFor(() => expect(FakeXhr.instances).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Cancel upload" }));
    expect(FakeXhr.instances[0]!.aborted).toBe(true);
    await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
    expect(api.calledPaths()).not.toContain(FILES_COMPLETE);
    expect(screen.getByLabelText("PDF file")).toBeTruthy();
  });

  it("shows the server's reason when it rejects the file", async () => {
    await openCreate({
      [FILES_UPLOADS]: () => json(200, PRESIGN),
      [FILES_COMPLETE]: () => json(422, { error: "file_rejected", reason: "type" }),
    });
    choose(pdf());
    await waitFor(() => expect(FakeXhr.instances).toHaveLength(1));
    await act(async () => {
      FakeXhr.instances[0]!.finish(204);
    });
    expect(await screen.findByText("Only PDF files can be uploaded")).toBeTruthy();
  });

  it("shows a size reason from the server too", async () => {
    await openCreate({
      [FILES_UPLOADS]: () => json(422, { error: "file_rejected", reason: "size" }),
    });
    choose(pdf());
    expect(await screen.findByText("The file is larger than 50 MB")).toBeTruthy();
    expect(FakeXhr.instances).toHaveLength(0);
  });

  it("saves a PDF bulletin with the checked file id", async () => {
    const api = await openCreate({
      ...uploadHandlers,
      [SAVE]: () => json(200, detailOf(makeRow({ title: "Advent" }))),
    });
    await uploaded(api);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Advent" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.calledPaths()).toContain(SAVE));
    const body = api.calls.find((c) => c.path === SAVE)!.body;
    expect(body).toMatchObject({
      communitySlug: SLUG,
      title: "Advent",
      kind: "pdf",
      fileId: FILE_ID,
      status: "draft",
    });
    expect(body).not.toHaveProperty("html");
    expect(body).not.toHaveProperty("id");
    expect(typeof body.timeZone).toBe("string");
    expect(await screen.findByText("Bulletin saved")).toBeTruthy();
  });

  it("will not save a PDF bulletin that has no PDF yet", async () => {
    const api = await openCreate();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Advent" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Upload a PDF")).toBeTruthy();
    expect(api.calledPaths()).not.toContain(SAVE);
  });

  it("Write in the app hides the upload and shows the editor", async () => {
    await openCreate();
    expect(screen.getByLabelText("PDF file")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Write in the app" }));
    expect(screen.queryByLabelText("PDF file")).toBeNull();
    expect(screen.getByLabelText("Bulletin text")).toBeTruthy();
  });

  it("sends the picked date and time as publishAt (ISO) and publishDate, only for Publish", async () => {
    const api = await openCreate({ [SAVE]: () => json(200, detailOf(makeRow())) });
    fireEvent.click(screen.getByRole("radio", { name: "Write in the app" }));
    expect(screen.queryByLabelText("Publish date")).toBeNull();
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "publish" } });
    fireEvent.change(screen.getByLabelText("Publish date"), { target: { value: "2026-12-20" } });
    fireEvent.change(screen.getByLabelText("Publish time"), { target: { value: "09:30" } });
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Advent" } });
    await waitFor(() => expect(captured.editor).not.toBeNull());
    act(() => {
      captured.editor!.commands.setContent("<p>Hello parish</p>");
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.calledPaths()).toContain(SAVE));
    const body = api.calls.find((c) => c.path === SAVE)!.body;
    expect(body).toMatchObject({
      kind: "text",
      status: "publish",
      publishDate: "2026-12-20",
      publishAt: new Date("2026-12-20T09:30").toISOString(),
    });
    expect(String(body.html)).toContain("Hello parish");
  });

  it("a draft sends no date, and the date fields come back only for Publish", async () => {
    const api = await openCreate({ [SAVE]: () => json(200, detailOf(makeRow())) });
    fireEvent.click(screen.getByRole("radio", { name: "Write in the app" }));
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "publish" } });
    fireEvent.change(screen.getByLabelText("Publish date"), { target: { value: "2026-12-20" } });
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "draft" } });
    expect(screen.queryByLabelText("Publish date")).toBeNull();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Advent" } });
    await waitFor(() => expect(captured.editor).not.toBeNull());
    act(() => {
      captured.editor!.commands.setContent("<p>Hello</p>");
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.calledPaths()).toContain(SAVE));
    const body = api.calls.find((c) => c.path === SAVE)!.body;
    expect(body).not.toHaveProperty("publishAt");
    expect(body).not.toHaveProperty("publishDate");
  });

  it("a server error shows a banner and keeps what was typed", async () => {
    const api = await openCreate({ ...uploadHandlers, [SAVE]: () => json(500) });
    await uploaded(api);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Advent" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("The bulletin could not be saved. Try again.")).toBeTruthy();
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Advent");
    expect(screen.getByText(/bulletin\.pdf/)).toBeTruthy();
  });

  it("editing loads the bulletin by id from state and sends that id on save", async () => {
    const row = makeRow({ title: "Easter Bulletin" });
    const api = installApi({
      [LIST]: () => json(200, listBody([row])),
      [GET]: () => json(200, detailOf(row, { fileId: FILE_ID })),
      [SAVE]: () => json(200, detailOf(row, { fileId: FILE_ID })),
    });
    renderBulletins();
    await screen.findByText("Easter Bulletin");
    fireEvent.click(screen.getByRole("button", { name: "Edit Easter Bulletin" }));
    await waitFor(() =>
      expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Easter Bulletin"),
    );
    expect(api.calls.find((c) => c.path === GET)!.body).toEqual({
      communitySlug: SLUG,
      id: row.id,
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.calledPaths()).toContain(SAVE));
    const body = api.calls.find((c) => c.path === SAVE)!.body;
    expect(body).toMatchObject({
      id: row.id,
      kind: "pdf",
      fileId: FILE_ID,
      status: "publish",
      publishDate: row.publishDate,
    });
    expect(typeof body.publishAt).toBe("string");
  });

  it("passes axe with every control showing", async () => {
    const { container } = await openCreate();
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "publish" } });
    const results = await axe.run(container);
    expect(results.violations).toEqual([]);
    fireEvent.click(screen.getByRole("radio", { name: "Write in the app" }));
    const text = await axe.run(container);
    expect(text.violations).toEqual([]);
  });
});
