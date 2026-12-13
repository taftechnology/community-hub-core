import "./test-support/prosemirror-dom";

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import fs from "node:fs";
import path from "node:path";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NoticeForm } from "./notice-form";
import type { NoticeDetail, NoticeRow } from "./notices-api";
import { chooseCommunity, communitiesLoaded } from "./test-support/communities-list";
import {
  both,
  browserZone,
  cleanup,
  deferred,
  detailOf,
  type Handler,
  installApi,
  json,
  LIST,
  listBody,
  makeNotice,
  manageOnly,
  OTHER_SLUG,
  renderNotices,
  SLUG,
} from "./test-support/notices-harness";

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

const GET = "/v1/engagement/notices/get";
const CREATE = "/v1/engagement/notices/create";
const UPDATE = "/v1/engagement/notices/update";
const VIEW = "/v1/engagement/notices/view";

const STALE_TEXT = "This notice was changed by someone else. Reload to see the latest.";
const APPROVAL_NOTE =
  "Saving sends this notice for approval. It will not show publicly until it is approved.";
const HINT =
  "Notices are shown on your website and app. Do not include a child's name or other personal details.";
const HTTPS_TEXT = "Enter an address that starts with https://";

// One fixed instant. 23:30 on 14 March in UTC is already 15 March in Sydney and still 14 March in
// Los Angeles, so a zone bug shows.
const NOW = new Date("2026-03-14T23:30:00.000Z");
const SYDNEY = "Australia/Sydney";
const LOS_ANGELES = "America/Los_Angeles";

function detail(over: Partial<NoticeDetail> = {}): NoticeDetail {
  const { html, link, approvedAt, rejectReason, ...rest } = over;
  const row = makeNotice({
    title: "Fete Update",
    category: "event",
    priority: "high",
    publishDate: "2026-02-10",
    expiryDate: "2026-03-14",
    ...rest,
  });
  return {
    ...detailOf(row, {
      html: html ?? "<p>The fete moves to the hall.</p>",
      link: link === undefined ? "https://example.org/fete" : link,
    }),
    ...(approvedAt === undefined ? {} : { approvedAt }),
    ...(rejectReason === undefined ? {} : { rejectReason }),
  };
}

function renderForm(
  over: Partial<Parameters<typeof NoticeForm>[0]> = {},
): Parameters<typeof NoticeForm>[0] {
  const props: Parameters<typeof NoticeForm>[0] = {
    communitySlug: SLUG,
    editingId: null,
    canApprove: false,
    onSaved: vi.fn(),
    onCancel: vi.fn(),
    now: () => NOW,
    timeZone: SYDNEY,
    ...over,
  };
  render(<NoticeForm {...props} />);
  return props;
}

async function setDescription(html: string): Promise<void> {
  await waitFor(() => expect(captured.editor).not.toBeNull());
  act(() => {
    captured.editor!.commands.setContent(html);
  });
}

function titleInput(): HTMLInputElement {
  return screen.getByLabelText("Title") as HTMLInputElement;
}

