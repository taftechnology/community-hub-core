import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SKIP = new Set(["node_modules", "dist", "test", ".turbo", "coverage"]);

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name)) sources(file, out);
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(file);
    }
  }
  return out;
}

const naming = (text: string): string[] =>
  ["apps", "modules", "packages"]
    .flatMap((dir) => sources(dir))
    .filter((file) => readFileSync(path.join(ROOT, file), "utf8").includes(text))
    .sort();

describe("who may ask for deleted items", () => {
  // A file is added here only for deleting, a Deleted list, Restore, Delete now or the timer
  // (ADR 0056). The transaction it opens does nothing else.
  it("is called by the named files only", () => {
    expect(naming("withDeletedItemsTransaction")).toEqual([
      "modules/features/engagement/infrastructure/bulletins.ts",
      "modules/features/engagement/infrastructure/events.ts",
      "modules/features/engagement/infrastructure/notices.ts",
      "modules/features/forms/infrastructure/deleted-forms.ts",
      "modules/features/forms/infrastructure/form-files.ts",
      "modules/features/forms/infrastructure/retention.ts",
      "modules/features/records/infrastructure/deleted-records.ts",
      "modules/features/volunteers/infrastructure/deleted-volunteers.ts",
      "packages/db/src/deleted-transaction.ts",
      "packages/db/src/index.ts",
    ]);
  });

  it("is the only code that names the setting, apart from the row rules", () => {
    expect(naming("app.show_deleted")).toEqual([
      "modules/features/engagement/db/schema.ts",
      "modules/features/forms/db/schema.ts",
      "modules/features/records/db/schema.ts",
      "modules/features/volunteers/db/schema.ts",
      "packages/db/src/deleted-transaction.ts",
    ]);
  });
});
