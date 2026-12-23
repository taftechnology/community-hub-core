import { describe, expect, it } from "vitest";

import { checkChange, checkMove, checkRemove, sourcesFor } from "./form-rules";
import { newField, RULE_OPERATORS, type BuilderField } from "./forms-api";

const COLOUR = "00000000-0000-4000-8000-0000000000d1";
const NOTE = "00000000-0000-4000-8000-0000000000d2";
const SHAPE = "00000000-0000-4000-8000-0000000000d3";
const TOPIC = "00000000-0000-4000-8000-0000000000d4";
const LATER = "00000000-0000-4000-8000-0000000000d5";
const SECTION = "00000000-0000-4000-8000-0000000000d6";
const INSIDE = "00000000-0000-4000-8000-0000000000d7";

const RED = { id: "o-red", value: "red", label: "Red" };
const BLUE = { id: "o-blue", value: "blue", label: "Blue" };

function make(
  over: Partial<BuilderField> & { key: string; type: BuilderField["type"] },
): BuilderField {
  return { ...newField(over.type, over.label ?? "Question"), ...over } as BuilderField;
}

const colour = (over: Partial<BuilderField> = {}) =>
  make({
    key: COLOUR,
    type: "dropdown",
    label: "Colour",
    options: [RED, BLUE],
    ...over,
  });

const note = (over: Partial<BuilderField> = {}) =>
  make({
    key: NOTE,
    type: "text",
    label: "Note",
    visibleWhen: { field: COLOUR, operator: RULE_OPERATORS.choice, values: ["red"] },
    ...over,
  });

const labelsOf = (refusals: { key: string; message: string }[]) =>
  refusals.map((refusal) => refusal.key).sort();

describe("show-when rules: move checks (pin 20)", () => {
  it("FU-20 a move that puts a dependant above its source is refused, naming both elements", () => {
    const before = [colour(), note()];
    const after = [note(), colour()];
    const refusals = checkMove(before, after);
    expect(labelsOf(refusals)).toEqual([COLOUR, NOTE].sort());
    const dependant = refusals.find((refusal) => refusal.key === NOTE)!;
    const source = refusals.find((refusal) => refusal.key === COLOUR)!;
    expect(dependant.message).toContain('"Note"');
    expect(dependant.message).toContain('"Colour"');
    expect(source.message).toContain('"Colour"');
    expect(source.message).toContain('"Note"');
  });

  it("FU-20 a move that keeps every source before its dependant is allowed", () => {
    const before = [colour(), make({ key: TOPIC, type: "text", label: "Topic" }), note()];
    const after = [colour(), note(), make({ key: TOPIC, type: "text", label: "Topic" })];
    expect(checkMove(before, after)).toEqual([]);
  });
});

describe("show-when rules: delete and change checks (pin 20)", () => {
  it("FU-20 deleting a source that a rule names is refused, keyed on the dependant", () => {
    const before = [colour(), note()];
    const after = [note()];
    const refusals = checkRemove(before, after);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.key).toBe(NOTE);
    expect(refusals[0]!.message).toContain('"Colour"');
    expect(refusals[0]!.message).toContain('"Note"');
  });

  it("FU-20 deleting a dependant is allowed", () => {
    expect(checkRemove([colour(), note()], [colour()])).toEqual([]);
  });

  it("FU-20 deleting an option a rule names is refused, and naming the option", () => {
    const before = [colour(), note()];
    const after = [colour({ options: [BLUE] }), note()];
    const refusals = checkChange(before, after);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.key).toBe(COLOUR);
    expect(refusals[0]!.message).toContain('"Red"');
    expect(refusals[0]!.message).toContain('"Note"');
  });

  it("FU-20 deleting an option that no rule names is allowed", () => {
    // The rule names "red" only, so "blue" can go.
    const before = [colour(), note()];
    expect(checkChange(before, [colour({ options: [RED] }), note()])).toEqual([]);
  });

  it("FU-20 renaming an option a rule names is refused until the rule is removed", () => {
    const before = [colour(), note()];
    const renamed = colour({ options: [{ ...RED, value: "scarlet", label: "Scarlet" }, BLUE] });
    const refusals = checkChange(before, [renamed, note()]);
    expect(refusals.map((refusal) => refusal.key)).toEqual([COLOUR]);
  });

  it("FU-20 retyping a source is refused, keyed on the source", () => {
    const before = [colour(), note()];
    const retyped = make({ key: COLOUR, type: "radio", label: "Colour", options: [RED, BLUE] });
    const refusals = checkChange(before, [retyped, note()]);
    expect(refusals.map((refusal) => refusal.key)).toEqual([COLOUR]);
    expect(refusals[0]!.message).toContain('"Note"');
  });

  it("FU-20 restricting a source that a rule names is refused", () => {
    const before = [colour(), note()];
    const restricted = colour({ classification: "restricted" });
    const refusals = checkChange(before, [restricted, note()]);
    expect(refusals.map((refusal) => refusal.key)).toEqual([COLOUR]);
  });

  it("FU-20 changing a field that no rule uses is allowed", () => {
    const before = [colour(), note()];
    expect(checkChange(before, [colour(), note({ label: "Renamed" })])).toEqual([]);
  });
});

describe("show-when rules: the sources offered (pin 21)", () => {
  it("FU-21 a restricted field is never offered as a rule source", () => {
    const fields = [
      colour({ key: SHAPE, label: "Shape", classification: "restricted" }),
      colour({ key: COLOUR, label: "Colour" }),
      note(),
    ];
    const offered = sourcesFor(fields, NOTE).map((field) => field.key);
    expect(offered).toEqual([COLOUR]);
  });

  it("FU-21 a field after the element is not offered as a rule source", () => {
    const fields = [note(), colour({ key: LATER, label: "Later" })];
    expect(sourcesFor(fields, NOTE)).toEqual([]);
  });

  it("FU-21 only dropdown, radio, checkbox and consent fields are offered, including one inside an earlier section, never the element itself", () => {
    const fields = [
      colour(),
      make({ key: TOPIC, type: "text", label: "Topic" }),
      make({
        key: SECTION,
        type: "section",
        label: "Group",
        fields: [make({ key: INSIDE, type: "consent", label: "Agree" })],
      }),
      make({ key: LATER, type: "dropdown", label: "Later", options: [RED] }),
    ];
    const offered = sourcesFor(fields, LATER).map((field) => field.key);
    expect(offered).toEqual([COLOUR, INSIDE]);
    expect(sourcesFor(fields, COLOUR)).toEqual([]);
  });
});
