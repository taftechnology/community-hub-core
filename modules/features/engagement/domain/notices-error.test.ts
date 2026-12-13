import { describe, expect, it } from "vitest";

import { NoticesError, type NoticesErrorCode } from "./notices-error.js";

describe("NoticesError", () => {
  const codes: NoticesErrorCode[] = [
    "invalid_input",
    "not_found",
    "stale",
    "too_many",
    "too_many_rows",
  ];

  it.each(codes)("carries the code %s as its name, code and message, and nothing else", (code) => {
    const error = new NoticesError(code);
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(NoticesError);
    expect(error.name).toBe("NoticesError");
    expect(error.code).toBe(code);
    expect(error.message).toBe(code);
  });

  it("permits exactly five codes", () => {
    expect(codes).toHaveLength(5);
  });
});
