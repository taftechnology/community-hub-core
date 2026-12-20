import { describe, expect, it } from "vitest";

import { allFormsCsv, formCsv, formCsvHeader } from "./csv.js";
import { EXPORT_MAX_ROWS } from "./limits.js";
import { SENTINELS, definition, field, key } from "./fixtures.js";

const options = [
  { value: "a", label: "Option A" },
  { value: "b", label: "Option B" },
];

const v1 = definition([
  field("name", 1, { label: "Name" }),
  field("email", 2, { label: "Email" }),
  field("textarea", 3, { label: "Health", classification: "restricted" }),
  field("checkbox", 4, { label: "Tags", options }),
]);
const v2 = definition([
  field("name", 1, { label: "Full name" }),
  field("email", 2, { label: "Email" }),
  field("textarea", 3, { label: "Health", classification: "restricted" }),
  field("checkbox", 4, { label: "Tags", options }),
  field("text", 5, { label: "Extra" }),
]);

function row(n: number, over: Record<string, unknown> = {}) {
  return {
    reference: `20261215-REF${n}`,
    submittedAt: new Date("2026-12-15T09:15:00Z"),
    isMinor: false,
    confidential: {
      [key(1)]: { first: "Sentinel", last: `Row${n}` },
      [key(2)]: `sentinel.${n}@example.org`,
      [key(4)]: ["a", "b"],
    },
    ...over,
  };
}

describe("formCsv", () => {
  it("builds one column per confidential field with the latest label and name split in two", () => {
    expect(formCsvHeader([v1, v2])).toEqual([
      "Reference",
      "Submitted",
      "Full name (First)",
      "Full name (Last)",
      "Email",
      "Tags",
      "Extra",
    ]);
  });

  it("pin 63: never has a column or a cell for a restricted field", () => {
    const result = formCsv(
      [v1, v2],
      [row(1, { confidential: { ...row(1).confidential, [key(3)]: "Restricted sentinel" } })],
    );
    expect(result.csv).not.toContain("Health");
    expect(result.csv).not.toContain("Restricted sentinel");
  });

  it("pin 63: a field restricted in any version stays out, even if a later version made it confidential", () => {
    const later = definition([field("textarea", 3, { label: "Health" })]);
    expect(formCsvHeader([v1, later])).not.toContain("Health");
  });

  it("writes the rows, joins a checkbox list with a semicolon and shows the Sydney time", () => {
    const result = formCsv([v2], [row(1)]);
    const lines = result.csv.trimEnd().split("\n");
    expect(lines[1]).toBe(
      '"20261215-REF1","2026-12-15 20:15","Sentinel","Row1","sentinel.1@example.org","Option A; Option B",""',
    );
  });

  it("pin 59: leaves out a child's row and says how many", () => {
    const result = formCsv([v2], [row(1), row(2, { isMinor: true, confidential: {} }), row(3)]);
    expect(result.leftOut).toBe(1);
    expect(result.exported).toBe(2);
    expect(result.csv).not.toContain("REF2");
  });

  it("pin 59: a child row's sentinel answers never reach the file", () => {
    const sneaky = row(2, { isMinor: true, confidential: { [key(2)]: SENTINELS.email } });
    expect(formCsv([v2], [sneaky]).csv).not.toContain(SENTINELS.email);
  });

  it("pin 78: caps the export at 5,000 rows and says it was cut", () => {
    const rows = Array.from({ length: EXPORT_MAX_ROWS + 3 }, (_v, i) => row(i));
    const result = formCsv([v2], rows);
    expect(EXPORT_MAX_ROWS).toBe(5000);
    expect(result.exported).toBe(EXPORT_MAX_ROWS);
    expect(result.truncated).toBe(true);
    expect(result.csv.trimEnd().split("\n")).toHaveLength(EXPORT_MAX_ROWS + 1);
  });

  it("pin 78: guards every cell that starts with = + - or @ and quotes every cell", () => {
    for (const lead of ["=", "+", "-", "@"]) {
      const r = row(1, {
        confidential: {
          [key(1)]: { first: `${lead}cmd`, last: "x" },
          [key(2)]: `${lead}a@example.org`,
        },
      });
      const lines = formCsv([v2], [r]).csv.trimEnd().split("\n");
      expect(lines[1]).toContain(`"'${lead}cmd"`);
      expect(lines[1]).toContain(`"'${lead}a@example.org"`);
    }
  });
});

describe("allFormsCsv", () => {
  const rows = [
    {
      reference: "20261215-AAAAAA",
      formTitle: "Contact Us",
      submittedAt: new Date("2026-12-15T09:15:00Z"),
      isMinor: false,
      name: "A B",
      email: "a@example.org",
      phone: "0491 570 101",
    },
    {
      reference: "20261215-BBBBBB",
      formTitle: "Contact Us",
      submittedAt: new Date("2026-12-15T09:16:00Z"),
      isMinor: true,
      name: "Child sentinel",
      email: SENTINELS.email,
      phone: SENTINELS.phone,
    },
  ];

  it("has the six columns and leaves out child rows", () => {
    const result = allFormsCsv(rows);
    const lines = result.csv.trimEnd().split("\n");
    expect(lines[0]).toBe('"Reference","Form","Submitted","Name","Email","Phone"');
    expect(lines).toHaveLength(2);
    expect(result.leftOut).toBe(1);
    expect(result.csv).not.toContain("Child sentinel");
  });

  it("pin 78: guards a formula in the form title", () => {
    const result = allFormsCsv([{ ...rows[0]!, formTitle: "=HYPERLINK(1)" }]);
    expect(result.csv).toContain(`"'=HYPERLINK(1)"`);
  });
});

describe("formCsv with a file field (Task 4)", () => {
  const attachmentForm = definition([
    field("text", 1, { label: "Name" }),
    field("file", 40, { label: "Invoice" }),
  ]);
  const attachment = { name: "SentinelInvoice.pdf", type: "application/pdf", size: 1200 };
  const PLACEHOLDER = "Attachment (open in Community Hub)";

  it("FU-78 a file cell is the placeholder when a file was attached, and empty otherwise, never a name, key or link", () => {
    const result = formCsv(
      [attachmentForm],
      [
        row(1, { confidential: { [key(1)]: "Sentinel", [key(40)]: attachment } }),
        row(2, { confidential: { [key(1)]: "Sentinel" } }),
      ],
    );
    const lines = result.csv.trimEnd().split("\n");
    expect(lines[0]).toBe('"Reference","Submitted","Name","Invoice"');
    expect(lines[1]).toBe(`"20261215-REF1","2026-12-15 20:15","Sentinel","${PLACEHOLDER}"`);
    expect(lines[2]).toBe('"20261215-REF2","2026-12-15 20:15","Sentinel",""');
    expect(result.csv).not.toContain("SentinelInvoice");
    expect(result.csv).not.toContain(key(40));
    expect(result.csv).not.toContain("http");
  });

  it("FU-78 a child's file never reaches the CSV, not even as the placeholder", () => {
    const result = formCsv(
      [attachmentForm],
      [row(3, { isMinor: true, confidential: { [key(40)]: attachment } })],
    );
    expect(result.leftOut).toBe(1);
    expect(result.csv).not.toContain("SentinelInvoice");
    expect(result.csv).not.toContain(PLACEHOLDER);
  });
});
