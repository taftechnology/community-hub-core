import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { tokens } from "@community-hub/tokens";
import { useState } from "react";

import { ColourField } from "./colour-field";
import { TONE_KEYS, type ToneKey } from "./tone";

const NAMES = [
  "Blue",
  "Green",
  "Orange",
  "Violet",
  "Pink",
  "Fuchsia",
  "Teal",
  "Amber",
  "Rose",
  "Cyan",
];

function toneKeysInTokens(mode: "light" | "dark"): string[] {
  const keys = Object.keys(tokens.modes[mode].color)
    .map((name) => /^tone-(.+)-tint$/.exec(name)?.[1])
    .filter((key): key is string => key !== undefined);
  return keys;
}

function offeredKeys(): string[] {
  return screen
    .getAllByRole("radio")
    .map((radio) => radio.closest("label")?.querySelector<HTMLInputElement>("input")?.value ?? "");
}

describe("ColourField", () => {
  it("offers exactly the tone keys in the tokens, in order, for both modes", () => {
    render(<ColourField label="Colour" value={null} onChange={() => {}} />);
    expect(toneKeysInTokens("light")).toHaveLength(10);
    expect(toneKeysInTokens("dark")).toEqual(toneKeysInTokens("light"));
    expect(offeredKeys()).toEqual(toneKeysInTokens("light"));
    expect([...TONE_KEYS]).toEqual(toneKeysInTokens("light"));
  });

  it("has a tint and an ink token for every key it offers", () => {
    for (const key of TONE_KEYS) {
      expect(tokens.modes.light.color).toHaveProperty(`tone-${key}-tint`);
      expect(tokens.modes.light.color).toHaveProperty(`tone-${key}-ink`);
      expect(tokens.modes.dark.color).toHaveProperty(`tone-${key}-tint`);
      expect(tokens.modes.dark.color).toHaveProperty(`tone-${key}-ink`);
    }
  });

  it("gives every option a visible text name, so colour is never the only signal", () => {
    render(<ColourField label="Colour" value={null} onChange={() => {}} />);
    for (const name of NAMES) {
      expect(screen.getByRole("radio", { name })).not.toBeNull();
      expect(screen.getByText(name).textContent).toBe(name);
    }
    expect(screen.getAllByRole("radio")).toHaveLength(10);
  });

  it("draws each swatch with its tint fill and ink border and mark", () => {
    render(<ColourField label="Colour" value={null} onChange={() => {}} />);
    for (const key of TONE_KEYS) {
      const swatch = document.querySelector(`[data-tone='${key}']`);
      expect(swatch?.className).toContain(`bg-tone-${key}-tint`);
      expect(swatch?.className).toContain(`border-tone-${key}-ink`);
      expect(swatch?.className).toContain(`text-tone-${key}-ink`);
    }
  });

  it("names the group with its label", () => {
    render(<ColourField label="Group colour" value="teal" onChange={() => {}} />);
    expect(screen.getByRole("radiogroup", { name: "Group colour" })).not.toBeNull();
  });

  it("marks the selected option with a check mark and checked state", () => {
    render(<ColourField label="Colour" value="teal" onChange={() => {}} />);
    const teal = screen.getByRole("radio", { name: "Teal" });
    expect(teal.getAttribute("aria-checked")).toBe("true");
    expect(teal.querySelector("svg")).not.toBeNull();
    for (const other of screen.getAllByRole("radio")) {
      if (other !== teal) {
        expect(other.getAttribute("aria-checked")).toBe("false");
        expect(other.querySelector("svg")).toBeNull();
      }
    }
  });

  it("selects nothing when the value is null", () => {
    render(<ColourField label="Colour" value={null} onChange={() => {}} />);
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio.getAttribute("aria-checked")).toBe("false");
    }
  });

  it("calls onChange with the key when an option is chosen", () => {
    const onChange = vi.fn();
    render(<ColourField label="Colour" value="blue" onChange={onChange} />);
    fireEvent.click(screen.getByRole("radio", { name: "Rose" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toBe("rose");
  });

  it("moves and selects with the arrow keys", async () => {
    const onChange = vi.fn();
    function Harness() {
      const [value, setValue] = useState<ToneKey>("blue");
      return (
        <ColourField
          label="Colour"
          value={value}
          onChange={(next) => {
            onChange(next);
            setValue(next);
          }}
        />
      );
    }
    render(<Harness />);
    const blue = screen.getByRole("radio", { name: "Blue" });
    blue.focus();
    fireEvent.keyDown(blue, { key: "ArrowRight" });
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith("green"));
    expect(screen.getByRole("radio", { name: "Green" }).getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Green" }));
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowLeft" });
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith("blue"));
  });

  it("is a single tab stop, so Tab leaves the group", () => {
    render(<ColourField label="Colour" value="violet" onChange={() => {}} />);
    const radios = screen.getAllByRole("radio");
    const stops = radios.filter((radio) => radio.getAttribute("tabindex") === "0");
    expect(stops).toHaveLength(1);
    expect(stops[0]).toBe(screen.getByRole("radio", { name: "Violet" }));
  });

  it("disables every option when disabled", () => {
    const onChange = vi.fn();
    render(<ColourField label="Colour" value="blue" onChange={onChange} disabled />);
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio.getAttribute("aria-disabled")).toBe("true");
    }
    fireEvent.click(screen.getByRole("radio", { name: "Rose" }));
    expect(onChange).not.toHaveBeenCalled();
  });
});
