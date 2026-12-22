import { describe, expect, it } from "vitest";

import {
  answerText,
  listCells,
  previewAnswers,
  shapeEnquiry,
  shownAnswers,
} from "./enquiry-view.js";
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

const ATTACHMENT_TEXT = "Attachment (open in Community Hub)";
const attachment = { name: "SentinelInvoice.pdf", type: "application/pdf", size: 1200 };
const withFile = definition([
  field("radio", 80, {
    label: "Pick",
    options: [
      { value: "a", label: "Yes, A" },
      { value: "b", label: "B" },
    ],
  }),
  field("section", 81, {
    label: "Extra",
    visibleWhen: { field: key(80), operator: "equals", values: ["a"] },
    fields: [field("text", 82, { label: "Inside" })],
  }),
  field("text", 83, {
    label: "Only for A",
    visibleWhen: { field: key(80), operator: "equals", values: ["a"] },
  }),
  field("file", 84, { label: "Invoice" }),
]);

function adultItem(view: ReturnType<typeof shapeEnquiry>, n: number) {
  if (view.kind !== "adult") {
    return undefined;
  }
  for (const item of view.items) {
    if (item.kind === "answer" && item.key === key(n)) {
      return item;
    }
    if (item.kind === "group") {
      const inner = item.items.find((i) => i.kind === "answer" && i.key === key(n));
      if (inner !== undefined) {
        return inner;
      }
    }
  }
  return undefined;
}

describe("Not asked, and file answers (Task 4)", () => {
  it("shows a field hidden under the answers as Not asked, with no text or value", () => {
    const view = shapeEnquiry({
      definition: withFile,
      isMinor: false,
      confidential: { [key(80)]: "b", [key(83)]: "stale answer" },
      restricted: {},
      viewer: staff,
    });
    expect(adultItem(view, 83)).toEqual({
      kind: "answer",
      key: key(83),
      type: "text",
      label: "Only for A",
      state: "not_asked",
    });
    expect(JSON.stringify(view)).not.toContain("stale answer");
  });

  it("shows every field inside a hidden section as Not asked", () => {
    const view = shapeEnquiry({
      definition: withFile,
      isMinor: false,
      confidential: { [key(80)]: "b" },
      restricted: {},
      viewer: staff,
    });
    expect(adultItem(view, 82)).toMatchObject({ state: "not_asked" });
  });

  it("keeps Not asked apart from an unanswered field that is shown", () => {
    const view = shapeEnquiry({
      definition: withFile,
      isMinor: false,
      confidential: { [key(80)]: "a" },
      restricted: {},
      viewer: staff,
    });
    expect(adultItem(view, 83)).toMatchObject({ state: "empty" });
    expect(adultItem(view, 82)).toMatchObject({ state: "empty" });
  });

  it("A25 an adult's file answer carries its name, type and size as file, with the placeholder text and no value", () => {
    const view = shapeEnquiry({
      definition: withFile,
      isMinor: false,
      confidential: { [key(80)]: "b", [key(84)]: attachment },
      restricted: {},
      viewer: staff,
    });
    const item = adultItem(view, 84);
    expect(item).toEqual({
      kind: "answer",
      key: key(84),
      type: "file",
      label: "Invoice",
      state: "answered",
      text: ATTACHMENT_TEXT,
      file: { name: "SentinelInvoice.pdf", type: "application/pdf", size: 1200 },
    });
    expect(item).not.toHaveProperty("value");
  });

  it("A25 a file answer whose stored details are malformed carries no file", () => {
    const view = shapeEnquiry({
      definition: withFile,
      isMinor: false,
      confidential: { [key(80)]: "b", [key(84)]: { name: 7, type: "application/pdf" } },
      restricted: {},
      viewer: staff,
    });
    expect(adultItem(view, 84)).toEqual({
      kind: "answer",
      key: key(84),
      type: "file",
      label: "Invoice",
      state: "answered",
      text: ATTACHMENT_TEXT,
    });
  });

  it("A25 the file item carries ONLY name, type and size, even when the sealed entry has more keys", () => {
    const sealed = {
      ...attachment,
      storageKey: "sentinel-storage-key",
      url: "https://files.example.org/sentinel-link",
      uploadedBy: "sentinel-uploader",
    };
    const view = shapeEnquiry({
      definition: withFile,
      isMinor: false,
      confidential: { [key(80)]: "b", [key(84)]: sealed },
      restricted: {},
      viewer: staff,
    });
    expect(adultItem(view, 84)).toEqual({
      kind: "answer",
      key: key(84),
      type: "file",
      label: "Invoice",
      state: "answered",
      text: ATTACHMENT_TEXT,
      file: { name: "SentinelInvoice.pdf", type: "application/pdf", size: 1200 },
    });
    const shown = JSON.stringify(view);
    expect(shown).not.toContain("sentinel-storage-key");
    expect(shown).not.toContain("files.example.org");
    expect(shown).not.toContain("sentinel-uploader");
  });

  it("A25 a restricted file field gives no file details without people.restricted.read", () => {
    const restrictedFile = definition([
      field("file", 85, { label: "Passport", classification: "restricted" }),
    ]);
    const withheld = shapeEnquiry({
      definition: restrictedFile,
      isMinor: false,
      confidential: {},
      restricted: { [key(85)]: attachment },
      viewer: staff,
    });
    expect(adultItem(withheld, 85)).toEqual({
      kind: "answer",
      key: key(85),
      type: "file",
      label: "Passport",
      state: "restricted",
    });
    const allowed = shapeEnquiry({
      definition: restrictedFile,
      isMinor: false,
      confidential: {},
      restricted: { [key(85)]: attachment },
      viewer: { canReadRestricted: true, isCommunityAdmin: false },
    });
    expect(adultItem(allowed, 85)).toMatchObject({ state: "answered", file: attachment });
  });

  it("shows a file field with no attachment as empty", () => {
    const view = shapeEnquiry({
      definition: withFile,
      isMinor: false,
      confidential: { [key(80)]: "b" },
      restricted: {},
      viewer: staff,
    });
    expect(adultItem(view, 84)).toMatchObject({ state: "empty" });
  });

  it("answerText gives the placeholder for a file, never the name", () => {
    expect(answerText(field("file", 1), attachment)).toBe(ATTACHMENT_TEXT);
  });

  it("drops a hidden field's stored answer before an export sees it", () => {
    expect(
      shownAnswers(withFile, {
        [key(80)]: "b",
        [key(83)]: "stale answer",
        [key(84)]: attachment,
      }),
    ).toEqual({ [key(80)]: "b", [key(84)]: attachment });
  });

  it("FU-78 the recent card skips file answers and fields hidden under the answers", () => {
    const preview = previewAnswers(
      withFile,
      { [key(80)]: "b", [key(83)]: "stale answer", [key(84)]: attachment },
      5,
    );
    expect(preview).toEqual([{ label: "Pick", text: "B" }]);
    expect(JSON.stringify(preview)).not.toContain("SentinelInvoice");
  });

  it("FU-78 a child's submission shows no file name, no placeholder and no value to a Community Admin", () => {
    const view = shapeEnquiry({
      definition: withFile,
      isMinor: true,
      confidential: { [key(80)]: "b", [key(84)]: attachment },
      restricted: {},
      viewer: { canReadRestricted: true, isCommunityAdmin: true },
    });
    const text = JSON.stringify(view);
    expect(text).not.toContain("SentinelInvoice");
    expect(text).not.toContain(ATTACHMENT_TEXT);
    expect(view).toMatchObject({ kind: "child" });
  });
});
