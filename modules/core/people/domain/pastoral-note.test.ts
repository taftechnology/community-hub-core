import { describe, expect, it } from "vitest";

import { PeopleError } from "./error.js";
import { cleanPastoralNote } from "./pastoral-note.js";

function codeOf(value: unknown): string | null {
  try {
    cleanPastoralNote(value);
    return null;
  } catch (error) {
    return error instanceof PeopleError ? error.code : "other";
  }
}

describe("cleanPastoralNote", () => {
  it("keeps line breaks, with any line ending, and takes out other control characters", () => {
    expect(cleanPastoralNote("  one\r\ntwo\rthree\n\nfour  ")).toBe("one\ntwo\nthree\n\nfour");
    expect(cleanPastoralNote("a\u0000b\tc\u007fd\u0085e")).toBe("a b c d e");
  });

  it("accepts up to 5,000 characters, counted as code points", () => {
    expect(cleanPastoralNote("a".repeat(5_000))).toHaveLength(5_000);
    expect([...cleanPastoralNote("\u{1F600}".repeat(5_000))]).toHaveLength(5_000);
    expect(codeOf("a".repeat(5_001))).toBe("invalid_input");
  });

  it("refuses an empty note and anything that is not text", () => {
    for (const value of ["", "   ", "\n\n", "\u0000\t", undefined, null, 5]) {
      expect(codeOf(value), String(value)).toBe("invalid_input");
    }
  });
});
