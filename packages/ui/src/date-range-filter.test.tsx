import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DateRangeFilter } from "./date-range-filter.js";

const EMPTY = { from: "", to: "" };

function open() {
  fireEvent.click(screen.getByRole("button", { name: /Date range/ }));
}
const from = () => screen.getByLabelText("From") as HTMLInputElement;
const to = () => screen.getByLabelText("To") as HTMLInputElement;
function type(input: HTMLInputElement, value: string) {
  fireEvent.change(input, { target: { value } });
}

describe("DateRangeFilter", () => {
  afterEach(() => cleanup());

  it("shows From and To date inputs with Clear, Cancel and Apply when opened", () => {
    render(<DateRangeFilter label="Date range" value={EMPTY} onApply={() => {}} />);
    expect(screen.queryByLabelText("From")).toBeNull();
    open();
    expect(from().type).toBe("date");
    expect(to().type).toBe("date");
    for (const name of ["Clear", "Cancel", "Apply"]) {
      expect(screen.getByRole("button", { name })).toBeDefined();
    }
  });

  it("applies an inclusive range, so one day (From equal to To) is allowed", () => {
    const onApply = vi.fn();
    render(<DateRangeFilter label="Date range" value={EMPTY} onApply={onApply} />);
    open();
    type(from(), "2026-12-01");
    type(to(), "2026-12-01");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApply).toHaveBeenCalledWith({ from: "2026-12-01", to: "2026-12-01" });
  });

  it("refuses a To before From with an alert and does not apply", () => {
    const onApply = vi.fn();
    render(<DateRangeFilter label="Date range" value={EMPTY} onApply={onApply} />);
    open();
    type(from(), "2026-12-10");
    type(to(), "2026-12-01");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApply).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("To date must be on or after");
    expect(to().getAttribute("aria-invalid")).toBe("true");
  });

  it("accepts an open-ended range (only From, or only To)", () => {
    const onApply = vi.fn();
    render(<DateRangeFilter label="Date range" value={EMPTY} onApply={onApply} />);
    open();
    type(from(), "2026-12-01");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApply).toHaveBeenCalledWith({ from: "2026-12-01", to: "" });
  });

  it("keeps typed values on Cancel, without applying", () => {
    const onApply = vi.fn();
    render(<DateRangeFilter label="Date range" value={EMPTY} onApply={onApply} />);
    open();
    type(from(), "2026-12-02");
    type(to(), "2026-12-05");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("From")).toBeNull();
    expect(onApply).not.toHaveBeenCalled();
    open();
    expect(from().value).toBe("2026-12-02");
    expect(to().value).toBe("2026-12-05");
  });

  it("Clear empties both dates and applies the empty range", () => {
    const onApply = vi.fn();
    render(
      <DateRangeFilter
        label="Date range"
        value={{ from: "2026-12-01", to: "2026-12-03" }}
        onApply={onApply}
      />,
    );
    open();
    expect(from().value).toBe("2026-12-01");
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onApply).toHaveBeenCalledWith({ from: "", to: "" });
  });

  it("names the applied range on the trigger", () => {
    render(
      <DateRangeFilter
        label="Date range"
        value={{ from: "2026-12-01", to: "2026-12-03" }}
        onApply={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: /Date range/ }).textContent).toContain(
      "2026-12-01 to 2026-12-03",
    );
  });
});
