import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { StatCard } from "./stat-card";

describe("StatCard", () => {
  it("reads the value out with its label", () => {
    render(<StatCard label="Active groups" value={12} />);
    const card = screen.getByRole("group", { name: "Active groups" });
    expect(card.textContent).toContain("Active groups");
    expect(card.textContent).toContain("12");
    expect(card.querySelector("[data-slot='stat-card-value']")?.textContent).toBe("12");
  });

  it("formats numbers for en-AU and accepts a string value", () => {
    const { rerender } = render(<StatCard label="Members" value={1234} />);
    expect(screen.getByText("1,234")).not.toBeNull();
    rerender(<StatCard label="Members" value="1,234 of 5,000" />);
    expect(screen.getByText("1,234 of 5,000")).not.toBeNull();
  });

  it("shows zero as 0, not as an empty or loading card", () => {
    render(<StatCard label="Archived groups" value={0} />);
    const card = screen.getByRole("group", { name: "Archived groups" });
    expect(card.querySelector("[data-slot='stat-card-value']")?.textContent).toBe("0");
    expect(card.getAttribute("data-state")).toBe("ready");
    expect(card.querySelector("[data-slot='skeleton']")).toBeNull();
  });

  it("shows the hint when given", () => {
    render(<StatCard label="Groups" value={3} hint="Across all categories" />);
    expect(screen.getByText("Across all categories")).not.toBeNull();
  });

  it("renders a Skeleton instead of the value while loading", () => {
    render(<StatCard label="Groups" value={3} hint="Across all categories" loading />);
    const card = screen.getByRole("group", { name: "Groups" });
    expect(card.getAttribute("data-state")).toBe("loading");
    expect(card.getAttribute("aria-busy")).toBe("true");
    expect(card.querySelector("[data-slot='skeleton']")).not.toBeNull();
    expect(card.querySelector("[data-slot='stat-card-value']")).toBeNull();
    expect(screen.queryByText("3")).toBeNull();
    expect(screen.queryByText("Across all categories")).toBeNull();
  });

  it("uses the tone on the small icon tile only, never on the card", () => {
    render(<StatCard label="Groups" value={3} tone="violet" icon={<svg data-testid="icon" />} />);
    const card = screen.getByRole("group", { name: "Groups" });
    const tile = card.querySelector("[data-slot='stat-card-icon']");
    expect(tile?.getAttribute("data-tone")).toBe("violet");
    expect(tile?.className).toContain("bg-tone-violet-tint");
    expect(tile?.className).toContain("text-tone-violet-ink");
    expect(card.className).not.toContain("tone-");
    expect(card.className).toContain("border");
    expect(card.className).not.toContain("shadow");
  });

  it("draws no icon tile without an icon", () => {
    render(<StatCard label="Groups" value={3} tone="violet" />);
    expect(document.querySelector("[data-slot='stat-card-icon']")).toBeNull();
  });
});
