import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PDF_MAX_BYTES, validatePdf } from "./file-upload";

describe("validatePdf", () => {
  it("accepts a small PDF", () => {
    expect(validatePdf(new File(["x"], "a.pdf", { type: "application/pdf" }))).toBeNull();
  });

  it("refuses any other type", () => {
    expect(validatePdf(new File(["x"], "a.png", { type: "image/png" }))).toBe(
      "Only PDF files can be uploaded",
    );
    expect(validatePdf(new File(["x"], "a.pdf", { type: "" }))).toBe(
      "Only PDF files can be uploaded",
    );
  });

  it("refuses more than 50 MB and accepts exactly 50 MB", () => {
    const sized = (size: number) => {
      const file = new File(["x"], "a.pdf", { type: "application/pdf" });
      Object.defineProperty(file, "size", { value: size });
      return file;
    };
    expect(validatePdf(sized(PDF_MAX_BYTES + 1))).toBe("The file is larger than 50 MB");
    expect(validatePdf(sized(PDF_MAX_BYTES))).toBeNull();
  });

  it("an empty file is refused", () => {
    const empty = new File([], "a.pdf", { type: "application/pdf" });
    expect(validatePdf(empty)).toBe("The file is empty");
  });
});

describe("test setup", () => {
  beforeEach(() => {});
  afterEach(() => vi.restoreAllMocks());
  it("PDF_MAX_BYTES is 50 MB", () => {
    expect(PDF_MAX_BYTES).toBe(52_428_800);
  });
});
