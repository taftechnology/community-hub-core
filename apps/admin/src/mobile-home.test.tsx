import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { freshHome, POSTS, savedHome } from "./fixtures/mobile-home";
import { MobileHomePage } from "./mobile-home";

const api = vi.hoisted(() => ({
  getMobileHome: vi.fn(),
  saveMobileHome: vi.fn(),
  listMobilePosts: vi.fn(),
  createMobilePost: vi.fn(),
  updateMobilePost: vi.fn(),
  deleteMobilePost: vi.fn(),
}));
vi.mock("./mobile-home-api", () => api);
const upload = vi.hoisted(() => ({
  requestUpload: vi.fn(),
  sendToStore: vi.fn(),
  completeUpload: vi.fn(),
}));
vi.mock("./file-upload", async (original) => ({
  ...(await original<typeof import("./file-upload")>()),
  ...upload,
}));
const state = vi.hoisted(() => ({ manage: true }));
vi.mock("./people-access", () => ({
  usePeopleAccess: () => ({ access: { permissions: { "settings.manage": state.manage } } }),
}));
vi.mock("./community", () => ({ useCommunity: () => ({ slug: "parish", version: 1 }) }));

function renderPage() {
  const router = createMemoryRouter(
    [
      { path: "/", element: <MobileHomePage /> },
      { path: "/elsewhere", element: <p>Elsewhere</p> },
    ],
    { initialEntries: ["/"] },
  );
  const view = render(<RouterProvider router={router} />);
  return { router, view };
}

function loaded(home = freshHome()) {
  api.getMobileHome.mockResolvedValue({ kind: "ok", data: home });
  api.listMobilePosts.mockResolvedValue({ kind: "ok", data: POSTS });
}

beforeEach(() => {
  state.manage = true;
});
afterEach(() => {
  cleanup();
  for (const fn of Object.values(api)) {
    fn.mockReset();
  }
  for (const fn of Object.values(upload)) {
    fn.mockReset();
  }
});

