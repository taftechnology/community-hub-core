import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { savedHome } from "./fixtures/mobile-home";
import { NavigationTab } from "./mobile-home-navigation";

const api = vi.hoisted(() => ({ saveMobileHome: vi.fn() }));
vi.mock("./mobile-home-api", () => api);

function setup(home = savedHome()) {
  const props = {
    slug: "parish",
    home,
    onSaved: vi.fn(),
    onReload: vi.fn(),
    onDirtyChange: vi.fn(),
  };
  return { props, view: render(<NavigationTab {...props} />) };
}

const sixItems = () =>
  Array.from({ length: 6 }, (_, i) => ({
    key: `nav_${String(i)}`,
    label: `Item ${String(i)}`,
    icon: "Home",
    action: "home",
    enabled: true,
  }));

afterEach(() => {
  cleanup();
  api.saveMobileHome.mockReset();
});

describe("Navigation tab", () => {
  it("lists the bar, reorders it, and saves only the navigation", async () => {
    api.saveMobileHome.mockResolvedValue({ kind: "ok", data: savedHome({ version: 5 }) });
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Move Home down" }));
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Mobile app settings saved.")).toBeTruthy();
    const body = api.saveMobileHome.mock.calls[0]?.[1] as {
      tab: string;
      version: number;
      navigation: { key: string }[];
    };
    expect(Object.keys(body).sort()).toEqual(["navigation", "tab", "version"]);
    expect(body.tab).toBe("navigation");
    expect(body.version).toBe(4);
    expect(body.navigation.slice(0, 2).map((n) => n.key)).toEqual(["nav_events", "nav_home"]);
  });

  it("shows the default-bar note when the bar is empty", () => {
    setup(savedHome({ navigation: [] }));
    expect(screen.getByText("With no items, the app shows the default bar.")).toBeTruthy();
  });

  it("adds an item with a label, icon and action, and edits one", async () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Add item" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    expect(await within(dialog).findByText("Enter a label")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Label"), { target: { value: "Gifts" } });
    fireEvent.change(within(dialog).getByLabelText("Action"), { target: { value: "gift_shop" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Gifts")).toBeTruthy();
    expect(screen.getByText(/Gift Shop/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit Gifts" }));
    const edit = await screen.findByRole("dialog");
    fireEvent.change(within(edit).getByLabelText("Label"), {
      target: { value: "A label that is far too long" },
    });
    fireEvent.click(within(edit).getByRole("button", { name: "Apply" }));
    expect(await within(edit).findByText("Use 20 characters or fewer")).toBeTruthy();
  });

  it("allows no more than 6 items", () => {
    setup(savedHome({ navigation: sixItems() }));
    expect((screen.getByRole("button", { name: "Add item" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByText("The bar holds at most 6 items.")).toBeTruthy();
  });

  it("deletes an item only after a confirmation, and switches one off", async () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Delete Events" }));
    const confirm = await screen.findByRole("dialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "Keep item" }));
    expect(screen.getByRole("button", { name: "Delete Events" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete Events" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete item" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Delete Events" })).toBeNull();
    });
    fireEvent.click(screen.getByRole("switch", { name: "Show Home" }));
    expect((screen.getByRole("switch", { name: "Show Home" }) as HTMLInputElement).checked).toBe(
      false,
    );
  });

  it("lists server problems, a conflict and a failed save", async () => {
    api.saveMobileHome.mockResolvedValueOnce({
      kind: "invalid",
      error: "validation_failed",
      fields: { "navigation.0.label": "Use 20 characters or fewer" },
    });
    const { props } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Move Home down" }));
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Your changes were not saved.")).toBeTruthy();
    expect(screen.getByText(/Use 20 characters or fewer/)).toBeTruthy();
    api.saveMobileHome.mockResolvedValueOnce({ kind: "conflict" });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Reload" }));
    expect(props.onReload).toHaveBeenCalled();
  });

  it("passes axe on the tab and with the item dialog open", async () => {
    const { view } = setup();
    expect((await axe.run(view.container)).violations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Add item" }));
    expect((await axe.run(await screen.findByRole("dialog"))).violations).toEqual([]);
  }, 20_000);
});
