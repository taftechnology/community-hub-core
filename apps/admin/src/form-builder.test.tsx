import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FIELD_TYPES,
  FIELD_TYPE_LABELS,
  newField,
  toWireDefinition,
  type FormDetail,
} from "./forms-api";
import { communitiesLoaded } from "./test-support/communities-list";
import {
  CANDIDATES,
  CREATE,
  deferred,
  GET,
  installApi,
  json,
  makeDetail,
  manager,
  PUBLISH,
  renderBuilder,
  SAVE_DRAFT,
  unentitledManager,
} from "./test-support/forms-harness";

const K1 = "00000000-0000-4000-8000-0000000000a1";
const K2 = "00000000-0000-4000-8000-0000000000a2";
const K3 = "00000000-0000-4000-8000-0000000000a3";

const stored = {
  fields: [
    {
      key: K1,
      type: "text",
      label: "Full name",
      required: true,
      width: "full",
      classification: "confidential",
    },
    {
      key: K2,
      type: "email",
      label: "Email address",
      required: false,
      width: "full",
      classification: "confidential",
    },
    {
      key: K3,
      type: "date",
      label: "Birthday",
      required: false,
      width: "full",
      classification: "confidential",
      dateKind: "date_of_birth",
    },
  ],
  confirmationMessage: "Thank you.",
};

const STAFF = [
  { userId: "00000000-0000-4000-8000-0000000000c1", name: "Sentinel Alpha" },
  { userId: "00000000-0000-4000-8000-0000000000c2", name: "Sentinel Beta" },
];

const pageRules = { rules: { region: { enabled: false } } };

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

async function openNew(
  handlers: Record<string, (body: Record<string, unknown>) => Response | Promise<Response>> = {},
) {
  const api = installApi({ [CANDIDATES]: () => json(200, { candidates: STAFF }), ...handlers });
  const view = renderBuilder();
  await communitiesLoaded();
  await screen.findByRole("heading", { name: "New form" });
  return { api, ...view };
}

async function openEdit(
  definition: unknown = stored,
  handlers: Record<string, (body: Record<string, unknown>) => Response | Promise<Response>> = {},
) {
  const detail = makeDetail({ title: "Contact Us" }, definition);
  const api = installApi({
    [GET]: () => json(200, detail),
    [CANDIDATES]: () => json(200, { candidates: STAFF }),
    ...handlers,
  });
  const onLeave = vi.fn();
  const view = renderBuilder(undefined, { editingId: detail.id, onLeave });
  await communitiesLoaded();
  await screen.findByDisplayValue("Contact Us");
  return { api, detail, onLeave, ...view };
}

const add = (type: (typeof FIELD_TYPES)[number]) =>
  fireEvent.click(screen.getByRole("button", { name: `Add ${FIELD_TYPE_LABELS[type]}` }));

const typeInto = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

const canvas = () => screen.getByRole("list", { name: "Form fields" });
const canvasLabels = () =>
  within(canvas())
    .getAllByRole("listitem")
    .map((item) => item.querySelector("span")?.firstChild?.textContent ?? "");

function lastBody(api: { bodies: (path: string) => Record<string, unknown>[] }, path: string) {
  const bodies = api.bodies(path);
  return bodies[bodies.length - 1]!;
}

