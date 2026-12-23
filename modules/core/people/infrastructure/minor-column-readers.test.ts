import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Static check over the repository's own source (not tests, not dist): every SQL text that selects
// a person's contact fields (email, phone, gender, address) from persons must leave children out in
// that same SQL, with `is_minor = false`, or its file must be on the allow list below with a reason.
// A child's contact values are sealed under the household key, so a reader that loads a child's row
// without the filter can open or return them (spec D6; pins 36 and 37).

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SCAN_ROOTS = ["apps", "modules"];
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".turbo", "drizzle"]);

// The files that select a contact field without `is_minor = false` in the same SQL, and why that is
// safe. A file is added here in the commit that adds its select. The scan also fails on a stale
// entry, one whose file no longer has such a select.
const CONTACT_READ_ALLOW_LIST: Record<string, string> = {
  "modules/core/people/infrastructure/minor-field.ts":
    "the one opener of a child's field (View): it reads a child's sealed field under the household key, for a Community Admin's fresh view (pin 39b)",
  "modules/core/people/infrastructure/guardian-children.ts":
    "a guardian's own children: the query joins the caller's guardian link with view, and the list opens a child's gender under the household key (ADR 0045 point 9, guardian-children.integration.test.ts)",
  "modules/core/people/infrastructure/minor-move.ts":
    "the move re-seals a child's sealed fields under the new family's key, inside one transaction (spec O1)",
  "modules/core/people/infrastructure/linked-contacts.ts":
    "reads a child's phone column but opens it only for an adult, and answers a child as { minor: true } or not at all (pin 29, minor-readers.integration.test.ts)",
  "modules/features/records/infrastructure/staff.ts":
    "the staff Certifications list joins the requester and selects the email with is_minor, and opens the email only for a non-deleted adult (a minor requester's email is never opened; certifications spec, staff list tests)",
};

const CONTACT_COLUMN = /\b(email|phone|gender|address)\b/;

// Each SQL text (template literal) that selects from persons and names a contact column, with the
// `is_minor = false` test, as a description per violation. A template's ${} holes count as text
// with no content, so a filter inside one is not seen; no reader in this repository puts one there.
export function unfilteredContactSelects(text: string, fileName = "fixture.ts"): string[] {
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    let sql: string | null = null;
    if (ts.isNoSubstitutionTemplateLiteral(node)) {
      sql = node.text;
    } else if (ts.isTemplateExpression(node)) {
      sql = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ");
    }
    if (
      sql !== null &&
      /\bselect\b/i.test(sql) &&
      /\bpersons\b/.test(sql) &&
      CONTACT_COLUMN.test(sql) &&
      !/\bis_minor\s*=\s*false\b/.test(sql)
    ) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      const columns = [...new Set(sql.match(new RegExp(CONTACT_COLUMN.source, "g")))];
      found.push(`line ${line}: ${columns.join(", ")}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

// Every selected template in a file, filtered or not, so the scan can show it is not looking at
// nothing.
function countContactSelects(text: string): number {
  const sourceFile = ts.createSourceFile("count.ts", text, ts.ScriptTarget.Latest, true);
  let count = 0;
  const visit = (node: ts.Node): void => {
    let sql: string | null = null;
    if (ts.isNoSubstitutionTemplateLiteral(node)) {
      sql = node.text;
    } else if (ts.isTemplateExpression(node)) {
      sql = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ");
    }
    if (
      sql !== null &&
      /\bselect\b/i.test(sql) &&
      /\bpersons\b/.test(sql) &&
      CONTACT_COLUMN.test(sql)
    ) {
      count += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return count;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...sourceFiles(full));
    } else if (
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".d.ts") &&
      !entry.name.endsWith(".test.ts")
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("contact-field readers leave children out", () => {
  // Pin 37. Remove `is_minor = false` from readPerson's select in person.ts and this fails.
  it("pin 37: every SQL text that selects a person's contact fields filters minors, or its file is allow-listed", () => {
    const files = SCAN_ROOTS.flatMap((root) => sourceFiles(path.join(REPO_ROOT, root)));
    expect(files.length).toBeGreaterThan(300);

    const problems: string[] = [];
    let selects = 0;
    for (const file of files) {
      const rel = path.relative(REPO_ROOT, file).split(path.sep).join("/");
      const text = readFileSync(file, "utf8");
      selects += countContactSelects(text);
      if (CONTACT_READ_ALLOW_LIST[rel] !== undefined) {
        continue;
      }
      for (const found of unfilteredContactSelects(text, rel)) {
        problems.push(`${rel} ${found}`);
      }
    }
    expect(problems).toEqual([]);
    // The scan sees the real readers: readPerson, the list, the roster and the linked contacts.
    expect(selects).toBeGreaterThanOrEqual(4);
  });

  it("pin 37: each allow-listed file has a contact select the scan would flag, so no entry is stale", () => {
    for (const [rel, reason] of Object.entries(CONTACT_READ_ALLOW_LIST)) {
      expect(reason.length, `${rel} needs a reason`).toBeGreaterThan(20);
      const text = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      expect(
        unfilteredContactSelects(text, rel).length,
        `${rel} has no such select`,
      ).toBeGreaterThan(0);
    }
  });

  it("pin 37: the scan flags a phone select from persons without the filter, and passes it with the filter", () => {
    const unfiltered =
      "const rows = await tx`select id, phone from app.persons where id = ${id}::uuid`;";
    const filtered =
      "const rows = await tx`select id, phone from app.persons where id = ${id}::uuid and is_minor = false`;";
    expect(unfilteredContactSelects(unfiltered)).toEqual(["line 1: phone"]);
    expect(unfilteredContactSelects(filtered)).toEqual([]);
  });

  it("pin 37: the scan flags gender and address selects, and ignores a select that names only bidx columns or another table", () => {
    const genderAddress =
      "const rows = await tx`select p.gender, p.address from app.persons p where p.id = ${id}`;";
    const bidxOnly = "const rows = await tx`select id from app.persons where email_bidx = ${mac}`;";
    const otherTable = "const rows = await tx`select email from identity.users where id = ${id}`;";
    expect(unfilteredContactSelects(genderAddress)).toEqual(["line 1: gender, address"]);
    expect(unfilteredContactSelects(bidxOnly)).toEqual([]);
    expect(unfilteredContactSelects(otherTable)).toEqual([]);
  });
});
