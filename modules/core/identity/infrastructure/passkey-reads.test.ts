import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// App passkeys (`for_member`) and staff passkeys never stand in for each other (ADR 0045 point 5).
// Every SQL text that reads, changes or deletes passkey rows has to say which side it means.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SCANNED = ["apps", "modules", "packages", "tooling"];
const TOUCHES = /\b(?:from|join|update)\s+identity\.passkey_credentials\b/i;
const NAMES_A_SIDE = /\b(?:rp_id|for_member)\s*(?:=|is\b)/i;

const ALLOWED: { file: string; statement: RegExp; reason: string }[] = [
  {
    file: "modules/core/identity/infrastructure/close-account.ts",
    statement: /delete from identity\.passkey_credentials where user_id = /,
    reason: "a closed account loses every passkey, staff and app alike",
  },
  {
    file: "modules/core/identity/infrastructure/passkey.ts",
    statement: /update identity\.passkey_credentials\s+set sign_count = [^`]*where id = /,
    reason: "by the row id a filtered lookup has just returned",
  },
];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return ["node_modules", "dist", "test"].includes(entry.name) ? [] : sourceFiles(full);
    }
    return /\.tsx?$/.test(entry.name) && !/\.(test|d)\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** The string and template literals of a source file that touch the passkey table. */
function passkeyStatements(source: string): string[] {
  // A literal can only match TOUCHES when its source text names the table, so a file that does not
  // name it is not parsed (the scan of every source file is slow on a loaded runner).
  if (!/passkey_credentials/i.test(source)) {
    return [];
  }
  const file = ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const text = node.getText(file);
      if (TOUCHES.test(text)) {
        found.push(text);
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function unfiltered(source: string, name: string): string[] {
  return passkeyStatements(source).filter(
    (statement) =>
      !NAMES_A_SIDE.test(statement) &&
      !ALLOWED.some((entry) => entry.file === name && entry.statement.test(statement)),
  );
}

describe("reads of identity.passkey_credentials", () => {
  const found = SCANNED.flatMap((top) => sourceFiles(path.join(ROOT, top))).map((full) => ({
    name: path.relative(ROOT, full).split(path.sep).join("/"),
    source: readFileSync(full, "utf8"),
  }));

  it("all filter on rp_id or for_member, or are allowed with a reason", () => {
    const offenders = found.flatMap(({ name, source }) =>
      unfiltered(source, name).map((statement) => `${name}: ${statement}`),
    );
    expect(offenders).toEqual([]);
    expect(found.some(({ source }) => passkeyStatements(source).length > 0)).toBe(true);
  });

  it("uses every allow-list entry", () => {
    for (const entry of ALLOWED) {
      const file = found.find(({ name }) => name === entry.file);
      expect(passkeyStatements(file?.source ?? "").some((s) => entry.statement.test(s))).toBe(true);
      expect(entry.reason).not.toBe("");
    }
  });

  it.each([
    [
      "a select",
      "const q = sql`select id from identity.passkey_credentials where user_id = ${u}`;",
    ],
    ["a column that is only selected", "sql`select rp_id from identity.passkey_credentials`;"],
    ["a delete", "sql`delete from identity.passkey_credentials where user_id = ${u}`;"],
    ["an update", "sql`update identity.passkey_credentials set sign_count = 0`;"],
    ["a join", "sql`select 1 from x join identity.passkey_credentials p on p.user_id = x.id`;"],
  ])("fails %s that names neither", (_name, fixture) => {
    expect(unfiltered(fixture, "fixture.ts")).toHaveLength(1);
  });

  it.each([
    "sql`select id from identity.passkey_credentials where rp_id = ${rp}`;",
    "sql`select id from identity.passkey_credentials where for_member = false`;",
    "sql`insert into identity.passkey_credentials (id) values (${id})`;",
  ])("accepts %s", (fixture) => {
    expect(unfiltered(fixture, "fixture.ts")).toEqual([]);
  });

  it("FU-A30-N2 an upper-case delete that names neither side is flagged", () => {
    const fixture = "sql`DELETE FROM IDENTITY.PASSKEY_CREDENTIALS`;";
    expect(unfiltered(fixture, "fixture.ts")).toHaveLength(1);
  });

  it("allows an entry only in its own file", () => {
    const fixture = "sql`delete from identity.passkey_credentials where user_id = ${u}`;";
    expect(unfiltered(fixture, "modules/core/identity/infrastructure/close-account.ts")).toEqual(
      [],
    );
    expect(unfiltered(fixture, "fixture.ts")).toHaveLength(1);
  });
});
