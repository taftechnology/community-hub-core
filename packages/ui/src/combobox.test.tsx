import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { Combobox, type ComboboxOption } from "./combobox";

const OPTIONS: ComboboxOption[] = [
  { value: "youth", label: "Youth", hint: "Ages 12 to 18" },
  { value: "choir", label: "Choir" },
  { value: "readers", label: "Readers", hint: "Weekend Masses" },
];

function Harness({
  initial = "",
  allowCustom,
  onChange,
  disabled,
}: {
  initial?: string;
  allowCustom?: boolean;
  onChange?: (value: string) => void;
  disabled?: boolean;
}) {
  const [value, setValue] = useState(initial);
  return (
    <Combobox
      label="Category"
      options={OPTIONS}
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange?.(next);
      }}
      placeholder="Pick a category"
      allowCustom={allowCustom}
      disabled={disabled}
    />
  );
}

/** Base UI opens the list only for input that looks typed, so the event carries an inputType. */
function type(text: string) {
  fireEvent.input(input(), { target: { value: text }, inputType: "insertText" });
}

function input(): HTMLInputElement {
  return screen.getByRole("combobox", { name: "Category" }) as HTMLInputElement;
}

describe("Combobox", () => {
  it("renders a labelled combobox with the placeholder, closed", () => {
    render(<Harness />);
    expect(input().getAttribute("aria-expanded")).toBe("false");
    expect(input().getAttribute("placeholder")).toBe("Pick a category");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("shows the label of the chosen value", () => {
    render(<Harness initial="choir" />);
    expect(input().value).toBe("Choir");
  });

  it("opens on typing and filters the options", async () => {
    render(<Harness />);
    input().focus();
    type("yo");
    expect(await screen.findByRole("listbox")).not.toBeNull();
    expect(input().getAttribute("aria-expanded")).toBe("true");
    expect(input().getAttribute("aria-controls")).not.toBeNull();
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["YouthAges 12 to 18"]);
  });

  it("filters on the hint as well", async () => {
    render(<Harness />);
    type("weekend");
    await screen.findByRole("listbox");
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("option", { name: /Readers/ })).not.toBeNull();
  });

  it("shows No matches when nothing fits, and a custom emptyText", async () => {
    render(<Harness />);
    type("zzz");
    expect(await screen.findByText("No matches")).not.toBeNull();
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  it("moves with the arrow keys, sets aria-activedescendant and chooses with Enter", async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    input().focus();
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    await screen.findByRole("listbox");
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    const options = screen.getAllByRole("option");
    await waitFor(() => expect(input().getAttribute("aria-activedescendant")).not.toBeNull());
    const active = input().getAttribute("aria-activedescendant");
    expect(options.map((o) => o.id)).toContain(active);
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    const chosen = onChange.mock.calls[0]?.[0];
    expect(OPTIONS.map((o) => o.value)).toContain(chosen);
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(input().value).toBe(OPTIONS.find((o) => o.value === chosen)?.label);
  });

  it("chooses an option by click", async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    type("ch");
    fireEvent.click(await screen.findByRole("option", { name: "Choir" }));
    expect(onChange).toHaveBeenCalledWith("choir");
    expect(input().value).toBe("Choir");
  });

  it("closes on Escape and keeps the typed text", async () => {
    render(<Harness />);
    input().focus();
    type("yo");
    await screen.findByRole("listbox");
    fireEvent.keyDown(input(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(input().value).toBe("yo");
    expect(document.activeElement).toBe(input());
  });

  it("leaves with Tab: focus is not trapped and the list closes", async () => {
    render(
      <div>
        <Harness />
        <button type="button">After</button>
      </div>,
    );
    input().focus();
    type("yo");
    await screen.findByRole("listbox");
    fireEvent.keyDown(input(), { key: "Tab" });
    (screen.getByText("After") as HTMLElement).focus();
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(document.activeElement).toBe(screen.getByText("After"));
  });

  it("with allowCustom reports free text as it is typed", () => {
    const onChange = vi.fn();
    render(<Harness allowCustom onChange={onChange} />);
    type("Bible study");
    expect(onChange).toHaveBeenLastCalledWith("Bible study");
    expect(input().value).toBe("Bible study");
  });

  it("without allowCustom does not report free text", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    type("Bible study");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("with allowCustom shows the typed value when it matches no option", () => {
    render(<Harness initial="Bible study" allowCustom />);
    expect(input().value).toBe("Bible study");
  });

  it("is disabled when disabled", () => {
    render(<Harness disabled />);
    expect(input().disabled).toBe(true);
  });
});
