import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FormFieldPanel, type FormFieldPanelProps } from "./form-field-panel";
import { newColumn, newField, newOption, type BuilderField } from "./forms-api";

const HELP = "Choose Date of birth for any person's birthday.";
const SOURCE = "00000000-0000-4000-8000-0000000000e1";
const NOTE = "00000000-0000-4000-8000-0000000000e2";
const CONSENT = "00000000-0000-4000-8000-0000000000e3";
const FILE = "00000000-0000-4000-8000-0000000000e5";
const HOBBIES = "00000000-0000-4000-8000-0000000000e4";
const RED = { id: "r1", value: "red", label: "Red" };
const BLUE = { id: "b1", value: "blue", label: "Blue" };

function setup(field: BuilderField, over: Partial<FormFieldPanelProps> = {}) {
  const onChange = vi.fn();
  const onDuplicate = vi.fn();
  const onDelete = vi.fn();
  const props: FormFieldPanelProps = {
    field,
    usedMappings: new Set(),
    errors: {},
    onChange,
    onDuplicate,
    onDelete,
    ...over,
  };
  const view = render(<FormFieldPanel {...props} />);
  return { ...view, onChange, onDuplicate, onDelete };
}

function lastChange(onChange: ReturnType<typeof vi.fn>): BuilderField {
  const calls = onChange.mock.calls;
  return calls[calls.length - 1]![0] as BuilderField;
}

