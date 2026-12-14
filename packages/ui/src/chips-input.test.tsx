import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChipsInput } from "./chips-input.js";

function Harness({
  initial = [],
  onChangeSpy,
  maxItems,
  maxLength,
  invalid,
  ariaDescribedBy,
  disabled,
  removeLabel,
}: {
  initial?: string[];
  onChangeSpy?: (next: string[]) => void;
  maxItems?: number;
  maxLength?: number;
  invalid?: boolean;
  ariaDescribedBy?: string;
  disabled?: boolean;
  removeLabel?: (chip: string) => string;
}) {
  const [value, setValue] = useState(initial);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
      }}
    >
      <ChipsInput
        label="Categories"
        placeholder="Add a category"
        value={value}
        onChange={(next) => {
          setValue(next);
          onChangeSpy?.(next);
        }}
        {...(maxItems !== undefined ? { maxItems } : {})}
        {...(maxLength !== undefined ? { maxLength } : {})}
        {...(invalid !== undefined ? { invalid } : {})}
        {...(ariaDescribedBy !== undefined ? { "aria-describedby": ariaDescribedBy } : {})}
        {...(disabled !== undefined ? { disabled } : {})}
        {...(removeLabel !== undefined ? { removeLabel } : {})}
      />
    </form>
  );
}

describe("ChipsInput", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders label, placeholder, existing chips and unique remove button names", () => {
    render(<Harness initial={["Music", "Social"]} />);
    const input = screen.getByRole("textbox", { name: "Categories" }) as HTMLInputElement;
    expect(input.placeholder).toBe("Add a category");
    expect(screen.getByText("Music")).toBeDefined();
    expect(screen.getByText("Social")).toBeDefined();
    expect(screen.getByRole("button", { name: "Remove Music" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Remove Social" })).toBeDefined();
  });

  it("adds trimmed chips on Enter and comma, ignores blanks, and prevents form submit", () => {
    const onChangeSpy = vi.fn();
    render(<Harness onChangeSpy={onChangeSpy} />);
    const input = screen.getByRole("textbox", { name: "Categories" }) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "  Music  " } });
    const enterNotCancelled = fireEvent.keyDown(input, { key: "Enter" });
    expect(enterNotCancelled).toBe(false);
    expect(onChangeSpy).toHaveBeenCalledTimes(1);
    expect(onChangeSpy).toHaveBeenLastCalledWith(["Music"]);
    expect(input.value).toBe("");

    fireEvent.change(input, { target: { value: "Youth" } });
    fireEvent.keyDown(input, { key: "," });
    expect(onChangeSpy).toHaveBeenCalledTimes(2);
    expect(onChangeSpy).toHaveBeenLastCalledWith(["Music", "Youth"]);
    expect(input.value).toBe("");

    fireEvent.change(input, { target: { value: "Choir, Outreach," } });
    expect(onChangeSpy).toHaveBeenCalledTimes(3);
    expect(onChangeSpy).toHaveBeenLastCalledWith(["Music", "Youth", "Choir", "Outreach"]);
    expect(input.value).toBe("");

    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChangeSpy).toHaveBeenCalledTimes(3);
  });

  it("ignores case-insensitive duplicates", () => {
    const onChangeSpy = vi.fn();
    render(<Harness initial={["Music"]} onChangeSpy={onChangeSpy} />);
    const input = screen.getByRole("textbox", { name: "Categories" }) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "music" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(input.value).toBe("");

    fireEvent.change(input, { target: { value: "  MUSIC " } });
    fireEvent.keyDown(input, { key: "," });
    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("refuses chips over maxLength (in code points) with an error message and preserves input", () => {
    const onChangeSpy = vi.fn();
    render(<Harness maxLength={5} onChangeSpy={onChangeSpy} />);
    const input = screen.getByRole("textbox", { name: "Categories" }) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "123456" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(input.value).toBe("123456");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(/5 characters or fewer/i)).toBeDefined();

    // 5 emoji code points (each 2 UTF-16 code units) must be accepted when maxLength is 5.
    fireEvent.change(input, { target: { value: "🎉🎉🎉🎉🎉" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChangeSpy).toHaveBeenCalledWith(["🎉🎉🎉🎉🎉"]);
  });

  it("stops adding once maxItems is reached", () => {
    const onChangeSpy = vi.fn();
    render(<Harness initial={["One", "Two"]} maxItems={2} onChangeSpy={onChangeSpy} />);
    const input = screen.getByRole("textbox", { name: "Categories" }) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "Three" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(screen.getAllByRole("button")).toHaveLength(2);
    expect(screen.getByText(/2 items/i)).toBeDefined();
  });

  it("does not remove chips when pressing Backspace on an empty input", () => {
    const onChangeSpy = vi.fn();
    render(<Harness initial={["Music", "Social"]} onChangeSpy={onChangeSpy} />);
    const input = screen.getByRole("textbox", { name: "Categories" }) as HTMLInputElement;
    input.focus();
    fireEvent.keyDown(input, { key: "Backspace" });
    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(screen.getByText("Music")).toBeDefined();
    expect(screen.getByText("Social")).toBeDefined();
  });

  it("removes a chip via its remove button, supports custom removeLabel, and keeps focus inside", () => {
    const onChangeSpy = vi.fn();
    render(
      <Harness
        initial={["Music", "Social"]}
        onChangeSpy={onChangeSpy}
        removeLabel={(chip) => `Delete tag ${chip}`}
      />,
    );
    const removeMusic = screen.getByRole("button", { name: "Delete tag Music" });
    removeMusic.focus();
    fireEvent.click(removeMusic);
    expect(onChangeSpy).toHaveBeenCalledWith(["Social"]);
    expect(screen.queryByText("Music")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Delete tag Social" }));

    fireEvent.click(screen.getByRole("button", { name: "Delete tag Social" }));
    expect(onChangeSpy).toHaveBeenLastCalledWith([]);
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Categories" }));
  });

  it("forwards invalid and aria-describedby and disables input and remove buttons when disabled", () => {
    const onChangeSpy = vi.fn();
    const { rerender } = render(
      <div>
        <p id="ext-help">At least one category</p>
        <ChipsInput
          label="Categories"
          value={["Music"]}
          onChange={onChangeSpy}
          invalid
          aria-describedby="ext-help"
        />
      </div>,
    );
    const input = screen.getByRole("textbox", { name: "Categories" });
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toContain("ext-help");

    rerender(<ChipsInput label="Categories" value={["Music"]} onChange={onChangeSpy} disabled />);
    const disabledInput = screen.getByRole("textbox", { name: "Categories" }) as HTMLInputElement;
    const removeBtn = screen.getByRole("button", { name: "Remove Music" }) as HTMLButtonElement;
    expect(disabledInput.disabled).toBe(true);
    expect(removeBtn.disabled).toBe(true);
    fireEvent.click(removeBtn);
    expect(onChangeSpy).not.toHaveBeenCalled();
  });
});
