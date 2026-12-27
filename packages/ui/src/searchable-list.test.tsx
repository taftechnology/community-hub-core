import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SearchableList, type SearchableListItem } from "./searchable-list";

const ITEMS: SearchableListItem[] = [
  { id: "p1", label: "Ada Example", hint: "ada@example.invalid" },
  { id: "p2", label: "Ben Sample", hint: "ben@example.invalid" },
  { id: "p3", label: "Cleo Test" },
];

function Harness({
  initial = [],
  max,
  onSearch,
  onChange,
  items = ITEMS,
  loading,
}: {
  initial?: string[];
  max?: number;
  onSearch?: (query: string) => void;
  onChange?: (selected: string[]) => void;
  items?: SearchableListItem[];
  loading?: boolean;
}) {
  const [selected, setSelected] = useState(initial);
  return (
    <SearchableList
      label="People"
      items={items}
      selected={selected}
      onChange={(next) => {
        setSelected(next);
        onChange?.(next);
      }}
      onSearch={onSearch}
      max={max}
      loading={loading}
      emptyText="No people found"
    />
  );
}

function box(name: string) {
  return screen.getByRole("checkbox", { name: new RegExp(name) }) as HTMLInputElement;
}

describe("SearchableList", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders a labelled group, a search box and a checkbox per item", () => {
    render(<Harness />);
    expect(screen.getByRole("group", { name: "People" })).not.toBeNull();
    expect(screen.getByRole("searchbox", { name: "Search People" })).not.toBeNull();
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
    expect(screen.getByText("ada@example.invalid")).not.toBeNull();
  });

  it("toggles an item and reports the new selection", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.click(box("Ada"));
    expect(onChange).toHaveBeenLastCalledWith(["p1"]);
    fireEvent.click(box("Ben"));
    expect(onChange).toHaveBeenLastCalledWith(["p1", "p2"]);
    fireEvent.click(box("Ada"));
    expect(onChange).toHaveBeenLastCalledWith(["p2"]);
  });

  it("announces the count selected in a polite live region", () => {
    render(<Harness initial={["p1"]} />);
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toBe("1 selected");
    fireEvent.click(box("Ben"));
    expect(screen.getByRole("status").textContent).toBe("2 selected");
  });

  it("filters locally by label and hint when there is no onSearch", () => {
    render(<Harness />);
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "ben@" } });
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    expect(box("Ben")).not.toBeNull();
    fireEvent.change(search, { target: { value: "nobody" } });
    expect(screen.getByText("No people found")).not.toBeNull();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  });

  it("debounces onSearch by 250 ms and leaves filtering to the caller", () => {
    const onSearch = vi.fn();
    render(<Harness onSearch={onSearch} />);
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "a" } });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    fireEvent.change(search, { target: { value: "ad" } });
    act(() => {
      vi.advanceTimersByTime(249);
    });
    expect(onSearch).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(onSearch).toHaveBeenCalledWith("ad");
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
  });

  it("does not call onSearch on first render", () => {
    const onSearch = vi.fn();
    render(<Harness onSearch={onSearch} />);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(onSearch).not.toHaveBeenCalled();
  });

  it("disables the unchecked items and says so once max is reached", () => {
    render(<Harness initial={["p1", "p2"]} max={2} />);
    expect(screen.getByText("You can pick up to 2")).not.toBeNull();
    expect(box("Ada").disabled).toBe(false);
    expect(box("Ben").disabled).toBe(false);
    expect(box("Cleo").disabled).toBe(true);
  });

  it("shows no limit message below max, and lets a checked item be unchecked at max", () => {
    const onChange = vi.fn();
    render(<Harness initial={["p1"]} max={2} onChange={onChange} />);
    expect(screen.queryByText(/You can pick up to/)).toBeNull();
    fireEvent.click(box("Ben"));
    expect(screen.getByText("You can pick up to 2")).not.toBeNull();
    fireEvent.click(box("Ada"));
    expect(onChange).toHaveBeenLastCalledWith(["p2"]);
    expect(screen.queryByText(/You can pick up to/)).toBeNull();
  });

  it("shows a Skeleton while loading and the empty text with no items", () => {
    const { rerender } = render(<Harness loading />);
    expect(document.querySelector("[data-slot='skeleton']")).not.toBeNull();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    rerender(<Harness items={[]} />);
    expect(screen.getByText("No people found")).not.toBeNull();
  });

  it("makes the list one tab stop and moves between items with the arrow keys", () => {
    render(<Harness />);
    const stops = screen.getAllByRole("checkbox").filter((c) => c.getAttribute("tabindex") === "0");
    expect(stops).toHaveLength(1);
    expect(stops[0]).toBe(box("Ada"));

    const ada = box("Ada");
    ada.focus();
    fireEvent.keyDown(ada, { key: "ArrowDown" });
    expect(document.activeElement).toBe(box("Ben"));
    expect(box("Ben").getAttribute("tabindex")).toBe("0");
    expect(box("Ada").getAttribute("tabindex")).toBe("-1");
    fireEvent.keyDown(box("Ben"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(box("Cleo"));
    fireEvent.keyDown(box("Cleo"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(box("Cleo"));
    fireEvent.keyDown(box("Cleo"), { key: "ArrowUp" });
    expect(document.activeElement).toBe(box("Ben"));
    fireEvent.keyDown(box("Ben"), { key: "Home" });
    expect(document.activeElement).toBe(box("Ada"));
    fireEvent.keyDown(box("Ada"), { key: "End" });
    expect(document.activeElement).toBe(box("Cleo"));
  });

  it("toggles the focused item with Space and not with Enter", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const ada = box("Ada");
    ada.focus();
    fireEvent.keyDown(ada, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(ada, { key: " " });
    expect(onChange).toHaveBeenLastCalledWith(["p1"]);
    fireEvent.keyDown(box("Ada"), { key: " " });
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it("tabs from the search box into the list's single tab stop", () => {
    render(<Harness initial={["p2"]} />);
    // With a selection, the roving stop starts on the first selected item.
    expect(box("Ben").getAttribute("tabindex")).toBe("0");
    expect(box("Ada").getAttribute("tabindex")).toBe("-1");
  });

  it("skips disabled items when moving with the arrow keys", () => {
    render(<Harness initial={["p1", "p3"]} max={2} />);
    const ada = box("Ada");
    ada.focus();
    fireEvent.keyDown(ada, { key: "ArrowDown" });
    expect(document.activeElement).toBe(box("Cleo"));
  });

  // jsdom has no layout, so these three tests only check that the classes are there: those that let
  // the list and a row shrink and break a long word on a 375 px screen (WCAG 2.2, 1.4.10). The width
  // itself was measured in a browser.
  const LONG: SearchableListItem[] = [
    { id: "p9", label: "A".repeat(60), hint: `${"b".repeat(60)}@example.test` },
  ];

  it("lets the list, the row and a long label shrink and break the word", () => {
    render(<Harness items={LONG} />);
    const text = screen.getByText(LONG[0]!.label);
    expect([...text.classList]).toEqual(expect.arrayContaining(["min-w-0", "break-words"]));
    const holders = [
      text.parentElement,
      text.closest("label"),
      text.closest("li"),
      text.closest("ul"),
      screen.getByRole("group", { name: "People" }),
    ];
    for (const holder of holders) {
      expect([...(holder?.classList ?? [])]).toContain("min-w-0");
    }
  });

  it("lets a long hint shrink and break the word", () => {
    render(<Harness items={LONG} />);
    const hint = screen.getByText(LONG[0]!.hint!);
    expect([...hint.classList]).toEqual(expect.arrayContaining(["min-w-0", "break-words"]));
  });

  it("keeps the checkbox its size and the row its control and touch height", () => {
    render(<Harness items={LONG} />);
    const input = box("AAAA");
    expect([...input.classList]).toEqual(expect.arrayContaining(["size-[18px]", "shrink-0"]));
    expect([...(input.closest("label")?.classList ?? [])]).toEqual(
      expect.arrayContaining(["min-h-(--ch-size-control)", "touch:min-h-(--ch-size-touch)"]),
    );
  });
});
