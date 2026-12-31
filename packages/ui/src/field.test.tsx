import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Field } from "./field.js";

describe("Field", () => {
  afterEach(() => {
    cleanup();
  });

  it("joins label to control using a generated id", () => {
    render(
      <Field label="Email address">
        <input type="email" />
      </Field>,
    );
    const input = screen.getByRole("textbox", { name: "Email address" });
    expect(input).toBeDefined();
    expect(input.id).toBeTruthy();
    const label = screen.getByText("Email address");
    expect(label.getAttribute("for")).toBe(input.id);
  });

  it("preserves a control's own id and joins label to it", () => {
    render(
      <Field label="Username">
        <input id="custom-username-id" type="text" />
      </Field>,
    );
    const input = screen.getByRole("textbox", { name: "Username" });
    expect(input.id).toBe("custom-username-id");
    const label = screen.getByText("Username");
    expect(label.getAttribute("for")).toBe("custom-username-id");
  });

  it("joins help text via aria-describedby", () => {
    render(
      <Field label="Password" help="Must be at least 8 characters">
        <input type="password" />
      </Field>,
    );
    const label = screen.getByText("Password");
    const input = document.getElementById(label.getAttribute("for")!);
    expect(input).not.toBeNull();
    const help = screen.getByText("Must be at least 8 characters");
    expect(help.id).toBeTruthy();
    expect(input?.getAttribute("aria-describedby")).toBe(help.id);
  });

  it("joins error text via aria-describedby and marks control aria-invalid", () => {
    render(
      <Field label="Email" error="Invalid email address">
        <input type="email" />
      </Field>,
    );
    const input = screen.getByRole("textbox", { name: "Email" });
    const error = screen.getByText("Invalid email address");
    expect(error.id).toBeTruthy();
    expect(input.getAttribute("aria-describedby")).toBe(error.id);
    expect(input.getAttribute("aria-invalid")).toBe("true");
  });

  it("merges existing aria-describedby with help and error ids", () => {
    render(
      <Field label="Code" help="Check SMS" error="Invalid code">
        <input type="text" aria-describedby="existing-hint" />
      </Field>,
    );
    const input = screen.getByRole("textbox", { name: "Code" });
    const help = screen.getByText("Check SMS");
    const error = screen.getByText("Invalid code");
    const describedBy = input.getAttribute("aria-describedby");
    expect(describedBy).toBe(`existing-hint ${help.id} ${error.id}`);
  });

  it("does not set aria-describedby when there is no help or error", () => {
    render(
      <Field label="Search">
        <input type="text" />
      </Field>,
    );
    const input = screen.getByRole("textbox", { name: "Search" });
    expect(input.hasAttribute("aria-describedby")).toBe(false);
  });

  it("leaves control's own aria-invalid alone when no error is provided", () => {
    render(
      <Field label="Pre-invalid">
        <input type="text" aria-invalid="true" />
      </Field>,
    );
    const input = screen.getByRole("textbox", { name: "Pre-invalid" });
    expect(input.getAttribute("aria-invalid")).toBe("true");

    cleanup();

    render(
      <Field label="Pre-valid">
        <input type="text" />
      </Field>,
    );
    const inputValid = screen.getByRole("textbox", { name: "Pre-valid" });
    expect(inputValid.hasAttribute("aria-invalid")).toBe(false);
  });
});

describe("Field error announcement", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  const announced = () =>
    Array.from(document.querySelectorAll('[aria-live="polite"]'))
      .map((node) => node.textContent)
      .join("");

  function Form({ error, announce }: { error?: string; announce?: boolean }) {
    return (
      <>
        <button type="button">Save</button>
        <Field
          label="Name"
          {...(error === undefined ? {} : { error })}
          {...(announce === undefined ? {} : { announceError: announce })}
        >
          <input />
        </Field>
      </>
    );
  }

  it("announces an error that appears while focus is elsewhere, once, without moving focus", () => {
    const { rerender } = render(<Form />);
    const button = screen.getByRole("button", { name: "Save" });
    button.focus();
    expect(document.querySelector('[aria-live="polite"]')).not.toBeNull();

    rerender(<Form error="Enter a name" />);
    wait(200);
    expect(announced()).toBe("Name: Enter a name");
    expect(document.activeElement).toBe(button);

    // The copy is removed, so reading the page finds the error once.
    wait(2000);
    expect(announced()).toBe("");
    rerender(<Form error="Enter a name" />);
    wait(200);
    expect(announced()).toBe("");
  });

  it("announces a changed error", () => {
    const { rerender } = render(<Form error="Enter a name" />);
    wait(2000);
    rerender(<Form error="Name is too long" />);
    wait(200);
    expect(announced()).toBe("Name: Name is too long");
  });

  // A silent case passes with no announcement at all, so each first shows this setup announcing.
  type Rerender = ReturnType<typeof render>["rerender"];
  function announcesThenClears(rerender: Rerender) {
    rerender(<Form error="Enter a name" />);
    wait(200);
    expect(announced()).toBe("Name: Enter a name");
    wait(2000);
    rerender(<Form />);
    wait(1000);
    expect(announced()).toBe("");
  }

  it.each(["before", "after"])(
    "says nothing when focus goes to the control just %s the error is drawn",
    (when) => {
      const { rerender } = render(<Form />);
      announcesThenClears(rerender);
      const input = screen.getByRole("textbox", { name: "Name" });
      if (when === "before") {
        fireEvent.focus(input);
        input.focus();
      }
      rerender(<Form error="Enter a name" />);
      if (when === "after") {
        act(() => input.focus());
      }
      wait(200);
      expect(announced()).toBe("");
    },
  );

  it("announces an error that appears while focus has been on the control", () => {
    const { rerender } = render(<Form />);
    act(() => screen.getByRole("textbox", { name: "Name" }).focus());
    wait(1000);
    rerender(<Form error="Enter a name" />);
    wait(200);
    expect(announced()).toBe("Name: Enter a name");
  });

  it("says nothing when the screen announces the error itself", () => {
    const { rerender } = render(<Form />);
    announcesThenClears(rerender);
    rerender(<Form error="Enter a name" announce={false} />);
    wait(200);
    expect(announced()).toBe("");
  });
});
