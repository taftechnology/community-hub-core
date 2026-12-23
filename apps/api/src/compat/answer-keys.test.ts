import { describe, expect, it } from "vitest";

import { dataFromFlatEntries, mapAppAnswers, type MappableField } from "./answer-keys.js";

// One test per core field type, through the app's keys (spec: "Form submissions from the app").

const K = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const fields: MappableField[] = [
  { key: K(1), type: "title" },
  { key: K(2), type: "name" },
  { key: K(3), type: "text" },
  { key: K(4), type: "email" },
  { key: K(5), type: "phone" },
  { key: K(6), type: "textarea" },
  { key: K(7), type: "date" },
  {
    key: K(8),
    type: "dropdown",
    options: [
      { value: "a", label: "Alpha" },
      { value: "b", label: "Beta" },
    ],
  },
  { key: K(9), type: "radio", options: [{ value: "x", label: "Ex" }] },
  {
    key: K(10),
    type: "checkbox",
    options: [
      { value: "p", label: "Pee" },
      { value: "q", label: "Cue" },
    ],
  },
  { key: K(11), type: "consent" },
  {
    key: K(12),
    type: "repeater",
    columns: [
      { key: K(21), type: "text" },
      { key: K(22), type: "dropdown", options: [{ value: "m", label: "Em" }] },
    ],
  },
  { key: K(13), type: "section", fields: [{ key: K(14), type: "text" }] },
];

const f = (n: number) => `field_${K(n)}`;

describe("mapAppAnswers", () => {
  it("maps plain text, email, phone, textarea and date by key", () => {
    expect(
      mapAppAnswers(fields, {
        [f(3)]: "Hello",
        [f(4)]: "a@example.test",
        [f(5)]: "0491 570 100",
        [f(6)]: "Long\ntext",
        [f(7)]: "2026-01-02",
      }),
    ).toEqual({
      [K(3)]: "Hello",
      [K(4)]: "a@example.test",
      [K(5)]: "0491 570 100",
      [K(6)]: "Long\ntext",
      [K(7)]: "2026-01-02",
    });
  });

  it("joins _first and _last into one name answer", () => {
    expect(
      mapAppAnswers(fields, { [`${f(2)}_first`]: "Ada", [`${f(2)}_last`]: "Lovelace" }),
    ).toEqual({ [K(2)]: { first: "Ada", last: "Lovelace" } });
  });

  it("maps an option label to its value for a dropdown and a radio, and leaves an unknown through", () => {
    expect(mapAppAnswers(fields, { [f(8)]: "Beta", [f(9)]: "nope" })).toEqual({
      [K(8)]: "b",
      [K(9)]: "nope",
    });
  });

  it("maps a checkbox's list, from a JSON array and from a single string", () => {
    expect(mapAppAnswers(fields, { [f(10)]: ["Pee", "Cue"] })).toEqual({ [K(10)]: ["p", "q"] });
    expect(mapAppAnswers(fields, { [f(10)]: "Cue" })).toEqual({ [K(10)]: ["q"] });
    expect(mapAppAnswers(fields, { [f(10)]: [] })).toEqual({ [K(10)]: [] });
  });

  it("maps consent from true/false and 1/0", () => {
    expect(mapAppAnswers(fields, { [f(11)]: true })).toEqual({ [K(11)]: true });
    expect(mapAppAnswers(fields, { [f(11)]: "1" })).toEqual({ [K(11)]: true });
    expect(mapAppAnswers(fields, { [f(11)]: "0" })).toEqual({ [K(11)]: false });
    expect(mapAppAnswers(fields, { [f(11)]: false })).toEqual({ [K(11)]: false });
  });

  it("maps repeater rows by column key, drops blank rows, maps a dropdown column's label", () => {
    expect(
      mapAppAnswers(fields, {
        [f(12)]: [
          { [K(21)]: "one", [K(22)]: "Em" },
          { [K(21)]: "", [K(22)]: "" },
        ],
      }),
    ).toEqual({ [K(12)]: [{ [K(21)]: "one", [K(22)]: "m" }] });
  });

  it("reads a question inside a section and leaves titles and unknown keys out", () => {
    expect(mapAppAnswers(fields, { [f(14)]: "in", [f(1)]: "title", field_other: "x" })).toEqual({
      [K(14)]: "in",
    });
  });

  it("leaves a blank text answer out", () => {
    expect(mapAppAnswers(fields, { [f(3)]: "  " })).toEqual({});
  });

  it("FU-24 a file field is never projected from the app's data", () => {
    const withFile: MappableField[] = [
      { key: K(30), type: "file" },
      { key: K(31), type: "text" },
    ];
    expect(mapAppAnswers(withFile, { [f(30)]: "invoice.pdf", [f(31)]: "Hello" })).toEqual({
      [K(31)]: "Hello",
    });
  });
});

describe("dataFromFlatEntries", () => {
  it("builds lists and rows from flat multipart keys and reports a file", () => {
    const { data, hasFile } = dataFromFlatEntries([
      [f(3), "x"],
      [`${f(10)}[]`, "Pee"],
      [`${f(10)}[]`, "Cue"],
      [`${f(12)}[0][${K(21)}]`, "one"],
      [`${f(12)}[1][${K(21)}]`, "two"],
      [f(11), "1"],
    ]);
    expect(hasFile).toBe(false);
    expect(mapAppAnswers(fields, data)).toEqual({
      [K(3)]: "x",
      [K(10)]: ["p", "q"],
      [K(11)]: true,
      [K(12)]: [{ [K(21)]: "one" }, { [K(21)]: "two" }],
    });
    expect(dataFromFlatEntries([["field_f", new Blob(["x"])]]).hasFile).toBe(true);
  });
});
