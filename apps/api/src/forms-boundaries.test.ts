import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// A child's form field is opened from one place. The submission key's opener is named by the forms
// module's child-view file (which calls it) and the people module that defines it; the forms
// `child-view` entry is imported by one API route file and nothing else; and no tenant-facing entry
// exports the opener (spec "Per-field View", pin 41).

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  ".superpowers",
  ".turbo",
  "coverage",
  "drizzle",
  "docs",
]);
const SOURCE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;
// A test, its fixtures and its shared set-up may seed through the opener; source files may not.
const TEST_FILE = /(\.test\.(ts|tsx)$|\/test-support\/|\/test\/)/;

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) {
      continue;
    }
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walk(full, out);
    } else if (SOURCE.test(name)) {
      out.push(full);
    }
  }
  return out;
}

const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");

const files = ["apps", "modules", "packages", "tooling"]
  .map((dir) => path.join(ROOT, dir))
  .flatMap((dir) => {
    try {
      return walk(dir, []);
    } catch {
      return [];
    }
  })
  .map((file) => ({ path: rel(file), text: readFileSync(file, "utf8") }));

const ROUTE_FILE = "apps/api/src/enquiries-child-view-routes.ts";
const CHILD_VIEW = "modules/features/forms/infrastructure/child-view.ts";
const SOURCES = files.filter((file) => !TEST_FILE.test(file.path));

describe("the forms child View import boundary", () => {
  it("scans the repository", () => {
    expect(files.length).toBeGreaterThan(200);
    expect(files.some((file) => file.path === ROUTE_FILE)).toBe(true);
    expect(files.some((file) => file.path === CHILD_VIEW)).toBe(true);
  });

  it("pin 41: only the child View route file imports @community-hub/forms/child-view", () => {
    const importers = SOURCES.filter((file) =>
      file.text.includes("@community-hub/forms/child-view"),
    );
    expect(importers.map((file) => file.path)).toEqual([ROUTE_FILE]);
  });

  it("pin 41: only the route file and the child-view entry name the opener functions", () => {
    const names = /\b(openChildField|prepareChildView|finishChildView)\b/;
    const offenders = SOURCES.filter((file) => names.test(file.text)).map((file) => file.path);
    expect(offenders.sort()).toEqual(
      [
        ROUTE_FILE,
        CHILD_VIEW,
        "modules/features/forms/child-view/index.ts",
        // The certificate requests' own View (ADR 0042), pinned by its own boundary test.
        "apps/api/src/certifications-child-view-routes.ts",
        "modules/features/records/child-view/index.ts",
        "modules/features/records/infrastructure/child-view.ts",
      ].sort(),
    );
  });

  it("pin 41: the submission key's opener is named only by the people module that defines it, the sealer port and the child-view file", () => {
    const offenders = SOURCES.filter((file) => file.text.includes("openUnderSubmissionKey")).map(
      (file) => file.path,
    );
    expect(offenders.sort()).toEqual(
      [
        "modules/core/people/infrastructure/community-key-session.ts",
        "modules/features/forms/infrastructure/ports.ts",
        CHILD_VIEW,
        // The certificate requests keep their own key the same way (ADR 0042): the port, the one
        // file that opens it, and nothing else, pinned by the records boundary test.
        "modules/features/records/infrastructure/child-details.ts",
        "modules/features/records/infrastructure/ports.ts",
      ].sort(),
    );
  });

  it("pin 41: the tenant-facing public entry of forms exports none of the View functions", () => {
    const entry = SOURCES.find((file) => file.path === "modules/features/forms/public/index.ts")!;
    expect(entry.text).not.toMatch(/child-view|openChildField|prepareChildView|finishChildView/);
    expect(entry.text).not.toContain("openUnderSubmissionKey");
  });

  it("pin 41: no route file other than the child View's opens a child's answers or its key", () => {
    const touching = SOURCES.filter(
      (file) =>
        file.path.startsWith("apps/api/src/") &&
        (file.text.includes("child_answers") || file.text.includes("form_submission_keys")),
    ).map((file) => file.path);
    expect(touching).toEqual([]);
  });

  it("pin: only the certificate View route file imports @community-hub/records/child-view", () => {
    const importers = SOURCES.filter((file) =>
      file.text.includes("@community-hub/records/child-view"),
    );
    expect(importers.map((file) => file.path)).toEqual([
      "apps/api/src/certifications-child-view-routes.ts",
    ]);
  });

  it("pin: the records public entry exports none of the View functions", () => {
    const entry = SOURCES.find((file) => file.path === "modules/features/records/public/index.ts")!;
    expect(entry.text).not.toMatch(/child-view|openChildField|prepareChildView|openPdfIn/);
    expect(entry.text).not.toContain("openUnderSubmissionKey");
  });
});

describe("the forms module's files port", () => {
  it("FU-80 the forms files port is built only in forms-files-port.ts, the one file that meets core/files", () => {
    const builders = SOURCES.filter((file) => file.text.includes("createFormFilesPort")).map(
      (file) => file.path,
    );
    expect(builders).toEqual(["apps/api/src/forms-files-port.ts"]);
  });
});