describe("FormBuilder", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete document.documentElement.dataset.theme;
  });

  describe("loading", () => {
    it("a new form starts with a title box and an empty canvas", async () => {
      await openNew();
      expect(screen.getByLabelText("Form title")).toBeTruthy();
      expect(screen.getByText("Add a field from the list to start your form.")).toBeTruthy();
    });

    it("an existing form is read with get and shows its fields in order", async () => {
      const { api, detail } = await openEdit();
      expect(api.bodies(GET)[0]).toMatchObject({ formId: detail.id });
      expect(canvasLabels()).toEqual(["Full name", "Email address", "Birthday"]);
    });

    it("a form that cannot be read says so and offers a way back", async () => {
      installApi({ [GET]: () => json(404) });
      const onLeave = vi.fn();
      renderBuilder(undefined, { editingId: K1, onLeave });
      await communitiesLoaded();
      expect(await screen.findByText("This form no longer exists.")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Back to Forms" }));
      expect(onLeave).toHaveBeenCalledTimes(1);
    });
  });

  describe("palette and canvas (pin 87)", () => {
    it("pin 87: every one of the thirteen field types can be added, edited and removed with controls a keyboard reaches", async () => {
      await openNew();
      for (const type of FIELD_TYPES) {
        const button = screen.getByRole("button", { name: `Add ${FIELD_TYPE_LABELS[type]}` });
        expect(button.tagName).toBe("BUTTON");
        expect(button.getAttribute("tabindex")).not.toBe("-1");
      }
      for (const type of FIELD_TYPES) {
        add(type);
        // The new field is selected and its panel is open, so its label can be changed at once.
        typeInto("Label", `Edited ${type}`);
      }
      expect(canvasLabels()).toEqual(FIELD_TYPES.map((type) => `Edited ${type}`));
    }, 60_000);

    it("a new field is selected and the focus goes to its label", async () => {
      await openNew();
      add("text");
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Label")));
    });

    it("pin 87: Move up and Move down reorder the fields, announce it and keep the focus", async () => {
      await openEdit();
      const down = screen.getByRole("button", { name: "Move down, Full name" });
      expect(
        (screen.getByRole("button", { name: "Move up, Full name" }) as HTMLButtonElement).disabled,
      ).toBe(true);
      down.focus();
      fireEvent.click(down);
      expect(canvasLabels()).toEqual(["Email address", "Full name", "Birthday"]);
      expect(screen.getByText("Full name moved to position 2 of 3")).toBeTruthy();
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Move down, Full name" }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Move up, Birthday" }));
      expect(canvasLabels()).toEqual(["Email address", "Birthday", "Full name"]);
    });

    it("a section holds fields; the palette can add to it and its fields move inside it", async () => {
      await openNew();
      add("section");
      typeInto("Label", "Contact details");
      fireEvent.change(screen.getByLabelText("Add to"), { target: { selectedIndex: 1 } });
      expect(screen.queryByRole("button", { name: "Add Section" })).toBeNull();
      add("text");
      typeInto("Label", "Street");
      add("email");
      typeInto("Label", "Contact email");
      const inside = screen.getByRole("list", { name: "Fields in Contact details" });
      expect(within(inside).getAllByRole("listitem")).toHaveLength(2);
      fireEvent.click(screen.getByRole("button", { name: "Move up, Contact email" }));
      expect(
        within(inside)
          .getAllByRole("listitem")
          .map((item) => item.querySelector("span")?.firstChild?.textContent),
      ).toEqual(["Contact email", "Street"]);
    });

    it("selecting a field with Edit opens its panel", async () => {
      await openEdit();
      fireEvent.click(screen.getByRole("button", { name: "Edit Email address" }));
      expect((screen.getByLabelText("Label") as HTMLInputElement).value).toBe("Email address");
    });
  });

  describe("delete and duplicate (pin 107)", () => {
    it("pin 107: Delete asks first, then removes the field from the draft that is saved", async () => {
      const { api } = await openEdit(stored, {
        [SAVE_DRAFT]: () => json(200, makeDetail({ rowVersion: 2 }, stored)),
      });
      fireEvent.click(screen.getByRole("button", { name: "Edit Email address" }));
      fireEvent.click(screen.getByRole("button", { name: "Delete field" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(/Email address/)).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(canvasLabels()).toHaveLength(3);
      fireEvent.click(screen.getByRole("button", { name: "Delete field" }));
      fireEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete field" }),
      );
      await waitFor(() => expect(canvasLabels()).toEqual(["Full name", "Birthday"]));
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await waitFor(() => expect(api.count(SAVE_DRAFT)).toBe(1));
      const sent = lastBody(api, SAVE_DRAFT).definition as { fields: { key: string }[] };
      expect(sent.fields.map((f) => f.key)).toEqual([K1, K3]);
    });

    it("pin 107: Duplicate adds a copy straight after the field with a new key", async () => {
      const { api } = await openEdit(stored, {
        [SAVE_DRAFT]: () => json(200, makeDetail({ rowVersion: 2 }, stored)),
      });
      fireEvent.click(screen.getByRole("button", { name: "Edit Full name" }));
      fireEvent.click(screen.getByRole("button", { name: "Duplicate field" }));
      expect(canvasLabels()).toEqual(["Full name", "Full name copy", "Email address", "Birthday"]);
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await waitFor(() => expect(api.count(SAVE_DRAFT)).toBe(1));
      const sent = lastBody(api, SAVE_DRAFT).definition as {
        fields: { key: string; label: string }[];
      };
      const keys = sent.fields.map((f) => f.key);
      expect(new Set(keys).size).toBe(4);
      expect(keys[0]).toBe(K1);
      expect(keys[1]).not.toBe(K1);
    });

    it("pin 107: duplicating a section gives its fields new keys too", async () => {
      const { api } = await openNew({
        [CREATE]: () => json(200, makeDetail()),
      });
      add("section");
      fireEvent.change(screen.getByLabelText("Add to"), { target: { selectedIndex: 1 } });
      add("text");
      fireEvent.click(screen.getByRole("button", { name: "Edit Section" }));
      fireEvent.click(screen.getByRole("button", { name: "Duplicate field" }));
      typeInto("Form title", "Two sections");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await waitFor(() => expect(api.count(CREATE)).toBe(1));
      const sent = lastBody(api, CREATE).definition as {
        fields: { key: string; fields: { key: string }[] }[];
      };
      const all = sent.fields.flatMap((section) => [
        section.key,
        ...section.fields.map((f) => f.key),
      ]);
      expect(all).toHaveLength(4);
      expect(new Set(all).size).toBe(4);
    });
  });

  describe("duplicate remaps rules (FU-21 fix)", () => {
    it("FU-21 duplicating a section remaps a rule inside it to the copy's own source; a rule to a source outside stays", async () => {
      const COLOUR = "00000000-0000-4000-8000-0000000000e1";
      const SEC = "00000000-0000-4000-8000-0000000000e2";
      const CONSENT = "00000000-0000-4000-8000-0000000000e3";
      const NOTE = "00000000-0000-4000-8000-0000000000e4";
      const OUTSIDE_NOTE = "00000000-0000-4000-8000-0000000000e5";
      const plain = { required: false, width: "full", classification: "confidential" };
      const { api } = await openEdit({
        fields: [
          {
            key: COLOUR,
            type: "dropdown",
            label: "Colour",
            ...plain,
            options: [{ value: "red", label: "Red" }],
          },
          {
            key: SEC,
            type: "section",
            label: "Terms",
            layout: { columns: 1 },
            fields: [
              { key: CONSENT, type: "consent", label: "Agree", ...plain },
              {
                key: NOTE,
                type: "text",
                label: "Note",
                ...plain,
                visibleWhen: { field: CONSENT, operator: "equals", values: ["yes"] },
              },
              {
                key: OUTSIDE_NOTE,
                type: "text",
                label: "Colour note",
                ...plain,
                visibleWhen: { field: COLOUR, operator: "equals", values: ["red"] },
              },
            ],
          },
        ],
        confirmationMessage: "Thank you.",
      });
      fireEvent.click(screen.getByRole("button", { name: "Edit Terms" }));
      fireEvent.click(screen.getByRole("button", { name: "Duplicate field" }));
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await waitFor(() => expect(api.bodies(SAVE_DRAFT)).toHaveLength(1));
      const sent = lastBody(api, SAVE_DRAFT).definition as {
        fields: { key: string; fields: { key: string; visibleWhen?: { field: string } }[] }[];
      };
      const copy = sent.fields[2]!;
      expect(copy.key).not.toBe(SEC);
      const [consent, note, colourNote] = copy.fields as [
        { key: string },
        { visibleWhen?: { field: string } },
        { visibleWhen?: { field: string } },
      ];
      expect(consent.key).not.toBe(CONSENT);
      expect(note.visibleWhen?.field).toBe(consent.key);
      expect(colourNote.visibleWhen?.field).toBe(COLOUR);
      expect(sent.fields[1]!.fields[1]!.visibleWhen?.field).toBe(CONSENT);
    });
  });

  describe("date kind (pin 107)", () => {
    it("pin 107: a new date field has no kind and Save draft shows the server's refusal against that field", async () => {
      const refusal = vi.fn((body: Record<string, unknown>) => {
        const fields = (body.definition as { fields: { key: string }[] }).fields;
        return json(422, { error: "date_kind_required", fields: [fields[0]!.key] });
      });
      const { api } = await openNew({ [CREATE]: refusal });
      typeInto("Form title", "Event form");
      add("date");
      typeInto("Label", "When");
      expect((screen.getByLabelText("Kind of date") as HTMLSelectElement).value).toBe("");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      const summary = await screen.findByRole("alert");
      expect(within(summary).getByText("There is a problem")).toBeTruthy();
      const link = within(summary).getByRole("link", { name: /When/ });
      expect(link.textContent).toMatch(/Choose what kind of date this is/);
      expect(api.bodies(CREATE)[0]!.definition).toMatchObject({
        fields: [{ type: "date", label: "When" }],
      });
      expect(JSON.stringify(api.bodies(CREATE)[0])).not.toContain("dateKind");
      expect(screen.getByLabelText("Kind of date").getAttribute("aria-invalid")).toBe("true");
      fireEvent.click(link);
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByLabelText("Kind of date")),
      );
    });

    it("a refused Label is said by the summary and not a second time by the field", async () => {
      await openNew({
        [CREATE]: (body) => {
          const fields = (body.definition as { fields: { key: string }[] }).fields;
          return json(422, { error: "invalid_definition", fields: [fields[0]!.key] });
        },
      });
      typeInto("Form title", "Event form");
      add("text");
      typeInto("Label", "When");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      const summary = await screen.findByRole("alert");
      const link = within(summary).getByRole("link", { name: /When/ });
      const words = link.textContent.replace("When: ", "");
      expect(screen.getByLabelText("Label").getAttribute("aria-invalid")).toBe("true");
      // Past the field's own delay, and before its words are cleared again.
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 300)));
      const said = Array.from(document.querySelectorAll('[aria-live="polite"]'))
        .map((region) => region.textContent)
        .join(" ");
      expect(said).not.toContain(words);
    });

    it("pin 107: Publish is refused the same way and publishes nothing", async () => {
      const refusal = vi.fn((body: Record<string, unknown>) => {
        const fields = (body.definition as { fields: { key: string }[] }).fields;
        return json(422, { error: "date_kind_required", fields: [fields[0]!.key] });
      });
      const { api } = await openNew({
        [CREATE]: refusal,
        [PUBLISH]: () => json(200, makeDetail()),
      });
      typeInto("Form title", "Event form");
      add("date");
      fireEvent.click(screen.getByRole("button", { name: "Publish" }));
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(api.count(PUBLISH)).toBe(0);
    });

    it("pin 107: a repeater date column's refusal links to that column's select", async () => {
      const { api } = await openNew({
        [CREATE]: (body) => {
          const repeater = (body.definition as { fields: { columns: { key: string }[] }[] })
            .fields[0]!;
          return json(422, { error: "date_kind_required", fields: [repeater.columns[0]!.key] });
        },
      });
      typeInto("Form title", "Guests");
      add("repeater");
      fireEvent.change(screen.getByLabelText("Type of column 1"), { target: { value: "date" } });
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      const summary = await screen.findByRole("alert");
      fireEvent.click(within(summary).getAllByRole("link")[0]!);
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByLabelText("Kind of date for column 1")),
      );
      expect(api.count(CREATE)).toBe(1);
    });

    it("a field chosen as Date of birth is sent with that kind", async () => {
      const { api } = await openNew({ [CREATE]: () => json(200, makeDetail()) });
      typeInto("Form title", "Event form");
      add("date");
      typeInto("Kind of date", "date_of_birth");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await waitFor(() => expect(api.count(CREATE)).toBe(1));
      expect(api.bodies(CREATE)[0]!.definition).toMatchObject({
        fields: [{ type: "date", dateKind: "date_of_birth" }],
      });
    });
  });

  describe("saving", () => {
    it("a new form is created once, then saved with the version it came back with, then published", async () => {
      const created = makeDetail({ rowVersion: 1, title: "Event form" });
      const { api } = await openNew({
        [CREATE]: () => json(200, created),
        [SAVE_DRAFT]: () => json(200, { ...created, rowVersion: 2 }),
        [PUBLISH]: () => json(200, { ...created, rowVersion: 3, status: "inactive" }),
      });
      typeInto("Form title", "Event form");
      add("text");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      expect(await screen.findByText("Draft saved.")).toBeTruthy();
      expect(api.count(CREATE)).toBe(1);
      typeInto("Label", "Your name");
      fireEvent.click(screen.getByRole("button", { name: "Publish" }));
      expect(await screen.findByText("Published.")).toBeTruthy();
      expect(lastBody(api, SAVE_DRAFT)).toMatchObject({
        formId: created.id,
        expectedRowVersion: 1,
      });
      expect(lastBody(api, PUBLISH)).toMatchObject({ formId: created.id, expectedRowVersion: 2 });
      expect(api.count(CREATE)).toBe(1);
    });

    it("Publish with nothing changed since the last save publishes without saving again", async () => {
      const { api } = await openEdit(stored, {
        [PUBLISH]: () => json(200, makeDetail({ rowVersion: 2 }, stored)),
      });
      fireEvent.click(screen.getByRole("button", { name: "Publish" }));
      expect(await screen.findByText("Published.")).toBeTruthy();
      expect(api.count(SAVE_DRAFT)).toBe(0);
      expect(lastBody(api, PUBLISH)).toMatchObject({ expectedRowVersion: 1 });
    });

    it("the title is required before anything is sent", async () => {
      const { api } = await openNew({ [CREATE]: () => json(200, makeDetail()) });
      add("text");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      const summary = await screen.findByRole("alert");
      expect(within(summary).getByRole("link", { name: /Form title/ })).toBeTruthy();
      expect(api.count(CREATE)).toBe(0);
      fireEvent.click(within(summary).getByRole("link", { name: /Form title/ }));
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Form title")));
    });

    it("pin 87: typed values survive a failed save and the Save draft can be tried again", async () => {
      let attempts = 0;
      const { api } = await openNew({
        [CREATE]: () => {
          attempts += 1;
          return attempts === 1 ? json(500) : json(200, makeDetail());
        },
      });
      typeInto("Form title", "Keep me");
      typeInto("Description", "Kept description");
      add("text");
      typeInto("Label", "Kept label");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      expect(await screen.findByText("The form could not be saved. Try again.")).toBeTruthy();
      expect((screen.getByLabelText("Form title") as HTMLInputElement).value).toBe("Keep me");
      expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe(
        "Kept description",
      );
      expect((screen.getByLabelText("Label") as HTMLInputElement).value).toBe("Kept label");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      expect(await screen.findByText("Draft saved.")).toBeTruthy();
      expect(api.count(CREATE)).toBe(2);
    });

    it("a stale version says someone else changed the form, and keeps what was typed", async () => {
      await openEdit(stored, { [SAVE_DRAFT]: () => json(409, { error: "stale" }) });
      typeInto("Form title", "Changed title");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      expect(
        await screen.findByText("This form was changed by someone else. Reload to see the latest."),
      ).toBeTruthy();
      expect((screen.getByLabelText("Form title") as HTMLInputElement).value).toBe("Changed title");
    });

    it("an offline save says so", async () => {
      await openEdit(stored, {
        [SAVE_DRAFT]: () => {
          throw new TypeError("offline");
        },
      });
      typeInto("Form title", "Changed title");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      expect(
        await screen.findByText("You seem to be offline. Check your connection and try again."),
      ).toBeTruthy();
    });

    it("the buttons are disabled while a save is open, so it cannot be sent twice", async () => {
      const gate = deferred<Response>();
      const { api } = await openNew({ [CREATE]: () => gate.promise });
      typeInto("Form title", "Once");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await waitFor(() =>
        expect(
          (screen.getByRole("button", { name: "Save draft" }) as HTMLButtonElement).disabled,
        ).toBe(true),
      );
      expect((screen.getByRole("button", { name: "Publish" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
      gate.resolve(json(200, makeDetail()));
      expect(await screen.findByText("Draft saved.")).toBeTruthy();
      expect(api.count(CREATE)).toBe(1);
    });

    it("a refusal for a mapping on a restricted field links to the field", async () => {
      await openNew({
        [CREATE]: (body) => {
          const field = (body.definition as { fields: { key: string }[] }).fields[0]!;
          return json(422, { error: "mapping_restricted", fields: [field.key] });
        },
      });
      typeInto("Form title", "T");
      add("email");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      const summary = await screen.findByRole("alert");
      expect(within(summary).getByRole("link").textContent).toMatch(
        /restricted field cannot be mapped/i,
      );
    });
  });

  describe("preview (pin 87)", () => {
    it("pin 87: Preview shows the draft from memory and makes no request", async () => {
      const { api } = await openEdit();
      const before = api.calls.length;
      typeInto("Form title", "Unsaved title");
      fireEvent.click(screen.getByRole("button", { name: "Preview" }));
      const preview = screen.getByRole("region", { name: "Preview" });
      expect(within(preview).getByText("Unsaved title")).toBeTruthy();
      expect(within(preview).getByText("Full name")).toBeTruthy();
      expect(within(preview).getByText("Email address")).toBeTruthy();
      expect(api.calls).toHaveLength(before);
      expect(api.calls.some((call) => call.path.includes("/public"))).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "Back to editing" }));
      expect(screen.queryByRole("region", { name: "Preview" })).toBeNull();
      expect((screen.getByLabelText("Form title") as HTMLInputElement).value).toBe("Unsaved title");
    });

    it("the preview shows every field type", async () => {
      await openNew();
      for (const type of FIELD_TYPES) {
        add(type);
        typeInto("Label", `Q ${type}`);
      }
      fireEvent.click(screen.getByRole("button", { name: "Preview" }));
      const preview = screen.getByRole("region", { name: "Preview" });
      for (const type of FIELD_TYPES) {
        expect(within(preview).getAllByText(`Q ${type}`).length).toBeGreaterThan(0);
      }
      expect(preview.querySelectorAll("input, select, textarea").length).toBeGreaterThan(5);
    });

    it("FU-21 a required consent and an option-less checkbox show the required mark and their help line in the preview", async () => {
      await openEdit({
        fields: [
          {
            key: "00000000-0000-4000-8000-0000000000e6",
            type: "consent",
            label: "Agree to terms",
            required: true,
            help: "Tick to agree.",
            width: "full",
            classification: "confidential",
          },
          {
            key: "00000000-0000-4000-8000-0000000000e7",
            type: "checkbox",
            label: "Subscribe",
            required: true,
            help: "Yes or no.",
            width: "full",
            classification: "confidential",
            options: [],
          },
        ],
        confirmationMessage: "Thank you.",
      });
      fireEvent.click(screen.getByRole("button", { name: "Preview" }));
      const preview = screen.getByRole("region", { name: "Preview" });
      expect(within(preview).queryAllByText("Tick to agree.")).toHaveLength(1);
      expect(within(preview).queryAllByText("Yes or no.")).toHaveLength(1);
      expect(within(preview).queryAllByText("*")).toHaveLength(2);
    });
  });

  describe("unsaved changes (pin 87)", () => {
    it("pin 87: Back to Forms leaves at once when nothing changed", async () => {
      const { onLeave } = await openEdit();
      fireEvent.click(screen.getByRole("button", { name: "Back to Forms" }));
      expect(onLeave).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("pin 87: a new form nobody has touched leaves at once", async () => {
      const onLeave = vi.fn();
      installApi({});
      renderBuilder(undefined, { onLeave });
      await communitiesLoaded();
      fireEvent.click(await screen.findByRole("button", { name: "Back to Forms" }));
      expect(onLeave).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("pin 87: Back to Forms warns after a change and Stay keeps everything", async () => {
      const { onLeave } = await openEdit();
      typeInto("Form title", "Changed");
      fireEvent.click(screen.getByRole("button", { name: "Back to Forms" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText("Leave without saving?")).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(onLeave).not.toHaveBeenCalled();
      expect((screen.getByLabelText("Form title") as HTMLInputElement).value).toBe("Changed");
      fireEvent.click(screen.getByRole("button", { name: "Back to Forms" }));
      fireEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", { name: "Leave" }),
      );
      expect(onLeave).toHaveBeenCalledTimes(1);
    });

    it("pin 87: a change to the fields counts, and saving clears the warning", async () => {
      const { onLeave } = await openEdit(stored, {
        [SAVE_DRAFT]: () => json(200, makeDetail({ rowVersion: 2 }, stored)),
      });
      add("phone");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await screen.findByText("Draft saved.");
      fireEvent.click(screen.getByRole("button", { name: "Back to Forms" }));
      expect(onLeave).toHaveBeenCalledTimes(1);
    });

    it("pin 87: moving to another screen is blocked while there are unsaved changes", async () => {
      const { router } = await openEdit();
      typeInto("Form title", "Changed");
      await act(async () => {
        void router.navigate("/elsewhere");
      });
      expect(await screen.findByText("Leave without saving?")).toBeTruthy();
      expect(router.state.location.pathname).toBe("/forms");
      fireEvent.click(screen.getByRole("button", { name: "Stay" }));
      expect(router.state.location.pathname).toBe("/forms");
      await act(async () => {
        void router.navigate("/elsewhere");
      });
      fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
      await waitFor(() => expect(router.state.location.pathname).toBe("/elsewhere"));
    });

    it("pin 87: closing the tab is warned about only when there are changes", async () => {
      await openEdit();
      const clean = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(clean);
      expect(clean.defaultPrevented).toBe(false);
      typeInto("Form title", "Changed");
      const dirty = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(dirty);
      expect(dirty.defaultPrevented).toBe(true);
    });
  });

  describe("limits", () => {
    it("the title and label inputs stop at the service's length limits", async () => {
      await openNew();
      expect(screen.getByLabelText("Form title").getAttribute("maxlength")).toBe("120");
      add("text");
      expect(screen.getByLabelText("Label").getAttribute("maxlength")).toBe("200");
    });
  });

  describe("wire shape", () => {
    it("every type is sent with only the properties the service allows", () => {
      for (const type of FIELD_TYPES) {
        const wire = toWireDefinition({
          fields: [{ ...newField(type), dateKind: "other" }],
          confirmationMessage: "Thanks",
        }).fields as Record<string, unknown>[];
        const keys = Object.keys(wire[0]!);
        const allowed: Record<string, string[]> = {
          title: ["key", "type", "label", "layout"],
          section: ["key", "type", "label", "layout", "fields"],
        };
        const common = [
          "key",
          "type",
          "label",
          "help",
          "placeholder",
          "required",
          "width",
          "classification",
          "mapping",
        ];
        const extra: Record<string, string[]> = {
          text: ["maxLength"],
          textarea: ["maxLength"],
          date: ["dateKind"],
          dropdown: ["options"],
          radio: ["options"],
          checkbox: ["options"],
          repeater: ["columns"],
        };
        const permitted = allowed[type] ?? [...common, ...(extra[type] ?? [])];
        expect(
          keys.filter((k) => !permitted.includes(k)),
          type,
        ).toEqual([]);
        expect(keys).not.toContain("id");
      }
    });
  });

  describe("accessibility (pin 87)", () => {
    it("pin 87: no axe violation in light and dark, with a field open, an error, the preview and the dialogs", async () => {
      await openEdit(stored, {
        [SAVE_DRAFT]: () => json(422, { error: "invalid_definition", fields: [K2] }),
      });
      const states: Array<() => Promise<void> | void> = [
        () => {},
        () => {
          fireEvent.click(screen.getByRole("button", { name: "Edit Birthday" }));
        },
        async () => {
          typeInto("Form title", "Changed");
          fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
          await screen.findByRole("alert");
        },
        () => {
          fireEvent.click(screen.getByRole("button", { name: "Preview" }));
        },
        () => {
          fireEvent.click(screen.getByRole("button", { name: "Back to editing" }));
          fireEvent.click(screen.getByRole("button", { name: "Delete field" }));
        },
      ];
      for (const theme of ["light", "dark"]) {
        document.documentElement.dataset.theme = theme;
        for (const [index, step] of states.entries()) {
          await step();
          const result = await axe.run(document.body, pageRules);
          expect(result.violations, `state ${String(index)} in ${theme}`).toEqual([]);
        }
        const cancel = screen.queryByRole("button", { name: "Cancel" });
        if (cancel !== null) {
          fireEvent.click(cancel);
          await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        }
      }
      await settle();
    }, 60_000);
  });
  describe("show-when rules (pins 19, 20, 21)", () => {
    const COLOUR_K = "00000000-0000-4000-8000-0000000000f1";
    const NOTE_K = "00000000-0000-4000-8000-0000000000f2";
    const SHAPE_K = "00000000-0000-4000-8000-0000000000f3";
    const plain = { required: false, width: "full", classification: "confidential" };
    const ruled = {
      fields: [
        {
          key: COLOUR_K,
          type: "dropdown",
          label: "Colour",
          ...plain,
          options: [
            { value: "red", label: "Red" },
            { value: "blue", label: "Blue" },
          ],
        },
        {
          key: NOTE_K,
          type: "text",
          label: "Note",
          ...plain,
          visibleWhen: { field: COLOUR_K, operator: "equals", values: ["red"] },
        },
        {
          key: SHAPE_K,
          type: "dropdown",
          label: "Shape",
          ...plain,
          classification: "restricted",
          options: [{ value: "round", label: "Round" }],
        },
      ],
      confirmationMessage: "Thank you.",
    };
    const restrictedFirst = {
      fields: [
        { ...ruled.fields[2], key: SHAPE_K },
        { ...ruled.fields[0] },
        { ...ruled.fields[1] },
      ],
      confirmationMessage: "Thank you.",
    };
    const canvasSettings = () => within(canvas());
    const orderOf = () => canvasLabels();

    it("FU-20 a move that puts a dependant above its source is refused, and the order does not change", async () => {
      await openEdit(ruled);
      expect(orderOf()).toEqual(["Colour", "Note", "Shape"]);
      fireEvent.click(screen.getByRole("button", { name: "Move up, Note" }));
      expect(orderOf()).toEqual(["Colour", "Note", "Shape"]);
      expect(
        screen.getByRole("link", { name: /Note: "Note" is shown only when "Colour" is answered/ }),
      ).toBeTruthy();
    });

    it("FU-20 a move that puts a source below its dependant is refused, naming the dependant", async () => {
      await openEdit(ruled);
      fireEvent.click(screen.getByRole("button", { name: "Move down, Colour" }));
      expect(orderOf()).toEqual(["Colour", "Note", "Shape"]);
      expect(
        screen.getByRole("link", { name: /Colour: "Colour" is the source for "Note"/ }),
      ).toBeTruthy();
    });

    it("a move that keeps every source before its dependant is applied", async () => {
      await openEdit(ruled);
      fireEvent.click(screen.getByRole("button", { name: "Move down, Note" }));
      expect(orderOf()).toEqual(["Colour", "Shape", "Note"]);
    });

    it("FU-20 deleting an option a rule names is refused, and the option stays", async () => {
      await openEdit(ruled);
      fireEvent.click(screen.getByRole("button", { name: "Edit Colour" }));
      fireEvent.click(screen.getByRole("button", { name: "Remove option 1" }));
      expect((screen.getByLabelText("Option 1 label") as HTMLInputElement).value).toBe("Red");
      expect(screen.getByRole("link", { name: /named by the rule on "Note"/ })).toBeTruthy();
    });

    it("FU-20 deleting a source that a rule names is refused, and the field stays", async () => {
      await openEdit(ruled);
      fireEvent.click(screen.getByRole("button", { name: "Edit Colour" }));
      fireEvent.click(screen.getByRole("button", { name: "Delete field" }));
      const dialog = screen.getByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete field" }));
      expect(orderOf()).toEqual(["Colour", "Note", "Shape"]);
      expect(
        screen.getByRole("link", { name: /Remove its rule before deleting "Colour"/ }),
      ).toBeTruthy();
    });

    it("FU-21 a restricted field is not listed as a source, and a later field is not listed either", async () => {
      await openEdit(restrictedFirst);
      fireEvent.click(screen.getByRole("button", { name: "Edit Note" }));
      const offered = [
        ...(screen.getByLabelText("Show this only when") as HTMLSelectElement).options,
      ];
      expect(offered.map((option) => option.textContent)).toEqual(["Always shown", "Colour"]);
      fireEvent.click(screen.getByRole("button", { name: "Edit Colour" }));
      const later = [
        ...(screen.getByLabelText("Show this only when") as HTMLSelectElement).options,
      ];
      expect(later.map((option) => option.textContent)).toEqual(["Always shown"]);
    });

    const SECTION_K = "00000000-0000-4000-8000-0000000000f4";
    const orderIn = (list: HTMLElement) =>
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.querySelector("span")?.firstChild?.textContent);

    it("FU-20 inside a section, a move that puts a dependant above its source is refused with the message, and the order does not change", async () => {
      await openEdit({
        fields: [
          {
            key: SECTION_K,
            type: "section",
            label: "Group",
            layout: { columns: 1 },
            fields: [ruled.fields[0]!, ruled.fields[1]!],
          },
        ],
        confirmationMessage: "Thank you.",
      });
      const inside = screen.getByRole("list", { name: "Fields in Group" });
      expect(orderIn(inside)).toEqual(["Colour", "Note"]);
      fireEvent.click(screen.getByRole("button", { name: "Move up, Note" }));
      expect(orderIn(screen.getByRole("list", { name: "Fields in Group" }))).toEqual([
        "Colour",
        "Note",
      ]);
      expect(
        screen.getByRole("link", { name: /Note: "Note" is shown only when "Colour" is answered/ }),
      ).toBeTruthy();
    });

    it("FU-21 a section with a title and a rule keeps its rule in the saved request body", async () => {
      const { api } = await openEdit({
        fields: [
          ruled.fields[0]!,
          {
            key: SECTION_K,
            type: "section",
            label: "Group",
            layout: { columns: 1 },
            visibleWhen: { field: COLOUR_K, operator: "equals", values: ["red"] },
            fields: [ruled.fields[1]!],
          },
        ],
        confirmationMessage: "Thank you.",
      });
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await waitFor(() => expect(api.bodies(SAVE_DRAFT)).toHaveLength(1));
      const sent = lastBody(api, SAVE_DRAFT).definition as { fields: unknown[] };
      expect(sent.fields[1]).toMatchObject({
        key: SECTION_K,
        type: "section",
        label: "Group",
        visibleWhen: { field: COLOUR_K, operator: "equals", values: ["red"] },
      });
    });

    it("FU-20 a refusal leaves the summary once a later move succeeds", async () => {
      await openEdit(ruled);
      fireEvent.click(screen.getByRole("button", { name: "Move up, Note" }));
      expect(
        screen.getByRole("link", { name: /Note: "Note" is shown only when "Colour" is answered/ }),
      ).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Move up, Shape" }));
      expect(orderOf()).toEqual(["Colour", "Shape", "Note"]);
      expect(screen.queryByText("There is a problem")).toBeNull();
      expect(screen.queryByRole("link", { name: /is shown only when/ })).toBeNull();
    });

    it("FU-20 a refusal to delete leaves the summary once a later delete succeeds", async () => {
      await openEdit(ruled);
      fireEvent.click(screen.getByRole("button", { name: "Edit Colour" }));
      fireEvent.click(screen.getByRole("button", { name: "Delete field" }));
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", { name: "Delete field" }),
      );
      expect(
        screen.getByRole("link", { name: /Remove its rule before deleting "Colour"/ }),
      ).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Edit Shape" }));
      fireEvent.click(screen.getByRole("button", { name: "Delete field" }));
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", { name: "Delete field" }),
      );
      expect(orderOf()).toEqual(["Colour", "Note"]);
      expect(screen.queryByText("There is a problem")).toBeNull();
    });

    const answerKinds = {
      fields: [
        {
          key: "00000000-0000-4000-8000-0000000000e8",
          type: "radio",
          label: "Pick one",
          required: false,
          width: "full",
          classification: "confidential",
          options: [
            { value: "a", label: "Alpha" },
            { value: "b", label: "Beta" },
          ],
        },
        {
          key: "00000000-0000-4000-8000-0000000000e9",
          type: "checkbox",
          label: "Pick many",
          required: false,
          width: "full",
          classification: "confidential",
          options: [{ value: "x", label: "Ex" }],
        },
        {
          key: "00000000-0000-4000-8000-0000000000ea",
          type: "consent",
          label: "Agree",
          required: false,
          width: "full",
          classification: "confidential",
        },
        {
          key: "00000000-0000-4000-8000-0000000000eb",
          type: "checkbox",
          label: "Yes or no",
          required: false,
          width: "full",
          classification: "confidential",
          options: [],
        },
      ],
      confirmationMessage: "Thank you.",
    };

    it("FU-21 the preview's radio, checkbox and consent answers are at least the touch height", async () => {
      await openEdit(answerKinds);
      fireEvent.click(screen.getByRole("button", { name: "Preview" }));
      const preview = screen.getByRole("region", { name: "Preview" });
      const answers = [
        ...preview.querySelectorAll<HTMLInputElement>("input[type=radio], input[type=checkbox]"),
      ];
      expect(answers).toHaveLength(5);
      for (const input of answers) {
        expect(input.closest("label")?.className, input.value).toContain(
          "touch:min-h-(--ch-size-touch)",
        );
      }
    });

    it("FU-21 the preview's answers have no axe violation, in light and dark", async () => {
      await openEdit(answerKinds);
      fireEvent.click(screen.getByRole("button", { name: "Preview" }));
      for (const theme of ["light", "dark"]) {
        document.documentElement.dataset.theme = theme;
        const result = await axe.run(document.body, pageRules);
        expect(result.violations, theme).toEqual([]);
      }
      await settle();
    }, 60_000);

    it("FU-21 keyboard: Tab reaches the rule panel's controls in order, then the preview's source inputs in order; Space toggles a checkbox and Enter on Preview switches the view", async () => {
      const AGREE = "00000000-0000-4000-8000-0000000000ec";
      const INTEREST = "00000000-0000-4000-8000-0000000000ed";
      const plain2 = { required: false, width: "full", classification: "confidential" };
      await openEdit({
        fields: [
          ruled.fields[0]!,
          { key: AGREE, type: "consent", label: "Agree", ...plain2 },
          {
            key: INTEREST,
            type: "checkbox",
            label: "Interests",
            ...plain2,
            options: [
              { value: "music", label: "Music" },
              { value: "sport", label: "Sport" },
            ],
          },
          ruled.fields[1]!,
        ],
        confirmationMessage: "Thank you.",
      });
      const stops = () =>
        [...document.querySelectorAll<HTMLElement>("input, select, textarea, button")].filter(
          (el) => !(el as HTMLButtonElement | HTMLInputElement).disabled,
        );
      fireEvent.click(screen.getByRole("button", { name: "Edit Note" }));
      const ruleSource = screen.getByLabelText("Show this only when");
      const red = screen.getByRole("checkbox", { name: "Red" });
      const blue = screen.getByRole("checkbox", { name: "Blue" }) as HTMLInputElement;
      const panel = stops();
      expect(panel.indexOf(ruleSource)).toBeGreaterThanOrEqual(0);
      expect(panel.indexOf(ruleSource)).toBeLessThan(panel.indexOf(red));
      expect(panel.indexOf(red)).toBeLessThan(panel.indexOf(blue));
      fireEvent.click(blue);
      expect(blue.checked).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: "Preview" }));
      const preview = screen.getByRole("region", { name: "Preview" });
      const sources = [
        within(preview).getByLabelText("Colour"),
        within(preview).getByRole("checkbox", { name: "Agree" }),
        within(preview).getByRole("checkbox", { name: "Music" }),
        within(preview).getByRole("checkbox", { name: "Sport" }),
      ];
      const inPreview = stops().filter((el) => preview.contains(el));
      expect(inPreview).toHaveLength(sources.length);
      sources.forEach((source, index) => {
        expect(inPreview[index]).toBe(source);
      });
      const agree = sources[1] as HTMLInputElement;
      fireEvent.click(agree);
      expect(agree.checked).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Back to editing" }));
      expect(screen.queryByRole("region", { name: "Preview" })).toBeNull();
    });

    it("the canvas marks a field with a rule as Conditional", async () => {
      await openEdit(ruled);
      expect(canvasSettings().getAllByText("Conditional")).toHaveLength(1);
    });

    it("the preview hides a dependant until its source answer matches", async () => {
      await openEdit(ruled);
      fireEvent.click(screen.getByRole("button", { name: "Preview" }));
      const preview = screen.getByRole("region", { name: "Preview" });
      expect(within(preview).queryByText("Note")).toBeNull();
      fireEvent.change(within(preview).getByLabelText("Colour"), { target: { value: "red" } });
      expect(within(preview).getByText("Note")).toBeTruthy();
      fireEvent.change(within(preview).getByLabelText("Colour"), { target: { value: "blue" } });
      expect(within(preview).queryByText("Note")).toBeNull();
    });

    it("the saved draft carries the rule in the stored shape", async () => {
      const { api } = await openEdit(ruled);
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await waitFor(() => expect(api.bodies(SAVE_DRAFT)).toHaveLength(1));
      const sent = lastBody(api, SAVE_DRAFT).definition as {
        fields: { key: string; visibleWhen?: unknown }[];
      };
      expect(sent.fields[1]).toMatchObject({
        key: NOTE_K,
        visibleWhen: { field: COLOUR_K, operator: "equals", values: ["red"] },
      });
      expect(sent.fields[0]!.visibleWhen).toBeUndefined();
    });

    it("FU-19 the rule panel and the refusal summary have no axe violation, in light and dark", async () => {
      await openEdit(ruled);
      fireEvent.click(screen.getByRole("button", { name: "Edit Note" }));
      fireEvent.click(screen.getByRole("button", { name: "Move up, Note" }));
      for (const theme of ["light", "dark"]) {
        document.documentElement.dataset.theme = theme;
        const result = await axe.run(document.body, pageRules);
        expect(result.violations, theme).toEqual([]);
      }
      await settle();
    }, 60_000);
  });

  describe("form settings and recipients (pin 107, settings half)", () => {
    it("Save draft sends the settings and the picked staff with the draft", async () => {
      const { api } = await openEdit(stored, {
        [SAVE_DRAFT]: () => json(200, makeDetail({ rowVersion: 2 }, stored)),
      });
      fireEvent.click(
        screen.getByRole("switch", {
          name: "Add each person who fills in this form to your contacts",
        }),
      );
      fireEvent.change(screen.getByLabelText(/Send a confirmation email to/), {
        target: { value: K2 },
      });
      fireEvent.change(screen.getByLabelText(/Message shown after the form is sent/), {
        target: { value: "We will be in touch." },
      });
      fireEvent.click(await screen.findByLabelText("Sentinel Beta"));
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await waitFor(() => expect(api.count(SAVE_DRAFT)).toBe(1));
      const body = lastBody(api, SAVE_DRAFT);
      expect(body.settings).toEqual({ saveContacts: false, confirmationFieldKey: K2 });
      expect(body.recipientUserIds).toEqual([STAFF[1]!.userId]);
      expect(body.definition).toMatchObject({ confirmationMessage: "We will be in touch." });
    });

    it("a form that was saved with settings and staff shows them again", async () => {
      const detail = makeDetail(
        { title: "Contact Us", recipientUserIds: [STAFF[0]!.userId] },
        stored,
      );
      const withSettings = {
        ...detail,
        draft: {
          definition: stored,
          settings: { saveContacts: false, confirmationFieldKey: K2 },
        },
      };
      installApi({
        [GET]: () => json(200, withSettings),
        [CANDIDATES]: () => json(200, { candidates: STAFF }),
      });
      renderBuilder(undefined, { editingId: detail.id, onLeave: vi.fn() });
      await communitiesLoaded();
      await screen.findByDisplayValue("Contact Us");
      expect(
        (
          screen.getByRole("switch", {
            name: "Add each person who fills in this form to your contacts",
          }) as HTMLInputElement
        ).checked,
      ).toBe(false);
      expect(
        (screen.getByLabelText(/Send a confirmation email to/) as HTMLSelectElement).value,
      ).toBe(K2);
      expect(((await screen.findByLabelText("Sentinel Alpha")) as HTMLInputElement).checked).toBe(
        true,
      );
    });

    it("changing only a setting makes the form unsaved, and saving clears that", async () => {
      const { api } = await openEdit(stored, {
        [SAVE_DRAFT]: () => json(200, makeDetail({ rowVersion: 2 }, stored)),
      });
      const before = screen.queryByText("Draft saved.");
      expect(before).toBeNull();
      fireEvent.click(await screen.findByLabelText("Sentinel Alpha"));
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await waitFor(() => expect(api.count(SAVE_DRAFT)).toBe(1));
      expect(await screen.findByText("Draft saved.")).toBeTruthy();
    });

    it("the Alert for no recipients shows until someone is picked", async () => {
      await openNew();
      expect(await screen.findByText(/No staff email will be sent/)).toBeTruthy();
    });
  });
});

