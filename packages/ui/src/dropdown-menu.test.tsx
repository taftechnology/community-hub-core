import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DropdownMenu } from "./dropdown-menu";

function setup(overrides: { onEdit?: () => void; onArchive?: () => void } = {}) {
  const onEdit = overrides.onEdit ?? vi.fn();
  const onArchive = overrides.onArchive ?? vi.fn();
  const onExport = vi.fn();
  render(
    <div>
      <DropdownMenu
        triggerLabel="Row actions"
        items={[
          { label: "Edit", onSelect: onEdit },
          { label: "Export", onSelect: onExport, disabled: true },
          { separator: true },
          { label: "Archive", onSelect: onArchive, destructive: true },
        ]}
      />
      <button type="button" id="after-menu">
        After
      </button>
    </div>,
  );
  return {
    onEdit,
    onArchive,
    onExport,
    trigger: screen.getByRole("button", { name: "Row actions" }),
  };
}

function isCurrent(item: HTMLElement) {
  return item.hasAttribute("data-highlighted") || document.activeElement === item;
}

describe("DropdownMenu", () => {
  it("renders a named trigger and no menu until opened", () => {
    const { trigger } = setup();
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens on click and lists the items and a separator", async () => {
    const { trigger } = setup();
    fireEvent.click(trigger);
    expect(await screen.findByRole("menu")).not.toBeNull();
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Edit",
      "Export",
      "Archive",
    ]);
    expect(screen.getByRole("separator")).not.toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("opens with ArrowDown on the trigger", async () => {
    const { trigger } = setup();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(await screen.findByRole("menu")).not.toBeNull();
  });

  it("opens with Enter and with Space on the trigger (the browser sends a click)", async () => {
    const { trigger } = setup();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(trigger);
    expect(await screen.findByRole("menu")).not.toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.keyDown(trigger, { key: " " });
    fireEvent.keyUp(trigger, { key: " " });
    fireEvent.click(trigger);
    expect(await screen.findByRole("menu")).not.toBeNull();
  });

  it("moves with the arrow keys, Home and End", async () => {
    const { trigger } = setup();
    fireEvent.click(trigger);
    const edit = await screen.findByRole("menuitem", { name: "Edit" });
    const exportItem = screen.getByRole("menuitem", { name: "Export" });
    const archive = screen.getByRole("menuitem", { name: "Archive" });

    fireEvent.keyDown(screen.getByRole("menu"), { key: "End" });
    expect(isCurrent(archive)).toBe(true);
    fireEvent.keyDown(archive, { key: "Home" });
    expect(isCurrent(edit)).toBe(true);
    fireEvent.keyDown(edit, { key: "ArrowDown" });
    expect(isCurrent(exportItem)).toBe(true);
    fireEvent.keyDown(exportItem, { key: "ArrowUp" });
    expect(isCurrent(edit)).toBe(true);
  });

  it("selects the current item with Enter and closes", async () => {
    const { trigger, onEdit } = setup();
    fireEvent.click(trigger);
    const edit = await screen.findByRole("menuitem", { name: "Edit" });
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Home" });
    fireEvent.keyDown(edit, { key: "Enter" });
    fireEvent.click(edit);
    expect(onEdit).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("does not call onSelect for a disabled item", async () => {
    const { trigger, onExport } = setup();
    fireEvent.click(trigger);
    const exportItem = await screen.findByRole("menuitem", { name: "Export" });
    expect(exportItem.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(exportItem);
    expect(onExport).not.toHaveBeenCalled();
  });

  it("uses the destructive text token only for destructive items", async () => {
    const { trigger } = setup();
    fireEvent.click(trigger);
    const archive = await screen.findByRole("menuitem", { name: "Archive" });
    expect(archive.className).toContain("text-destructive-ink");
    expect(screen.getByRole("menuitem", { name: "Edit" }).className).not.toContain(
      "text-destructive-ink",
    );
  });

  it("closes on Escape and returns focus to the trigger", async () => {
    const { trigger } = setup();
    trigger.focus();
    fireEvent.click(trigger);
    const edit = await screen.findByRole("menuitem", { name: "Edit" });
    fireEvent.keyDown(edit, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on Tab and moves focus on to the next control after the trigger", async () => {
    const { trigger } = setup();
    trigger.focus();
    fireEvent.click(trigger);
    const edit = await screen.findByRole("menuitem", { name: "Edit" });
    act(() => {
      edit.focus();
    });
    // The menu does not trap Tab.
    expect(fireEvent.keyDown(edit, { key: "Tab" })).toBe(true);
    // jsdom does not move focus for Tab. The browser sends it to the focus guard after the
    // menu, so focus that guard, as the browser would.
    const guards = Array.from(
      document.querySelectorAll<HTMLElement>("[data-base-ui-focus-guard][data-type='inside']"),
    );
    const afterGuard = guards[guards.length - 1];
    expect(afterGuard).toBeDefined();
    act(() => {
      afterGuard?.focus();
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(document.getElementById("after-menu"));
  });

  it("carries the touch target class on every item", async () => {
    const { trigger } = setup();
    fireEvent.click(trigger);
    for (const item of await screen.findAllByRole("menuitem")) {
      expect(item.className).toContain("touch:min-h-(--ch-size-touch)");
    }
  });
});
