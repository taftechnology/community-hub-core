import { visibleKeys } from "@community-hub/forms/visibility";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The shared evaluator vectors (forms spec B) run against the function the preview imports. The
// file lives in the forms domain and is read by relative path; it is never shipped.
const DIR = path.dirname(fileURLToPath(import.meta.url));
const VECTORS = path.join(
  DIR,
  "..",
  "..",
  "..",
  "modules",
  "features",
  "forms",
  "domain",
  "visibility-vectors.json",
);

type Definition = Parameters<typeof visibleKeys>[0];

interface Vector {
  readonly name: string;
  readonly fields: Definition["fields"];
  readonly answers: Record<string, unknown>;
  readonly visible: string[];
}

const vectors = JSON.parse(readFileSync(VECTORS, "utf8")) as { readonly cases: readonly Vector[] };

describe("visibleKeys: the shared vectors against the admin's import", () => {
  it("FU-19 the shared vectors pass against the visibleKeys the admin imports", () => {
    expect(vectors.cases.length).toBeGreaterThan(0);
    for (const vector of vectors.cases) {
      const visible = visibleKeys(
        { fields: vector.fields, confirmationMessage: "Thank you." },
        vector.answers,
      );
      expect([...visible].sort(), vector.name).toEqual([...vector.visible].sort());
    }
  });
});