function type(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function submit(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

async function fillValid(): Promise<void> {
  type("Title", "Fete Update");
  await setDescription("<p>The fete moves to the hall.</p>");
}

function descriptionBox(): HTMLElement {
  return screen.getByRole("textbox", { name: "Description" });
}

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

const SAVED = detail();

describe("Notice form", () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", "test-token");
    captured.editor = null;
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("fields", () => {
    it("pin 90: shows the fields in the spec's order, with the hints", () => {
      renderForm();
      const order = [
        screen.getByLabelText("Title"),
        screen.getByLabelText("Publish date"),
        screen.getByLabelText("Expiry date"),
        descriptionBox(),
        screen.getByLabelText("Link"),
        screen.getByLabelText("Category"),
        screen.getByLabelText("Priority"),
        screen.getByRole("switch", { name: "Active" }),
      ];
      for (let i = 1; i < order.length; i += 1) {
        const before = order[i - 1]!;
        const after = order[i]!;
        expect(
          before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING,
          `${String(i)}`,
        ).toBeTruthy();
      }
      expect(screen.getByText("The notice stops showing after this date.")).toBeTruthy();
      expect(screen.getByText("Starts with https://")).toBeTruthy();
      expect(screen.getByText(HINT)).toBeTruthy();
      expect(descriptionBox().getAttribute("aria-describedby")).toContain(
        screen.getByText(HINT).id,
      );
    });

    it("pin 90: the title counter counts code points, not UTF-16 units", () => {
      renderForm();
      expect(screen.getByText("0 of 30")).toBeTruthy();
      type("Title", "\u{1F600}".repeat(12));
      expect(titleInput().value).toBe("\u{1F600}".repeat(12));
      expect(screen.getByText("12 of 30")).toBeTruthy();
      // Thirty of them are thirty characters, although they are sixty UTF-16 units.
      type("Title", "\u{1F600}".repeat(30));
      expect(Array.from(titleInput().value)).toHaveLength(30);
      expect(screen.getByText("30 of 30")).toBeTruthy();
    });

    it("pin 90: a 31st character is blocked", () => {
      renderForm();
      type("Title", "a".repeat(30));
      expect(titleInput().value).toHaveLength(30);
      type("Title", "a".repeat(31));
      expect(titleInput().value).toBe("a".repeat(30));
      expect(screen.getByText("30 of 30")).toBeTruthy();
      expect(screen.queryByText(/of 255/)).toBeNull();
    });

    it("pin 90: Publish date defaults to today from the injected clock, in the browser zone", () => {
      renderForm({ timeZone: SYDNEY });
      expect((screen.getByLabelText("Publish date") as HTMLInputElement).value).toBe("2026-03-15");
      cleanup();
      renderForm({ timeZone: LOS_ANGELES });
      expect((screen.getByLabelText("Publish date") as HTMLInputElement).value).toBe("2026-03-14");
    });

    it("pin 90: Category defaults to General, Priority to Medium and Active is on", () => {
      renderForm();
      const category = screen.getByLabelText("Category") as HTMLSelectElement;
      const priority = screen.getByLabelText("Priority") as HTMLSelectElement;
      expect(category.value).toBe("general");
      expect(priority.value).toBe("medium");
      expect(
        within(category)
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual(["Announcement", "Ministry", "Facility", "Event", "General", "Emergency"]);
      expect(
        within(priority)
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual(["High", "Medium", "Low"]);
      expect((screen.getByRole("switch", { name: "Active" }) as HTMLInputElement).checked).toBe(
        true,
      );
    });

    it("the Description editor is the shared rich text editor, with its own stylesheet import", () => {
      const source = fs.readFileSync(path.resolve(__dirname, "notice-form.tsx"), "utf-8");
      expect(source).toContain('from "@community-hub/ui/rich-text-editor"');
      expect(source).toContain('import "@community-hub/ui/rich-text-editor.css"');
      expect(source).not.toMatch(/RichTextEditor[^;]*from "@community-hub\/ui";/);
      renderForm();
      expect(screen.getByRole("toolbar", { name: "Formatting tools" })).toBeTruthy();
    });
  });

  describe("validation", () => {
    it("pin 90: an empty title shows an error next to the field, sends nothing and focuses the field", async () => {
      const api = installApi({ [CREATE]: () => json(200, SAVED) });
      renderForm({ canApprove: true });
      await setDescription("<p>Body</p>");
      submit("Create notice");
      expect(await screen.findByText("Enter a title")).toBeTruthy();
      expect(titleInput().getAttribute("aria-invalid")).toBe("true");
      expect(document.activeElement).toBe(titleInput());
      expect(api.calls).toEqual([]);
    });

    it("pin 90: an expiry before the publish date shows an error next to the field and sends nothing", async () => {
      const api = installApi({ [CREATE]: () => json(200, SAVED) });
      renderForm({ canApprove: true });
      await fillValid();
      type("Publish date", "2026-04-10");
      type("Expiry date", "2026-04-09");
      submit("Create notice");
      const error = await screen.findByText("The expiry date must be on or after the publish date");
      const expiry = screen.getByLabelText("Expiry date");
      expect(expiry.getAttribute("aria-invalid")).toBe("true");
      expect(expiry.getAttribute("aria-describedby")).toContain(error.id);
      expect(document.activeElement).toBe(expiry);
      expect(api.calls).toEqual([]);
    });

    it("pin 90: an expiry on the publish date is accepted (the expiry day is inclusive)", async () => {
      const api = installApi({ [CREATE]: () => json(200, SAVED) });
      renderForm({ canApprove: true });
      await fillValid();
      type("Publish date", "2026-04-10");
      type("Expiry date", "2026-04-10");
      submit("Create notice");
      await waitFor(() => expect(api.count(CREATE)).toBe(1));
      expect(api.bodies(CREATE)[0]).toMatchObject({
        publishDate: "2026-04-10",
        expiryDate: "2026-04-10",
      });
    });

    it("an empty publish date is refused", async () => {
      const api = installApi({ [CREATE]: () => json(200, SAVED) });
      renderForm({ canApprove: true });
      await fillValid();
      type("Publish date", "");
      submit("Create notice");
      expect(await screen.findByText("Enter a publish date")).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByLabelText("Publish date"));
      expect(api.calls).toEqual([]);
    });

    it("an empty description shows its error and focuses the editor", async () => {
      const api = installApi({ [CREATE]: () => json(200, SAVED) });
      renderForm({ canApprove: true });
      type("Title", "Fete Update");
      submit("Create notice");
      expect(await screen.findByText("Enter the description")).toBeTruthy();
      expect(descriptionBox().getAttribute("aria-invalid")).toBe("true");
      await waitFor(() => expect(document.activeElement).toBe(descriptionBox()));
      expect(api.calls).toEqual([]);
    });

    it("a description that is only empty paragraphs counts as empty", async () => {
      const api = installApi({ [CREATE]: () => json(200, SAVED) });
      renderForm({ canApprove: true });
      type("Title", "Fete Update");
      await setDescription("<p>   </p><p></p>");
      submit("Create notice");
      expect(await screen.findByText("Enter the description")).toBeTruthy();
      expect(api.calls).toEqual([]);
    });

    it("pin 90: the link field refuses http:// with a message and accepts https://", async () => {
      const api = installApi({ [CREATE]: () => json(200, SAVED) });
      renderForm({ canApprove: true });
      await fillValid();
      type("Link", "http://example.org/fete");
      submit("Create notice");
      expect(await screen.findByText(HTTPS_TEXT)).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByLabelText("Link"));
      expect(api.calls).toEqual([]);
      type("Link", "https://example.org/fete");
      expect(screen.queryByText(HTTPS_TEXT)).toBeNull();
      submit("Create notice");
      await waitFor(() => expect(api.count(CREATE)).toBe(1));
      expect(api.bodies(CREATE)[0]).toMatchObject({ link: "https://example.org/fete" });
    });

    it("refuses an address with a user name and password in it", async () => {
      const api = installApi({ [CREATE]: () => json(200, SAVED) });
      renderForm({ canApprove: true });
      await fillValid();
      type("Link", "https://" + "someone" + ":" + "word" + "@example.org/");
      submit("Create notice");
      expect(
        await screen.findByText("Remove the user name and password from the address"),
      ).toBeTruthy();
      expect(api.calls).toEqual([]);
    });

    it("refuses an address longer than 2,048 characters", async () => {
      const api = installApi({ [CREATE]: () => json(200, SAVED) });
      renderForm({ canApprove: true });
      await fillValid();
      type("Link", `https://example.org/${"a".repeat(2_030)}`);
      submit("Create notice");
      expect(await screen.findByText("The address must be 2,048 characters or fewer")).toBeTruthy();
      expect(api.calls).toEqual([]);
    });

    it("moves focus to the first invalid field, one field at a time", async () => {
      installApi({ [CREATE]: () => json(200, SAVED) });
      renderForm({ canApprove: true });
      type("Publish date", "2026-04-10");
      type("Expiry date", "2026-04-09");
      type("Link", "http://example.org/");
      submit("Create notice");
      await screen.findByText("Enter a title");
      expect(document.activeElement).toBe(titleInput());
      type("Title", "Fete Update");
      submit("Create notice");
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByLabelText("Expiry date")),
      );
      type("Expiry date", "");
      submit("Create notice");
      await waitFor(() => expect(document.activeElement).toBe(descriptionBox()));
      await setDescription("<p>Body</p>");
      submit("Create notice");
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Link")));
    });
  });

  describe("button text", () => {
    it("pin 77: a person without approval sees Submit for approval on create, with the note", () => {
      renderForm({ canApprove: false });
      expect(screen.getByRole("button", { name: "Submit for approval" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Create notice" })).toBeNull();
      expect(screen.getByText(APPROVAL_NOTE)).toBeTruthy();
    });

    it("pin 77: an approver sees Create notice on create and never the note", () => {
      renderForm({ canApprove: true });
      expect(screen.getByRole("button", { name: "Create notice" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Submit for approval" })).toBeNull();
      expect(screen.queryByText(APPROVAL_NOTE)).toBeNull();
    });

    it("pin 77: editing an Approved notice without approval says Save and send for approval, with the note", async () => {
      installApi({ [GET]: () => json(200, detail({ approvalStatus: "approved" })) });
      renderForm({ canApprove: false, editingId: SAVED.id });
      expect(
        await screen.findByRole("button", { name: "Save and send for approval" }),
      ).toBeTruthy();
      expect(screen.getByText(APPROVAL_NOTE)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    });

    it("pin 77: editing a Rejected notice without approval says Save and send for approval", async () => {
      installApi({
        [GET]: () =>
          json(200, detail({ approvalStatus: "rejected", status: "rejected", rejectReason: "No" })),
      });
      renderForm({ canApprove: false, editingId: SAVED.id });
      expect(
        await screen.findByRole("button", { name: "Save and send for approval" }),
      ).toBeTruthy();
      expect(screen.getByText(APPROVAL_NOTE)).toBeTruthy();
    });

    it("pin 77: an approver editing never sees the note and says Save changes", async () => {
      for (const approvalStatus of ["approved", "pending", "rejected"] as const) {
        installApi({ [GET]: () => json(200, detail({ approvalStatus })) });
        renderForm({ canApprove: true, editingId: SAVED.id });
        expect(await screen.findByRole("button", { name: "Save changes" })).toBeTruthy();
        expect(screen.queryByText(APPROVAL_NOTE)).toBeNull();
        expect(screen.queryByRole("button", { name: "Save and send for approval" })).toBeNull();
        cleanup();
        vi.restoreAllMocks();
      }
    });

    it("editing a Pending notice without approval keeps it Pending: Save changes and no note", async () => {
      installApi({
        [GET]: () => json(200, detail({ approvalStatus: "pending", status: "pending" })),
      });
      renderForm({ canApprove: false, editingId: SAVED.id });
      expect(await screen.findByRole("button", { name: "Save changes" })).toBeTruthy();
      expect(screen.queryByText(APPROVAL_NOTE)).toBeNull();
    });

    it("changing only the Active switch of an Approved notice keeps it approved: Save changes and no note", async () => {
      installApi({ [GET]: () => json(200, detail({ approvalStatus: "approved" })) });
      renderForm({ canApprove: false, editingId: SAVED.id });
      await screen.findByRole("button", { name: "Save and send for approval" });
      fireEvent.click(screen.getByRole("switch", { name: "Active" }));
      expect(screen.getByRole("button", { name: "Save changes" })).toBeTruthy();
      expect(screen.queryByText(APPROVAL_NOTE)).toBeNull();
      type("Title", "Fete Update 2");
      expect(screen.getByRole("button", { name: "Save and send for approval" })).toBeTruthy();
      expect(screen.getByText(APPROVAL_NOTE)).toBeTruthy();
    });
  });

  describe("saving", () => {
    it("pin 90: Create sends the exact body, with no approval field, once, and calls onSaved", async () => {
      const api = installApi({ [CREATE]: () => json(200, SAVED) });
      const props = renderForm({ canApprove: false });
      await fillValid();
      submit("Submit for approval");
      await waitFor(() => expect(props.onSaved).toHaveBeenCalledTimes(1));
      expect(api.bodies(CREATE)).toEqual([
        {
          communitySlug: SLUG,
          timeZone: browserZone(),
          title: "Fete Update",
          html: "<p>The fete moves to the hall.</p>",
          link: null,
          category: "general",
          priority: "medium",
          publishDate: "2026-03-15",
          expiryDate: null,
          isActive: true,
        },
      ]);
      const body = api.bodies(CREATE)[0]!;
      for (const forbidden of [
        "approvalStatus",
        "approved",
        "status",
        "views",
        "pinned",
        "author",
      ]) {
        expect(body).not.toHaveProperty(forbidden);
      }
      expect(api.count(UPDATE)).toBe(0);
    });

    it("sends what was typed in every field, trimmed", async () => {
      const api = installApi({ [CREATE]: () => json(200, SAVED) });
      renderForm({ canApprove: true });
      type("Title", "  Roof Repairs  ");
      type("Publish date", "2026-05-01");
      type("Expiry date", "2026-05-20");
      await setDescription("<h2>Roof</h2><p>Scaffolding <strong>goes</strong> up.</p>");
      type("Link", "  https://example.org/roof  ");
      type("Category", "facility");
      type("Priority", "low");
      fireEvent.click(screen.getByRole("switch", { name: "Active" }));
      submit("Create notice");
      await waitFor(() => expect(api.count(CREATE)).toBe(1));
      expect(api.bodies(CREATE)[0]).toEqual({
        communitySlug: SLUG,
        timeZone: browserZone(),
        title: "Roof Repairs",
        html: "<h2>Roof</h2><p>Scaffolding <strong>goes</strong> up.</p>",
        link: "https://example.org/roof",
        category: "facility",
        priority: "low",
        publishDate: "2026-05-01",
        expiryDate: "2026-05-20",
        isActive: false,
      });
    });

    it("pin 85: a double click on the save button sends one request", async () => {
      const gate = deferred<Response>();
      const api = installApi({ [CREATE]: () => gate.promise });
      const props = renderForm({ canApprove: true });
      await fillValid();
      const button = screen.getByRole("button", { name: "Create notice" });
      fireEvent.click(button);
      fireEvent.click(button);
      expect((button as HTMLButtonElement).disabled).toBe(true);
      await act(async () => {
        gate.resolve(json(200, SAVED));
      });
      await settle();
      expect(api.count(CREATE)).toBe(1);
      expect(props.onSaved).toHaveBeenCalledTimes(1);
    });

    it("pin 83: a 409 stale shows the message and keeps the form", async () => {
      const api = installApi({ [CREATE]: () => json(409, { error: "stale" }) });
      const props = renderForm({ canApprove: true });
      await fillValid();
      submit("Create notice");
      expect(await screen.findByText(STALE_TEXT)).toBeTruthy();
      expect(props.onSaved).not.toHaveBeenCalled();
      expect(titleInput().value).toBe("Fete Update");
      expect(
        (screen.getByRole("button", { name: "Create notice" }) as HTMLButtonElement).disabled,
      ).toBe(false);
      expect(api.count(CREATE)).toBe(1);
    });

    it.each([
      [403, "You do not have permission to change notices."],
      [404, "This notice no longer exists."],
      [402, "Your subscription is read-only, so the notice was not saved."],
      [423, "This community is suspended, so the notice was not saved."],
      [400, "The notice could not be saved. Check the fields and try again."],
      [500, "The notice could not be saved. Try again."],
    ])(
      "pin 83: a %i answer, even with a notice as its body, is a failure that keeps what was typed",
      async (status, message) => {
        installApi({ [CREATE]: () => json(status, SAVED) });
        const props = renderForm({ canApprove: true });
        await fillValid();
        submit("Create notice");
        expect(await screen.findByText(message)).toBeTruthy();
        expect(props.onSaved).not.toHaveBeenCalled();
        expect(titleInput().value).toBe("Fete Update");
        expect(screen.getByText("The fete moves to the hall.")).toBeTruthy();
      },
    );

    it("an empty 400 shows the banner and keeps what was typed", async () => {
      installApi({ [CREATE]: () => json(400) });
      const props = renderForm({ canApprove: true });
      await fillValid();
      submit("Create notice");
      expect(
        await screen.findByText("The notice could not be saved. Check the fields and try again."),
      ).toBeTruthy();
      expect(props.onSaved).not.toHaveBeenCalled();
      expect(titleInput().value).toBe("Fete Update");
    });

    it("shows the offline message when there is no answer, and keeps what was typed", async () => {
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
      const props = renderForm({ canApprove: true });
      await fillValid();
      submit("Create notice");
      expect(
        await screen.findByText("You seem to be offline. Check your connection and try again."),
      ).toBeTruthy();
      expect(props.onSaved).not.toHaveBeenCalled();
      expect(titleInput().value).toBe("Fete Update");
    });

    it("Cancel calls onCancel and sends nothing", () => {
      const api = installApi({});
      const props = renderForm();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(props.onCancel).toHaveBeenCalledTimes(1);
      expect(api.calls).toEqual([]);
    });
  });

  describe("editing", () => {
    it("pin 99: loads the notice with get (never view or the list row), fills the form and sends expectedUpdatedAt", async () => {
      const notice = detail({ approvalStatus: "approved" });
      const api = installApi({
        [GET]: () => json(200, notice),
        [UPDATE]: () => json(200, notice),
      });
      const props = renderForm({ canApprove: true, editingId: notice.id });
      await waitFor(() => expect(titleInput().value).toBe("Fete Update"));
      expect(api.bodies(GET)).toEqual([
        { communitySlug: SLUG, timeZone: browserZone(), id: notice.id },
      ]);
      expect(api.count(VIEW)).toBe(0);
      expect(api.count(LIST)).toBe(0);
      expect((screen.getByLabelText("Publish date") as HTMLInputElement).value).toBe("2026-02-10");
      expect((screen.getByLabelText("Expiry date") as HTMLInputElement).value).toBe("2026-03-14");
      expect((screen.getByLabelText("Link") as HTMLInputElement).value).toBe(
        "https://example.org/fete",
      );
      expect((screen.getByLabelText("Category") as HTMLSelectElement).value).toBe("event");
      expect((screen.getByLabelText("Priority") as HTMLSelectElement).value).toBe("high");
      expect(screen.getByText("The fete moves to the hall.")).toBeTruthy();
      submit("Save changes");
      await waitFor(() => expect(props.onSaved).toHaveBeenCalledTimes(1));
      expect(api.bodies(UPDATE)).toEqual([
        {
          communitySlug: SLUG,
          timeZone: browserZone(),
          id: notice.id,
          expectedUpdatedAt: notice.updatedAt,
          title: "Fete Update",
          html: "<p>The fete moves to the hall.</p>",
          link: "https://example.org/fete",
          category: "event",
          priority: "high",
          publishDate: "2026-02-10",
          expiryDate: "2026-03-14",
          isActive: true,
        },
      ]);
      expect(api.count(CREATE)).toBe(0);
      expect(api.count(VIEW)).toBe(0);
    });

    it("clearing the link and the expiry date sends null for both", async () => {
      const notice = detail();
      const api = installApi({
        [GET]: () => json(200, notice),
        [UPDATE]: () => json(200, notice),
      });
      renderForm({ canApprove: true, editingId: notice.id });
      await waitFor(() => expect(titleInput().value).toBe("Fete Update"));
      type("Link", "");
      type("Expiry date", "");
      submit("Save changes");
      await waitFor(() => expect(api.count(UPDATE)).toBe(1));
      expect(api.bodies(UPDATE)[0]).toMatchObject({ link: null, expiryDate: null });
    });

    it("shows a loading state before the form while the notice loads", async () => {
      const gate = deferred<Response>();
      installApi({ [GET]: () => gate.promise });
      renderForm({ editingId: SAVED.id });
      expect(screen.getByText("Loading notice")).toBeTruthy();
      expect(screen.queryByLabelText("Title")).toBeNull();
      await act(async () => {
        gate.resolve(json(200, SAVED));
      });
      await waitFor(() => expect(titleInput().value).toBe("Fete Update"));
      expect(screen.queryByText("Loading notice")).toBeNull();
    });

    it.each([
      [404, "This notice no longer exists."],
      [403, "You do not have permission to do that."],
      [500, "The notice could not be loaded."],
    ])(
      "pin 83: a %i answer to the load shows its message and a way back",
      async (status, message) => {
        installApi({ [GET]: () => json(status, SAVED) });
        const props = renderForm({ editingId: SAVED.id });
        expect(await screen.findByText(message)).toBeTruthy();
        expect(screen.queryByLabelText("Title")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Back to notices" }));
        expect(props.onCancel).toHaveBeenCalledTimes(1);
      },
    );

    it("shows the offline message when the load has no answer, and Retry loads again", async () => {
      let calls = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        calls += 1;
        if (calls === 1) {
          throw new TypeError("offline");
        }
        return json(200, SAVED);
      });
      renderForm({ editingId: SAVED.id });
      expect(
        await screen.findByText("You seem to be offline. Check your connection and try again."),
      ).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(titleInput().value).toBe("Fete Update"));
      expect(calls).toBe(2);
    });

    it("pin 84: in StrictMode the edit load is sent once", async () => {
      const api = installApi({ [GET]: () => json(200, SAVED) });
      render(
        <StrictMode>
          <NoticeForm
            communitySlug={SLUG}
            editingId={SAVED.id}
            canApprove
            onSaved={vi.fn()}
            onCancel={vi.fn()}
          />
        </StrictMode>,
      );
      await waitFor(() => expect(titleInput().value).toBe("Fete Update"));
      await settle();
      expect(api.count(GET)).toBe(1);
      expect(screen.getAllByLabelText("Title")).toHaveLength(1);
    });
  });

  describe("on the Notice Board page", () => {
    async function openCreate(who = both, extra: Record<string, Handler> = {}) {
      const api = installApi({ [LIST]: () => json(200, listBody([])), ...extra });
      const view = renderNotices(who);
      await screen.findByText("No notices yet");
      fireEvent.click(screen.getAllByRole("button", { name: "Create notice" })[0]!);
      await screen.findByLabelText("Title");
      return { api, ...view };
    }

    async function openEdit(row: NoticeRow, who = both, extra: Record<string, Handler> = {}) {
      const api = installApi({ [LIST]: () => json(200, listBody([row])), ...extra });
      const view = renderNotices(who);
      await screen.findByText(row.title);
      fireEvent.click(screen.getByRole("button", { name: `Actions for ${row.title}` }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
      await screen.findByLabelText("Title");
      return { api, ...view };
    }

    it("opens the form from Create notice, keeps the address as it is, and Cancel goes back to the list", async () => {
      const { api, router } = await openCreate();
      expect(router.state.location.pathname).toBe("/engagement/notices");
      expect(router.state.location.search).toBe("");
      expect(screen.getByRole("heading", { name: "Notice Board" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(await screen.findByText("No notices yet")).toBeTruthy();
      expect(api.count(CREATE)).toBe(0);
      expect(api.count(LIST)).toBe(2);
    });

    it("a manage-only person who saves shows Notice saved, returns to the list and focuses the page title", async () => {
      const saved = detail({ title: "Fete Update", approvalStatus: "pending", status: "pending" });
      const { api } = await openCreate(manageOnly, {
        [CREATE]: () => json(200, saved),
        // The list after the save holds the new notice.
        [LIST]: (() => {
          let n = 0;
          return () => {
            n += 1;
            return json(200, listBody(n === 1 ? [] : [saved]));
          };
        })(),
      });
      expect(screen.getByRole("button", { name: "Submit for approval" })).toBeTruthy();
      await fillValid();
      submit("Submit for approval");
      const status = await screen.findByText("Notice saved");
      expect(status.closest("[role=status]")).not.toBeNull();
      await screen.findByText("Fete Update");
      expect(api.count(CREATE)).toBe(1);
      expect(api.count(LIST)).toBe(2);
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Notice Board" })),
      );
    });

    it("pin 99: Edit loads the notice with get and counts no view; saving sends the version", async () => {
      const row = makeNotice({ title: "Fete Update", approvalStatus: "approved" });
      const notice = { ...detailOf(row), html: "<p>The fete moves to the hall.</p>" };
      const { api } = await openEdit(row, both, {
        [GET]: () => json(200, notice),
        [UPDATE]: () => json(200, notice),
      });
      await waitFor(() => expect(titleInput().value).toBe("Fete Update"));
      expect(api.count(GET)).toBe(1);
      expect(api.count(VIEW)).toBe(0);
      submit("Save changes");
      await screen.findByText("Notice saved");
      expect(api.bodies(UPDATE)[0]).toMatchObject({
        id: row.id,
        expectedUpdatedAt: row.updatedAt,
      });
      expect(api.count(VIEW)).toBe(0);
    });

    it("pin 81: a save that finishes after a community change shows nothing and reloads nothing", async () => {
      const gate = deferred<Response>();
      const answer = json(200, SAVED);
      const read = vi.spyOn(answer, "json");
      const api = installApi({
        [LIST]: (body) =>
          body.communitySlug === SLUG
            ? json(200, listBody([]))
            : json(200, listBody([makeNotice({ title: "Other Parish Notice" })])),
        [CREATE]: () => gate.promise,
      });
      renderNotices(both);
      await screen.findByText("No notices yet");
      fireEvent.click(screen.getAllByRole("button", { name: "Create notice" })[0]!);
      await screen.findByLabelText("Title");
      await fillValid();
      submit("Create notice");
      await waitFor(() => expect(api.count(CREATE)).toBe(1));
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Notice");
      await act(async () => {
        gate.resolve(answer);
      });
      await settle();
      expect(read).not.toHaveBeenCalled();
      expect(screen.queryByText("Notice saved")).toBeNull();
      expect(screen.getByText("Other Parish Notice")).toBeTruthy();
      expect(api.count(LIST)).toBe(2);
    });

    it("pin 81: a save whose body is read after a community change shows nothing and reloads nothing", async () => {
      const body = deferred<unknown>();
      const answer = json(200, SAVED);
      vi.spyOn(answer, "json").mockImplementation(() => body.promise);
      const api = installApi({
        [LIST]: (b) =>
          b.communitySlug === SLUG
            ? json(200, listBody([]))
            : json(200, listBody([makeNotice({ title: "Other Parish Notice" })])),
        [CREATE]: () => answer,
      });
      renderNotices(both);
      await screen.findByText("No notices yet");
      fireEvent.click(screen.getAllByRole("button", { name: "Create notice" })[0]!);
      await screen.findByLabelText("Title");
      await fillValid();
      submit("Create notice");
      await waitFor(() => expect(api.count(CREATE)).toBe(1));
      await settle();
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Notice");
      await act(async () => {
        body.resolve(SAVED);
      });
      await settle();
      expect(screen.queryByText("Notice saved")).toBeNull();
      expect(api.count(LIST)).toBe(2);
    });

    it("an edit load that is answered after a community change shows no form", async () => {
      const gate = deferred<Response>();
      const row = makeNotice({ title: "Fete Update" });
      const api = installApi({
        [LIST]: (body) =>
          body.communitySlug === SLUG
            ? json(200, listBody([row]))
            : json(200, listBody([makeNotice({ title: "Other Parish Notice" })])),
        [GET]: () => gate.promise,
      });
      renderNotices(both);
      await screen.findByText("Fete Update");
      fireEvent.click(screen.getByRole("button", { name: "Actions for Fete Update" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
      await waitFor(() => expect(api.count(GET)).toBe(1));
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Notice");
      await act(async () => {
        gate.resolve(json(200, detailOf(row)));
      });
      await settle();
      expect(screen.queryByLabelText("Title")).toBeNull();
      expect(screen.getByText("Other Parish Notice")).toBeTruthy();
      // The old notice's id was asked for in the old community only.
      expect(api.bodies(GET).every((b) => b.communitySlug === SLUG)).toBe(true);
      expect(api.count(GET)).toBe(1);
    });

    it("leaving the community while the form is open closes it without asking for the old id again", async () => {
      const row = makeNotice({ title: "Fete Update" });
      const api = installApi({
        [LIST]: (body) =>
          body.communitySlug === SLUG
            ? json(200, listBody([row]))
            : json(200, listBody([makeNotice({ title: "Other Parish Notice" })])),
        [GET]: () => json(200, detailOf(row)),
      });
      renderNotices(both);
      await screen.findByText("Fete Update");
      fireEvent.click(screen.getByRole("button", { name: "Actions for Fete Update" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
      await waitFor(() => expect(titleInput().value).toBe(row.title));
      await communitiesLoaded();
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Notice");
      expect(screen.queryByLabelText("Title")).toBeNull();
      expect(api.count(GET)).toBe(1);
      expect(api.bodies(GET)[0]).toMatchObject({ communitySlug: SLUG });
    });

    it("pin 92: axe finds nothing on the create form, the edit form and the error banner", async () => {
      const { container } = await openCreate(both, { [CREATE]: () => json(500) });
      const create = await axe.run(container);
      expect(create.violations).toEqual([]);
      await fillValid();
      submit("Create notice");
      await screen.findByText("The notice could not be saved. Try again.");
      const banner = await axe.run(container);
      expect(banner.violations).toEqual([]);
      // With every error showing.
      type("Title", "");
      type("Publish date", "2026-04-10");
      type("Expiry date", "2026-04-09");
      type("Link", "http://example.org/");
      await setDescription("<p></p>");
      submit("Create notice");
      await screen.findByText("Enter a title");
      const errors = await axe.run(container);
      expect(errors.violations).toEqual([]);
      document.documentElement.dataset.theme = "dark";
      const dark = await axe.run(container);
      expect(dark.violations).toEqual([]);
      delete document.documentElement.dataset.theme;
    });

    it("pin 92: axe finds nothing on the edit form of a notice with every field filled", async () => {
      const row = makeNotice({ title: "Fete Update" });
      const { container } = await openEdit(row, manageOnly, {
        [GET]: () => json(200, detail({ ...row, approvalStatus: "approved" })),
      });
      await waitFor(() => expect(titleInput().value).toBe("Fete Update"));
      const results = await axe.run(container);
      expect(results.violations).toEqual([]);
    });

    it("keeps ids out of the address and has no analytics in the form source", () => {
      const text = fs.readFileSync(path.resolve(__dirname, "notice-form.tsx"), "utf-8");
      expect(text).not.toMatch(
        /analytics|gtag|segment|posthog|mixpanel|useSearchParams|useParams|navigate\(/i,
      );
      expect(text).not.toContain("dangerouslySetInnerHTML");
    });
  });
});