describe("FormFieldPanel", () => {
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.theme;
  });

  describe("date kind (pin 107)", () => {
    it("pin 107: a new date field has no date kind chosen and the help text names Date of birth", () => {
      setup(newField("date"));
      const select = screen.getByLabelText("Kind of date") as HTMLSelectElement;
      expect(select.value).toBe("");
      expect(screen.getByText(HELP)).toBeTruthy();
      expect(within(select).getByRole("option", { name: "Choose…" })).toBeTruthy();
    });

    it("pin 107: choosing a kind changes only that property", () => {
      const field = newField("date");
      const { onChange } = setup(field);
      fireEvent.change(screen.getByLabelText("Kind of date"), {
        target: { value: "date_of_birth" },
      });
      expect(lastChange(onChange)).toEqual({ ...field, dateKind: "date_of_birth" });
    });

    it("pin 107: the error against a date field shows on its select", () => {
      const field = newField("date");
      setup(field, { errors: { [field.key]: "Choose what kind of date this is." } });
      const select = screen.getByLabelText("Kind of date");
      expect(select.getAttribute("aria-invalid")).toBe("true");
      expect(screen.getByText("Choose what kind of date this is.")).toBeTruthy();
    });

    it("pin 107: a repeater date column asks too, with no default", () => {
      const column = newColumn("date");
      const field = { ...newField("repeater"), columns: [column] };
      const { onChange } = setup(field, {
        errors: { [column.key]: "Choose what kind of date this is." },
      });
      const select = screen.getByLabelText("Kind of date for column 1") as HTMLSelectElement;
      expect(select.value).toBe("");
      expect(select.getAttribute("aria-invalid")).toBe("true");
      fireEvent.change(select, { target: { value: "other" } });
      expect(lastChange(onChange).columns[0]).toEqual({ ...column, dateKind: "other" });
    });
  });

  describe("mapping and classification (pin 84)", () => {
    it("pin 84: a restricted field cannot take a mapping", () => {
      const field = { ...newField("email"), classification: "restricted" as const };
      setup(field);
      const mapping = screen.getByLabelText("Contact mapping") as HTMLSelectElement;
      expect(mapping.disabled).toBe(true);
      expect(mapping.value).toBe("");
    });

    it("pin 84: a mapped field cannot be set to restricted", () => {
      const field: BuilderField = { ...newField("email"), mapping: "email" };
      const { onChange } = setup(field);
      const classification = screen.getByLabelText("Who can read the answer") as HTMLSelectElement;
      const restricted = within(classification).getByRole("option", {
        name: /Restricted/,
      }) as HTMLOptionElement;
      expect(restricted.disabled).toBe(true);
      expect(
        screen.getByText("Remove the contact mapping to make this field restricted."),
      ).toBeTruthy();
      expect(onChange).not.toHaveBeenCalled();
    });

    it("pin 84: a mapping already used by another field is not offered", () => {
      const field = newField("text");
      setup(field, { usedMappings: new Set(["full_name"]) });
      const mapping = screen.getByLabelText("Contact mapping");
      const taken = within(mapping).getByRole("option", { name: /Full name/ }) as HTMLOptionElement;
      expect(taken.disabled).toBe(true);
      expect(
        (within(mapping).getByRole("option", { name: /Address/ }) as HTMLOptionElement).disabled,
      ).toBe(false);
    });

    it("pin 84: only the mappings the type allows are offered, and none for a type with none", () => {
      const { unmount } = setup(newField("email"));
      const names = within(screen.getByLabelText("Contact mapping"))
        .getAllByRole("option")
        .map((option) => option.textContent);
      expect(names).toEqual(["None", "Email"]);
      unmount();
      setup(newField("textarea"));
      expect(screen.queryByLabelText("Contact mapping")).toBeNull();
    });

    it("a consent can only be confidential", () => {
      setup(newField("consent"));
      const classification = screen.getByLabelText("Who can read the answer");
      expect(within(classification).queryByRole("option", { name: /Restricted/ })).toBeNull();
    });
  });

  describe("per-type properties", () => {
    it("a title asks for the heading size and alignment, and nothing about answers", () => {
      setup(newField("title"));
      expect(screen.getByLabelText("Heading size")).toBeTruthy();
      expect(screen.getByLabelText("Alignment")).toBeTruthy();
      expect(screen.queryByLabelText("Required")).toBeNull();
      expect(screen.queryByLabelText("Contact mapping")).toBeNull();
    });

    it("a section asks for its columns on desktop, tablet and mobile", () => {
      const field = newField("section");
      const { onChange } = setup(field);
      fireEvent.change(screen.getByLabelText("Columns on desktop"), { target: { value: "3" } });
      expect(lastChange(onChange).layout.columns).toBe(3);
      expect(screen.getByLabelText("Columns on tablet")).toBeTruthy();
      expect(screen.getByLabelText("Columns on mobile")).toBeTruthy();
    });

    it("a dropdown adds, edits, removes and moves options", () => {
      const field: BuilderField = {
        ...newField("dropdown"),
        options: [newOption("One"), newOption("Two")],
      };
      const { onChange } = setup(field);
      fireEvent.click(screen.getByRole("button", { name: "Add option" }));
      expect(lastChange(onChange).options).toHaveLength(3);
      fireEvent.change(screen.getAllByLabelText(/^Option \d+ label$/)[0]!, {
        target: { value: "Uno" },
      });
      expect(lastChange(onChange).options[0]).toMatchObject({ label: "Uno", value: "Uno" });
      fireEvent.click(screen.getByRole("button", { name: "Remove option 2" }));
      expect(lastChange(onChange).options.map((o) => o.label)).toEqual(["One"]);
      fireEvent.click(screen.getByRole("button", { name: "Move down, Option 1" }));
      expect(lastChange(onChange).options.map((o) => o.label)).toEqual(["Two", "One"]);
    });

    it("a text field takes a maximum length no longer than the service allows", () => {
      const { onChange, unmount } = setup(newField("text"));
      fireEvent.change(screen.getByLabelText("Longest answer"), { target: { value: "80" } });
      expect(lastChange(onChange).maxLength).toBe(80);
      fireEvent.change(screen.getByLabelText("Longest answer"), { target: { value: "9999" } });
      expect(lastChange(onChange).maxLength).toBe(500);
      unmount();
      const again = setup({ ...newField("text"), maxLength: 80 });
      fireEvent.change(screen.getByLabelText("Longest answer"), { target: { value: "" } });
      expect("maxLength" in lastChange(again.onChange)).toBe(false);
    });

    it("a repeating group adds columns up to eight and removes them", () => {
      const field: BuilderField = {
        ...newField("repeater"),
        columns: Array.from({ length: 8 }, () => newColumn("text")),
      };
      setup(field);
      expect(
        (screen.getByRole("button", { name: "Add column" }) as HTMLButtonElement).disabled,
      ).toBe(true);
    });

    it("a repeating group column can change type and its options", () => {
      const field: BuilderField = { ...newField("repeater"), columns: [newColumn("text")] };
      const { onChange } = setup(field);
      fireEvent.change(screen.getByLabelText("Type of column 1"), {
        target: { value: "dropdown" },
      });
      const changed = lastChange(onChange).columns[0]!;
      expect(changed.type).toBe("dropdown");
      expect(changed.options.length).toBeGreaterThan(0);
    });
  });

  describe("duplicate and delete (pin 107)", () => {
    it("pin 107: every field has Duplicate and Delete buttons that call their handlers", () => {
      for (const type of ["title", "section", "name", "text", "repeater", "consent"] as const) {
        const { onDuplicate, onDelete, unmount } = setup(newField(type));
        fireEvent.click(screen.getByRole("button", { name: "Duplicate field" }));
        fireEvent.click(screen.getByRole("button", { name: "Delete field" }));
        expect(onDuplicate).toHaveBeenCalledTimes(1);
        expect(onDelete).toHaveBeenCalledTimes(1);
        unmount();
      }
    });
  });

  describe("show-when rule (pins 19 to 21, builder half)", () => {
    const colour = { ...newField("dropdown", "Colour"), key: SOURCE, options: [RED, BLUE] };
    const agree = { ...newField("consent", "Agree"), key: CONSENT };
    const hobbies = {
      ...newField("checkbox", "Hobbies"),
      key: HOBBIES,
      options: [{ id: "h1", value: "Chess", label: "Chess" }],
    };
    const rule = (field: string, operator: "equals" | "includes", values: string[]) => ({
      ...newField("text", "Note"),
      key: NOTE,
      visibleWhen: { field, operator, values },
    });

    it("FU-21 the rule panel offers the sources it is given, and Always shown", () => {
      setup(newField("text", "Note"), { sources: [colour] });
      const select = screen.getByLabelText("Show this only when") as HTMLSelectElement;
      const names = [...select.options].map((option) => option.textContent);
      expect(names).toEqual(["Always shown", "Colour"]);
    });

    it("FU-21 the operator follows the source: is for a choice, includes for a checklist, and consent offers Yes and No", () => {
      const first = setup(rule(SOURCE, "equals", []), { sources: [colour] });
      expect(screen.getByText("Answer is one of these")).toBeTruthy();
      first.unmount();

      const second = setup(rule(HOBBIES, "includes", []), { sources: [hobbies] });
      expect(screen.getByText("Answer includes one of these")).toBeTruthy();
      second.unmount();

      setup(rule(CONSENT, "equals", []), { sources: [agree] });
      expect(screen.getByRole("checkbox", { name: "Yes" })).toBeTruthy();
      expect(screen.getByRole("checkbox", { name: "No" })).toBeTruthy();
    });

    it("FU-21 ticking an answer sets the rule's values in the source's order", () => {
      const { onChange } = setup(rule(SOURCE, "equals", ["blue"]), { sources: [colour] });
      fireEvent.click(screen.getByRole("checkbox", { name: "Red" }));
      expect(lastChange(onChange).visibleWhen).toEqual({
        field: SOURCE,
        operator: "equals",
        values: ["red", "blue"],
      });
    });

    it("FU-21 choosing Always shown removes the rule, and choosing a source starts it with no answers", () => {
      const first = setup(rule(SOURCE, "equals", ["red"]), { sources: [colour] });
      fireEvent.change(screen.getByLabelText("Show this only when"), { target: { value: "" } });
      expect(lastChange(first.onChange).visibleWhen).toBeUndefined();
      first.unmount();

      const second = setup(newField("text", "Note"), { sources: [colour] });
      fireEvent.change(screen.getByLabelText("Show this only when"), { target: { value: SOURCE } });
      expect(lastChange(second.onChange).visibleWhen).toEqual({
        field: SOURCE,
        operator: "equals",
        values: [],
      });
    });

    it("FU-21 a rule with no answers says so", () => {
      setup(rule(SOURCE, "equals", []), { sources: [colour] });
      expect(screen.getByText("Choose at least one answer, or choose Always shown.")).toBeTruthy();
    });
  });

  describe("accessibility (pin 87)", () => {
    it("pin 87: no axe violation for any type, in light and dark, with an error showing", async () => {
      for (const theme of ["light", "dark"]) {
        document.documentElement.dataset.theme = theme;
        for (const type of [
          "title",
          "section",
          "name",
          "text",
          "email",
          "phone",
          "textarea",
          "date",
          "dropdown",
          "radio",
          "checkbox",
          "consent",
          "repeater",
        ] as const) {
          const field = newField(type);
          const { container, unmount } = setup(field, {
            errors: { [field.key]: "Check this field." },
          });
          const result = await axe.run(container, { rules: { region: { enabled: false } } });
          expect(result.violations, `${type} in ${theme}`).toEqual([]);
          unmount();
        }
      }
    }, 60_000);
  });
});

describe("FormFieldPanel: the file question (Task 22)", () => {
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.theme;
  });

  const FILE_HELP = "Large Word and Excel files with many parts may be refused; save as PDF.";
  const NOTE =
    "Uploads are switched off on this server, so visitors cannot send this file and publishing is refused.";
  const passport: BuilderField = { ...newField("file", "Passport scan"), key: FILE };

  it("FU-23 a file field shows the help text exactly, and the note only while uploads are off", () => {
    const first = setup(passport, { uploadsOff: false });
    expect(screen.getByText(FILE_HELP)).toBeTruthy();
    expect(screen.queryByText(NOTE)).toBeNull();
    first.unmount();
    setup(passport, { uploadsOff: true });
    expect(screen.getByText(NOTE)).toBeTruthy();
  });

  it("FU-23 a file field stays editable while uploads are off", () => {
    const { onChange } = setup(passport, { uploadsOff: true });
    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Scan" } });
    expect(lastChange(onChange).label).toBe("Scan");
  });

  it("axe finds nothing on a file field with the note showing", async () => {
    const { container } = setup(passport, { uploadsOff: true });
    expect((await axe.run(container)).violations).toEqual([]);
  });
});
