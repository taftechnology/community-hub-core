import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { INLINE_TYPES } from "./enquiry-file";

describe("the admin's inline list (A25)", () => {
  it("is exactly the files service's list, read from its source, so the two cannot drift", () => {
    // The admin package runs its tests from apps/admin, two levels below the repository root.
    const source = readFileSync(
      resolve(process.cwd(), "../../modules/core/files/domain/keys.ts"),
      "utf8",
    );
    const block = /INLINE_CONTENT_TYPES[^=]*=\s*\[([\s\S]*?)\];/.exec(source)?.[1] ?? "";
    const listed = [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(listed.length).toBeGreaterThan(0);
    expect(INLINE_TYPES).toEqual(listed);
  });
});