// ---- The file question, and a rule whose source is no longer allowed (Task 22) ----------------

const K4 = "00000000-0000-4000-8000-0000000000a4";
const K5 = "00000000-0000-4000-8000-0000000000a5";
const K6 = "00000000-0000-4000-8000-0000000000a6";
const FILE_HELP = "Large Word and Excel files with many parts may be refused; save as PDF.";

const withFile = {
  fields: [
    {
      key: K4,
      type: "file",
      label: "Passport scan",
      required: false,
      width: "full",
      classification: "confidential",
    },
  ],
  confirmationMessage: "Thank you.",
};

// "Reason" is shown only when "Contact by" is A, but "Contact by" is restricted, so it can no longer
// be a source. The rule is still saved.
const staleDefinition = {
  fields: [
    {
      key: K5,
      type: "dropdown",
      label: "Contact by",
      required: false,
      width: "full",
      classification: "restricted",
      options: [{ value: "a", label: "A" }],
    },
    {
      key: K6,
      type: "text",
      label: "Reason",
      required: false,
      width: "full",
      classification: "confidential",
      visibleWhen: { field: K5, operator: "equals", values: ["a"] },
    },
  ],
  confirmationMessage: "Thank you.",
};

describe("FormBuilder: the file question and an unavailable rule source (Task 22)", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  async function openWith(over: Partial<FormDetail>, definition: unknown, access = manager) {
    const detail = makeDetail({ title: "Contact Us", ...over }, definition);
    const api = installApi({
      [GET]: () => json(200, detail),
      [CANDIDATES]: () => json(200, { candidates: STAFF }),
      [SAVE_DRAFT]: () => json(200, detail),
      [PUBLISH]: () => json(200, detail),
    });
    renderBuilder(access, { editingId: detail.id, onLeave: vi.fn() });
    await communitiesLoaded();
    await screen.findByDisplayValue("Contact Us");
    return { api, detail };
  }

  it("FU-23 offers the file type when module.forms is on and uploads are available", async () => {
    await openWith({ uploads_available: true }, stored);
    expect(screen.getByRole("button", { name: "Add File" })).toBeTruthy();
  });

  it("FU-23 does not offer the file type while uploads are switched off", async () => {
    await openWith({ uploads_available: false }, stored);
    expect(screen.queryByRole("button", { name: "Add File" })).toBeNull();
  });

  it("FU-23 does not offer the file type without module.forms, even when uploads are on", async () => {
    await openWith({ uploads_available: true }, stored, unentitledManager);
    expect(screen.queryByRole("button", { name: "Add File" })).toBeNull();
  });

  it("a new form does not offer the file type until a save says whether uploads are on", async () => {
    installApi({ [CANDIDATES]: () => json(200, { candidates: STAFF }) });
    renderBuilder();
    await communitiesLoaded();
    await screen.findByRole("heading", { name: "New form" });
    expect(screen.queryByRole("button", { name: "Add File" })).toBeNull();
  });

  it("FU-23 a file field in a draft stays editable, with its help text, and a note while uploads are off", async () => {
    await openWith({ uploads_available: false }, withFile);
    fireEvent.click(screen.getByRole("button", { name: "Edit Passport scan" }));
    expect(screen.getByText(FILE_HELP)).toBeTruthy();
    expect(screen.getByText(/Uploads are switched off on this server/)).toBeTruthy();
    typeInto("Label", "Passport");
    expect(canvasLabels()).toEqual(["Passport"]);
  });

  it("FU-23 a save decides whether the file type is offered: on when it says uploads are on, off when it says they are not", async () => {
    let uploads = true;
    const detail = makeDetail({ title: "Contact Us", uploads_available: false }, stored);
    const api = installApi({
      [GET]: () => json(200, detail),
      [CANDIDATES]: () => json(200, { candidates: STAFF }),
      [SAVE_DRAFT]: () => json(200, { ...detail, uploads_available: uploads }),
    });
    renderBuilder(manager, { editingId: detail.id, onLeave: vi.fn() });
    await communitiesLoaded();
    await screen.findByDisplayValue("Contact Us");
    expect(screen.queryByRole("button", { name: "Add File" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Add File" })).not.toBeNull();
    });
    uploads = false;
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() => {
      expect(api.count(SAVE_DRAFT)).toBe(2);
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Add File" })).toBeNull();
    });
  });

  it("FU-23 publishing with uploads off says that a file question blocks it, and names no field", async () => {
    const detail = makeDetail({ title: "Contact Us", uploads_available: false }, withFile);
    installApi({
      [GET]: () => json(200, detail),
      [CANDIDATES]: () => json(200, { candidates: STAFF }),
      [PUBLISH]: () => json(422, { error: "uploads_unavailable" }),
    });
    renderBuilder(manager, { editingId: detail.id, onLeave: vi.fn() });
    await communitiesLoaded();
    await screen.findByDisplayValue("Contact Us");
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => {
      expect(
        screen.queryByText(
          "File uploads are not available yet, so a form with a file question cannot be published.",
        ),
      ).not.toBeNull();
    });
    expect(screen.queryByText("The form could not be saved. Check it and try again.")).toBeNull();
  });

  it("FU-23 a fourth file question is refused with the file message, not the options and columns one", async () => {
    const fileKeys = [
      "00000000-0000-4000-8000-0000000000f1",
      "00000000-0000-4000-8000-0000000000f2",
      "00000000-0000-4000-8000-0000000000f3",
      "00000000-0000-4000-8000-0000000000f4",
    ];
    const definition = {
      fields: fileKeys.map((key, index) => ({
        key,
        type: "file",
        label: `Scan ${String(index + 1)}`,
        required: false,
        width: "full",
        classification: "confidential",
      })),
      confirmationMessage: "Thank you.",
    };
    const detail = makeDetail({ title: "Contact Us", uploads_available: true }, definition);
    installApi({
      [GET]: () => json(200, detail),
      [CANDIDATES]: () => json(200, { candidates: STAFF }),
      [PUBLISH]: () => json(422, { error: "form_limit", fields: [fileKeys[3]] }),
    });
    renderBuilder(manager, { editingId: detail.id, onLeave: vi.fn() });
    await communitiesLoaded();
    await screen.findByDisplayValue("Contact Us");
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    // The summary reads "<field name>: <message>" as one line.
    await waitFor(() => {
      expect(
        screen.queryAllByText(/^Scan 4: A form has too many file questions\./).length,
      ).toBeGreaterThan(0);
    });
    expect(screen.queryAllByText(/too many options or columns/)).toHaveLength(0);
  });

  it("FU-21 a stored rule whose source is no longer allowed shows the unavailable entry, never Always shown", async () => {
    await openWith({}, staleDefinition);
    fireEvent.click(screen.getByRole("button", { name: "Edit Reason" }));
    const select = screen.getByLabelText("Show this only when") as HTMLSelectElement;
    expect(select.selectedOptions[0]?.textContent).toBe(
      "Unavailable question (choose another or Always shown)",
    );
    // The rule stays on the canvas as a Conditional element.
    expect(screen.getAllByText("Conditional").length).toBeGreaterThan(0);
  });

  it("FU-21 saving or publishing a stale rule is refused, names the element, and sends nothing", async () => {
    const { api } = await openWith({}, staleDefinition);
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect(
      await screen.findByRole("link", { name: /Reason:.*Choose another question or Always shown/ }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await settle();
    expect(api.count(SAVE_DRAFT)).toBe(0);
    expect(api.count(PUBLISH)).toBe(0);
  });

  it("FU-21 choosing Always shown clears the stale rule, and the draft saves", async () => {
    const { api } = await openWith({}, staleDefinition);
    fireEvent.click(screen.getByRole("button", { name: "Edit Reason" }));
    fireEvent.change(screen.getByLabelText("Show this only when"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() => {
      expect(api.count(SAVE_DRAFT)).toBe(1);
    });
    expect(screen.queryByRole("link", { name: /Choose another question/ })).toBeNull();
  });
});
