import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Tabs } from "./tabs.js";

const ITEMS = [
  { value: "one", label: "One" },
  { value: "two", label: "Two" },
  { value: "three", label: "Three" },
];

describe("Tabs", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders a tablist with the given accessible name and one tab per item", () => {
    render(<Tabs label="Sections" items={ITEMS} value="one" onValueChange={() => {}} />);
    expect(screen.getByRole("tablist", { name: "Sections" })).toBeDefined();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "One",
      "Two",
      "Three",
    ]);
    expect(screen.getByRole("tab", { name: "One" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Two" }).getAttribute("aria-selected")).toBe("false");
  });

  it("moves focus between tabs with the arrow keys", async () => {
    render(<Tabs label="Sections" items={ITEMS} value="one" onValueChange={() => {}} />);
    const one = screen.getByRole("tab", { name: "One" });
    one.focus();
    fireEvent.keyDown(one, { key: "ArrowRight" });
    const two = screen.getByRole("tab", { name: "Two" });
    await waitFor(() => expect(document.activeElement).toBe(two));
    fireEvent.keyDown(two, { key: "ArrowLeft" });
    await waitFor(() => expect(document.activeElement).toBe(one));
  });

  it("calls onValueChange when a tab is chosen", () => {
    const onValueChange = vi.fn();
    render(<Tabs label="Sections" items={ITEMS} value="one" onValueChange={onValueChange} />);
    fireEvent.click(screen.getByRole("tab", { name: "Three" }));
    expect(onValueChange).toHaveBeenCalledTimes(1);
    expect(onValueChange.mock.calls[0]?.[0]).toBe("three");
  });

  it("segmented variant puts the tabs on a muted track and still passes axe", async () => {
    const { container } = render(
      <Tabs
        label="Sections"
        variant="segmented"
        items={ITEMS}
        value="two"
        onValueChange={() => {}}
      />,
    );
    expect(screen.getByRole("tablist", { name: "Sections" }).className).toContain("bg-muted");
    expect(screen.getByRole("tab", { name: "Two" }).className).toContain("rounded-md");
    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  it("passes axe", async () => {
    const { container } = render(
      <Tabs label="Sections" items={ITEMS} value="two" onValueChange={() => {}} />,
    );
    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations).toEqual([]);
  });
});
