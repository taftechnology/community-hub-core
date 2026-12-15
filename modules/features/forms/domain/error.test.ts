import { describe, expect, it } from "vitest";

import { FORMS_ERROR_CODES, FormsError } from "./error.js";
import { SENTINELS, key } from "./fixtures.js";

describe("FormsError", () => {
  it("carries a code and field keys and nothing else in its text", () => {
    const error = new FormsError("invalid_answers", [key(1), key(2)]);
    expect(error.code).toBe("invalid_answers");
    expect(error.fields).toEqual([key(1), key(2)]);
    expect(error.message).toBe("invalid_answers");
    expect(error.name).toBe("FormsError");
  });

  it("keeps only values shaped like a field key, so a client-chosen key never travels", () => {
    const error = new FormsError("invalid_answers", [key(1), SENTINELS.email, "not-a-key"]);
    expect(error.fields).toEqual([key(1)]);
    expect(JSON.stringify(error)).not.toContain(SENTINELS.email);
  });

  it("allows the one public non-uuid key, under_18", () => {
    expect(new FormsError("invalid_answers", ["under_18"]).fields).toEqual(["under_18"]);
  });

  it("lists every code once", () => {
    expect(new Set(FORMS_ERROR_CODES).size).toBe(FORMS_ERROR_CODES.length);
    expect(FORMS_ERROR_CODES).toContain("date_kind_required");
  });
});
