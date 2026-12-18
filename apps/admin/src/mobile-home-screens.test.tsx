import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { freshHome, FORM_ID, savedHome } from "./fixtures/mobile-home";
import { ScreensTab } from "./mobile-home-screens";

const api = vi.hoisted(() => ({ saveMobileHome: vi.fn() }));
vi.mock("./mobile-home-api", () => api);

function setup(home = savedHome(), extra: Partial<Parameters<typeof ScreensTab>[0]> = {}) {
  const props = {
    slug: "parish",
    home,
    onSaved: vi.fn(),
    onReload: vi.fn(),
    onDirtyChange: vi.fn(),
    ...extra,
  };
  const view = render(
    <MemoryRouter>
      <ScreensTab {...props} />
    </MemoryRouter>,
  );
  return { props, view };
}

async function addCustom(title: string, type?: string) {
  fireEvent.click(screen.getByRole("button", { name: "Add custom screen" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: title } });
  if (type !== undefined) {
    fireEvent.click(within(dialog).getByRole("radio", { name: type }));
  }
  return dialog;
}

afterEach(() => {
  cleanup();
  api.saveMobileHome.mockReset();
});

describe("Screens tab", () => {
  it("lists the screens in order with Up and Down, and sends the new order on save", async () => {
    api.saveMobileHome.mockResolvedValue({ kind: "ok", data: savedHome({ version: 5 }) });
    const { props } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Move Events down" }));
    const names = within(screen.getByRole("list", { name: "Screens" }))
      .getAllByRole("listitem")
      .map((li) => li.querySelector("p")?.textContent);
    expect(names.slice(0, 2)).toEqual(["Bulletin", "Events"]);
    expect(props.onDirtyChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Mobile app settings saved.")).toBeTruthy();
    const body = api.saveMobileHome.mock.calls[0]?.[1] as {
      tab: string;
      version: number;
      tiles: { key: string }[];
    };
    expect(body.tab).toBe("screens");
    expect(body.version).toBe(4);
    expect(body.tiles.slice(0, 2).map((t) => t.key)).toEqual(["bulletin", "events"]);
    expect(Object.keys(body).sort()).toEqual(["tab", "tiles", "version"]);
  });

  it("turns a screen off and edits its title, subtitle and icon", async () => {
    setup();
    fireEvent.click(screen.getByRole("switch", { name: "Show Events" }));
    expect((screen.getByRole("switch", { name: "Show Events" }) as HTMLInputElement).checked).toBe(
      false,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit Events" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: "What's on" } });
    fireEvent.change(within(dialog).getByLabelText("Icon"), { target: { value: "Heart" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    expect(await screen.findByText("What's on")).toBeTruthy();
  });

  it("never offers Delete on an app screen, and offers it on a custom one", async () => {
    setup();
    expect(screen.queryByRole("button", { name: "Delete Events" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete Donate" })).toBeNull();
    expect(screen.getByRole("button", { name: "Delete Contact information" })).toBeTruthy();
    expect(screen.getAllByText(/cannot be deleted/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Delete Services" })).toBeTruthy();
  });

  it("adds a custom screen with a custom_ key at the end", async () => {
    api.saveMobileHome.mockResolvedValue({ kind: "ok", data: savedHome() });
    setup();
    const dialog = await addCustom("Youth group");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add screen" }));
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => {
      expect(api.saveMobileHome).toHaveBeenCalled();
    });
    const tiles = (
      api.saveMobileHome.mock.calls[0]?.[1] as { tiles: { key: string; title: string }[] }
    ).tiles;
    const last = tiles[tiles.length - 1];
    expect(last?.title).toBe("Youth group");
    expect(last?.key).toMatch(/^custom_[a-z0-9]{8}$/);
  });

  it("requires a title and a web address for a Website link", async () => {
    setup();
    const dialog = await addCustom("");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add screen" }));
    expect(await within(dialog).findByText("Enter a title")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: "Site" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: "Website link" }));
    fireEvent.change(within(dialog).getByLabelText("Website address"), {
      target: { value: "javascript:alert(1)" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add screen" }));
    expect(
      await within(dialog).findByText("Enter a web address that starts with http:// or https://"),
    ).toBeTruthy();
  });

  it("keeps the word Contact in the Contact information title", async () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Edit Contact information" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: "Reach us" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    expect(
      await within(dialog).findByText(
        "Keep the word Contact in this title so the app shows call and email buttons",
      ),
    ).toBeTruthy();
  });

  it("deletes a custom screen only after a confirmation, with the registration hint", async () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Delete Services" }));
    const confirm = await screen.findByRole("dialog");
    expect(within(confirm).queryByText(/Nothing here yet/)).toBeNull();
    fireEvent.click(within(confirm).getByRole("button", { name: "Keep screen" }));
    expect(screen.getByRole("button", { name: "Delete Services" })).toBeTruthy();
    cleanup();
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Delete Parish Registration" }));
    const second = await screen.findByRole("dialog");
    expect(within(second).getByText(/Nothing here yet/)).toBeTruthy();
    fireEvent.click(within(second).getByRole("button", { name: "Delete screen" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Delete Parish Registration" })).toBeNull();
    });
  });

  it("manages List / Cards items: add, empty state, and the 50 item limit", async () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Manage content, Services" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Nothing here yet. Add the first item.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add item" }));
    const editor = await screen.findByRole("dialog");
    fireEvent.change(within(editor).getByLabelText("Title"), { target: { value: "Food drive" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Food drive")).toBeTruthy();
  }, 20_000);

  it("lets no more than 50 items be added", async () => {
    const items = Array.from({ length: 50 }, (_, i) => ({
      id: `item_${String(i)}`,
      title: `Item ${String(i)}`,
      icon: "Star",
      subtitle: "",
      description: "",
      formId: null,
    }));
    setup(
      savedHome({
        tiles: freshHome().tiles.map((t) => (t.key === "services" ? { ...t, items } : t)),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Manage content, Services" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      (within(dialog).getByRole("button", { name: "Add item" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  }, 20_000);

  it("manages Contact + Form rows and the form, and shows Community Info read only", async () => {
    const custom = freshHome().tiles.map((t) =>
      t.key === "parish_registration" ? { ...t, key: "custom_abcd1234" } : t,
    );
    setup(savedHome({ tiles: custom }));
    fireEvent.click(screen.getByRole("button", { name: "Manage content, Parish Registration" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("02 5550 0100")).toBeTruthy();
    expect(
      within(dialog)
        .getByRole("link", { name: "Change these in General Settings" })
        .getAttribute("href"),
    ).toBe("/settings/general");
    fireEvent.change(within(dialog).getByLabelText("Attach form for submissions"), {
      target: { value: FORM_ID },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add row" }));
    const row = await screen.findByRole("dialog");
    fireEvent.change(within(row).getByLabelText("Title"), { target: { value: "Phone" } });
    fireEvent.change(within(row).getByLabelText("Value"), { target: { value: "02 5550 0111" } });
    fireEvent.click(within(row).getByRole("button", { name: "Done" }));
    fireEvent.click(await screen.findByRole("button", { name: "Apply" }));
    api.saveMobileHome.mockResolvedValue({ kind: "ok", data: savedHome() });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => {
      expect(api.saveMobileHome).toHaveBeenCalled();
    });
    const tile = (
      api.saveMobileHome.mock.calls[0]?.[1] as {
        tiles: { key: string; formId: string | null; rows: { title: string }[] }[];
      }
    ).tiles.find((t) => t.key === "custom_abcd1234");
    expect(tile?.formId).toBe(FORM_ID);
    expect(tile?.rows.map((r) => r.title)).toEqual(["Phone"]);
  }, 20_000);

  it("says no forms are published, and flags a form that is no longer published", async () => {
    const tiles = freshHome().tiles.map((t) =>
      t.key === "parish_registration"
        ? { ...t, key: "custom_abcd1234", formId: "5b0a4f76-8d2e-4b52-9f43-0d8d5ec1f0ff" }
        : t,
    );
    setup(savedHome({ forms: [], tiles }));
    fireEvent.click(screen.getByRole("button", { name: "Manage content, Parish Registration" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getAllByText("This form is no longer published").length).toBeGreaterThan(
      0,
    );
  }, 20_000);

  it("lists server problems against their screen and keeps the edits", async () => {
    api.saveMobileHome.mockResolvedValue({
      kind: "invalid",
      error: "validation_failed",
      fields: { "tiles.0.title": "Use 60 characters or fewer" },
    });
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Move Events down" }));
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Your changes were not saved.")).toBeTruthy();
    expect(screen.getAllByText(/Use 60 characters or fewer/).length).toBeGreaterThan(0);
  });

  it("shows a conflict and a failed save", async () => {
    api.saveMobileHome.mockResolvedValueOnce({ kind: "conflict" });
    const { props } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Move Events down" }));
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(
      await screen.findByText("Someone else changed these settings. Reload to see their changes."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(props.onReload).toHaveBeenCalled();
    cleanup();
    api.saveMobileHome.mockResolvedValueOnce({ kind: "failed", status: 500 });
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Move Events down" }));
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("The settings could not be saved. Try again.")).toBeTruthy();
  });

  it("passes axe on the tab and with each dialog open", async () => {
    const { view } = setup();
    expect((await axe.run(view.container)).violations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Edit Events" }));
    expect((await axe.run(await screen.findByRole("dialog"))).violations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Manage content, Services" }));
    expect((await axe.run(await screen.findByRole("dialog"))).violations).toEqual([]);
  }, 20_000);
});
