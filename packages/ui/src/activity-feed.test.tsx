import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ActivityFeed, formatActivityTime, type ActivityEntry } from "./activity-feed";

const FIRST: ActivityEntry = {
  id: "a1",
  type: "Contact",
  action: "Updated",
  title: "Contact details updated",
  occurredAt: new Date(2026, 0, 5, 9, 15),
  who: "A staff member",
};
const SECOND: ActivityEntry = {
  id: "a2",
  type: "Group",
  action: "Added",
  title: "Added to a group",
  occurredAt: new Date(2025, 11, 31, 16, 40),
  who: "System",
};

describe("ActivityFeed", () => {
  it("defaults the title to Activity Logs and counts the entries", () => {
    render(<ActivityFeed entries={[FIRST, SECOND]} />);
    expect(screen.getByRole("heading", { name: "Activity Logs" })).not.toBeNull();
    expect(screen.getByText("2 entries")).not.toBeNull();
  });

  it("says 1 entry for a single entry and 0 entries for none", () => {
    const { rerender } = render(<ActivityFeed entries={[FIRST]} />);
    expect(screen.getByText("1 entry")).not.toBeNull();
    rerender(<ActivityFeed entries={[]} />);
    expect(screen.getByText("0 entries")).not.toBeNull();
  });

  it("takes a custom title", () => {
    render(<ActivityFeed title="Recent changes" entries={[FIRST]} />);
    expect(screen.getByRole("heading", { name: "Recent changes" })).not.toBeNull();
  });

  it("renders an ordered list in the order given, without sorting", () => {
    render(<ActivityFeed entries={[SECOND, FIRST]} />);
    const list = screen.getByRole("list");
    expect(list.tagName).toBe("OL");
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("Added to a group");
    expect(items[1]?.textContent).toContain("Contact details updated");
  });

  it("shows the type as a pill, the action, the title and the en-AU date, time and who", () => {
    render(<ActivityFeed entries={[FIRST]} />);
    const item = screen.getByRole("listitem");
    expect(item.querySelector("[data-slot='activity-feed-type']")?.textContent).toBe("Contact");
    expect(item.textContent).toContain("Updated");
    expect(item.textContent).toContain("Contact details updated");
    expect(item.textContent).toContain("5 Jan 2026, 9:15 am. By: A staff member");
  });

  it("formats afternoon times and ISO strings in en-AU", () => {
    expect(formatActivityTime(new Date(2025, 11, 31, 16, 40))).toBe("31 Dec 2025, 4:40 pm");
    expect(formatActivityTime(new Date(2026, 0, 5, 0, 5).toISOString())).toBe(
      "5 Jan 2026, 12:05 am",
    );
  });

  it("renders only the given strings, with no second free-text line", () => {
    render(<ActivityFeed entries={[FIRST]} />);
    const item = screen.getByRole("listitem");
    expect(item.querySelectorAll("p")).toHaveLength(2);
  });

  it("shows the empty text, with the default No activity yet", () => {
    const { rerender } = render(<ActivityFeed entries={[]} />);
    expect(screen.getByText("No activity yet")).not.toBeNull();
    expect(screen.queryByRole("list")).toBeNull();
    rerender(<ActivityFeed entries={[]} emptyText="Nothing here" />);
    expect(screen.getByText("Nothing here")).not.toBeNull();
  });

  it("shows a Skeleton while loading, with no entries or count", () => {
    render(<ActivityFeed entries={[FIRST]} loading />);
    expect(document.querySelector("[data-slot='skeleton']")).not.toBeNull();
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText("1 entry")).toBeNull();
    expect(document.querySelector("[data-slot='activity-feed']")?.getAttribute("aria-busy")).toBe(
      "true",
    );
  });
});
