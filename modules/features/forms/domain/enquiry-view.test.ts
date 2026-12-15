import { describe, expect, it } from "vitest";

import { answerText, listCells, previewAnswers, shapeEnquiry } from "./enquiry-view.js";
import { SENTINELS, column, definition, field, key } from "./fixtures.js";

const options = [
  { value: "a", label: "Option A" },
  { value: "b", label: "Option B" },
];

const def = definition([
  field("title", 1, { label: "About you" }),
  field("name", 2, { label: "Your name" }),
  field("email", 3, { label: "Email", mapping: "email" }),
  field("phone", 4, { label: "Phone", mapping: "phone" }),
  field("textarea", 5, { label: "Details" }),
  field("textarea", 6, { label: "Health detail", classification: "restricted" }),
  field("section", 7, {
    label: "Group",
    fields: [field("radio", 8, { label: "Choice", options })],
  }),
  field("checkbox", 9, { label: "Tags", options }),
  field("consent", 10, { label: "Agree" }),
  field("repeater", 11, { label: "People", columns: [column("text", 12), column("number", 13)] }),
]);

const confidential = {
  [key(2)]: { first: SENTINELS.first, last: SENTINELS.last },
  [key(3)]: SENTINELS.email,
  [key(4)]: SENTINELS.phone,
  [key(5)]: SENTINELS.text,
  [key(8)]: "b",
  [key(9)]: ["a", "b"],
  [key(10)]: true,
  [key(11)]: [{ [key(12)]: "Row", [key(13)]: 2 }],
};
const restricted = { [key(6)]: "Restricted sentinel detail" };

const staff = { canReadRestricted: false, isCommunityAdmin: false };

describe("answerText", () => {
  it("renders each shape as the text a viewer reads", () => {
    expect(answerText(field("name", 1), { first: "A", last: "B" })).toBe("A B");
    expect(answerText(field("radio", 1, { options }), "b")).toBe("Option B");
    expect(answerText(field("checkbox", 1, { options }), ["a", "b"])).toBe("Option A; Option B");
    expect(answerText(field("consent", 1), true)).toBe("Yes");
    expect(answerText(field("consent", 1), false)).toBe("No");
    expect(
      answerText(field("repeater", 1, { columns: [column("text", 2), column("number", 3)] }), [
        { [key(2)]: "x", [key(3)]: 4 },
      ]),
    ).toBe("x, 4");
  });
});

describe("shapeEnquiry", () => {
  it("shows an adult's confidential answers in the version's order, with titles and sections", () => {
    const view = shapeEnquiry({
      definition: def,
      isMinor: false,
      confidential,
      restricted,
      viewer: staff,
    });
    expect(view.kind).toBe("adult");
    if (view.kind !== "adult") {
      return;
    }
    expect(view.items[0]).toEqual({ kind: "heading", key: key(1), text: "About you" });
    const section = view.items.find((item) => item.kind === "group");
    expect(section).toMatchObject({ kind: "group", key: key(7) });
    const email = view.items.find((item) => item.kind === "answer" && item.key === key(3));
    expect(email).toMatchObject({ state: "answered", text: SENTINELS.email });
  });

  it("marks an unanswered field as empty", () => {
    const view = shapeEnquiry({
      definition: def,
      isMinor: false,
      confidential: {},
      restricted: {},
      viewer: staff,
    });
    expect(
      view.kind === "adult" && view.items.find((i) => i.kind === "answer" && i.key === key(5)),
    ).toMatchObject({ state: "empty" });
  });

  it("pin 23: a restricted value needs people.restricted.read: without it the item says restricted and holds no value", () => {
    const view = shapeEnquiry({
      definition: def,
      isMinor: false,
      confidential,
      restricted,
      viewer: staff,
    });
    const item =
      view.kind === "adult"
        ? view.items.find((i) => i.kind === "answer" && i.key === key(6))
        : undefined;
    expect(item).toEqual({
      kind: "answer",
      key: key(6),
      type: "textarea",
      label: "Health detail",
      state: "restricted",
    });
    expect(JSON.stringify(view)).not.toContain("Restricted sentinel detail");
  });

  it("pin 23: with people.restricted.read the restricted value is shown", () => {
    const view = shapeEnquiry({
      definition: def,
      isMinor: false,
      confidential,
      restricted,
      viewer: { canReadRestricted: true, isCommunityAdmin: false },
    });
    const item =
      view.kind === "adult"
        ? view.items.find((i) => i.kind === "answer" && i.key === key(6))
        : undefined;
    expect(item).toMatchObject({ state: "answered", text: "Restricted sentinel detail" });
  });

  it("a child's submission shows a non-admin only the message, no label and no value", () => {
    const view = shapeEnquiry({
      definition: def,
      isMinor: true,
      confidential: {},
      restricted: {},
      viewer: { canReadRestricted: true, isCommunityAdmin: false },
    });
    expect(view).toEqual({ kind: "child", fields: [] });
  });

  it("a child's submission shows a Community Admin the question labels to open, never a value", () => {
    const view = shapeEnquiry({
      definition: def,
      isMinor: true,
      confidential: {},
      restricted: {},
      viewer: { canReadRestricted: true, isCommunityAdmin: true },
    });
    expect(view.kind).toBe("child");
    expect(view.kind === "child" && view.fields.map((f) => f.key)).toEqual([
      key(2),
      key(3),
      key(4),
      key(5),
      key(6),
      key(8),
      key(9),
      key(10),
      key(11),
    ]);
    expect(Object.keys((view.kind === "child" ? view.fields[0] : {}) as object).sort()).toEqual([
      "key",
      "label",
      "type",
    ]);
  });

  it("a child's view never reads the answer objects it is handed", () => {
    const view = shapeEnquiry({
      definition: def,
      isMinor: true,
      confidential,
      restricted,
      viewer: { canReadRestricted: true, isCommunityAdmin: true },
    });
    const text = JSON.stringify(view);
    for (const value of Object.values(SENTINELS)) {
      expect(text).not.toContain(value);
    }
  });
});

describe("listCells", () => {
  it("takes name, email and phone from the mapped confidential fields", () => {
    expect(listCells(def, confidential)).toEqual({
      name: `${SENTINELS.first} ${SENTINELS.last}`,
      email: SENTINELS.email,
      phone: SENTINELS.phone,
    });
  });

  it("falls back to a full_name mapped text field and gives null for an unanswered cell", () => {
    const d = definition([
      field("text", 1, { mapping: "full_name" }),
      field("email", 2, { mapping: "email" }),
    ]);
    expect(listCells(d, { [key(1)]: "Sentinel Zeta" })).toEqual({
      name: "Sentinel Zeta",
      email: null,
      phone: null,
    });
  });

  it("never reads a restricted field", () => {
    const d = definition([field("name", 1, { classification: "restricted" })]);
    expect(listCells(d, { [key(1)]: { first: "A", last: "B" } })).toEqual({
      name: null,
      email: null,
      phone: null,
    });
  });
});

describe("previewAnswers", () => {
  it("returns the first two non-restricted answers by label", () => {
    const preview = previewAnswers(def, confidential, 2);
    expect(preview).toEqual([
      { label: "Your name", text: `${SENTINELS.first} ${SENTINELS.last}` },
      { label: "Email", text: SENTINELS.email },
    ]);
  });
});