describe("Mobile app page, shell and Latest Updates", () => {
  it("asks nothing and shows no form without settings.manage", async () => {
    state.manage = false;
    renderPage();
    await act(async () => {});
    expect(api.getMobileHome).not.toHaveBeenCalled();
    expect(screen.getByText("You do not have access to the mobile app settings.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save settings" })).toBeNull();
  });

  it("shows the plan message and no form when the plan lacks the app", async () => {
    api.getMobileHome.mockResolvedValue({ kind: "plan" });
    renderPage();
    expect(await screen.findByText("Your plan does not include the Parish Hub app")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save settings" })).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(api.listMobilePosts).not.toHaveBeenCalled();
  });

  it("offers Try again when the settings do not load", async () => {
    api.getMobileHome.mockResolvedValueOnce({ kind: "failed", status: 500 });
    loaded();
    renderPage();
    expect(
      await screen.findByText("We couldn't load the mobile app settings. Try again."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Save settings" })).toBeTruthy();
  });

  it("shows the defaults as placeholders in empty boxes", async () => {
    loaded();
    renderPage();
    const title = (await screen.findByLabelText("Banner title")) as HTMLInputElement;
    expect(title.value).toBe("");
    expect(title.placeholder).toBe("Welcome Home");
    expect((screen.getByLabelText("Banner description") as HTMLTextAreaElement).placeholder).toBe(
      "Connect, engage, and grow with your local community.",
    );
    expect(screen.getByText(/If a box is empty, the app shows the default text/)).toBeTruthy();
    expect(
      screen.getByText(/If you leave this empty, the app uses your Community Info logo/),
    ).toBeTruthy();
    expect(screen.getAllByText(/Do not use a photo of a child/).length).toBeGreaterThan(0);
  });

  it("disables Save with the note when Picture style has no picture", async () => {
    loaded();
    renderPage();
    await screen.findByLabelText("Banner title");
    fireEvent.click(screen.getByRole("radio", { name: "Picture" }));
    const save = screen.getByRole("button", { name: "Save settings" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(
      screen.getByText("Choose a picture, or switch back to Text banner, before saving."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Text banner" }));
    expect(
      (screen.getByRole("button", { name: "Save settings" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("saves only the logo and banner with the loaded version", async () => {
    loaded(savedHome());
    api.saveMobileHome.mockResolvedValue({
      kind: "ok",
      data: { ...savedHome(), version: 5, welcome: { ...savedHome().welcome, title: "Hello all" } },
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText("Banner title"), {
      target: { value: "Hello all" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Mobile app settings saved.")).toBeTruthy();
    const [slug, body] = api.saveMobileHome.mock.calls[0] ?? [];
    expect(slug).toBe("parish");
    expect(body).toMatchObject({ tab: "latest", version: 4, logoFileId: null });
    expect(Object.keys(body as object).sort()).toEqual(["logoFileId", "tab", "version", "welcome"]);
    expect((body as { welcome: { title: string } }).welcome.title).toBe("Hello all");
  });

  it("lists each problem and puts it beside its field after a refused save", async () => {
    loaded();
    api.saveMobileHome.mockResolvedValue({
      kind: "invalid",
      error: "validation_failed",
      fields: { "welcome.title": "Use 80 characters or fewer" },
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText("Banner title"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Your changes were not saved.")).toBeTruthy();
    expect(screen.getAllByText("Use 80 characters or fewer")).toHaveLength(2);
    expect((screen.getByLabelText("Banner title") as HTMLInputElement).value).toBe("x");
  });

  it("says so on a stale save and reloads on request", async () => {
    loaded(savedHome());
    api.saveMobileHome.mockResolvedValue({ kind: "conflict" });
    renderPage();
    fireEvent.change(await screen.findByLabelText("Banner title"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(
      await screen.findByText("Someone else changed these settings. Reload to see their changes."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => {
      expect(api.getMobileHome).toHaveBeenCalledTimes(2);
    });
  });

  it("shows a failed save as a message and keeps the typed text", async () => {
    loaded();
    api.saveMobileHome.mockResolvedValue({ kind: "failed", status: 500 });
    renderPage();
    fireEvent.change(await screen.findByLabelText("Banner title"), {
      target: { value: "Keep me" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Your changes were not saved.")).toBeTruthy();
    expect((screen.getByLabelText("Banner title") as HTMLInputElement).value).toBe("Keep me");
  });

  it("asks before leaving the page with unsaved changes, and does not ask when clean", async () => {
    loaded();
    const { router } = renderPage();
    await screen.findByLabelText("Banner title");
    await act(async () => {
      await router.navigate("/elsewhere");
    });
    expect(router.state.location.pathname).toBe("/elsewhere");
    cleanup();

    loaded();
    const second = renderPage();
    fireEvent.change(await screen.findByLabelText("Banner title"), { target: { value: "x" } });
    await act(async () => {
      void second.router.navigate("/elsewhere");
    });
    expect(await screen.findByText("Leave without saving?")).toBeTruthy();
    expect(second.router.state.location.pathname).toBe("/");
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(second.router.state.location.pathname).toBe("/");
    await act(async () => {
      void second.router.navigate("/elsewhere");
    });
    fireEvent.click(await screen.findByRole("button", { name: "Leave without saving" }));
    await waitFor(() => {
      expect(second.router.state.location.pathname).toBe("/elsewhere");
    });
  });

  it("warns before the browser tab closes with unsaved changes", async () => {
    loaded();
    renderPage();
    const clean = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);
    fireEvent.change(await screen.findByLabelText("Banner title"), { target: { value: "x" } });
    const dirty = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
  });

  it("uploads a logo with the mobile_home_picture purpose and saves its file id", async () => {
    loaded();
    upload.requestUpload.mockResolvedValue({
      kind: "ok",
      data: { uploadId: "u1", url: "https://store.test", fields: {} },
    });
    upload.sendToStore.mockReturnValue({ result: Promise.resolve("sent"), cancel: vi.fn() });
    upload.completeUpload.mockResolvedValue({
      kind: "ok",
      data: { fileId: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f" },
    });
    URL.createObjectURL = vi.fn(() => "blob:logo");
    api.saveMobileHome.mockResolvedValue({ kind: "ok", data: freshHome({ version: 1 }) });
    renderPage();
    await screen.findByLabelText("Banner title");
    fireEvent.change(screen.getByLabelText("App logo file"), {
      target: { files: [new File(["x"], "l.png", { type: "image/png" })] },
    });
    expect(await screen.findByRole("button", { name: "Change app logo" })).toBeTruthy();
    expect(upload.requestUpload.mock.calls[0]?.[2]).toBe("mobile_home_picture");
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => {
      expect(api.saveMobileHome.mock.calls[0]?.[1]).toMatchObject({
        logoFileId: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f",
      });
    });
  }, 20_000);

  it("refuses a wrong or oversized picture in the browser with the reason, before any request", async () => {
    loaded();
    renderPage();
    await screen.findByLabelText("Banner title");
    const input = screen.getByLabelText("App logo file");
    fireEvent.change(input, {
      target: { files: [new File(["x"], "a.gif", { type: "image/gif" })] },
    });
    expect(await screen.findByText("Use a PNG, JPEG or WebP picture up to 2 MB")).toBeTruthy();
    fireEvent.change(input, {
      target: { files: [new File([new Uint8Array(2_097_153)], "b.png", { type: "image/png" })] },
    });
    expect(await screen.findByText("Use a PNG, JPEG or WebP picture up to 2 MB")).toBeTruthy();
    expect(upload.requestUpload).not.toHaveBeenCalled();
  });

  it("keeps the old picture and says why when an upload fails", async () => {
    loaded(
      savedHome({
        logoFileId: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f",
        logoUrl: "https://cdn.test/l.png",
      }),
    );
    upload.requestUpload.mockResolvedValue({
      kind: "rejected",
      message: "The file is not allowed",
    });
    renderPage();
    await screen.findByLabelText("Banner title");
    fireEvent.change(screen.getByLabelText("App logo file"), {
      target: { files: [new File(["x"], "l.png", { type: "image/png" })] },
    });
    expect(await screen.findByText("The file is not allowed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Change app logo" })).toBeTruthy();
  });

  describe("posts", () => {
    it("lists the posts, and shows the empty state", async () => {
      loaded();
      renderPage();
      expect(await screen.findByText("Parish picnic")).toBeTruthy();
      expect(screen.getByText("Working bee")).toBeTruthy();
      cleanup();
      api.listMobilePosts.mockResolvedValue({ kind: "ok", data: [] });
      api.getMobileHome.mockResolvedValue({ kind: "ok", data: freshHome() });
      renderPage();
      expect(
        await screen.findByText("No posts yet. Start by creating your first update!"),
      ).toBeTruthy();
    });

    it("creates a post with the child hint, then lists again", async () => {
      loaded();
      api.createMobilePost.mockResolvedValue({ kind: "ok", data: POSTS[0] });
      renderPage();
      fireEvent.click(await screen.findByRole("button", { name: "New post" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(/Do not name or show a child/)).toBeTruthy();
      expect((within(dialog).getByLabelText("Title") as HTMLInputElement).placeholder).toBe(
        "Post Title or Author Name",
      );
      fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: "Hi" } });
      fireEvent.change(within(dialog).getByLabelText("Text"), { target: { value: "Hello" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save post" }));
      await waitFor(() => {
        expect(api.createMobilePost).toHaveBeenCalledWith("parish", {
          title: "Hi",
          text: "Hello",
          pictureFileId: null,
        });
      });
      await waitFor(() => {
        expect(api.listMobilePosts).toHaveBeenCalledTimes(2);
      });
    });

    it("shows a field error and the cap message in the dialog", async () => {
      loaded();
      api.createMobilePost.mockResolvedValueOnce({
        kind: "invalid",
        error: "validation_failed",
        fields: { title: "Enter a title" },
      });
      renderPage();
      fireEvent.click(await screen.findByRole("button", { name: "New post" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Save post" }));
      expect(await within(dialog).findByText("Enter a title")).toBeTruthy();
      api.createMobilePost.mockResolvedValueOnce({ kind: "too_many_posts" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save post" }));
      expect(await within(dialog).findByText("Delete an older post first")).toBeTruthy();
    });

    it("edits a post and deletes one after a confirmation", async () => {
      loaded();
      api.updateMobilePost.mockResolvedValue({ kind: "ok", data: POSTS[0] });
      api.deleteMobilePost.mockResolvedValue({ kind: "ok", data: true });
      renderPage();
      fireEvent.click(await screen.findByRole("button", { name: "Edit Parish picnic" }));
      const dialog = await screen.findByRole("dialog");
      expect((within(dialog).getByLabelText("Title") as HTMLInputElement).value).toBe(
        "Parish picnic",
      );
      fireEvent.click(within(dialog).getByRole("button", { name: "Save post" }));
      await waitFor(() => {
        expect(api.updateMobilePost).toHaveBeenCalledWith(
          "parish",
          POSTS[0]?.id,
          expect.objectContaining({ title: "Parish picnic" }),
        );
      });
      fireEvent.click(await screen.findByRole("button", { name: "Delete Working bee" }));
      expect(api.deleteMobilePost).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole("button", { name: "Delete post" }));
      await waitFor(() => {
        expect(api.deleteMobilePost).toHaveBeenCalledWith("parish", POSTS[1]?.id);
      });
    });
  });

  it("passes axe on the page and with the post dialog open", async () => {
    loaded();
    const { view } = renderPage();
    await screen.findByText("Parish picnic");
    expect((await axe.run(view.container)).violations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "New post" }));
    const dialog = await screen.findByRole("dialog");
    expect((await axe.run(dialog)).violations).toEqual([]);
  }, 20_000);
});
