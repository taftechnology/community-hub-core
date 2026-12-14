import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RadioCards, type RadioCardOption } from "./radio-cards.js";

const OPTIONS: RadioCardOption[] = [
  { value: "physical", label: "Physical location", description: "Hold the event at a venue." },
  { value: "online", label: "Online event", description: "Share a video meeting link." },
  { value: "hybrid", label: "Hybrid", description: "In person and online together." },
];

describe("RadioCards", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders a fieldset with legend and native radio inputs under cards", () => {
    render(
      <RadioCards
        legend="Location type"
        name="locationType"
        value="physical"
        onChange={() => {}}
        options={OPTIONS}
      />,
    );
    const group = screen.getByRole("group", { name: "Location type" });
    expect(group.tagName).toBe("FIELDSET");
    expect(group.querySelector("legend")?.textContent).toBe("Location type");

    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios).toHaveLength(3);
    for (const radio of radios) {
      expect(radio.tagName).toBe("INPUT");
      expect(radio.type).toBe("radio");
      expect(radio.name).toBe("locationType");
    }

    const physical = screen.getByRole("radio", { name: "Physical location" }) as HTMLInputElement;
    const online = screen.getByRole("radio", { name: "Online event" }) as HTMLInputElement;
    expect(physical.checked).toBe(true);
    expect(online.checked).toBe(false);
    expect(screen.getByText("Hold the event at a venue.")).toBeDefined();
    expect(physical.getAttribute("aria-describedby")).toBeTruthy();
  });

  it("works as a controlled component when clicking a card or radio", () => {
    const onChangeSpy = vi.fn();
    function Harness() {
      const [value, setValue] = useState("physical");
      return (
        <RadioCards
          legend="Location type"
          name="locationType"
          value={value}
          onChange={(next) => {
            onChangeSpy(next);
            setValue(next);
          }}
          options={OPTIONS}
        />
      );
    }
    render(<Harness />);
    fireEvent.click(screen.getByText("Share a video meeting link."));
    expect(onChangeSpy).toHaveBeenCalledTimes(1);
    expect(onChangeSpy).toHaveBeenCalledWith("online");
    expect((screen.getByRole("radio", { name: "Online event" }) as HTMLInputElement).checked).toBe(
      true,
    );
  });

  it("supports arrow-key navigation across enabled options", () => {
    const onChangeSpy = vi.fn();
    function Harness() {
      const [value, setValue] = useState("physical");
      return (
        <RadioCards
          legend="Location type"
          name="locationType"
          value={value}
          onChange={(next) => {
            onChangeSpy(next);
            setValue(next);
          }}
          options={[OPTIONS[0]!, { ...OPTIONS[1]!, disabled: true }, OPTIONS[2]!]}
        />
      );
    }
    render(<Harness />);
    const physical = screen.getByRole("radio", { name: "Physical location" });
    physical.focus();
    fireEvent.keyDown(physical, { key: "ArrowRight" });
    expect(onChangeSpy).toHaveBeenLastCalledWith("hybrid");
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Hybrid" }));

    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowLeft" });
    expect(onChangeSpy).toHaveBeenLastCalledWith("physical");
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Physical location" }));
  });

  it("supports disabled options, group disabled and invalid states", () => {
    const onChangeSpy = vi.fn();
    const { rerender } = render(
      <RadioCards
        legend="Location type"
        name="locationType"
        value="physical"
        onChange={onChangeSpy}
        options={[OPTIONS[0]!, { ...OPTIONS[1]!, disabled: true }, OPTIONS[2]!]}
        invalid
      />,
    );
    const group = screen.getByRole("group", { name: "Location type" });
    expect(group.getAttribute("aria-invalid")).toBe("true");
    const online = screen.getByRole("radio", { name: "Online event" }) as HTMLInputElement;
    expect(online.disabled).toBe(true);
    fireEvent.click(online);
    expect(onChangeSpy).not.toHaveBeenCalled();

    rerender(
      <RadioCards
        legend="Location type"
        name="locationType"
        value="physical"
        onChange={onChangeSpy}
        options={OPTIONS}
        disabled
      />,
    );
    for (const radio of screen.getAllByRole("radio") as HTMLInputElement[]) {
      expect(radio.disabled).toBe(true);
    }
    fireEvent.click(screen.getByRole("radio", { name: "Hybrid" }));
    expect(onChangeSpy).not.toHaveBeenCalled();
  });
});
